// Bug2: done 事件的 assistant 消息必须带完整文本
import { test } from 'node:test';
import assert from 'node:assert';
import { finalMessage } from '../src/stream.ts';

const model = { api: 'anthropic-messages', provider: 'deepseek', id: 'deepseek-chat' };

test('Bug2: done 消息包含完整文本而非空串', () => {
  const m = finalMessage(model, 'DNS 是域名解析系统');
  assert.strictEqual(m.content[0].text, 'DNS 是域名解析系统');
  assert.strictEqual(m.stopReason, 'stop');
});

test('Bug2: aborted 消息保留已生成文本且 stopReason=aborted', () => {
  const m = finalMessage(model, '部分内容', 'aborted');
  assert.strictEqual(m.content[0].text, '部分内容');
  assert.strictEqual(m.stopReason, 'aborted');
});

test('Bug4: 构造 prompt 时保留 system prompt（不静默丢弃）', async () => {
  const { buildPromptFromContext } = await import('../src/stream.ts');
  const ctx = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: '你是一个严谨的助手' }] },
      { role: 'user', content: [{ type: 'text', text: '问题' }] },
    ],
  };
  const prompt = buildPromptFromContext(ctx);
  assert.ok(prompt.includes('你是一个严谨的助手'), 'system prompt 不应丢失');
  assert.ok(prompt.includes('问题'));
});

test('Bug4: 无 system 时只返回用户文本', async () => {
  const { buildPromptFromContext } = await import('../src/stream.ts');
  const ctx = { messages: [{ role: 'user', content: [{ type: 'text', text: '仅问题' }] }] };
  assert.strictEqual(buildPromptFromContext(ctx), '仅问题');
});

test('Bug2b: includeSystem=false 时不拼 system（续聊轮次避免重复累积）', async () => {
  const { buildPromptFromContext } = await import('../src/stream.ts');
  const ctx = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: '系统指令' }] },
      { role: 'user', content: [{ type: 'text', text: '问题' }] },
    ],
  };
  assert.strictEqual(buildPromptFromContext(ctx, false), '问题', '续聊轮次不应重复发送 system');
  assert.ok(buildPromptFromContext(ctx, true).includes('系统指令'), '新建会话首轮应带 system');
});
