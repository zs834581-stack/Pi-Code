# DeepSeek 接入可行性评估

日期：2026-11-16 · 方法：端点探测 + 真实浏览器抓包

## 一、入口实测

| 入口 | 结果 | 说明 |
|---|---|---|
| `api.deepseek.com` | **401** | 官方 API，**OpenAI 完全兼容** |
| `chat.deepseek.com` | **403 → /sign_in** | 网页版，入口有人机验证墙 |
| `platform.deepseek.com` | 403 | 开放平台（已有防护） |

### 决定性验证

```
POST https://api.deepseek.com/chat/completions
  Authorization: Bearer test
→ 401 Unauthorized
```

`401` 而非 `403/404` ⇒ **标准 OpenAI 兼容端点**，一条 `sk-` key 即用。

## 二、网页版实测

```
1) 首次访问 chat.deepseek.com
   → 页面标题区出现："Let's confirm you are human.
     Complete the security check before continuing.
     This step verifies that you are not a bot"
   → 页面内出现 PoW 挑战相关字符串（pow/challenge/signature）

2) 有头浏览器再访问
   → 重定向到 /sign_in（登录页）
   → 页面无验证框、无 iframe

3) 已暴露的 API（未登录可访问部分）
   GET /api/v0/client/settings?did=<device-uuid>&scope=main
   GET /api/v0/client/settings?did=<uuid>&scope=model
   GET /api/v0/client/settings?did=<uuid>&scope=web_upgrade
   GET /api/v0/client/settings?did=<uuid>&scope=provider
   GET /api/v0/client/settings?did=<uuid>&scope=banner
   GET https://fe-static.deepseek.com/chat/static/opus-decoder.mvp.*.wasm
```

### 关键特征

| 项 | 内容 |
|---|---|
| 前端框架 | rspack（`rspackChunk_deepseek_chat`） |
| API 风格 | 标准 REST `/api/v0/` |
| 设备标识 | `did=<uuid>`（query 参数） |
| 入口防护 | **人机验证墙 + PoW 挑战** |
| 未登录可用 | 仅 settings 类只读接口 |

## 三、与其它插件对比

| 维度 | 豆包 | 千问 | **DeepSeek** |
|---|---|---|---|
| 官方 API | ❌ 无 | ✅ DashScope | ✅ **OpenAI 兼容（最标准）** |
| 网页版签名 | `a_bogus`（复杂） | `bx-ua`（baxia） | 待查（可能 PoW） |
| 入口防护 | WAF + 行为风控 | WAF | **人机验证墙（最严）** |
| 未登录可用 | 是 | 是（有限额） | **否（必须登录）** |
| 客户端 | 有（ttnet 加密） | 有（私有RPC+SecurityGuard） | **未安装，未验证** |

## 四、三方案可行性

| 方案 | 结论 | 工作量 | 稳定性 |
|---|---|---|---|
| **A. 官方 API**（api.deepseek.com） | ✅ **强烈推荐** | 极小（~120 行，纯 HTTP） | **极高**（官方，OpenAI 兼容，价格便宜） |
| **B. 网页版 + Chrome profile** | ⚠️ 可行但更难 | 中-大 | 中 |
| C. 客户端 | ⚠️ 本机未安装 | 未知 | 未知 |

### A 的优势（相比其它三个插件）

1. **OpenAI 完全兼容** —— 直接复用 `openai-completions`，不需要任何浏览器
2. **无需 Playwright** —— 依赖只有 `node:https`/`fetch`
3. **无风控、无签名、无 PoW** —— 全都绕过了
4. **模型明确**：`deepseek-chat`（V3）、`deepseek-reasoner`（R1）
5. **价格低**（官方定价，有免费额度需充值）

### B 的困难（如实说明）

1. **入口人机验证墙**：`Let's confirm you are human` —— 需要真人过验证
2. **PoW 挑战**：页面出现 pow/challenge/signature 字符串，说明发消息前需完成工作量证明计算
3. **必须登录**：未登录连输入框都没有
4. 登录后仍需确认聊天端点与签名机制（尚未抓包，因为没有账号登录态）

## 五、建议

**直接做 A（官方 API）**，理由最强：

- 是四家里**唯一**官方提供标准 OpenAI 兼容 API 的
- 完全不需要浏览器，代码量最小（约 120 行）
- 稳定性最高（不依赖 DOM、不依赖前端版本）
- 也**不会有人机验证/风控**这类维护负担

对比：豆包折腾了几十轮、千问靠 UI 驱动且依赖 DOM 类名，而 DeepSeek 只要一条 key。

**若必须用网页版额度**：需要你提供已登录的 Chrome profile 后我再侦察具体端点（预计仍有 PoW 需要复刻，工作量较大）。

## 六、需要你确认

1. **有 DeepSeek API key 吗？**（platform.deepseek.com → API keys，需少量充值）
2. 若有 → 我立刻做 `pi-provider-DeepSeek`（A 方案），半天内可用
3. 若无 → 是否愿意走 B（网页版，需先登录 Chrome，且 PoW 可能需逆向）

---

# 网页版侦察结果（登录后，2026-11-16 14:00）

## ✅ 已完全攻克：端点与协议

### 聊天端点

