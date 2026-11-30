# B 方案（网页版）侦察完成报告

日期：2026-11-16 11:10 · 方法：真实 Chrome profile + Playwright 抓包

## 一、已完全攻克：端点与协议

### 聊天端点

```
POST https://chat2.qianwen.com/api/v2/chat
  ?biz_id=ai_qwen&fe_version=1.0.0&chat_client=h5&device=pc&fr=pc&pr=qwen
  &ut=<device-uuid>&la=zh-CN&tz=Asia/Shanghai&wv=4.14.7&tq=IW&ve=4.14.7
  &nonce=<随机>&timestamp=<毫秒>

Accept: application/json, text/event-stream, text/plain, */*
content-type: application/json
x-platform: pc_tongyi
x-device-id: <uuid>
x-chat-id / x-wpk-reqid: <32位hex>
x-chat-biz: {"chatId":"...","agentId":"",...}
```

### 请求体（完整结构）

```json
{
  "req_id": "<32位hex>",
  "parent_req_id": "0",
  "messages": [{
    "mime_type": "text/plain",
    "content": "用户问题",
    "meta_data": { "ori_query": "用户问题" },
    "status": "complete"
  }],
  "scene": "chat",
  "sub_scene": "",
  "scene_param": "first_turn",
  "session_id": "<会话id，可空>",
  "biz_id": "ai_qwen",
  "topic_id": "<随机32位>",
  "model": "Qwen",
  "from": "default",
  "protocol_version": "v2",
  "messages_merge": false,
  "chat_client": "h5",
  "deep_search": "0",
  "temporary": false,
  "params_extra": { "supports_cowork": "true" },
  "cms_test_data_ids": "@17219_B@17936_A..."
}
```

### 响应（SSE）

```
Content-Type: text/event-stream;charset=UTF-8

event:complete
data:{
  "code":0,
  "communication":{"reqid":"...","sessionid":"68131a6d9b6345518f4e7131c586aa26"},
  "data":{"messages":[{
     "content":"你好，我无法回答这个问题，我们换一个话题聊聊吧。",
     "mime_type":"multi_load/iframe",
     "status":"complete"
  }]}
}
```

文本在 `data.data.messages[].content`。

### 其他已确认端点

```
GET  https://chat2-api.qianwen.com/api/v1/model/list     ← 模型列表（auth 无）
POST https://chat2-api.qianwen.com/api/v1/session/get
POST https://chat2-api.qianwen.com/api/v2/session/page/list
POST https://qwen-agent-api.qianwen.com/api/v1/agent/task/scheduled/list
```

## 二、关键难点：bx-ua 反爬签名

**不需要 Authorization 头，也不需要 cookie**（游客可用），但需要：

| 头 | 长度 | 性质 |
|---|---|---|
| `bx-ua` | **1588** | 阿里 bx-ua 反爬签名（**核心难点**） |
| `bx-umidtoken` | 68 | 设备指纹 token |
| `x-device-id` | 36 | 设备 UUID |
| `x-wpk-reqid` | 32 | 请求 id |

`bx-ua` 由阿里 `AliSafeProxy.dll` / 网页版 `baxia` SDK 运行时生成，
**与豆包的 `a_bogus` 同类**：只能由真实浏览器 JS 现算。

⇒ **纯 HTTP 客户端不可行，必须浏览器内 fetch**（豆包同款方案）。

## 三、与豆包 B 方案的难度对比

| 维度 | 豆包 | 千问 |
|---|---|---|
| 签名头 | `a_bogus` / `X-Bogus` | `bx-ua` + `bx-umidtoken` |
| 签名生成 | `bdms.frontierSign(qs)` | 待查（baxia SDK） |
| 响应格式 | completion SSE + `batch_get` 两段拉取 | **SSE 直出**（`event:complete` + messages） |
| 鉴权 | cookie `sessionid` | **不需要**（游客可用） |
| 会话复用 | `conversation_id` | `session_id` |

**千问更简单的两点**：
1. SSE 直出文本，**不需要 batch_get 二次拉取**
2. **游客可用**，不依赖登录态

**更复杂的点**：`bx-ua` 有 1588 字节，比 `X-Bogus` 长得多；需确认能否用页面内某个全局函数生成。

## 四、下一步（进入实现前必须确认）

**核心问题：`bx-ua` 怎么生成？**

候选：
1. 页面上有全局函数（类似 `window.bdms.frontierSign`）→ 最理想
2. 由 `baxia` SDK 在 XHR 拦截层自动注入 → 那我们只要在页面内 fetch 就会自动带上
3. 需要逆向 `AliSafeProxy.dll` 算法 → 最难，不做

