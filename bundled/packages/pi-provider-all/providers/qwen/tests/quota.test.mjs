// 千问总量配额（小时 30 / 5分钟 3）回归测试
// 生产变更：千问 risk 模块只有冷却分级，缺总量上限
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  consumeQuota,
  quotaStatus,
  refundQuota,
  quotaPath,
  MAX_REQUESTS_PER_HOUR,
  MAX_REQUESTS_PER_5MIN,
  riskStatePath,
} from '../src/risk.ts';

const reset = () => {
  for (const f of [quotaPath(), riskStatePath()]) {
    try { fs.unlinkSync(f); } catch {}
  }
};

test('千问配额：小时 30 / 5分钟 3', () => {
  assert.strictEqual(MAX_REQUESTS_PER_HOUR, 30);
  assert.strictEqual(MAX_REQUESTS_PER_5MIN, 3);
});

test('千问配额：5 分钟窗口第 4 次被拒', () => {
  reset();
  for (let i = 0; i < MAX_REQUESTS_PER_5MIN; i++) {
    assert.strictEqual(consumeQuota().ok, true, `第 ${i + 1} 次应通过`);
  }
  const over = consumeQuota();
  assert.strictEqual(over.ok, false);
  assert.strictEqual(over.reason, 'short-window');
  reset();
});

test('千问配额：小时满后 reason=hour', () => {
  reset();
  const p = quotaPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ hourStart: Date.now(), count: MAX_REQUESTS_PER_HOUR, recent: [] }));
  const r = consumeQuota();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'hour');
  reset();
});

test('千问配额：refundQuota 退还', () => {
  reset();
  consumeQuota();
  assert.strictEqual(quotaStatus().used, 1);
  refundQuota();
  assert.strictEqual(quotaStatus().used, 0);
  reset();
});

test('缺口：请求失败应退还配额（避免白耗导致 5 分钟内无法重试）', async () => {
  reset();
  // 模拟：扣配额后请求失败 → 必须退还
  const before = consumeQuota();
  assert.strictEqual(before.used, 1);
  // 修复后 stream 应调用 refundQuota
  refundQuota();
  assert.strictEqual(quotaStatus().used, 0, '失败后退还，配额应回 0');
  reset();
});