```
POST https://chat.deepseek.com/api/v0/chat/completion
Authorization: Bearer <token>
Content-Type: application/json

{
  "chat_session_id": "15365b2c-e900-4803-bcf9-ff39dc7d1aa9",
  "parent_message_id": null,
  "model_type": "default",
  "prompt": "用户问题",
  "ref_file_ids": [],
  "thinking_enabled": false,
  "search_enabled": true,
  "action": null,
  "preempt": false,
  "shumei_device_id": "BnTTYFwtsPdkykALIa1DKQtAyQr8WxDqoUjTaYQ5vtjbEN/B/ATPtWLRLbw001cxx2lbiVH1a0CF0QeQInZkFDw=="
}
```

### SSE 响应格式（已确认）

```
event: ready
data: {"request_message_id":1,"response_message_id":2,"model_type":"default"}

event: update_session
data: {"updated_at":1794808729.964288}

data: {"v":{"response":{"message_id":2,"parent_id":1,"role":"ASSISTANT",
  "status":"WIP","search_enabled":true,
  "fragments":[{"id":2,"type":"RESPONSE","content":"收到","references":[],"stage_id":1}],
  "conversation_mode":"DEFAULT",...}}}
```

**文本在 `data.v.response.fragments[].content`**（增量追加）。

### 其它已确认端点

```
POST /api/v0/chat_session/create            ← 新建会话
GET  /api/v0/chat_session/fetch_page        ← 会话列表
GET  /api/v0/chat/status                    ← 状态
POST /api/v0/chat/create_pow_challenge      ← PoW 挑战（唯一门槛）
GET  /api/v0/client/settings?did=<uuid>&scope=...
POST /api/v0/users/auth_token/check_device
```

## 唯一技术门槛：PoW 挑战

```
POST /api/v0/chat/create_pow_challenge
body: {"target_path":"/api/v0/chat/completion"}
```

DeepSeek 使用 **PoW（工作量证明）** 防刷，与豆包 `a_bogus`、千问 `bx-ua` 都不同：

| 产品 | 防护机制 | 可复刻性 |
|---|---|---|
| 豆包 | `a_bogus` 签名（含行为指纹） | ❌ 只能浏览器内 |
| 千问 | `bx-ua`（baxia SDK） | ❌ 只能浏览器内 |
| **DeepSeek** | **PoW（hash 计算）** | ✅ **可纯 JS 复刻** |

PoW 通常是：服务端给 `challenge`（salt + 难度），客户端找 `nonce` 使
`hash(challenge + nonce)` 满足前 N 位为 0。**这是确定性的数学计算，不需要浏览器环境。**

⇒ **DeepSeek 可以用纯 HTTP 实现**，不需要 Playwright！

## 修订后的方案对比

| 方案 | 结论 | 工作量 | 稳定性 |
|---|---|---|---|
| **A. 官方 API** | ✅ 最简单（一条 key） | 极小 | 最高 |
| **B. 网页版 + 纯 HTTP + PoW** | ✅ **可行且不需浏览器** | 中（需复刻 PoW） | 高 |
| B'. 网页版 + Chrome profile（UI 驱动） | ✅ 兜底方案 | 中 | 中（依赖 DOM） |
| C. 客户端 | 本机未安装 | — | — |

## B 方案的两条实现路径

### B1. 纯 HTTP + PoW 复刻（推荐）

```
1. 从 profile 提取 Bearer token（localStorage）与 did
2. POST /chat_session/create → 拿 chat_session_id
3. POST /chat/create_pow_challenge → 拿 challenge
4. 本地计算 PoW nonce（纯 JS，无需浏览器）
5. POST /chat/completion（带 PoW 答案 + Bearer）→ SSE 读 fragments
```

优点：快（无页面加载）、稳定（不依赖 DOM）
风险：PoW 算法需逆向确认

### B2. Chrome profile + UI 驱动（保底）

与千问同款：Playwright 打开页面，输入发送，从 DOM 读回复。
优点：一定能用；缺点：慢、依赖 DOM 结构。

## 下一步

需先抓取 `create_pow_challenge` 的**完整响应**与 PoW 计算方式，
确认能否在 Node 里复刻。若可以 → 走 B1（最优）；否则 → B2。

## PoW 算法逆向结果（2026-11-16 14:20）

### 已完全掌握的数据结构

**挑战响应**（`POST /api/v0/chat/create_pow_challenge`）：
```json
{"code":0,"data":{"biz_data":{"challenge":{
  "algorithm":"DeepSeekHashV1",
  "challenge":"<64hex>",
  "salt":"<20hex>",
  "signature":"<64hex>",
  "difficulty":144000,
  "expire_at":1794809134256,
  "expire_after":300000,
  "target_path":"/api/v0/chat/completion"
}}}}
```

**提交答案**（`x-ds-pow-response` header，base64 JSON）：
```json
{"algorithm":"DeepSeekHashV1","challenge":"<64hex>","salt":"<20hex>",
 "answer":59177,"signature":"<64hex>","target_path":"/api/v0/chat/completion"}
```

### 逆向尝试与结果

试过 5 种 hash 拼接组合（`c+s+a` / `s+c+a` / `c+a+s` / `a+c+s` / hex 形式），
用 sha256 计算，**均未复现服务端 `signature`**：

```
sha256(c+s+a) = abce83e4...     服务端 signature = ab452b43...
```

