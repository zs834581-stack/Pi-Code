// SSE 解析 + 错误分诊单测（离线）
import { test } from 'node:test';
import assert from 'node:assert';
import { parseSseChunk } from '../src/client.ts';
import { classifyError, nextIntervalMs, cooldownRemainingMs, loadRiskState,
  consumeQuota, quotaStatus, needsManualVerify, isBusy, acquireLock, releaseLock,
  recordFailure, clearVerification, MAX_REQUESTS_PER_HOUR, MAX_REQUESTS_PER_5MIN } from '../src/risk.ts';
import fs from 'node:fs';
import path from 'node:path';

// --- SSE 解析（三种真实格式）---
test('SSE: 首块完整 response 结构', () => {
  const raw = 'data: {"v":{"response":{"message_id":2,"status":"WIP","fragments":[{"content":"TCP"}]}}}';
  const r = parseSseChunk(raw);
  assert.strictEqual(r.text, 'TCP');
  assert.strictEqual(r.messageId, 2);
});

test('SSE: APPEND 增量（p 指向 content）', () => {
  const raw = 'data: {"p":"response/fragments/-1/content","o":"APPEND","v":"协议"}';
  assert.strictEqual(parseSseChunk(raw).text, '协议');
});

test('SSE: APPEND 非 content 路径不计入正文', () => {
  const raw = 'data: {"p":"response/status","o":"SET","v":"FINISHED"}';
  const r = parseSseChunk(raw);
  assert.strictEqual(r.text, '');
  assert.strictEqual(r.done, true);
});

test('SSE: BATCH 元数据不计入正文', () => {
  const raw = 'data: {"p":"response","o":"BATCH","v":[{"p":"quasi_status","v":"FINISHED"}]}';
  const r = parseSseChunk(raw);
  assert.strictEqual(r.text, '');
  assert.strictEqual(r.done, true);
});

test('SSE: 纯增量 {v:"..."}', () => {
  assert.strictEqual(parseSseChunk('data: {"v":"是一种"}').text, '是一种');
});

test('SSE: 忽略非 JSON 与 [DONE]', () => {
  assert.strictEqual(parseSseChunk('data:[DONE]\ndata:no-json\n\n').text, '');
});

test('Bug6: THINK 片段不混进正文，只保留 RESPONSE', () => {
  const raw = 'data: {"v":{"response":{"fragments":[' +
    '{"type":"THINK","content":"让我先想想"},' +
    '{"type":"RESPONSE","content":"最终答案"}' +
    ']}}}';
  assert.strictEqual(parseSseChunk(raw).text, '最终答案', '思考过程不应出现在正文');
});

test('Bug6: 无 type 字段的旧格式 fragment 仍作为正文（兼容 V3）', () => {
  const raw = 'data: {"v":{"response":{"fragments":[{"content":"TCP","id":2}]}}}';
  assert.strictEqual(parseSseChunk(raw).text, 'TCP');
});

test('SSE: 多行拼接', () => {
  const raw = ['data: {"v":"A"}', 'data: {"v":"B"}'].join('\n');
  assert.strictEqual(parseSseChunk(raw).text, 'AB');
});

// --- 错误分诊 ---
test('40002 Missing Token → token', () => {
  const v = classifyError('{"code":40002,"msg":"Missing Token"}');
  assert.strictEqual(v.kind, 'token');
  assert.strictEqual(v.cooldownMinutes, 0);
});

test('40303 CHALLENGE_REQUIRED → 30 分钟冷却', () => {
  const v = classifyError('{"code":40303,"msg":"CHALLENGE_REQUIRED","data":{"provider":"shumei","extras":{"expected_mode":"spatial_select"}}}');
  assert.strictEqual(v.kind, 'rate');
  assert.strictEqual(v.cooldownMinutes, 30);
  assert.match(v.advice, /数美|验证/);
});

test('网络超时 → network, 1 分钟', () => {
  const v = classifyError('fetch failed ETIMEDOUT');
  assert.strictEqual(v.kind, 'network');
  assert.strictEqual(v.cooldownMinutes, 1);
});

test('PoW 失败 → pow, 不冷却', () => {
  const v = classifyError('PoW 无解（challenge=... difficulty=144000）');
  assert.strictEqual(v.kind, 'pow');
  assert.strictEqual(v.cooldownMinutes, 0);
});

// --- 节流 ---
test('节流间隔 ≥ 10s 且有抖动', () => {
  const samples = Array.from({ length: 20 }, () => nextIntervalMs());
  samples.forEach((v) => assert.ok(v >= 10000, `越界: ${v}`));
  assert.ok(new Set(samples).size > 1, '应有抖动');
});

// --- 新增防护测试 ---



