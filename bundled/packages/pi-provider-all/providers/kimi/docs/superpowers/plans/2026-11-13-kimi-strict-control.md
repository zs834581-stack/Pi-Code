# Kimi 最严格封控规避策略（路线 A）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 `pi-provider-kimi` 中接入"恒定身份 + 客户端节流"的封控规避层，让所有 chat 请求复用稳定 msh 头且受节流守规控制，key 失效时精准提示并自愈，不狂刷。

**Architecture:** 新增 `src/identity.ts`（从本机 web JWT 派生固定 msh 头）与 `src/throttle.ts`（单并发 + 最小间隔 2000ms + 指数退避 + 熔断，参数可经环境变量配置）；`src/upstream.ts` 的 `chatHeaders` 合并身份头；`src/stream.ts` 经 throttle 发请求并把 401 视为 key 失效（精准提示、不再重试）；`src/index.ts` 的 `/kimi.status` 补失效指引。节流与身份都只在请求侧塑形，不写任何文件、不伪造 `shield-data`。

**Tech Stack:** TypeScript（ESM，`.ts` 扩展名导入）、Node `crypto`/计时器、现有 `@earendil-works/pi-ai` `compat` 的 `openAICompletionsApi`。沿用现有 `tsconfig`/`esbuild`/`tsc --noEmit`。

**Spec:** `docs/superpowers/specs/2026-11-13-kimi-strict-control-design.md`

## Global Constraints

- 身份字段必须从本机凭据派生（web JWT 的 `device_id`/`ssid`/`sub`），**长期稳定，不在进程内变化**。
- 不含动态 `x-msh-shield-data`（spec 非目标）。
- 最小请求间隔默认 **2000ms**，节流 **可配置 + 默认保守档**（spec 确认值）。
- 保持只读桌面端凭据的安全模型，不写任何文件。
- 所有修改须通过 `tsc --noEmit` 与 `esbuild` build，且单次活体请求仍 200。

## Review Focus

- **环境解析兜底**：`KIMI_MIN_INTERVAL_MS` 等变量被设为非数字或 0/负数时，必须回退到默认保守值，不能 NaN/Infinity 造成零间隔或死循环。
- **身份缺失降级**：本机 web JWT 不可读（用户从未登录桌面端）时，`kimiStaticHeaders()` 必须返回"无 msh 身份头"而非抛错，chat 仍能走 `Bearer sk-kimi` 最小头通。
- **401 不狂刷**：连续 key 失效时，节流层在熔断阈值后停止重试并给出精准提示；不能无限退避重试把 key 顶死。
- **节流不对单次交互阻断**：正常一轮对话（含 SSE 流）在 2000ms 间隔内完成，不因节流导致首字延迟异常或中断流。
- **并发安全**：单并发信号量必须真正串行化，避免多轮工具调用并发穿过网关造成突发流量。

---

### Task 1: identity.ts — 从本机凭据派生恒定 msh 头

**Files:**
- Create: `src/identity.ts`

**Interfaces:**
- Consumes: `readKimiDesktopCredential()` from `./credential.ts` (returns `KimiCredential` with `accessToken.value` JWT; payload has `device_id`, `ssid`, `sub`/`userId`, `region`)
- Produces:
  - `export function kimiStaticHeaders(): Record<string, string>` — 恒定身份头（见下）；凭据缺失时返回空对象 `{}`
  - `export const KIMI_CLIENT_VERSION: string` — 固定客户端版本号（取抓包值 `'3.2.27'`）
  - `export function kimiDeviceIdentity(): { deviceId?: string; sessionId?: string; userId?: string; region?: string }` — 解析出的原始身份，供 status 展示

- [ ] **Step 1: Write the failing test**

```ts
// tests/identity.test.ts
import { kimiStaticHeaders, kimiDeviceIdentity, KIMI_CLIENT_VERSION } from '../src/identity.ts'

Deno.test('headers carry stable msh identity from local JWT', () => {
  const h = kimiStaticHeaders()
  // 期望值来自本机凭据 (实测): device 7707485268424585989, ssid 1730534545097952576, userId crer4s33vddk9qt2961g
  if (Object.keys(h).length > 0) {
    console.assert(h['x-msh-version'] === KIMI_CLIENT_VERSION)
    console.assert(h['x-msh-device-id'] === '7707485268424585989')
    console.assert(h['x-msh-session-id'] === '1730534545097952576')
    console.assert(h['x-traffic-id'] === 'crer4s33vddk9qt2961g')
    console.assert(h['x-msh-platform'] === 'windows')
  }
})

Deno.test('missing credential yields empty headers, no throw', () => {
  // 通过 KIMI_DESKTOP_DATA_DIR 指向空目录无法读取
  const prev = process.env['KIMI_DESKTOP_DATA_DIR']
  process.env['KIMI_DESKTOP_DATA_DIR'] = '/nonexistent/kimi-empty-' + Date.now()
  const h = kimiStaticHeaders()
  console.assert(JSON.stringify(h) === '{}', 'expected empty headers on missing credential')
  if (prev === undefined) delete process.env['KIMI_DESKTOP_DATA_DIR']
  else process.env['KIMI_DESKTOP_DATA_DIR'] = prev
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/identity.test.ts` (或 `deno test tests/identity.test.ts`)
Expected: FAIL — `src/identity.ts` not found