**第 2 种可能性最大**（阿里 baxia 通常在 `XMLHttpRequest`/`fetch` 外围自动注入签名）。
若如此，则**页面内 fetch 即可自动带 bx-ua**，实现难度与豆包相当甚至更低。

验证方法：在页面内用 `fetch()` 手动调 `/api/v2/chat`，看是否被拦
（若 baxia 拦的是 `XMLHttpRequest` 而非 `fetch`，需改用 XHR）。

## 五、已保存的资产

- `captures/probe-2026-11-16T03-07-44.json` — 首次侦察全量
- `captures/chat-endpoint.json` — **聊天端点完整请求/响应（最高价值）**
- `setup-profile.mjs` — 从 Chrome 复制 profile 的工具
- `probe.mjs` — 侦察脚本

## 六、结论

**B 方案可行，难度与豆包相当或更低**（SSE 直出、游客可用是重大优势）。
**唯一风险点是 `bx-ua` 签名**，需验证是否能在页面内自动生成。

---

# 签名攻防实测（2026-11-16 11:20）

## 已确认的关键 API

```js
window.baxiaCommon.getUA()   → 返回 "234!..." 形式的 bx-ua（字符串）
window.um.getToken()         → 返回 bx-umidtoken（68 字符）
window.csrfToken             → CSRF token
window.__baxia__             → { baxiaPromptInit, options, baxiaInit, handleEffectUrl, etModule }
```

## 实测：全部被签名校验拦下

| 尝试 | 结果 |
|---|---|
| 裸 `fetch`（无签名头） | `403 {"code":"EX015","msg":"签名错误"}` |
| `fetch` + 手动 `getUA()` + `um.getToken()` | `403 EX015` |
| `XMLHttpRequest`（期望 baxia 自动注入） | `403 EX015` |

`bx-ua` 长度确实能拿到 1424~1664，但**签名仍然错误**。

## 原因分析

`baxiaCommon.getUA(e)` 的实现是 `function(e){return getPostUA(e)}`，
需要**特定参数结构**（不是 URL 字符串）。真实请求里 baxia SDK 在
`init$5()` 之后由内部状态机生成，包含：
- 页面 DOM 指纹
- 鼠标/键盘行为数据
- 时间序列
- 请求 URL 与 body 的哈希

**这是完整的行为指纹签名，不是简单 hash**，与豆包 `a_bogus` 同类但更复杂。

## 结论（诚实评估）

**B 方案（网页版）在"纯签名复刻"路线上受阻。**

三条可能的出路：

| 路线 | 可行性 | 说明 |
|---|---|---|
| **B1. 直接驱动 UI**（真人式点击/输入） | ✅ **可行** | 不做签名，让页面自己发请求；用 Playwright 操作 ProseMirror 输入框 + 回车，再从 DOM 或网络响应里读回复。豆包就是这么被逼出来的。 |
| B2. 逆向 baxia 签名算法 | ❌ 不推荐 | 阿里安全 SDK，含行为指纹，工作量极大 |
| B3. 找到 baxia 的官方签名入口 | ⚠️ 未找到 | `getUA(e)` 的参数结构需要逆向 |

## 修订建议

**首选仍是 A（DashScope 官方 API）**——一条 key 解决所有问题。

若必须用网页版额度，走 **B1（UI 驱动）**：
- 用 Playwright 在真实页面里输入 + 发送
- 监听 `chat2.qianwen.com/api/v2/chat` 的 SSE 响应（页面已签名，我们只读）
- 文本从 `data.data.messages[].content` 提取

这条路线豆包已经验证过是可行的（虽然慢），千问同样适用。

---

# 风控策略完善（2026-11-16 13:00）

## 说明

阿里**未公开**千问网页版风控规则。以下全部基于本项目实测信号，不含外部臆测。

## 已实现（7 项缺口全部补齐）

