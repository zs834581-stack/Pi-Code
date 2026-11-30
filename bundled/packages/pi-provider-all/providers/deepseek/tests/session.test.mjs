// 会话同步单测（离线）
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import {
  shouldStartNewSession,
  recordTurn,
  loadSessionMap,
  resetSessionMap,
  sessionMapPath,
  SESSION_TURN_LIMIT,
} from '../src/session.ts';

const reset = () => { try { fs.unlinkSync(sessionMapPath()); } catch {} };

test('首次无落盘 → 新建会话', () => {
  reset();
  const r = shouldStartNewSession(1, '你好');
  assert.strictEqual(r.isNew, true);
  assert.match(r.reason, /无落盘/);
  reset();
});

test('历史增长 → 续聊同一会话', () => {
  reset();
  recordTurn({ piMessageCount: 1, userText: 'a', dsSessionId: 'sess-1', assistantMessageId: 10, isNewSession: true });
  const r = shouldStartNewSession(3, 'b');
  assert.strictEqual(r.isNew, false);
  assert.match(r.reason, /续聊/);
  // 会话 id 应保留
  assert.strictEqual(loadSessionMap().dsSessionId, 'sess-1');
  assert.strictEqual(loadSessionMap().lastAssistantMessageId, 10);
  reset();
});

test('历史骤减 → 判定新会话', () => {
  reset();
  recordTurn({ piMessageCount: 9, userText: 'x', dsSessionId: 'sess-old', assistantMessageId: 99, isNewSession: true });
  const r = shouldStartNewSession(1, 'y');
  assert.strictEqual(r.isNew, true);
  assert.match(r.reason, /判定为新会话/);
  reset();
});

test('历史持平 → 也判新会话（Pi 重置迹象）', () => {
  reset();
  recordTurn({ piMessageCount: 2, userText: 'a', dsSessionId: 's', isNewSession: true });
  assert.strictEqual(shouldStartNewSession(2, 'b').isNew, true);
  reset();
});

test('sessionId 落盘后可跨进程读取（模拟重启）', () => {
  reset();
  recordTurn({ piMessageCount: 5, userText: 'hi', dsSessionId: 'sess-persist', assistantMessageId: 42, isNewSession: true });
  // 重新从磁盘读（新进程视角）
  const m = loadSessionMap();
  assert.strictEqual(m.dsSessionId, 'sess-persist');
  assert.strictEqual(m.lastPiMessageCount, 5);
  assert.strictEqual(m.lastAssistantMessageId, 42);
  assert.strictEqual(m.turns, 1);
  reset();
});

test('轮数递增，续聊时累加', () => {
  reset();
  recordTurn({ piMessageCount: 1, userText: 'a', dsSessionId: 's', isNewSession: true });
  assert.strictEqual(loadSessionMap().turns, 1);
  recordTurn({ piMessageCount: 3, userText: 'b', dsSessionId: 's', isNewSession: false });
  assert.strictEqual(loadSessionMap().turns, 2);
  recordTurn({ piMessageCount: 5, userText: 'c', dsSessionId: 's', isNewSession: false });
  assert.strictEqual(loadSessionMap().turns, 3);
  reset();
});

test('达到轮数上限 → 新建会话', () => {
  reset();
  recordTurn({ piMessageCount: 1, userText: 'a', dsSessionId: 's', isNewSession: true });
  // 手动把 turns 顶到上限
  const m = loadSessionMap();
  m.turns = SESSION_TURN_LIMIT;
  m.lastPiMessageCount = 1;
  fs.mkdirSync(sessionMapPath().replace(/session-map\.json$/, ''), { recursive: true });
  fs.writeFileSync(sessionMapPath(), JSON.stringify(m));
  const r = shouldStartNewSession(3, 'b');
  assert.strictEqual(r.isNew, true);
  assert.match(r.reason, /轮上限/);
  reset();
});

test('损坏的状态文件不抛异常', () => {
  reset();
  fs.mkdirSync(sessionMapPath().replace(/session-map\.json$/, ''), { recursive: true });
  fs.writeFileSync(sessionMapPath(), '{ 坏 JSON', 'utf8');
  assert.strictEqual(loadSessionMap().lastPiMessageCount, -1);
  assert.strictEqual(shouldStartNewSession(1, 'x').isNew, true);
  reset();
});

test('缺口21: 切换模型时强制新建会话', () => {
  reset();
  recordTurn({ piMessageCount: 1, userText: 'a', dsSessionId: 'sess-v3', isNewSession: true, modelId: 'deepseek-chat' });
  // 模型切换，历史正常增长 → 仍应新建
  const r = shouldStartNewSession(3, 'b', 'deepseek-reasoner');
  assert.strictEqual(r.isNew, true);
  assert.match(r.reason, /模型已切换/);
  reset();
});

test('缺口21: 同模型续聊不误判', () => {
  reset();
  recordTurn({ piMessageCount: 1, userText: 'a', dsSessionId: 'sess-v3', isNewSession: true, modelId: 'deepseek-chat' });
  const r = shouldStartNewSession(3, 'b', 'deepseek-chat');
  assert.strictEqual(r.isNew, false);
  assert.strictEqual(loadSessionMap().modelId, 'deepseek-chat');
  reset();
});