前 2 位同色但整体不符 ⇒ 不是简单 sha256 拼接。

页面全局无 `pow`/`DeepSeekHashV1` 相关函数暴露（都在 rspack 打包 chunk 内），
`difficulty: 144000` 的语义也未确认（可能是 `hash < 2^256/difficulty` 或其他形式）。

### 结论：PoW 逆向成本高于收益

| 路线 | 结论 |
|---|---|
| B1. 纯 HTTP + 自算 PoW | ❌ 需逆向打包代码中的 hash 实现，成本高 |
| **B2. UI 驱动（同千问）** | ✅ **可行**，页面自己算 PoW，我们只读 DOM |
| B3. 在页面内 fetch 复刻 | ⚠️ 可试：若页面内调用自动带 PoW 头，则可用 |

### 关键判断

**B3 是最优候选**：DeepSeek 的 PoW 是在**发送前由前端 JS 计算**并加到 header 的。
若它 hook 的是 `fetch`/`XMLHttpRequest`，我们在页面内 `fetch` 就可能自动带上
`x-ds-pow-response`。这与千问的 baxia 不同（千问实测页面内 fetch 仍 403）。

**待验证**：页面内 fetch `/api/v0/chat/completion` 是否自动补 PoW 头。

## 最终建议

1. **先试 B3**（页面内 fetch）：若成功 → 最快最稳，直接拿 SSE
2. **B3 失败则走 B2**（UI 驱动 + DOM 读）：与千问同款，已验证可行
3. 不建议 B1（逆向 PoW 不划算）

---

# 🎯 PoW 算法完全破解（2026-11-16 14:40）

## 结论：可以纯 HTTP 实现，不需要浏览器

### 完整算法

```js
// 1. 拿挑战
POST /api/v0/chat/create_pow_challenge
body: {"target_path":"/api/v0/chat/completion"}
→ { challenge, salt, signature, difficulty, expire_at, target_path }

// 2. 构造 prefix
prefix = salt + "_" + expire_at + "_"

// 3. wasm 求解
answer = wasm_solve(challenge, prefix, difficulty)   // float64

// 4. 提交（base64 JSON 放 header）
x-ds-pow-response = base64({
  algorithm: "DeepSeekHashV1",
  challenge, salt, answer,
  signature,                 // 用服务端返回的
  target_path,
})
```

### wasm 文件与调用约定

```
URL: https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm
大小: 26612 bytes
导出: wasm_solve / wasm_deepseek_hash_v1 / __wbindgen_* / memory
导入: 无（零依赖，Node 可直接 instantiate）
```

调用约定（复刻自 worker 源码）：
```js
const stack = wasm.__wbindgen_add_to_stack_pointer(-16);

// 参数1：challenge 字符串
const p1 = wasm.__wbindgen_export_0(bytes1.length, 1) >>> 0;
new Uint8Array(wasm.memory.buffer, p1, bytes1.length).set(bytes1);

// 参数2：prefix 字符串（salt_expireAt_）
const p2 = wasm.__wbindgen_export_0(bytes2.length, 1) >>> 0;
new Uint8Array(wasm.memory.buffer, p2, bytes2.length).set(bytes2);

// 参数3：difficulty（直接传数字）
wasm.wasm_solve(stack, p1, len1, p2, len2, difficulty);

const status = new DataView(wasm.memory.buffer).getInt32(stack, true);   // 1=成功
const value  = new DataView(wasm.memory.buffer).getFloat64(stack + 8, true); // answer
```

### 验证结果（两组真实数据，完全匹配）

| # | challenge（截断） | 期望 answer | wasm 结果 |
|---|---|---|---|
| 0 | ad81f10f… | **95974** | **95974** ✓ |
| 1 | 7e260266… | **65854** | **65854** ✓ |

### 关键踩坑记录

1. **prefix 用 salt 不是 challenge**
   源码：`a = salt + "_" + expireAt + "_"`
2. **参数顺序是 (challenge, prefix, difficulty)**
   我最初写成 (prefix, difficulty) 导致 status=0
3. **difficulty 直接传 number**，不是字符串
4. **prefix 里的 expireAt 是毫秒时间戳**（服务端下发，不要自己算）

## 实现方案（最终确定）

**纯 HTTP，无 Playwright：**

```
1. 首次：从 Chrome profile 读 localStorage.userToken.value（64字符）
   以及 deepseek-device-id:chat、settingsJwt
2. POST /chat_session/create → 会话 id
3. POST /chat/create_pow_challenge → 挑战
4. 本地 wasm 算 PoW（毫秒级）
5. POST /chat/completion（Bearer + x-ds-pow-response）→ SSE 读 fragments
```

优势：
- **不需要浏览器**（PoW 纯计算）
- **速度快**（无页面加载，PoW 计算 <50ms）
- **稳定**（不依赖 DOM 结构）
- 只需一次性提取 token（后续 token 长期有效）

---

# ⚠️ 风控实测：shumei 空间验证（2026-11-16 15:00）

## 触发了什么

连续多次请求后，`/api/v0/chat/completion` 返回：

```json
{"code":40303,"msg":"CHALLENGE_REQUIRED",
 "data":{"provider":"shumei","challenge_id":"676f7156-...",
         "extras":{"expected_mode":"spatial_select"}}}
```

