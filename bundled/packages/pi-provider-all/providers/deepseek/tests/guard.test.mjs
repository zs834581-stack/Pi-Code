// Bug1 回归：guard 在配额不足时不能泄漏并发锁
// 生产变更：guardRequest() 中 consumeQuota() 失败直接 return 而未释放锁
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  consumeQuota,
  isBusy,
  releaseLock,
  quotaStatus,
  riskStatePath,
  MAX_REQUESTS_PER_HOUR,
} from '../src/risk.ts';

const stateBase = path.join(process.env.LOCALAPPDATA || '', 'pi-provider-deepseek');
const quotaPath = path.join(stateBase, 'quota.json');
const resetAll2 = () => {
  for (const f of [quotaPath, riskStatePath()]) { try { fs.unlinkSync(f); } catch {} }
  if (isBusy()) releaseLock();
};
const reset = () => {
  for (const f of [quotaPath, riskStatePath()]) {
    try { fs.unlinkSync(f); } catch {}
  }
  if (isBusy()) releaseLock();
};

test('配额耗尽后 guard 拒绝请求且不泄漏并发锁', async () => {
  reset();
  // 填满小时配额（短窗口用不满也会因小时上限被拒）
  fs.mkdirSync(stateBase, { recursive: true });
  fs.writeFileSync(
    quotaPath,
    JSON.stringify({ hourStart: Date.now(), count: MAX_REQUESTS_PER_HOUR, recent: [] })
  );

  const { guardRequest } = await import('../src/guard.ts');
  const result = await guardRequest();

  assert.strictEqual(result.ok, false, '配额耗尽应拒绝');
  assert.match(result.message ?? '', /额度已用完/, '应给出小时配额提示');
  assert.strictEqual(isBusy(), false, '拒绝后并发锁必须已释放，否则后续请求全被永久拒绝');
  reset();
});

test('Bug3: 节流等待期间 abort 立即中断，不消耗配额', async () => {
  resetAll2();
  // 制造一个"刚发过请求"的状态 → 会触发较长节流等待
  fs.mkdirSync(stateBase, { recursive: true });
  fs.writeFileSync(
    quotaPath,
    JSON.stringify({ hourStart: Date.now(), count: 1, recent: [Date.now()] })
  );
  const { guardRequest } = await import('../src/guard.ts');
  const ac = new AbortController();
  ac.abort(); // 立即取消
  const t0 = Date.now();
  const result = await guardRequest(ac.signal);
  const elapsed = Date.now() - t0;
  assert.strictEqual(result.ok, false, 'abort 后应拒绝');
  assert.ok(elapsed < 2000, `应立即中断，实际 ${elapsed}ms`);
  assert.strictEqual(quotaStatus().used, 1, 'abort 不应消耗配额');
  assert.strictEqual(isBusy(), false, 'abort 后锁应释放');
  resetAll2();
});
