// 策略 A 的冷却状态机单测（纯本地文件逻辑，不触网）
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import {
  loadRiskState,
  saveRiskState,
  cooldownRemainingMs,
  recordRiskHit,
  clearRiskState,
  riskPath,
} from '../src/cookie.ts';

function reset() {
  try { fs.unlinkSync(riskPath()); } catch {}
}

test('初始状态：无冷却', () => {
  reset();
  assert.strictEqual(loadRiskState().hits, 0);
  assert.strictEqual(cooldownRemainingMs(), 0);
});

test('未知错误码第 1 次命中 → 保守冷却 10 分钟', () => {
  reset();
  const st = recordRiskHit('unknown-ish error');
  assert.strictEqual(st.hits, 1);
  const rem = cooldownRemainingMs();
  assert.ok(rem > 9 * 60 * 1000 && rem <= 10 * 60 * 1000, `期望≈10min，实际 ${Math.round(rem / 60000)}min`);
});

test('冷却逐次加长：10 → 30 → 60 → 120（封顶）', () => {
  reset();
  const expect = [10, 30, 60, 120, 120];
  for (let i = 0; i < expect.length; i++) {
    const st = recordRiskHit('hit' + (i + 1));
    const mins = Math.round((st.cooldownUntil - Date.now()) / 60000);
    assert.strictEqual(st.hits, i + 1);
    assert.strictEqual(mins, expect[i], `第 ${i + 1} 次应冷却 ${expect[i]} 分钟，实际 ${mins}`);
  }
});

test('成功后清除：归零', () => {
  reset();
  recordRiskHit('a');
  recordRiskHit('b');
  assert.strictEqual(loadRiskState().hits, 2);
  clearRiskState();
  assert.strictEqual(loadRiskState().hits, 0);
  assert.strictEqual(cooldownRemainingMs(), 0);
});

test('冷却未到期时 remaining > 0，可强制重置', () => {
  reset();
  saveRiskState({ cooldownUntil: Date.now() + 5 * 60 * 1000, hits: 1, updatedAt: new Date().toISOString() });
  assert.ok(cooldownRemainingMs() > 4 * 60 * 1000);
  reset();
  assert.strictEqual(cooldownRemainingMs(), 0);
});

test('损坏的状态文件不抛异常', () => {
  reset();
  fs.mkdirSync(riskPath().replace(/risk-state\.json$/, ''), { recursive: true });
  fs.writeFileSync(riskPath(), '{ 坏掉的 JSON', 'utf8');
  const st = loadRiskState();
  assert.strictEqual(st.hits, 0);
  assert.strictEqual(st.cooldownUntil, 0);
  reset();
});