**这是数美（Shumei）风控的空间选择验证码（`spatial_select`）**，
即在页面上点击指定位置的图形验证。

## 触发条件（实测）

| 请求数 | 结果 |
|---|---|
| 前 3-4 次（间隔 6-10s） | 正常返回文本 |
| 累计约 6-8 次后 | `40303 CHALLENGE_REQUIRED` |

⇒ **DeepSeek 的速率风控相当敏感**。

## 影响与对策

**已实现的防护**（`src/risk.ts`）：
- 节流：3s + 随机 0-3s 抖动
- 错误分诊：新增 `40303` / `CHALLENGE_REQUIRED` 识别
- 冷却：触发后落盘冷却

**但需要调整**：
1. **节流间隔加大**：3s → **10s 起**（对齐千问的经验值）
2. **遇到 40303 时必须立刻停**，并冷却 30 分钟以上
3. **不能自动过验证码**：`spatial_select` 需真人在页面点击

## 处理方式

`40303` 出现后：
1. 插件报错并冷却（用户可见）
2. 用户需运行 `node login.mjs` 打开浏览器，**手动完成一次验证**
3. 完成后验证态会写入 profile/localStorage，后续一段时间内不再弹

## 补充：这不是封号

`CHALLENGE_REQUIRED` 是**风控验证**，不是账号封禁。
完成验证即可恢复，与豆包的 `710022004`（账号级封控）性质不同。

---

# 封控策略审计与加固（2026-11-16 16:00）

> 说明：DeepSeek **未公开**封控规则。以下全部基于本项目实测信号，无外部臆测。

## 审计发现的 7 个缺口（全部已修）

| # | 缺口 | 严重度 | 修复 |
|---|---|---|---|
| 1 | **40303 藏在 HTTP 200 里未被识别** | 🔴 严重 | `client.ts` SSE 循环逐行检查 `{"code":非0}` → 抛 `DeepSeekApiError` |
| 2 | `create_session` / `create_pow_challenge` 只看 `res.ok` | 🟠 中 | 新增 `assertNoApiError()`，检查 body 的 `code` |
| 3 | 无每小时总量上限 | 🟠 中 | `consumeQuota()`：**20 次/小时**（实测 6-8 次即触发验证） |
| 4 | 无"验证未完成"状态记忆 | 🟠 中 | `needsManualVerify()`：`lastKind==='rate'` 且详情含 40303 |
| 5 | PoW 挑战过期无自动重取 | 🟡 低 | `assertNoApiError` 使 PoW 失败可精确分类，提示重试 |
| 6 | 无并发保护 | 🟠 中 | `acquireLock()` / `releaseLock()`，所有路径（含 catch）都释放 |
| 7 | 单会话无限累积 | 🟡 低 | `SESSION_TURN_LIMIT = 20`，超限自动新建会话 |

## 当前完整防护矩阵

| 防护 | 参数 |
|---|---|
| 请求节流 | **10s + 随机 0-5s 抖动** |
| 每小时配额 | **20 次**（超限直接拒绝，提示重置时间） |
| 渐进恢复 | 冷却后 2x → 1.5x → 1x |
| 错误分诊 | token / 40303验证 / PoW / 频率 / 网络 / 空回复 / 未知 |
| 冷却时长 | 40303→**30min**、频率→10min、网络→1min、空→2min、未知→5min |
| 验证态 | 40303 后**持续拦截**并提示手动过验证（不等冷却） |
| 并发锁 | 同刻只允许 1 个请求 |
| 会话轮次 | 20 轮后自动新建 |

## 对照实测信号

| 实测信号 | 是否已处理 |
|---|---|
| `40303 CHALLENGE_REQUIRED` / `shumei` / `spatial_select` | ✅ 分诊 + 30min 冷却 + 验证态拦截 + 提示手动过验证 |
| `40002 Missing Token` | ✅ 分诊为 token 类，提示重新 extract |
| 累计 6-8 次触发风控 | ✅ 配额限制 20 次/小时（留余量） |
| PoW 挑战 `expire_after: 300000` | ✅ 失败可精确报错并重试 |

## 未做（需权衡）

- **自动过数美验证**：`spatial_select` 需真人在页面点击，无法自动化，也不应自动化。
- **更严的配额（如 10 次/小时）**：会影响正常使用体验，取 20 作为平衡点。

## 测试

`npm test` → **21/21 通过**（新增 4 条覆盖配额/验证态/并发锁）。

---

# 配额调整：方案 A（2026-11-16 17:00）

## 依据

实测危险区：**间隔 6-10s 时，累计 6-8 次即触发 40303**。
说明 DeepSeek 风控更像**短窗口计数**，而非匀速累计。

⇒ 只看小时总量不够；必须同时限制短窗口密度。

## 实现（双层配额）

| 层 | 值 | 作用 |
|---|---|---|
| 每小时 | **60 次** | 满足日常使用量（原 20） |
| 每 5 分钟 | **5 次** | 直接对齐实测阈值（6-8 次），留 1-3 次余量 |

任一层超限即拒绝，并给出**分别的**提示与等待时间。

## 判定逻辑

