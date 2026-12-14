# 决定性结论（2026-11-15 02:30 更新）

> 取代此前所有版本。核心更正：问题**主要不是风控，而是一连串代码 bug**。
> 修复后请求链路已与真实浏览器逐字段一致，且多次实测**成功拿到 AI 回复**；
> 但稳定性受账号级 `semantic_reasoning` 风控窗口影响。

## 〇、✅ 2026-11-15 15:06 已跑通（新账号 + 真实 Chrome profile）

**模型选择器登录绑定**：已对齐 Kimi/WorkBuddy 的做法。
- `models` **无条件发布**（未登录也显示「豆包（网页版）」），占位 `apiKey` + `oauth`
- 点模型条目里的登录 → `oauth.login` 调 `loginWithBrowser()`
  打开**真实 Chrome profile 窗口**扫码 → 成功后写 `credential.json` 并返回 OAuth 凭证
- 为什么不用纯 HTTP 扫码：纯 HTTP 拿的 cookie 无设备指纹（`s_v_web_id`/`ttwid`），
  后续 LLM 请求会被 `shark_admin` 判异常


**端到端实测成功，连续两次拿到了真实 AI 回复**：

```
第 1 次: 72.8s → "是豆包，由字节跳动基于 Seed 自研的人工智能，可以陪你聊天、解答问题、帮你创作。"
第 2 次: 74.1s → "下午三点零六分。"（多轮对话，带 assistant 历史）
```

**可用的两个关键前提**：
1. **真实 Chrome profile**（`chromium.launchPersistentContext` 加载，保留 `s_v_web_id`/`ttwid` 等设备指纹）
2. **该账号未被行为风控**（旧账号已 `710022004` 封控，换了新登录后正常）

**结论：插件已可日常使用**。首批响应较慢（≈73s，含 4.7s 预热 + 首页加载），后续同会话复用会快一些。

### 登录流程（新增 `login-save.mjs`）

```bash
node login-save.mjs    # 弹出真实 Chrome profile 窗口，扫码登录后自动存 sessionid
node verify_e2e.mjs    # 验证一次
```

### 游客模式（备用发现）

**新发现**：用真实 Chrome profile（无 `sessionid`，仅有 `s_v_web_id`/`ttwid` 设备指纹）
作为**游客身份**访问，`/chat/completion` **正常返回文本，无 `710022004`**。

实测证据：
```
SSE 长度: 11459 | STREAM_CHUNK: true | 错误码: 无
AI 实际输出（逐字流式）: "T" "KH" "G" "CM" "3"  ← 完整复述了标记 TKHGCM3
```

**关键区别**（这是整个项目最重要的发现）：

| 身份 | 错误码 | 性质 | 会恢复吗 |
|---|---|---|---|
| 旧账号（有 sessionid） | `710022004` shark_admin/semantic_reasoning | 行为风控，账号级封控 | 不一定，设备指纹隔离对照证明绑账号 |
| **游客（无 sessionid）** | **无** / `710022002` | **频率限流** | **会**，等一会就恢复 |

所以本项目**不需要登录就能用**——只需一个真实的 Chrome profile 提供设备指纹。

**插件已支持**：`launchDoubaoBrowser` 优先用 `chromium.launchPersistentContext()` 加载真实
Chrome profile（默认 `%LOCALAPPDATA%\pi-provider-doubao\chrome-profile`，
可用 `DOUBAO_CHROME_PROFILE` 覆盖），无 profile 时回退到 cookie 注入模式。

**当前障碍**：游客配额已被本轮密集测试耗尽（`710022002`），需等待恢复。
但已登录的新账号不受此限（见本节开头：已连续两次成功）。

## 一、当前状态（分层，勿混淆）

| 层 | 状态 | 证据 |
|---|---|---|
| 编译 / 类型 / 单测 | ✅ | `tsc --noEmit` 通过，`npm test` 14/14 |
| **端到端（新账号）** | ✅ **已成功两次** | 72.8s / 74.1s，均拿到真实 AI 文本 |
| 登录态 | ✅ | 32 cookie，含 sessionid，`credUsable: true` |
| `bdms.frontierSign` / 签名 | ✅ | 返回 `{X-Bogus}` |
| **UI 真实发消息** | ✅ 登录/游客均可用（限流期除外） | `STREAM_CHUNK` 流出文本 |
| **游客模式代码直连** | ✅ **已验证可用** | 无错误码，11459 字节，逐字流式复述标记 |
| 稳定工业化可用 | ❌ | 收紧窗口内 UI 与代码均 `710022004`（1053 字节）|

**结论**：链路**技术上已打通**（风控窗口外多次实测成功）；
**但账号级风控一旦收紧，连该账号的 UI 都不通**，插件无法绕过。

