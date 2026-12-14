// 风控防护单测：错误分诊 / 冷却 / 节流 / 渐进恢复 / 并发锁
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import {
  classifyQwenError,
  cooldownRemainingMs,
  recordFailure,
  markSuccess,
  markRequest,
  sinceLastRequestMs,
  nextIntervalMs,
  recoveryMultiplier,
  loadRiskState,
  saveRiskState,
  cachedSessionId,
  isBusy,
  acquireLock,
  releaseLock,
  riskStatePath,
  isBusy as _ib,
} from '../src/risk.ts';

const reset = () => { try { fs.unlinkSync(riskStatePath()); } catch {} };

// ── 缺口 4：错误分诊 ──
test('EX015 → signature，不冷却，建议刷新重试', () => {
  const v = classifyQwenError('403 {"code":"EX015","msg":"签名错误"}');
  assert.strictEqual(v.kind, 'signature');
  assert.strictEqual(v.cooldownMinutes, 0);
  assert.strictEqual(v.retryAfterReload, true);
});

test('额度错误 → quota，冷却 30 分钟', () => {
  const v = classifyQwenError('本次对话已达上限');
  assert.strictEqual(v.kind, 'quota');
  assert.strictEqual(v.cooldownMinutes, 30);
  assert.strictEqual(v.retryAfterReload, false);
});

test('人机验证 → verify，冷却 60 分钟', () => {
  const v = classifyQwenError('请完成验证');
  assert.strictEqual(v.kind, 'verify');
  assert.strictEqual(v.cooldownMinutes, 60);
});

test('网络超时 → network，短冷却且可重试', () => {
  const v = classifyQwenError('net::ERR_CONNECTION_CLOSED timeout');
  assert.strictEqual(v.kind, 'network');
  assert.strictEqual(v.cooldownMinutes, 1);
  assert.strictEqual(v.retryAfterReload, true);
});

test('空回复 → empty，可刷新重试', () => {
  const v = classifyQwenError('页面未返回文本');
  assert.strictEqual(v.kind, 'empty');
  assert.strictEqual(v.retryAfterReload, true);
});

test('未知错误 → 保守 5 分钟', () => {
  const v = classifyQwenError('something weird');
  assert.strictEqual(v.kind, 'unknown');
  assert.strictEqual(v.cooldownMinutes, 5);
});

// ── 缺口 5：冷却 ──
test('recordFailure 按分诊落盘冷却', () => {
  reset();
  const { state, verdict } = recordFailure('本次对话已达上限');
  assert.strictEqual(verdict.kind, 'quota');
  assert.strictEqual(state.hits, 1);
  const rem = cooldownRemainingMs();
  assert.ok(rem > 29 * 60_000 && rem <= 30 * 60_000, `期望≈30min，实际 ${Math.round(rem / 60000)}min`);
  reset();
});

test('signature 错误不产生冷却', () => {
  reset();
  recordFailure('EX015 签名错误');
  assert.strictEqual(cooldownRemainingMs(), 0);
  reset();
});

test('markSuccess 清除冷却并记会话 id', () => {
  reset();
  recordFailure('本次对话已达上限');
  assert.ok(cooldownRemainingMs() > 0);
  markSuccess('sess-abc');
  assert.strictEqual(cooldownRemainingMs(), 0);
  assert.strictEqual(cachedSessionId(), 'sess-abc');
  reset();
});

// ── 缺口 5 补充：渐进恢复 ──
test('渐进恢复 2x → 1.5x → 1x', () => {
  reset();
  assert.strictEqual(recoveryMultiplier(), 1);
  saveRiskState({ cooldownUntil: Date.now() + 1000, hits: 1, updatedAt: '' });
  markSuccess(); // 1
  assert.strictEqual(recoveryMultiplier(), 2);
  markSuccess(); // 2
  assert.strictEqual(recoveryMultiplier(), 2);
  markSuccess(); // 3
  assert.strictEqual(recoveryMultiplier(), 1.5);
  markSuccess(); markSuccess(); markSuccess(); // 6
  assert.strictEqual(recoveryMultiplier(), 1);
  reset();
});

// ── 缺口 1：节流 ──
test('markRequest 落盘，sinceLastRequestMs 可读取', () => {
  reset();
  assert.strictEqual(sinceLastRequestMs(), Number.POSITIVE_INFINITY);
  markRequest();
  const since = sinceLastRequestMs();
  assert.ok(since >= 0 && since < 2000, `应在 2s 内，实际 ${since}`);
  assert.strictEqual(typeof loadRiskState().lastReqAt, 'number');
  reset();
});

test('nextIntervalMs 在 15s~30s 区间且有抖动', () => {
  reset();
  const samples = Array.from({ length: 20 }, () => nextIntervalMs());
  samples.forEach((v) => assert.ok(v >= 15000 && v <= 30000, `越界: ${v}`));
  // 抖动：至少出现两个不同值
  assert.ok(new Set(samples).size > 1, '应有抖动，不该恒定');
  reset();
});

// ── 缺口 7：并发锁 ──
test('并发锁：第二次 acquire 失败，release 后可再次获取', () => {
  // 确保起始状态干净
  if (isBusy()) releaseLock();
  assert.strictEqual(acquireLock(), true);
  assert.strictEqual(acquireLock(), false, '第二次应失败');
  releaseLock();
  assert.strictEqual(acquireLock(), true);
  releaseLock();
});