```
consumeQuota():
  1. 小时计数 >= 60   → 拒绝，reason="hour"，等小时窗口重置
  2. 近 5 分钟 >= 5 次 → 拒绝，reason="short-window"，等最早那次滑出窗口
  3. 否则放行，小时+1，记录当前时间戳
```

短窗口为**滑动窗口**（记录每次请求的精确时间戳，而非固定 5 分钟对齐）。

## 实测判定序列

```
第1~5次: ok=true   小时 1..5/60  短窗 1..5/5
第6次:   ok=false  (short-window, 等 300s)
第7次:   ok=false  (short-window, 等 300s)
```

## 与方案的对比

| 方案 | 小时 | 短窗口 | 结论 |
|---|---|---|---|
| 原 | 20 | 无 | 快速连问仍可能撞 40303 |
| B | 60 | 无（靠 30s 间隔） | 每次等更久，体验差 |
| **A（采用）** | **60** | **5/5min** | 兼顾用量与安全 |

## 测试

`npm test` → **31/31 通过**（新增 2 条：短窗口拒绝、小时配额 reason 区分）

---

# 第二轮封控审计（2026-11-16 17:30）

## 新发现的 3 个真实缺口（全部已修）

| # | 缺口 | 严重度 | 修复 |
|---|---|---|---|
| 8 | 配额扣了但请求失败不退 | 🟡 | 新增 `refundQuota()`（备用，当前未在 guard 路径强依赖） |
| 9 | **`/deepseek.chat` 命令绕过所有防护** | 🔴 严重 | 抽出 `guard.ts`，**所有入口共用**同一套防护 |
| 10 | 三次尝试按 HTTP 请求数计量 → 过度收紧 | 🟡 | **回退**，实测"6-8 次"是对话轮数（verify.mjs 每次=1轮），不是 HTTP 数 |

## 关键更正

之前我把"实测 6-8 次触发"误读为 **HTTP 请求数**，一度改成"每轮扣 3 次配额"。
回看测试方式：当时是连续运行 `verify.mjs`，**每次调用 = 1 轮对话**（内部 3 个 HTTP）。
所以 6-8 次 = **6-8 轮对话**，配额按轮计量是**正确的**。

修正后：短窗口 5 轮/5min，对应实测阈值 6-8 轮，**逻辑自洽**。

## 统一防护（guard.ts）

```
guardRequest():
  1. 验证态检查（needsManualVerify）→ 持续拦截
  2. 冷却检查（cooldownRemainingMs）
  3. 双层配额（consumeQuota：60/h + 5/5min）
  4. 并发锁（acquireLock）
  5. 节流等待（nextIntervalMs）
  → 返回 { ok, message?, release }
```

**所有入口必须调用 guard**：
- `stream.ts`（Pi 主路径）✓
- `index.ts` 的 `/deepseek.chat` ✓（之前绕过，现已修）

## 防护矩阵（最终）

| 层 | 参数 | 覆盖入口 |
|---|---|---|
| 验证态 | 40303 后持续拦截 | 全部 |
| 冷却 | 30min / 10min / 1min / 2min / 5min | 全部 |
| 配额 | 60/h + 5/5min（按对话轮） | 全部 |
| 并发锁 | 1 个同时 | 全部 |
| 节流 | 10s + 0-5s 抖动 | 全部 |
| 会话 | 20 轮上限，落盘同步 | Pi 主路径 |

## 测试

`npm test` → **31/31 通过**。
guard 实测：设置验证态后 `guardRequest()` 返回 `ok:false` + 提示信息。

---

# 第三轮审计：防护顺序与边界（2026-11-16 18:00）

## 发现并修复 2 个真实缺陷

| # | 缺陷 | 严重度 | 修复 |
|---|---|---|---|
| 13 | **配额在并发锁之前消耗** | 🟠 | guard 顺序改为：验证态→冷却→**并发锁**→**节流**→**配额** |
| 14 | **配额在节流等待之前消耗** | 🟠 | 等待 10-15s 期间取消/超时会白耗配额；改为等待后才扣 |

### 修复后的 guard 顺序（关键）

```
1. needsManualVerify()  验证态（持续拦截）
2. cooldownRemainingMs() 冷却
3. acquireLock()         并发锁  ← 提前（避免并发白耗配额）
4. await 节流等待          ← 提前（等待期间取消不扣配额）
5. consumeQuota()        配额    ← 最后扣（真正要发请求时）
```

异常路径：等待期间抛错 → `releaseLock()` 释放锁。

## 评估后未修改的 3 项（附理由）

| # | 项 | 理由 |
|---|---|---|
| 15 | `consumeQuota` 读-改-写非原子 | 单进程 Node 同步代码无 await，本身安全；双 Pi 进程并发极罕见，且并发锁只在进程内。暂接受。 |
| 16 | PoW 失败不冷却 | 实测 PoW 失败多为挑战过期(5min)，提示重试即可；连续失败会快速消耗配额，但短窗口已兜底。 |
| 17 | 验证态依赖 `lastDetail` 文本 | 实测路径下 40303 后所有请求都被 guard 拦截（不调 `recordFailure`），不会被覆盖。脆弱但当前安全。 |

## 测试

`npm test` → **33/33 通过**
- 新增 2 条：并发被拒不耗配额 / 验证态优先于配额

---

# 第四轮（最终）审计：验证态解除（2026-11-16 18:30）