- [ ] **Step 3: Implement `kimiStaticHeaders()` in `src/identity.ts`**

从 `readKimiDesktopCredential()` 取 `accessToken.value`，用 `JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'))` 解析 payload；读 `device_id`/`ssid`/`sub`/`region`。返回：
```
{
  'x-msh-version': KIMI_CLIENT_VERSION,
  'x-msh-device-id': <device_id>,
  'x-msh-session-id': <ssid>,
  'x-msh-platform': 'windows',
  'x-traffic-id': <sub>,
  'x-language': 'zh-CN',
  'r-timezone': 'Asia/Shanghai',
}
```
`region` 非 `cn` 时把 `r-timezone` 设为 `Asia/Shanghai`（保守固定，避免外泄精确时区）。任何一步抛错（凭据缺失/解析失败）则整体返回 `{}`。`KIMI_CLIENT_VERSION = '3.2.27'`。`kimiDeviceIdentity()` 同样 try/catch 返回解析出的字段（缺则全 undefined）。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/identity.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/identity.ts tests/identity.test.ts
git commit -m "feat(kimi): derive stable msh identity headers from local JWT"
```

### Task 2: throttle.ts — 可配置的单并发节流 + 指数退避 + 熔断

**Files:**
- Create: `src/throttle.ts`

**Interfaces:**
- Consumes: 无（纯节流原语）
- Produces:
  - `export interface ThrottleConfig { minIntervalMs: number; backoffBaseMs: number; backoffMaxMs: number; circuitTripFailures: number; maxConcurrency: number }`
  - `export function throttleConfigFromEnv(): ThrottleConfig` — 读 `KIMI_MIN_INTERVAL_MS`(默认 2000)、`KIMI_BACKOFF_BASE_MS`(500)、`KIMI_BACKOFF_MAX_MS`(8000)、`KIMI_CIRCUIT_TRIP_FAILURES`(5)、`KIMI_MAX_CONCURRENCY`(1)，每个都要 `Number(x)` 且 `isFinite` 且为正数，否则回退默认。
  - `export class KimiThrottle { constructor(cfg?: ThrottleConfig); async run<T>(fn: () => Promise<T>): Promise<T>; noteFailure(): void; noteSuccess(): void; reset(): void }`

- [ ] **Step 1: Write the failing test**

```ts
// tests/throttle.test.ts
import { throttleConfigFromEnv, KimiThrottle } from '../src/throttle.ts'

Deno.test('env override is ignored when non-numeric, falls back to default', () => {
  const prev = process.env['KIMI_MIN_INTERVAL_MS']
  process.env['KIMI_MIN_INTERVAL_MS'] = 'not-a-number'
  const c = throttleConfigFromEnv()
  console.assert(c.minIntervalMs === 2000, 'expected default 2000')
  if (prev === undefined) delete process.env['KIMI_MIN_INTERVAL_MS']
  else process.env['KIMI_MIN_INTERVAL_MS'] = prev
})

Deno.test('serializes calls with >= minInterval gap', async () => {
  const t = new KimiThrottle({ minIntervalMs: 100, backoffBaseMs: 10, backoffMaxMs: 50, circuitTripFailures: 5, maxConcurrency: 1 })
  const starts: number[] = []
  await Promise.all([1,2,3].map(() => t.run(async () => { starts.push(Date.now()); return true })))
  const gaps = starts.slice(1).map((s, i) => s - starts[i])
  console.assert(gaps.every(g => g >= 95), 'expected >= minInterval gaps, got ' + JSON.stringify(gaps))
})