## 二、修掉的代码 bug（每一条都影响成败）

| Bug | 修复 |
|---|---|
| `page.evaluate(字符串函数)` 不执行、返回 undefined（**总根因**） | 全部改真函数 / `new Function` 编译 |
| `signUrl` 从未生成签名 → `710020202` | 真函数 + 兼容 `frontierSign` 返回对象 |
| `streamChat` 的 fetch 从未执行 | `new Function` 编译成真函数 |
| **`signUrl` 返回相对路径** | `streamChat` 内补绝对 URL |
| query 用 credential 里的陈旧指纹 | `page.on('request')` 实时拦截真实参数 |
| **query 多带 `msToken`**（真实请求不带，带了反成异常特征） | 移除 |
| `need_deep_think`/`use_deep_think` 值错 | 固定 0 / "0"（`reasoning_effort` 仍为 3） |
| **`local_conversation_id` 格式错**（13 位 ms 时间戳） | `local_` + 16 位随机数字 |
| **`referrer` 缺失**（真人特征） | `https://www.doubao.com/chat/<local_conv_id>` |
| 6 个 `__XXX__:` 前缀 `slice` off-by-one | 统一 `slice(prefix.length)` |
| `pullBatch` 对 `batch_get` 多余签名、参数混用 | 按真实基准（不签名、`device_id` 空） |
| `pullBatch` 只拉一次 → 拿到未完成空文本 | **轮询**（800ms×60s）+ 增量推送 |
| `msgDone` 用「任意块 is_finish」→ 120 误判完成 | 只看 `block_type=10000` + `content_status` |
| SSE `STREAM_ERROR` 的 `error_code` 被静默丢弃 | 回传 `__RISK__`，明确报错 |

## 三、风控策略（已实现，策略 A = 保守拟人）

按偏好选择了 **A（保守拟人）**，四要素均已落地并实测：

| 要素 | 实现 | 实测 |
|---|---|---|
| **冷却检查** | `cookie.ts` 的 `risk-state.json`；冷却期内直接失败不发请求 | ✅ 0ms 快速失败，报“还需约 N 分钟” |
| **预热接入 Pi 路径** | `stream.ts` 调 `browser.warmUp()`，`isWarmedUp()` 避免重复 | ✅ 4.7s 完成，`isWarmedUp: true` |
| **节流加抖动** | 12s + 随机 [0,6s)，避免机械节奏 | ✅ `nextIntervalMs()` |
| **风控落盘 + 自适应冷却** | 10 → 30 → 60 → 120 分钟（根据命中次数） | ✅ 单测 6/6（`tests/risk.test.mjs`）|

风控命中后会同时 `convCache.clear()` + `browser.resetWarmUp()`，
因为会话/身份可能已被标记，下次需重新预热建立信任。
成功拿到文本后 `clearRiskState()` 清零计数。

**强制重置**：删掉 `%LOCALAPPDATA%\pi-provider-doubao\risk-state.json`。

## 四、风控真相（实测）

**关键发现 1：预热能在风控窗口外起效，但不是万能药。**
风控窗口外，用 UI 真实发一条（`browser.warmUp()`）后代码直连可成功。
但在收紧窗口内，**连 UI 真实发送也会被拦**（见关键发现 4）。

**关键发现 2：签名强度不是硬门槛。**
真实 UI 请求的签名是 **192 字符 `a_bogus`**；`bdms.frontierSign` 只给 **16 字符 `X-Bogus`**。
`a_bogus` 由字节 webmssdk 在打包 chunk 内生成，**不暴露全局**（`window.SMS` 是空壳）。
但实测手工重放用 `X-Bogus` **也能通过** → 真正门槛是**行为风控**，不是签名。

**关键发现 3：风控是账号级的、会自我强化。**
`710022004` 的 `decision` 恒为
`{"from":"shark_admin","type":"verify","subtype":"semantic_reasoning","region":"cn"}`。
高频测试（十余次/几十分钟）会重新收紧。

**关键发现 4（2026-11-15 14:45 实测，推翻此前判断）：收紧窗口内连 UI 也被拦。**

| 测试 | 结果 |
|---|---|
| UI 真实点击发送（有头浏览器） | `710022004`，`STREAM_CHUNK=false`，页面无任何回复 |
| 全量 18 个 cookie | `710022004`，响应 1053 字节 |
| 仅 3 个登录 cookie（全新设备指纹） | **同样 1053 字节 `710022004`** |

第三行是决定性的：换掉全部设备指纹仍一模一样 ⇒ **风控绑在账号（sessionid）上，
与设备指纹、请求构造、预热与否都无关**。此状态下该账号对豆包网页版的 LLM 调用
整体不可用，本插件（或任何基于该 cookie 的方案）都无法绕过。