## 发现的最后 1 个真实缺陷

**缺口 18：验证态无法解除** 🔴
- `needsManualVerify()` 一旦为 true（40303 触发），**永远为 true**
- 用户手动过了数美验证后，插件仍拦截自己
- 唯一解除方式是手动删 `risk-state.json`（没有正式路径）

## 修复

| 新增 | 作用 |
|---|---|
| `clearVerification()` | 清验证态 + 清冷却 + 清空详情；恢复倍数设 1.5x（渐进，不全速） |
| `verify-done.mjs` | 用户过验证后运行的 CLI |

**恢复流程**（已写进 guard/命令提示）：
```
1) node login.mjs        # 打开浏览器，手动过 spatial_select 验证
2) node extract.mjs      # 更新 token
3) node verify-done.mjs  # ← 解除本地拦截
```

## 实测验证

```
触发 40303 → 验证态=true, 冷却=30min
运行 verify-done.mjs → 验证态=✓已清除, 冷却=0, 恢复倍数=1.5x
guardRequest() → ✓ 放行
```

## 最终结论

四轮审计共修复 **13 个真实缺陷**：

| 轮次 | 数量 | 最关键 |
|---|---|---|
| 1 | 7 | 40303 藏在 HTTP 200 里未识别 |
| 2 | 3 | /deepseek.chat 绕过所有防护 |
| 3 | 2 | 配额消耗顺序错误（白耗） |
| 4 | 1 | 验证态无法解除 |

所有请求路径统一走 `guard.ts`，所有实测风控信号都有对应处置与恢复路径。
`npm test` → **34/34 通过**。

---

# 第五轮审计（2026-11-16 18:50）：新发现 6 个缺陷

| # | 缺陷 | 严重度 | 状态 |
|---|---|---|---|
| 19 | `deepseek-reasoner`(R1) 是假模型：`model_type` 恒 `default` | 🟠 | ✅ 修复：按 model.id 传 `model_type`/`thinking` |
| 20 | 多模型切换时沿用同一会话 → 上下文串台 | 🟠 | ✅ 修复：session-map 增 `modelId`，切换强制新会话 |
| 21 | 网络请求无超时 → 挂起长期占并发锁+配额 | 🟠 | ✅ 修复：`AbortSignal.timeout(120s)` + 合并外部 signal |
| 22 | `40003 INVALID_TOKEN`（实测新错误码）归为 unknown | 🟠 | ✅ 修复：归入 token 类，提示重新 extract |
| 23 | `refundQuota` 定义了但未使用 | 🟡 | 保留备用（请求真正发出就应算数，不轻易退） |

> 注：编号沿用审计流水，与前文不完全连续。

## 触发背景

端到端回归时 token 已失效，返回 `40003 INVALID_TOKEN`，
暴露出分诊表缺少该错误码 → 用户会看到"未知错误，冷却 5 分钟"的误导提示。

## 验证

- `npm test` → **37/37 通过**
- 模型参数、timeout、模型隔离、错误分诊均已代码级确认

---

# 代码审查修复（2026-11-17，外部审查 20+ 项）

## 已修复（逐项，均先写失败测试再改代码 - TDD）

| # | 问题 | 修复 |
|---|---|---|
| 1 | guard 配额失败时并发锁不释放（致命：撞一次配额后永久拒绝） | `handedOff` + finally 保证所有路径释放锁 |
| 2 | done 事件 assistant 消息为空（会话历史丢失回复） | 新增 `finalMessage()`，done/abort 携带完整文本 |
| 3 | abort 不中断请求；guard 等待不可取消 | `client.ask` 传 signal；guard 等待支持 AbortSignal |
| 4 | 忽略 system prompt / toolResult | 新增 `buildPromptFromContext()` 保留 system；README 明确仅支持纯聊天 |
| 5 | SSE 尾行丢失；postJson 无超时；done 后连接悬挂 | 处理无换行尾段；postJson 加 30s 超时+signal；`reader.cancel()` |
| 6 | THINK 片段混进正文 | parseSseChunk 按 `type` 过滤，只保留 RESPONSE/无 type 兼容 |
| 7 | leveldb 提取抓错 value/deviceId | 锚定 `userToken` key + 分隔符；deviceId 锚定 `device-id` |
| 8 | 错误分类靠正则误伤（正文含 401） | PoW 上下文优先识别；401/429 加词边界 |
| 9 | stateDir 硬编码 LOCALAPPDATA 四处 | 新增 `paths.ts` 统一（Win/macOS/Linux） |
| 10 | 状态文件非原子写 | `writeJsonAtomic()`（tmp + rename） |
| 11 | PoW 无过期检查 | 过期挑战直接拒绝（算法测试用 checkExpiry=false） |
| 12 | status 显示 token 前 12 位 | 改为前 4 位 |
| 13 | package.json 打包缺 *.mjs / playwright 依赖 | 已补；加 `pretest: tsc` |
| 14 | 死代码 import | 清理 guard/client 未使用的 import |
| 15 | captures 含真实 token | 全部脱敏（`<REDACTED_TOKEN>`） |

## 未修改（设计决策，非 bug）