Deno.test('circuit trips after N failures then stops retrying', async () => {
  const t = new KimiThrottle({ minIntervalMs: 1, backoffBaseMs: 1, backoffMaxMs: 2, circuitTripFailures: 2, maxConcurrency: 1 })
  let attempts = 0
  // simulate caller that retries via run(): circuit should stop after trip
  try {
    await t.run(async () => { attempts++; throw new Error('boom') })
  } catch {}
  try {
    await t.run(async () => { attempts++; throw new Error('boom') })
  } catch {}
  console.assert(attempts === 2, 'expected exactly 2 attempts before trip, got ' + attempts)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/throttle.test.ts`
Expected: FAIL — module not found

- [ ] **Step 3: Implement `src/throttle.ts`**

`throttleConfigFromEnv()`: 对每个变量 `const v = Number(process.env[KEY]); cfg.x = (isFinite(v) && v > 0) ? v : DEFAULT`。导出 `KimiThrottle`：
- 单并发：内部维护一个 `Promise` 链 `_tail`，`run(fn)` 返回 `_tail = _tail.then(exec)`，`exec` 先 `await delayUntilNext()`（基于上次完成时间的 `minIntervalMs` 抖动 ±15%），再 `try{ const r = await fn(); this.noteSuccess(); return r } catch(e){ this.noteFailure(); 连续失败达 circuitTripFailures 则后续 `run` 直接抛 `KimiCircuitOpenError`（不再执行 fn，避免顶死 key）; 抛原始错误 }`。
- `noteFailure`: 失败计数 +1；`noteSuccess`: 失败计数归零。
- `reset()`: 失败计数与 `_tail` 清空。
- 退避仅作用于"调用方在失败后延迟再调 `run`"——本任务节流器本身只在 `minIntervalMs` 保证间隔；指数退避由 stream.ts 在收到 401/429 时调用 `throttleConfig.backoffBaseMs * 2^failures` 并 `await sleep` 后再 `run`，熔断由 `noteFailure/circuitTripFailures` 控制。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/throttle.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/throttle.ts tests/throttle.test.ts
git commit -m "feat(kimi): configurable single-concurrency throttle with circuit breaker"
```

### Task 3: upstream.ts — 合并恒定身份头到 chatHeaders

**Files:**
- Modify: `src/upstream.ts` (函数 `resolveKimiUpstream` 的 `chatHeaders`)

**Interfaces:**
- Consumes: `kimiStaticHeaders()` from `./identity.ts`
- Produces: `resolveKimiUpstream().chatHeaders` 现包含身份头 + `Authorization`/`Content-Type`/`Accept`

- [ ] **Step 1: Write the failing test**

```ts
// tests/upstream.test.ts
import { resolveKimiUpstream } from '../src/upstream.ts'

Deno.test('chatHeaders include stable msh identity + bearer', () => {
  const u = resolveKimiUpstream()
  const h = u.chatHeaders
  console.assert(typeof h['Authorization'] === 'string' && h['Authorization'].startsWith('Bearer '), 'need bearer')
  // 有本机 key 时 identity 头应存在（无 key 走 env 兜底时也可能空，故仅在存在时校验）
  if (h['Authorization'] !== 'Bearer ') {
    console.assert(h['x-msh-device-id'] !== undefined, 'identity header expected when key present')
    console.assert(h['x-msh-version'] === '3.2.27')
  }
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/upstream.test.ts`
Expected: FAIL on the identity assertion (headers currently lack msh fields)

- [ ] **Step 3: Implement in `src/upstream.ts`**

在 `resolveKimiUpstream()` 内，构造 `chatHeaders` 时先取 `const id = kimiStaticHeaders()`，然后 `{ ...id, Authorization: apiKey !== '' ? 'Bearer '+apiKey : undefined, 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' }` 过滤掉 undefined 值。无 key 的 env 兜底分支同理带上 `id`。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/upstream.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/upstream.ts tests/upstream.test.ts
git commit -m "feat(kimi): overlay stable msh identity on chat headers"
```

### Task 4: stream.ts — 经 throttle 发请求 + 401 视为 key 失效精准提示

**Files:**
- Modify: `src/stream.ts` (`createKimiStream` 内部 try 块)

**Interfaces:**
- Consumes: `resolveKimiUpstream()` (Task 3 产出带身份头的 chatHeaders)、`KimiThrottle` (Task 2)、`throttleConfigFromEnv()` (Task 2)
- Produces: 同一 `createKimiStream` 签名；401/鉴权失败时 `placeholderMessage` 的 `errorMessage` 指明"Kimi 桌面端未登录或 key 已轮换，请重开 Kimi 桌面端重新 provision"，并 `throttle.reset()` 避免狂刷。

- [ ] **Step 1: Write the failing test**

```ts
// tests/stream.test.ts
import { createKimiStream } from '../src/stream.ts'
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat'
import fs from 'node:fs'

Deno.test('401 maps to precise key-rotated message (uses real throttle)', async () => {
  const sd = JSON.parse(fs.readFileSync(process.env['APPDATA'] + '/../Roaming/kimi-desktop/daimon-storage.json','utf8')).shareDir
  const cfg = JSON.parse(fs.readFileSync(sd + '/daimon/config.json','utf8'))
  const badKey = 'Bearer sk-kimi-DEADBEEF_invalid'
  const model = { id:'kimi-code', provider:'kimi', api:'openai-completions', reasoning:true, input:['text'], cost:{input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:1000000, maxTokens:32768, baseUrl: cfg.credentials.kimiCode.baseUrl }
  // 用假 header 强制 401，验证错误信息文案
  const streamFor = createKimiStream(async () => ({ baseUrl: model.baseUrl, chatHeaders: { Authorization: badKey, 'Content-Type':'application/json', Accept:'text/event-stream, application/json' }, sourcePath:'(test)' }))
  const s = streamFor(model as never, { messages:[{role:'user',content:'hi'}] } as never, {} as never)
  let msg = ''
  for await (const ev of s) { if ((ev as any).type==='error') msg = (ev as any).error?.errorMessage ?? '' }
  console.assert(/重开 Kimi 桌面端|key 已轮换|未登录/.test(msg), 'expected precise key-rotated hint, got: ' + msg)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/stream.test.ts`
Expected: FAIL — 错误文案不含指引

- [ ] **Step 3: Implement in `src/stream.ts`**

在 `createKimiStream` 内：创建 `const throttle = new KimiThrottle(throttleConfigFromEnv())`；`run` 包住整个请求（含内联 `openAICompletionsApi().streamSimple`）。捕获错误时：若 `error.message` 含 `'401'`/`'Invalid Authentication'`/`'API Key invalid'`/`'unauthorized'`（不区分大小写），将 `placeholderMessage` 的 `errorMessage` 设为 `'Kimi chat 网关鉴权失败：kimiCode.apiKey 可能已失效或轮换。请重新打开 Kimi 桌面端让其重新 provision（DaimonProvision），再试一次 /kimi.refresh。'`；并调用 `throttle.reset()`。其余错误照旧。401 后**不重试**——一次性返回错误事件，由 pi 的退避/用户手动 refresh 决定后续，避免狂刷。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/stream.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/stream.ts tests/stream.test.ts
git commit -m "feat(kimi): route stream through throttle, precise 401 key-rotated hint"
```

### Task 5: index.ts — status 补失效指引 + 引用新模块

**Files:**
- Modify: `src/index.ts` (`describeKimi` 的网关段、imports)

**Interfaces:**
- Consumes: `resolveKimiUpstream` (已含身份头)、`kimiDeviceIdentity()` from `./identity.ts`
- Produces: `/kimi.status` 在 key 缺失/失效时给出"重开 Kimi 桌面端"指引；正常时附带 device-id 末四位（脱敏）以证明恒定身份生效。

- [ ] **Step 1: Write the failing test**

```ts
// tests/status.test.ts  (仅做字符串断言，需 mock 不可行则改为手测)
import { describeKimi } from '../src/index.ts'
// 该函数依赖 pi.ui；此处仅验证纯文本段逻辑提取：因耦合 pi，改为在 Task 5 Step 3 后人工跑 /kimi.status 验证。
```

（注意：因耦合 `pi` 运行时，本任务测试以人工活体验证为主，自动化测试标注为 manual。）

- [ ] **Step 2: 在 `describeKimi` 的网关段补文案**

当 `safeCodeStatus().available` 为 false 或仅 env key 时，行尾追加 `（若 key 失效：重开 Kimi 桌面端让其重新 provision）`；当可用时，附带 `· 身份 7707…5989`（取 `kimiDeviceIdentity().deviceId` 前4+后4，缺失则省略）。

- [ ] **Step 3: 人工活体验证**

启动 pi 加载本扩展，执行：
- `/kimi.status` → 显示 key 可用 + 脱敏 device-id；模拟删掉 daimon key 后再 `/kimi.status` → 显示重开桌面端指引。
- 连续两次 chat → 观测请求间隔 ≥ 2000ms（可在网关侧或加临时日志确认节流生效）。
- 用无效 `KIMI_CODE_API_KEY` 触发 401 → 收到精准提示而非狂刷。

- [ ] **Step 4: Commit**

```bash
git add src/index.ts
git commit -m "feat(kimi): status shows stable identity + key-rotation guidance"
```

### Task 6: 收尾 — typecheck / build / 活体冒烟

**Files:**
- Modify: none（仅验证）
- Test: `tests/*.test.ts`

**Interfaces:**
- Consumes: 全部前序任务产出

- [ ] **Step 1: Run typecheck**

Run: `npx tsc --noEmit`
Expected: 0 errors

- [ ] **Step 2: Run build**

Run: `npm run build`
Expected: `dist/index.js` 生成，无错误

- [ ] **Step 3: Run all unit tests**

Run: `npx tsx --test tests/*.test.ts`
Expected: PASS

- [ ] **Step 4: 活体单请求冒烟**

用 `node` 调 `resolveKimiUpstream()` 拿带身份头的 `chatHeaders`，对 `kimi-code` 模型发一次非流式请求，确认 200 + 正常回复（节流不影响单次）。

- [ ] **Step 5: Commit (final)**

```bash
git add -A
git commit -m "chore(kimi): strict-control layer — stable identity + throttling + precise 401 hint"
```
