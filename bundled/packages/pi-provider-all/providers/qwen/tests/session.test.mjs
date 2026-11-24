// 会话同步策略单测（不触网）
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import {
  shouldStartNewSession,
  recordPiTurn,
  loadSessionMap,
  resetSessionMap,
  sessionMapPath,
} from '../src/session.ts';

const reset = () => { try { fs.unlinkSync(sessionMapPath()); } catch {} };

test('首次调用 → 新建会话', () => {
  reset();
  const r = shouldStartNewSession(1, '你好');
  assert.strictEqual(r.isNew, true);
  assert.match(r.reason, /首次/);
  reset();
});

test('历史增长 → 续聊（不新建）', () => {
  reset();
  recordPiTurn(1, '第一问');
  const r = shouldStartNewSession(3, '第二问');
  assert.strictEqual(r.isNew, false);
  assert.match(r.reason, /续聊/);
  reset();
});

test('历史骤减 → 判定为新会话', () => {
  reset();
  recordPiTurn(9, '很多轮之后');
  const r = shouldStartNewSession(1, '新会话第一问');
  assert.strictEqual(r.isNew, true);
  assert.match(r.reason, /判定为新会话/);
  reset();
});

test('历史持平（同一条数）→ 也判新会话（Pi 重置迹象）', () => {
  reset();
  recordPiTurn(2, 'a');
  const r = shouldStartNewSession(2, 'b');
  assert.strictEqual(r.isNew, true);
  reset();
});

test('recordPiTurn 落盘并在重新加载后可读', () => {
  reset();
  recordPiTurn(5, 'hello', 'sess-xyz');
  const m = loadSessionMap();
  assert.strictEqual(m.lastPiMessageCount, 5);
  assert.strictEqual(m.lastUserText, 'hello');
  assert.strictEqual(m.qwenSessionId, 'sess-xyz');
  assert.strictEqual(typeof m.updatedAt, 'string');
  reset();
});

test('recordPiTurn 未传 qwenSessionId 时保留旧值', () => {
  reset();
  recordPiTurn(1, 'a', 'keep-me');
  recordPiTurn(3, 'b');
  assert.strictEqual(loadSessionMap().qwenSessionId, 'keep-me');
  reset();
});

test('resetSessionMap 后回到首次调用状态', () => {
  reset();
  recordPiTurn(7, 'x');
  resetSessionMap();
  assert.strictEqual(shouldStartNewSession(1, 'y').isNew, true);
  reset();
});

test('损坏的状态文件不抛异常', () => {
  reset();
  fs.mkdirSync(sessionMapPath().replace(/session-map\.json$/, ''), { recursive: true });
  fs.writeFileSync(sessionMapPath(), '{ 坏 JSON', 'utf8');
  const m = loadSessionMap();
  assert.strictEqual(m.lastPiMessageCount, -1);
  assert.strictEqual(shouldStartNewSession(1, 'x').isNew, true);
  reset();
});