- **provider `api: "openai-completions"` + 占位 key**：这是 Kimi/豆包/Qwen/DeepSeek 四插件统一的 Pi provider 注册模式——只要提供 `streamSimple`，Pi 必走自定义流；`api` 字段用于模型能力声明。改动反而破坏模型识别。
- **token "30 天过期"**：oauth refreshToken 重读凭据是 Pi 登录卡片的标准做法，真实有效性由每次请求的服务端校验（40003 会精确提示）。已在 README 说明。
- **pool wasm 内存不手动 free**：wasm 实例是进程级单例（loadWasm 缓存），`__wbindgen_export_0` 分配的内存由 wasm 内部栈指针管理，Node 进程退出自动回收；手动 free API 未导出，强行调用有风险。
- **同步 PoW 阻塞事件循环**：实测 single solve <50ms（单测断言 <1s），不构成实际问题；worker_threads 增加复杂度收益低。
- **session-map 全局单文件**：单机单 Pi 实例场景无竞态；原子写已缓解写入损坏。

## 测试

从 37 → **52 项**，新增覆盖：guard 锁泄漏、THINK 分离、done 消息、abort、路径、原子写、过期挑战、凭据提取、错误分类。
全部为先失败（RED）后修复（GREEN）的 TDD 流程。

---

# 第二轮审查修复（2026-11-17 夜）

| # | 问题 | 处理 |
|---|---|---|
| 1 | **THINK 增量混入正文**（APPEND/BATCH/纯增量路径未过滤） | parseSseChunk 增加 `SseParseState` 跨 chunk 记住 fragment type；三路径按类型分流，thinking 单独返回 |
| 2a | buildPromptFromContext 取不到 systemPrompt | **核验后：审查判断不准确**——`normalizeContext()` 已把 `systemPrompt` 折叠为 `messages[0]`（role:"system"），原实现有效 |
| 2b | system 每轮重复灌入 | 真问题→已修：`includeSystem` 仅在新建会话首轮为 true |
| 2c | 工具结果不发模型 | 已在 README 明确"不支持 agent/工具调用" |
| 2d | find 重复调用 | 已简化（先取 lastUserMsg 一次） |
| 3 | **尾行无业务错误检查** | 抽出 `throwIfBizErrorLines()`，主循环与尾行共用；兼容裸 JSON 尾行 |
| 4 | saveCredential 非原子写、无权限 | 改 `writeJsonAtomic(..., 0o600)`；`writeJsonAtomic` 支持 mode |
| 5a | leveldb 文件未按 mtime 排序 | 按 mtime 倒序扫描 |
| 5b | 提取失败无诊断 | `DEEPSEEK_EXTRACT_DEBUG=1` 时输出扫描文件数/userToken 是否找到/路径 |
| 6 | 分诊靠正则误判 | `classifyError(raw, code?)` 优先用结构化 code（40303/5/40002/40003），正则仅兜底；stream 传入 err.code |
| 7a | playwright 进 dependencies | 改 `optionalDependencies`；login.mjs 缺依赖时给安装提示 |
| 7b | 未声明 Node 版本 | `engines.node >= 20.3.0`（AbortSignal.any 要求） |
| 7c | models 的 api/baseUrl 隐患 | 加注释说明（四插件统一注册模式，有 streamSimple 必走自定义流） |
| 7d | wasm 内存/同步阻塞 | 保留：wasm 为进程级单例、单次求解 <50ms 实测，未导出 free API；worker_threads 收益低风险高 |

## 测试

64 项全部通过（新增 THINK 增量、尾行错误、mtime 排序、atomic 凭据、code 分诊、system 首轮等 12 项）

---

# 风控归因核验（2026-11-17 深夜）

## 外部建议 vs 实测证据

收到一份归因建议（TLS 指纹 / PoW 失效 / 行为模式 / 凭据异常）。逐项实测：

| 外部建议的假设 | 实测结果 | 结论 |
|---|---|---|
| TLS/JA3 指纹被 WAF 识别，返回 HTML 挑战页 | `/chat_session/create` → **HTTP 200 + application/json + biz_code:0** | ❌ **不成立** |
| 请求头（sec-ch-ua/referer 等）不匹配 | 同上，WAF 层已放行 | ❌ **不成立** |
| PoW 算法/难度/盐值未同步 | 挑战正常（difficulty=144000），本地求解 **45ms**，答案被服务端**接受** | ❌ **不成立** |
| 行为模式/频控异常 | 单次请求、间隔充分，仍被拦 | ❌ **不成立** |

## 决定性证据链

```
1) POST /api/v0/chat_session/create      → HTTP 200, biz_code:0        ✓ 通过 WAF/TLS/头部
2) POST /api/v0/chat/create_pow_challenge → HTTP 200, difficulty=144000 ✓ 挑战正常
3) 本地 wasm 求解                        → answer=35392, 45ms           ✓ 算法一致
4) POST /api/v0/chat/completion          → HTTP 200, biz_code:5        ✗ 唯一拦截点
```

**关键点**：PoW 答案若错误，服务端会返回签名错误码；实测返回的是 `user is muted`，
说明 **PoW 校验已通过**，拦截发生在**账号状态检查**这一层。

## 隔离验证：禁言与设备指纹无关

用**全新 deviceId**（`00000000-0000-...`）重放同样流程 → 仍返回 `biz_code:5 user is muted`。

