// SSE 解析与 profile 路径的单测（纯逻辑，不触网）
import { test } from 'node:test';
import assert from 'node:assert';
import { profileDir, profileExists } from '../src/profile.ts';

test('profileDir 默认落在 LOCALAPPDATA/pi-provider-qwen/chrome-profile', () => {
  const p = profileDir();
  assert.ok(p.includes('pi-provider-qwen'));
  assert.ok(/chrome-profile$/.test(p) || p === process.env.QWEN_CHROME_PROFILE);
});

test('QWEN_CHROME_PROFILE 可覆盖默认路径', () => {
  const prev = process.env.QWEN_CHROME_PROFILE;
  process.env.QWEN_CHROME_PROFILE = 'D:/custom/profile';
  assert.strictEqual(profileDir(), 'D:/custom/profile');
  if (prev === undefined) delete process.env.QWEN_CHROME_PROFILE;
  else process.env.QWEN_CHROME_PROFILE = prev;
});

test('profileExists 返回布尔值', () => {
  assert.strictEqual(typeof profileExists(), 'boolean');
});

// —— SSE 提取逻辑（与 browser.ts 中一致）——
function extractFromSse(raw) {
  let text = '';
  let sessionId;
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const j = JSON.parse(payload);
      if (j.communication?.sessionid) sessionId = j.communication.sessionid;
      for (const m of j.data?.messages ?? []) {
        if (typeof m.content === 'string' && m.content) text += m.content;
      }
    } catch {}
  }
  return { text, sessionId };
}

test('SSE: 提取 event:complete 的文本与 sessionid', () => {
  const raw = [
    'event:complete',
    'data:{"code":0,"communication":{"reqid":"abc","sessionid":"68131a6d9b6345518f4e7131c586aa26"},"data":{"messages":[{"content":"你好，我是千问","mime_type":"text/plain","status":"complete"}]}}',
  ].join('\n');
  const r = extractFromSse(raw);
  assert.strictEqual(r.text, '你好，我是千问');
  assert.strictEqual(r.sessionId, '68131a6d9b6345518f4e7131c586aa26');
});

test('SSE: 多片段拼接', () => {
  const raw = [
    'data:{"data":{"messages":[{"content":"第一段"}]}}',
    'data:{"data":{"messages":[{"content":"第二段"}]}}',
  ].join('\n');
  assert.strictEqual(extractFromSse(raw).text, '第一段第二段');
});

test('SSE: 忽略非 JSON / [DONE] / 空行', () => {
  const raw = ['', 'data:[DONE]', 'event:ping', 'data:not-json', 'data:  '].join('\n');
  const r = extractFromSse(raw);
  assert.strictEqual(r.text, '');
  assert.strictEqual(r.sessionId, undefined);
});

test('SSE: 空响应安全', () => {
  assert.deepStrictEqual(extractFromSse(''), { text: '', sessionId: undefined });
});
