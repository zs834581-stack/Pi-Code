// PoW 算法单测：用真实抓包数据验证（离线，不触网）
import { test } from 'node:test';
import assert from 'node:assert';
import { solvePow, buildPowHeader, sha256Hex } from '../src/pow.ts';

// 真实抓包数据（见 docs/recon.md）
const PAIRS = [
  {
    challenge: {
      algorithm: 'DeepSeekHashV1',
      challenge: 'ad81f10f77696d8fb51a01c936594cee72d46421fb7159ba4e844006b98c8a18',
      salt: 'e791388c1735700245f5',
      signature: '3253d05d7dc7947c5a27690da16ccac0f9bec281c6757b38ad4dd85f03d06c54',
      difficulty: 144000,
      expire_at: 1794809502847,
      target_path: '/api/v0/chat/completion',
    },
    expected: 95974,
  },
  {
    challenge: {
      algorithm: 'DeepSeekHashV1',
      challenge: '7e260266178488275efcceec39824865a40449da09e54a3efe137f9c1070fab7',
      salt: '8a41e6e017c63445ffaa',
      signature: 'f75f9b05cf43d0c00787eab9a2bc1d2e147dc46a538eb90a4d5457a155681acf',
      difficulty: 144000,
      expire_at: 1794809503949,
      target_path: '/api/v0/file/upload_file',
    },
    expected: 65854,
  },
];

test('PoW 求解匹配真实抓包数据 #0', async () => {
  const a = await solvePow(PAIRS[0].challenge, false);
  assert.strictEqual(a, PAIRS[0].expected);
});

test('PoW 求解匹配真实抓包数据 #1', async () => {
  const a = await solvePow(PAIRS[1].challenge, false);
  assert.strictEqual(a, PAIRS[1].expected);
});

test('buildPowHeader 生成合法 base64 JSON', () => {
  const h = buildPowHeader(PAIRS[0].challenge, PAIRS[0].expected);
  const dec = JSON.parse(Buffer.from(h, 'base64').toString('utf8'));
  assert.strictEqual(dec.algorithm, 'DeepSeekHashV1');
  assert.strictEqual(dec.challenge, PAIRS[0].challenge.challenge);
  assert.strictEqual(dec.salt, PAIRS[0].challenge.salt);
  assert.strictEqual(dec.answer, PAIRS[0].expected);
  assert.strictEqual(dec.signature, PAIRS[0].challenge.signature);
  assert.strictEqual(dec.target_path, PAIRS[0].challenge.target_path);
});

test('PoW 求解在 1 秒内完成（性能可接受）', async () => {
  const t0 = Date.now();
  await solvePow(PAIRS[0].challenge, false);
  const ms = Date.now() - t0;
  assert.ok(ms < 1000, `耗时 ${ms}ms 应小于 1000ms`);
});

test('sha256Hex 正确', () => {
  assert.strictEqual(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
});

test('Bug: 过期的 PoW 挑战直接拒绝（expire_at 已过去）', async () => {
  const expired = {
    ...PAIRS[0].challenge,
    expire_at: Date.now() - 60_000, // 1分钟前就过期
  };
  await assert.rejects(
    () => solvePow(expired),
    /过期|expired/i,
    '过期挑战应抛错而不是浪费算力'
  );
});