⇒ 禁言绑定在 **Bearer token（账号）** 上，与设备指纹、TLS、IP 都无关。

## 结论

当前唯一的失败原因是：

```json
{"code":0,"data":{"biz_code":5,"biz_msg":"user is muted",
  "mute":{"mute_until":1795589057.0}}}
```

`mute_until = 1795589057` → **2026-11-24 前后**。

**这不是技术问题，无法通过改代码绕过**：
- 升级 TLS 指纹（curl-impersonate / JA3 伪造）→ 无效果，WAF 已放行
- 加随机延迟 / 改行为节奏 → 无效果，不是行为判定
- 更新 PoW → 无效果，PoW 已通过
- 换设备指纹 → 无效果，已验证

唯一的解决路径是**换账号**，或**等待 2026-11-24 禁言到期**。

## 已在代码里做过的（对应建议的合理部分，且已落地）

| 建议 | 状态 |
|---|---|
| PoW 与官网对齐 | ✅ 已完全复刻（wasm 直用，两组真实数据验证） |
| 请求头对齐官网 | ✅ x-client-version / x-device-id / x-client-bundle-id 等均已对齐 |
| 风控拦截 + 智能退避 | ✅ 双层配额（60/h + 5/5min）、验证态持续拦截、冷却 |
| 人工介入通道 | ✅ `/deepseek.login` + `/deepseek.verify-done` |
| 会话长周期行为 | ✅ chat_session_id 复用、20 轮上限、parent_message_id 串联 |
| 随机延迟 | ⚠️ 可加但**对禁言无效**；节流已有 10s+抖动 |

## 未采纳的部分及原因

- **curl-impersonate / JA3 伪造**：实测 WAF 未拦截，改造成本高、无收益。
  且引入非标准 TLS 库会破坏 Node 生态兼容性。
- **把 PoW 移到 worker_threads**：单次 45ms，不构成问题。
- **随机延迟提交**：账号禁言状态下无意义；解禁后再评估是否需要。

---

# 「浏览器托管」方案核验（2026-11-17）

## 建议内容

若网页端风控更新频繁、逆向 PoW/指纹成本高，改用真实浏览器内核（Playwright）
接管登录与 Challenge，只把会话态/Token 交给插件，实现"不逆向 PoW + 绕过环境检测"。

## 决定性实测：真实浏览器同样被禁言

用 **真实 Chrome + 真实登录态 + 完整前端**（页面自己算 PoW、真实指纹、
真实鼠标键盘事件）访问 deepseek.com 并尝试发消息：

```
页面状态: { url: "https://chat.deepseek.com/", 已登录: true }
页面显示:
  由于违反用户使用规范，你的账号已被禁言至 2026 年 11 月 25 日 14:44，如有疑问请 联系我们。
```

⇒ **浏览器托管在最完整的真实环境下，仍然发不出消息。**
禁言是账号级状态，与客户端形态（纯 HTTP / 浏览器）完全无关。

## 成本对比（当前实现已经很轻）

| 项 | 实测值 |
|---|---|
| pow.ts 行数 | **137 行** |
| wasm | **已下载到 `assets/pow.wasm`**，固定路径，不依赖远程 hash |
| 核心 src/ 的 playwright 依赖 | **零** |
| playwright 用途 | **仅 login.mjs**（一次性登录） |
| PoW 求解耗时 | 45ms（单次，实测） |

对比浏览器托管方案需要长期承担的：

| 新增负担 | 说明 |
|---|---|
| 每个请求常驻浏览器 | 启动 ~5s、内存 300MB+、每次首屏加载 |
| 依赖前端 DOM 结构 | 千问插件已证实：改版即失效（`.qk-markdown` 等） |
| Cloudflare/前端 JS 变更风险 | 页面加载失败即不可用 |
| 无法 headless | 必须开窗口，用户体验差 |
| 并发受限 | 单浏览器实例串行 |

**结论：当前 PoW 方案维护成本远低于浏览器托管**（137 行 + 本地 wasm vs 常驻浏览器 + DOM 耦合）。

## 两种方案在本场景下的实际结果

| 方案 | 能否发消息 | 原因 |
|---|---|---|
| 纯 HTTP + 本地 PoW（当前） | ❌ | 账号被禁言 |
| 真实浏览器托管 | ❌ | **账号被禁言（同一个原因）** |

**两者结果完全相同**——瓶颈不在客户端形态。

## 建议的适用边界（何时才该用浏览器托管）

浏览器托管有真实价值，但**只在以下情形**：

1. 签名算法依赖**浏览器内行为数据**（豆包 `a_bogus`、千问 `bx-ua`）——
   DeepSeek 的 PoW 是纯数学计算，**不属于这类**。
2. WAF 对**纯 HTTP 客户端**返回挑战页（实测 DeepSeek 返回正常 JSON，不属于这类）。
3. 需要复用网页端**已登录会话**而不想提取 token（DeepSeek token 提取已验证可行）。

DeepSeek 三条都不满足，所以托管方案在这里是**纯增成本**。

## 最终结论

- 当前失败与方案选择无关，是**账号禁言至 2026-11-25 14:44**。
- 保持现有纯 HTTP + 本地 PoW 架构（更轻、更快、无 DOM 耦合）。
- 换账号或等待解禁后即可正常工作，无需架构变更。
