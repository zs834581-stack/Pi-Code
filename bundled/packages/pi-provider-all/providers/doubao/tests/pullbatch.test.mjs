// 离线验证：src/browser.ts pullBatch 的 msgDone / extractText 纯逻辑（不触网）
// 运行：node --test tests/
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';

// —— 与 src/browser.ts 中 pullBatch 内保持一致 ——
const msgDone = (m) => {
  const cs = m?.content_status;
  if (cs === 121 || cs === 122 || cs === 200) return true;
  if (cs === 120) return false;
  let cb = m?.content_block; if (typeof cb === 'string') { try { cb = JSON.parse(cb); } catch (e) {} }
  if (!Array.isArray(cb)) return false;
  const answer = cb.filter((b) => b?.block_type === 10000);
  return answer.length > 0 && answer.every((b) => b?.is_finish === true);
};
const extractText = (j) => {
  const list = j?.downlink_body?.batch_get_conv_info_downlink_body?.conversation_info_list;
  const arr = Array.isArray(list) ? list : [];
  let text = ''; let latest = null;
  for (const conv of arr) {
    const msgs = conv.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.user_type !== 2) continue;
      let cb = m.content_block;
      if (typeof cb === 'string') { try { cb = JSON.parse(cb); } catch (e) {} }
      if (!Array.isArray(cb)) continue;
      for (const b of cb) { if (b?.content?.text_block?.text) text += b.content.text_block.text; }
      if (!latest) latest = m;
      break;
    }
  }
  return { text, latest };
};
const mk = (text, cs, finish) => ({
  downlink_body: { batch_get_conv_info_downlink_body: { conversation_info_list: [{
    messages: [{ user_type: 2, content_status: cs, content_block: [
      { block_type: 10091, is_finish: true, content: { elapsed_block: {} } },
      { block_type: 10000, is_finish: finish, content: { text_block: { text } } },
    ] }],
  }] } },
});

test('真实样本形态 content_status=120 判为未完成（elapsed/thinking 的 is_finish 不能算完成）', () => {
  // 内联真实抓包形态：AI 消息 text_block 为空，但 elapsed(10091)/thinking(10040) 已 is_finish:true
  const real = {
    downlink_body: { batch_get_conv_info_downlink_body: { conversation_info_list: [{
      messages: [{
        user_type: 2, content_status: 120,
        content_block: [
          { block_type: 10091, is_finish: true, content: { elapsed_block: {} } },
          { block_type: 10040, is_finish: true, content: { thinking_block: {} } },
          { block_type: 10000, is_finish: false, content: { text_block: { text: '' } } },
        ],
      }],
    }] } },
  };
  const { text, latest } = extractText(real);
  assert.strictEqual(text.length, 0, 'AI 文本应为空');
  assert.strictEqual(latest.content_status, 120);
  assert.strictEqual(msgDone(latest), false, 'content_status=120 必须判未完成');
});

test('轮询 空→完成 时增量输出一次，合计等于完整文本', () => {
  const p1 = mk('', 120, false);
  const p2 = mk('你好，我是豆包。', 121, true);
  let emitted = 0; const chunks = [];
  for (const resp of [p1, p1, p2, p2]) {
    const { text, latest } = extractText(resp);
    if (text.length > emitted) { chunks.push(text.slice(emitted)); emitted = text.length; }
    if (latest && msgDone(latest) && emitted > 0) break;
  }
  assert.deepStrictEqual(chunks, ['你好，我是豆包。'], '应只发一次增量');
});

test('流式多段增量不重复发送', () => {
  const seq = [mk('你', 120, false), mk('你好', 120, false), mk('你好，世界', 121, true)];
  let emitted = 0; const chunks = [];
  for (const resp of seq) {
    const { text } = extractText(resp);
    if (text.length > emitted) { chunks.push(text.slice(emitted)); emitted = text.length; }
  }
  assert.strictEqual(chunks.join(''), '你好，世界');
  assert.deepStrictEqual(chunks, ['你', '好', '，世界']);
});

test('过滤用户消息（user_type=1）只取 bot 回答', () => {
  const j = { downlink_body: { batch_get_conv_info_downlink_body: { conversation_info_list: [{
    messages: [
      { user_type: 1, content_status: 122, content: '[{"block_type":10000,"content":{"text_block":{"text":"我的提问"}}}]' },
      { user_type: 2, content_status: 121, content_block: [{ block_type: 10000, is_finish: true, content: { text_block: { text: 'AI回答' } } }] },
    ],
  }] } } };
  assert.strictEqual(extractText(j).text, 'AI回答');
});

test('无 conversation_info_list 时安全返回空', () => {
  assert.deepStrictEqual(extractText({}), { text: '', latest: null });
  assert.deepStrictEqual(extractText(null), { text: '', latest: null });
});