const stateBase = path.join(process.env.LOCALAPPDATA || '', 'pi-provider-deepseek');
const resetAll = () => {
  for (const f of ['risk-state.json', 'quota.json']) {
    try { fs.unlinkSync(path.join(stateBase, f)); } catch {}
  }
};

test('缺口3: 小时配额为 60', () => {
  assert.strictEqual(MAX_REQUESTS_PER_HOUR, 60);
  assert.strictEqual(MAX_REQUESTS_PER_5MIN, 5);
  resetAll();
  const r = consumeQuota();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.max, 60);
  assert.strictEqual(r.shortMax, 5);
  resetAll();
});

test('缺口3: 5 分钟短窗口第 6 次被拒', () => {
  resetAll();
  for (let i = 0; i < MAX_REQUESTS_PER_5MIN; i++) {
    const r = consumeQuota();
    assert.strictEqual(r.ok, true, );
  }
  const over = consumeQuota();
  assert.strictEqual(over.ok, false);
  assert.strictEqual(over.reason, 'short-window');
  assert.ok(over.resetInMs > 0 && over.resetInMs <= 5 * 60 * 1000);
  resetAll();
});

test('缺口3: 小时配额满后 reason 为 hour', () => {
  resetAll();
  // 直接写入一个满额的 quota（绕过短窗口）
  const p = path.join(stateBase, 'quota.json');
  fs.mkdirSync(stateBase, { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ hourStart: Date.now(), count: MAX_REQUESTS_PER_HOUR, recent: [] }));
  const r = consumeQuota();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'hour');
  resetAll();
});

test('缺口4: 40303 后 needsManualVerify 为真', () => {
  resetAll();
  assert.strictEqual(needsManualVerify(), false);
  recordFailure('{"code":40303,"msg":"CHALLENGE_REQUIRED","data":{"provider":"shumei"}}');
  assert.strictEqual(needsManualVerify(), true);
  resetAll();
  assert.strictEqual(needsManualVerify(), false);
});

test('缺口4: 非 40303 失败不算验证态', () => {
  resetAll();
  recordFailure('fetch failed ETIMEDOUT');
  assert.strictEqual(needsManualVerify(), false);
  resetAll();
});

test('缺口6: 并发锁互斥', () => {
  if (isBusy()) releaseLock();
  assert.strictEqual(acquireLock(), true);
  assert.strictEqual(acquireLock(), false);
  releaseLock();
  assert.strictEqual(isBusy(), false);
});

// --- 第三轮审计：guard 顺序 ---
import { guardRequest } from '../src/guard.ts';

test('缺口13/14: guard 顺序正确——并发被拒不消耗配额', async () => {
  resetAll();
  if (isBusy()) releaseLock();

  // 占用锁
  assert.strictEqual(acquireLock(), true);
  const before = quotaStatus().used;
  const g = await guardRequest();
  assert.strictEqual(g.ok, false, '并发锁占用时应拒绝');
  assert.match(g.message ?? '', /正在处理上一个请求/);
  assert.strictEqual(quotaStatus().used, before, '被并发锁拒绝不应消耗配额');
  releaseLock();
  resetAll();
});

test('验证态优先于配额：40303 后 guard 不消耗配额', async () => {
  resetAll();
  recordFailure('{"code":40303,"msg":"CHALLENGE_REQUIRED","data":{"provider":"shumei"}}');
  const before = quotaStatus().used;
  const g = await guardRequest();
  assert.strictEqual(g.ok, false);
  assert.match(g.message ?? '', /人机验证/);
  assert.strictEqual(quotaStatus().used, before, '验证态拒绝不应消耗配额');
  resetAll();
});

test('缺口18: 人工过验证后 clearVerification 解除拦截', () => {
  resetAll();
  recordFailure('{"code":40303,"msg":"CHALLENGE_REQUIRED","data":{"provider":"shumei"}}');
  assert.strictEqual(needsManualVerify(), true);
  clearVerification();
  assert.strictEqual(needsManualVerify(), false, '解除后应为正常态');
  assert.strictEqual(cooldownRemainingMs(), 0, '解除后应无冷却');
  assert.strictEqual(loadRiskState().lastDetail, undefined, '详情应清空');
  resetAll();
});

test('缺口24: 40003 INVALID_TOKEN 归为 token 失效（实测错误码）', () => {
  const v = classifyError('/api/v0/chat_session/create: 40003 INVALID_TOKEN');
  assert.strictEqual(v.kind, 'token');
  assert.strictEqual(v.cooldownMinutes, 0);
  assert.match(v.advice, /extract/);
});