| # | 缺口 | 实现 |
|---|---|---|
| 1 | 无请求间隔控制 | `risk.ts` `nextIntervalMs()`：15s + 随机 0-15s 抖动 |
| 2 | 打字节奏固定（恒 30ms） | `humanType()`：35-180ms 波动 + 标点后停顿 150-450ms + 4% 概率思考停顿 300-900ms |
| 3 | 无鼠标行为 | `humanClick()`：先 `mouse.move`（带随机偏移 + 3-9 步）再点击，点击前 80-260ms 停顿 |
| 4 | 无错误分诊 | `classifyQwenError()`：EX015→签名 / 额度→30min / 验证→60min / 网络→1min / 空回复→2min / 未知→5min |
| 5 | 无冷却 | `recordFailure()` 落盘冷却；`cooldownRemainingMs()` 冷却期内直接拒绝；成功后 `markSuccess()` 清零 |
| 6 | 会话复用无管理 | `sessionId` 落盘（`cachedSessionId()`），跨进程复用 |
| 7 | 无并发保护 | `acquireLock()`/`releaseLock()`，并发第二个请求直接报错 |

补充：
- **渐进恢复**：冷却结束后间隔 2x → 1.5x → 1x
- **EX015 自动恢复**：签名错误时自动刷新页面重试一次
- **中途检测**：轮询时检查页面是否出现验证/额度提示，立即中断
- **反自动化**：注入 `navigator.webdriver = undefined`

## 单测

`npm test` → **20/20 通过**
- `tests/risk.test.mjs` 13 条（分诊/冷却/节流/渐进恢复/并发锁）
- `tests/sse.test.mjs` 7 条（DOM/SSE 提取、profile 路径）

## 端到端实测与发现

```
verify.mjs "用一句话说明什么是DNS解析"
→ 61.9s，回复："你好，我无法回答这个问题，我们换一个话题聊聊吧。"
```

**这不是内容审核**。检查页面状态发现：

- 账号名 `Qwen5347` 存在、历史对话列表可见 ⇒ 登录态在
- 但 `qianwen_guest_chat_limit_v1` 仍保留大量已用记录
- 连续两个正常问题都返回"无法回答" ⇒ **游客额度已耗尽**

结论：**之前的登录未真正生效（或被降级为游客态），当前账号的游客额度用尽**。

## 修复路径（需用户操作）

1. 运行 `node login.mjs`，在弹出的窗口里**确认已处于登录状态**（右上角应显示账号头像而非"登录"按钮）
2. 若显示"登录"，点进去扫码登录
3. 登录成功后 `qianwen_guest_chat_limit_v1` 不再限制（登录用户走独立配额）

## 已确认的防护有效性

- 节流：实测两次 verify 间隔自动等待，未触发 EX015
- 分诊：错误信息可区分为「签名/额度/验证/网络」
- 冷却：失败后落盘，冷却期内快速拒绝

---

# 会话同步（2026-11-16 14:00）

## 问题

原先实现：每次 ask 都在当前页面续聊，**完全不感知 Pi 的会话边界**。
Pi 新建会话时，千问仍在旧会话里继续 → 上下文串台。

## 难点

Pi 的 `TranscriptContext` **不提供会话 ID**，无法直接感知"新建会话"。

## 方案：用历史长度作为代理信号

Pi 每次请求带**完整**历史，所以：
- 续聊 → 历史单调**增长**
- 新建会话 → 历史**骤减**（回到 1-2 条）

判定规则（`src/session.ts`）：
| 情况 | 判定 |
|---|---|
| 首次调用（无记录） | 新建 |
| 本次条数 <= 上次条数 | **新建**（Pi 重置迹象） |
| 本次条数 > 上次条数 | 续聊 |

状态落盘 `%LOCALAPPDATA%\pi-provider-qwen\session-map.json`，Pi 重启后仍延续。

## 实现

- `src/session.ts`：`shouldStartNewSession()` / `recordPiTurn()` / `loadSessionMap()`
- `src/browser.ts`：新增 `newSession()`（点"新对话"→ 兜底回首页）；`ask({ newSession })` 时先切换
- `src/stream.ts`：每次调用前判定，成功后 `recordPiTurn()` 记录
- `/qwen.status` 现在会显示：Pi 上次历史条数 / 千问会话 id / 上次提问

## 实测验证

```
A1 (Pi历史=1) → 千问会话 f693af5b04ed43b19e7b5d7e1ed2886e
A2 (Pi历史=3) → 千问会话 f693af5b04ed43b19e7b5d7e1ed2886e   ← 相同，续聊 ✓
B1 (Pi历史=1) → 千问会话 9d9ce75cddf14f398305fe2fdaa58301   ← 不同，新建 ✓
```

## 单测

`tests/session.test.mjs` 8 条，`npm test` 共 **28/28 通过**。

## 局限

历史长度是**启发式**信号。极端情况误判：
- 若 Pi 在续聊中删除历史消息导致条数减少，会被误判为新会话
- 若同一 Pi 会话中历史恰好不变（理论上不会发生，因为每轮追加）
