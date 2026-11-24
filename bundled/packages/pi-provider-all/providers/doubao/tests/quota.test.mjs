// 豆包总量配额（分钟级窗口 + 小时级）回归测试
// 生产变更：占用豆包 risk 模块缺少 consumeQuota —— 此前只有最小间隔，无总量上限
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
  riskPath,
} from '../src/cookie.ts';

const reset = () => {
  for (const f of [quotaPath(), riskPath()]) {
    try { fs.unlinkSync(f); } catch {}
  }
};

test('豆包配额：小时 40 / 5分钟 4', () => {
  assert.strictEqual(MAX_REQUESTS_PER_HOUR, 40);
  assert.strictEqual(MAX_REQUESTS_PER_5MIN, 4);
});

test('豆包配额：5 分钟窗口第 5 次被拒，reason=short-window', () => {
  reset();
  for (let i = 0; i < MAX_REQUESTS_PER_5MIN; i++) {
    const r = consumeQuota();
    assert.strictEqual(r.ok, true, `第 ${i + 1} 次应通过`);
  }
  const over = consumeQuota();
  assert.strictEqual(over.ok, false);
  assert.strictEqual(over.reason, 'short-window');
  assert.ok(over.resetInMs > 0 && over.resetInMs <= 5 * 60 * 1000);
  reset();
});

test('豆包配额：小时上限满后 reason=hour', () => {
  reset();
  const p = quotaPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ hourStart: Date.now(), count: MAX_REQUESTS_PER_HOUR, recent: [] }));
  const r = consumeQuota();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'hour');
  reset();
});

test('豆包配额：refundQuota 退还一次', () => {
  reset();
  consumeQuota();
  assert.strictEqual(quotaStatus().used, 1);
  refundQuota();
  assert.strictEqual(quotaStatus().used, 0);
  reset();
});

test('豆包配额：状态持久化到磁盘，可与风控状态共存', () => {
  reset();
  consumeQuota();
  assert.ok(fs.existsSync(quotaPath()), '应写入 quota.json');
  assert.strictEqual(quotaStatus().used, 1);
  reset();
});

test('缺口：请求失败应退还配额', () => {
  reset();
  consumeQuota();
  assert.strictEqual(quotaStatus().used, 1);
  refundQuota();
  assert.strictEqual(quotaStatus().used, 0);
  reset();
});
