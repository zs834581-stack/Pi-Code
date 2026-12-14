// 端到端链路模拟：从 dist/browser.js 抽取【真正会跑的 jsCode】，用 mock 浏览器环境跑通
// completion → 提取 cid → pullBatch 轮询 → __TEXT__ 输出；以及风控路径 → __RISK__
// 运行：node --test tests/    （不触网、不触发风控）
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';

/** 从 dist/browser.js 抽出 jsCode 字符串并编译成函数 */
function loadPageFn() {
  const src = fs.readFileSync('providers/doubao/src/browser.ts', 'utf8');
  const i = src.indexOf('const jsCode =');
  assert.ok(i >= 0, 'src/browser.ts 应包含 jsCode');
  const start = src.indexOf('`', i);
  let end = start + 1, esc = false;
  for (; end < src.length; end++) {
    const c = src[end];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '`') break;
  }
  const literal = src.slice(start, end + 1);
  const jsCode = eval(literal);
  return { jsCode, fn: new Function('return (' + jsCode + ')')() };
}

const SSE_CID = [
  'event: SSE_HEARTBEAT\ndata: {}\n',
  'event: DOWNLINK_CMD\ndata: {"cmd":50080,"downlink_body":{"pull_msg_notify":{"conversation_id":"38449817485844738"}}}\n',
  'event: SSE_REPLY_END\ndata: {"end_type":3}\n',
].join('\n');

const SSE_RISK = [
  'event: SSE_HEARTBEAT\ndata: {}\n',
  'event: STREAM_ERROR\ndata: {"error_code":710022004,"error_msg":"rate limited","extra":{"decision":"{\\"from\\":\\"shark_admin\\",\\"subtype\\":\\"semantic_reasoning\\"}"}}\n',
  'event: SSE_REPLY_END\ndata: {"end_type":3}\n',
].join('\n');

const mkBatch = (text, cs, finished) => ({
  downlink_body: {
    batch_get_conv_info_downlink_body: {
      conversation_info_list: [{
        messages: [{
          user_type: 2, content_status: cs,
          content_block: [
            { block_type: 10091, is_finish: true, content: { elapsed_block: {} } },
            { block_type: 10040, is_finish: true, content: { thinking_block: {} } },
            { block_type: 10000, is_finish: finished, content: { text_block: { text } } },
          ],
        }],
      }],
    },
  },
});

/** 在隔离的 mock 环境下运行 jsCode */
async function run(opts) {
  const chunks = [];
  const saved = {
    window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout, chunk: globalThis.__doubaoStreamChunk,
    location: globalThis.location,
  };
  const def = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  def('window', {
    _CHAT_APP_: { PREFETCHED_DATA: { chat_layout: { launchCore: { web_id: '7708070408432535080' }, pc_version: '3.45.7', region: 'JP' } } },
    bdms: { frontierSign: () => ({ 'X-Bogus': 'FAKE_SIG' }) },
  });
  def('document', { cookie: 'passport_csrf_token=FAKE_CSRF; msToken=FAKE_MSTOKEN' });
  def('location', { href: 'https://www.doubao.com/chat/local_fake123' });
  def('crypto', { randomUUID: () => 'uuid-' + Math.random().toString(36).slice(2, 8) });
  def('__doubaoStreamChunk', async (id, c) => { chunks.push(c); });
  let batchCalls = 0;
  const sse = opts.sse;
  def('fetch', async (url) => {
    if (url.includes('/chat/completion')) {
      return {
        ok: true, status: 200,
        body: { getReader: () => { let d = false; return { read: async () => d ? { done: true } : (d = true, { done: false, value: new TextEncoder().encode(sse) }) }; } },
      };
    }
    if (url.includes('/im/conversation/batch_get')) {
      batchCalls++;
      const resp = batchCalls < 3 ? mkBatch('', 120, false) : mkBatch(opts.text, 121, true);
      return { ok: true, status: 200, json: async () => resp };
    }
    throw new Error('unexpected url ' + url);
  });
  // 加速轮询
  const realST = saved.setTimeout;
  def('setTimeout', (cb, ms) => realST(cb, Math.min(ms || 0, 5)));

  const { fn } = loadPageFn();
  try {
    await fn(['https://www.doubao.com/chat/completion?x=1', '{"m":1}', 'req_t', '']);
  } finally {
    // 恢复
    def('window', saved.window); def('document', saved.document);
    def('location', saved.location);
    def('fetch', saved.fetch); def('setTimeout', saved.setTimeout);
    def('__doubaoStreamChunk', saved.chunk);
  }
  const texts = chunks.filter((c) => typeof c === 'string' && c.startsWith('__TEXT__:')).map((c) => c.slice(9));
  const cids = chunks.filter((c) => typeof c === 'string' && c.startsWith('__CID__:')).map((c) => c.slice(8));
  const risks = chunks.filter((c) => typeof c === 'string' && c.startsWith('__RISK__:'));
  return { chunks, texts, cids, risks, batchCalls, done: chunks.includes(null) };
}

test('真实 jsCode 可编译（dist 未过期）', () => {
  const { jsCode, fn } = loadPageFn();
  assert.strictEqual(typeof fn, 'function');
  for (const k of ['pullBatch', 'msgDone', 'extractText']) assert.ok(jsCode.includes(k), `jsCode 应含 ${k}`);
});

test('端到端：completion→cid→轮询 pullBatch→输出文本', async () => {
  const r = await run({ sse: SSE_CID, text: '你好，我是豆包。这是完整回答。' });
  assert.ok(r.batchCalls >= 3, `应轮询 >=3 次，实际 ${r.batchCalls}`);
  assert.deepStrictEqual(r.cids, ['38449817485844738']);
  assert.strictEqual(r.risks.length, 0);
  assert.strictEqual(r.texts.join(''), '你好，我是豆包。这是完整回答。');
  assert.strictEqual(r.done, true);
});

test('风控路径：STREAM_ERROR 回传 __RISK__（不静默空）', async () => {
  const r = await run({ sse: SSE_RISK, text: 'x' });
  assert.ok(r.risks.length >= 1, '应回传 __RISK__');
  assert.match(r.risks[0], /710022004/);
  assert.strictEqual(r.done, true, '仍应正常结束');
});
