// 错误码分诊 + 节流落盘 + 会话复用 + 渐进恢复 的单测
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import {
  classifyRiskCode,
  recordRiskHit,
  loadRiskState,
  saveRiskState,
  markRequest,
  sinceLastRequestMs,
  markSuccess,
  cachedConversationId,
  recoveryMultiplier,
  cooldownRemainingMs,
  isAccountBlocked,
  riskPath,
} from '../src/cookie.ts';

const reset = () => { try { fs.unlinkSync(riskPath()); } catch {} };

// ── 缺口 1：错误码分诊 ──
test('710022004 → account-blocked，冷却 2 小时', () => {
  const v = classifyRiskCode('710022004:rate limited:decision={"from":"shark_admin"}');
  assert.strictEqual(v.kind, 'account-blocked');
  assert.strictEqual(v.code, '710022004');
  assert.strictEqual(v.cooldownMinutes, 120);
  assert.match(v.advice, /换一个账号/);
});

test('710022002 → rate-limited，冷却 5 分钟（可恢复）', () => {
  const v = classifyRiskCode('710022002:当前服务访问频繁，请稍后重试');
  assert.strictEqual(v.kind, 'rate-limited');
  assert.strictEqual(v.cooldownMinutes, 5);
  assert.match(v.advice, /可恢复/);
});

test('710020202 → bad-param，不冷却（代码问题）', () => {
  const v = classifyRiskCode('710020202:common invalid param');
  assert.strictEqual(v.kind, 'bad-param');
  assert.strictEqual(v.cooldownMinutes, 0);
  assert.match(v.advice, /代码问题/);
});

test('未知错误码 → 保守冷却 10 分钟', () => {
  const v = classifyRiskCode('something weird');
  assert.strictEqual(v.kind, 'unknown');
  assert.strictEqual(v.cooldownMinutes, 10);
});

test('recordRiskHit 按分诊落盘，并设置 accountBlocked', () => {
  reset();
  const st = recordRiskHit('710022004:rate limited');
  assert.strictEqual(st.verdict.kind, 'account-blocked');
  const rem = cooldownRemainingMs();
  assert.ok(rem > 119 * 60 * 1000 && rem <= 120 * 60 * 1000, `期望≈120min，实际 ${Math.round(rem / 60000)}min`);
  assert.strictEqual(isAccountBlocked(), true);
  reset();
});

test('bad-param 不产生冷却', () => {
  reset();
  recordRiskHit('710020202:invalid param');
  assert.strictEqual(cooldownRemainingMs(), 0);
  reset();
});

// ── 缺口 3：节流落盘（跨进程） ──
test('markRequest 落盘后 sinceLastRequestMs 可跨进程读取', () => {
  reset();
  assert.strictEqual(sinceLastRequestMs(), Number.POSITIVE_INFINITY, '未记录时应为 Infinity');
  markRequest();
  const since = sinceLastRequestMs();
  assert.ok(since >= 0 && since < 2000, `应在 2s 内，实际 ${since}ms`);
  // 模拟"另一个进程"：重新从磁盘读
  const st = loadRiskState();
  assert.strictEqual(typeof st.lastReqAt, 'number');
  reset();
});

// ── 缺口 5：会话 id 落盘复用 ──
test('会话 id 落盘后可跨进程读取', () => {
  reset();
  assert.strictEqual(cachedConversationId(), '');
  markSuccess('38453789376696578');
  assert.strictEqual(cachedConversationId(), '38453789376696578');
  // 重新从磁盘读（模拟新进程）
  assert.strictEqual(loadRiskState().conversationId, '38453789376696578');
  reset();
});

// ── 缺口 6：渐进恢复 ──
test('渐进恢复倍数随恢复期用量回落 2x → 1.5x → 1x', () => {
  reset();
  assert.strictEqual(recoveryMultiplier(), 1, '初始应为 1x');

  // 模拟：冷却后第 1 次成功 → recoveryUsed=1
  // 恢复期用量 1-2 → 2x，3-5 → 1.5x，>=6 → 1x
  saveRiskState({ cooldownUntil: Date.now() + 1000, hits: 1, updatedAt: '' });
  markSuccess(); // 1
  assert.strictEqual(recoveryMultiplier(), 2, '恢复期 1 次应 2x');

  markSuccess(); // 2
  assert.strictEqual(recoveryMultiplier(), 2, '恢复期 2 次应 2x');

  markSuccess(); // 3
  assert.strictEqual(recoveryMultiplier(), 1.5, '恢复期 3 次应 1.5x');

  markSuccess(); // 4
  markSuccess(); // 5
  assert.strictEqual(recoveryMultiplier(), 1.5, '恢复期 5 次仍 1.5x');

  markSuccess(); // 6
  assert.strictEqual(recoveryMultiplier(), 1, '恢复期 6 次回落 1x');
  reset();
});

test('成功一次会清除冷却与封控标记', () => {
  reset();
  recordRiskHit('710022004:rate limited');
  assert.ok(cooldownRemainingMs() > 0);
  assert.strictEqual(isAccountBlocked(), true);
  markSuccess('cid1');
  assert.strictEqual(cooldownRemainingMs(), 0);
  assert.strictEqual(isAccountBlocked(), false);
  assert.strictEqual(cachedConversationId(), 'cid1');
  reset();
});