> 更正：此前“UI 能正常对话而只有代码通道被拦”的判断**不成立**。
> 当时看到的“AI 回复了”是把用户自己输入的文本误判成了回复。

## 五、豆包的数据流（已实证）

```
POST /chat/completion
  → SSE: SSE_ACK(含 conversation_id) → FULL_MSG_NOTIFY
        → STREAM_MSG_NOTIFY → STREAM_CHUNK(文本增量) → SSE_REPLY_END
  → 文本在 patch_op[].patch_value.content_block[] 的 block_type=10000.text_block.text
  （备选回退：/im/conversation/batch_get 轮询）
```

## 六、建议（按性价比排序）

1. **低强度使用（策略 A 已内置）**：预热 + 抖动 + 自动冷却，已在代码里。
   实际节奏：首次请求 ≈ 5s 预热 + 18-30s 后出结果；命中风控自动停 10 分钟起。
2. **转火山方舟官方 API**：一条 Bearer key，零反爬、零风控，最省心（首选）。
3. **升级到策略 B/C**：会话保温（B）或浏览器候选池 + 验证码（C），工程量递增。

## 七、资产

- `src/browser.ts` — 真函数签名 + 实时参数拦截 + warmUp + completion/batch_get 文本流
- `src/stream.ts` — Pi 事件流 + 会话复用 + 串行节流 + `__RISK__` 明确报错
- `tests/pullbatch.test.mjs`(5) / `tests/pipeline.test.mjs`(3) / `tests/risk.test.mjs`(6) — `npm test` **14/14**
- `captures/ui_success.json` — **真实 UI 成功请求**的完整 URL/headers/body（最高价值基准）
- `captures/batchget_full.json` — batch_get 响应结构（其 AI 消息 text 为空）
- `check_login.mjs` / `verify_e2e.mjs` / `verify-human.mjs` / `capture_real_body.mjs`

## 八、封控策略完善（2026-11-15 15:48，缺口 1/2/3/5/6）

> 说明：字节**未公开**豆包网页版封控规则。以下全部基于本项目实测到的错误码与行为信号，
> 不含任何猜测的外部"官方策略"。

### 缺口 1：错误码分诊（替换原来"一律冷却 10 分钟"）

| 错误码 | 实测含义 | 处置 |
|---|---|---|
| `710022004` | `shark_admin/semantic_reasoning` 行为风控，**账号级不可恢复** | 冷却 **120 分钟** + 提示「换账号」+ 置 `accountBlocked` |
| `710022002` | 当前服务访问频繁，**频率限流** | 冷却 **5 分钟** + 提示「可恢复，稍等」 |
| `710020202` | common invalid param，**参数错误** | **不冷却** + 明确标注「代码问题，请报告」 |
| 其他 | 未知 | 自适应 10/30/60/120 分钟 |

代码：`cookie.ts` 的 `classifyRiskCode()` / `recordRiskHit()`。（单测 10 条）

### 缺口 2：预热文本随机化
`browser.ts` 的 `warmUp()`：8 条自然短句随机选 + 打字延迟、点击停顿均随机，
不再固定发「你好」。

### 缺口 3：节流跨进程
`lastReqAt` 落盘到 `risk-state.json`，`stream.ts` 用 `sinceLastRequestMs()` 判断等待，
Pi 重启不会绕过节流。

### 缺口 5：会话 id 跨进程复用
`conversationId` 落盘，重启后继续用同一会话（不再反复 `need_create`）。

### 缺口 6：冷却后渐进恢复
`recoveryMultiplier()`：恢复期 1-2 次 → 间隔 **2×**，3-5 次 → **1.5×**，≥6 次 → 1×。
避免冷却刚结束就全速跑导致二次触发。

### 测试
`npm test` → **24/24 通过**（`risk.test.mjs` 6 + `risk-triage.test.mjs` 10 +
`pullbatch.test.mjs` 5 + `pipeline.test.mjs` 3）。
> 注意：多个测试文件共用 `risk-state.json`，`npm test` 已固定
> `--test-concurrency=1` 串行执行，否则测试互相删状态文件。

### 实测验证
触发 `710022002` 后，用户看到的文案从「豆包风控拦截…冷却 10 分钟」
变为「**豆包频率限流**…已冷却 **5 分钟**…**频率限流（可恢复）**」，
且 `risk-state.json` 正确落盘 `lastReqAt`。

### 未做（缺口 4）
每小时/每日请求总量上限。需要判断"限额多少算合理"，属策略决策而非技术缺口，
故本轮未实现。