test('Bug5: 纯增量 {v} 事件可拼接（尾行无换行也能解析）', () => {
  // parseSseChunk 逐 data: 行解析，不依赖末尾换行
  const r = parseSseChunk('data: {"v":"最后一段没有换行"}');
  assert.strictEqual(r.text, '最后一段没有换行');
});

test('Bug: 错误分类用 code 而非正文正则，避免 "401" 字样误伤', () => {
  // 场景：PoW 挑战响应里恰好含 "401" 时间戳/字节，但不是鉴权错误
  const raw = 'PoW 无解（challenge 含 401 字节, difficulty=144000）';
  const byText = classifyError(raw);
  assert.strictEqual(byText.kind, 'pow', '正文含 401 不应判为 token 失效');
});

test('Bug: 嵌套 biz_code=5 (muted) 必须被识别为账号禁言', async () => {
  const { checkBizError } = await import('../src/client.ts');
  const muted = { code: 0, msg: '', data: { biz_code: 5, biz_msg: 'user is muted', mute: { mute_until: 1795589057 } } };
  const err = checkBizError(muted);
  assert.ok(err instanceof Error, '应返回错误');
  assert.match(err.message, /muted|禁言/);
  assert.strictEqual(err.code, 5);
});

test('Bug: 正常响应 code0/biz_code0 不报错', async () => {
  const { checkBizError } = await import('../src/client.ts');
  assert.strictEqual(checkBizError({ code: 0, data: { biz_code: 0 } }), null);
});

test('Bug: muted 错误分诊为长期冷却（账号被禁言）', async () => {
  const { classifyError } = await import('../src/risk.ts');
  const v = classifyError('user is muted (biz_code 5)');
  assert.strictEqual(v.cooldownMinutes, 120, '禁言应长冷却');
  assert.match(v.advice, /禁言|muted/);
});

test('Bug1a: APPEND 增量属于 THINK 片段时不进正文', () => {
  // 首块声明当前 fragment 是 THINK，后续 APPEND 都指向 path -1（同一 fragment）
  const st = {};
  const head = 'data: {"v":{"response":{"fragments":[{"type":"THINK","content":"思考1"}]}}}';
  const append = 'data: {"p":"response/fragments/-1/content","o":"APPEND","v":"思考2"}';
  assert.strictEqual(parseSseChunk(head, st).text, '', 'THINK 首块不进正文');
  assert.strictEqual(parseSseChunk(append, st).text, '', 'THINK 后续增量也不应进正文');
});

test('Bug1b: RESPONSE 片段的 APPEND 增量正常拼接', () => {
  const st = {};
  const head = 'data: {"v":{"response":{"fragments":[{"type":"RESPONSE","content":"答案1"}]}}}';
  const append = 'data: {"p":"response/fragments/-1/content","o":"APPEND","v":"答案2"}';
  assert.strictEqual(parseSseChunk(head, st).text, '答案1');
  assert.strictEqual(parseSseChunk(append, st).text, '答案2', 'RESPONSE 的增量必须保留');
});

test('Bug3: throwIfBizErrorLines 能识别无换行尾行里的业务错误对象', async () => {
  const { throwIfBizErrorLines } = await import('../src/client.ts');
  // 尾行没有前面的 data: 前缀（流末尾最后一段），也应被识别
  assert.throws(
    () => throwIfBizErrorLines('{"code":40303,"msg":"CHALLENGE_REQUIRED","data":{"provider":"shumei"}}'),
    (e) => e.name === 'DeepSeekApiError' && e.code === 40303
  );
});

test('Bug3: 正常尾行不抛错', async () => {
  const { throwIfBizErrorLines } = await import('../src/client.ts');
  assert.doesNotThrow(() => throwIfBizErrorLines('{"code":0,"msg":"","data":{"biz_code":0}}'));
});

test('Bug6: classifyError 优先用 code，正文含 401 字样不误判', async () => {
  const { classifyError } = await import('../src/risk.ts');
  // 传结构化 code，正文里有 "401" 也不应判为 token
  const v = classifyError('any text with 401 and challenge inside', 40303);
  assert.strictEqual(v.cooldownMinutes, 30, '应以 code=40303 判为验证态');
});

test('Bug6: 未传 code 时回退正则', async () => {
  const { classifyError } = await import('../src/risk.ts');
  assert.strictEqual(classifyError('40003 INVALID_TOKEN').kind, 'token');
});

test('建议采纳: PoW 求解到提交之间加入人类化抖动（100-500ms 区间）', async () => {
  const { powJitterMs } = await import('../src/client.ts');
  const samples = Array.from({ length: 30 }, () => powJitterMs());
  samples.forEach((v) => assert.ok(v >= 100 && v <= 500, `抖动越界: ${v}`));
  assert.ok(new Set(samples).size > 1, '应有随机性');
});
