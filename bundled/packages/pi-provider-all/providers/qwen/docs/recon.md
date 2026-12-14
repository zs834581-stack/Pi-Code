# 千问（Qwen）接入可行性侦察报告

日期：2026-11-16 · 方式：真实浏览器抓包 + 端点探测（非猜测）

## 一、三个入口实测

| 入口 | 结果 | 说明 |
|---|---|---|
| `chat.qwen.ai` | 可达 | 阿里国际版，标准 REST |
| `tongyi.aliyun.com` | 301 | 国内版，重定向 |
| `dashscope.aliyuncs.com` | 可达 | **官方 API**（OpenAI 兼容） |

curl 直接访问 `/api/v1/auths/` 等全部返回 **405**，响应体是阿里 WAF 页面
（`a3c0e`/`data-spm` 特征是阿里盾）。说明**纯 HTTP 客户端被 WAF 拦**，
必须真实浏览器（与豆包同规格）。

## 二、决定性发现：千问网页版是标准 REST，无需自研签名

浏览器抓到的真实 API：

```
POST /api/v2/users/status                            # 会话状态
GET  /api/v2/models/                                 # 模型列表
GET  /api/v2/configs/setting-config
GET  /api/v2/tts/config
GET  https://auth.qwen.ai/api/v2/auths/refresh       # ← 独立鉴权域名
POST https://aplus.qwen.ai/aes.1.1                   # 统计埋点（可忽略）
POST https://fourier.taobao.com/rp                    # 风控指纹（可忽略）
```

**关键对比**：

| 维度 | 豆包 | 千问 |
|---|---|---|
| 是否需自研签名 | 是（`bdms.frontierSign` 生成 a_bogus） | **否** |
| 鉴权 | cookie（sessionid） | **Bearer token**（`auth.qwen.ai` 签发） |
| API 风格 | 自定义 + 长连接 DOWNLINK_CMD | **标准 REST `/api/v2/`** |
| 回复载体 | completion SSE + batch_get 轮询 | 待验证（预计 SSE 直出） |
| 反爬强度 | 高（WAF + 行为风控 710022004） | 中（WAF 拦纯 HTTP，但无签名层） |

## 三、结论：可行，且比豆包简单一档

**三种插件范式的对应可行性**

| 方案 | 可行性 | 说明 |
|---|---|---|
| **A. 官方 DashScope API**（对应 Kimi 范式） | ✅ **最优** | OpenAI 兼容，一条 `sk-` key，零反爬、零风控、无需浏览器，国内可直连 |
| **B. 网页版 + 真实 Chrome profile**（对应豆包范式） | ✅ 可行 | 需 Playwright + Bearer token 提取；因无签名层，比豆包**简单一档** |
| **C. 客户端逆向**（对应 Kimi daimon 范式） | ⚠️ 待定 | 本机未安装千问客户端，无法验证是否落盘明文 key |

**建议：A 为主，B 为兜底，C 仅在 A/B 都不满足时再评估。**

理由：
1. A 是官方 API，稳定、无风控、无维护成本——豆包折腾数十轮的痛点全都不存在
2. A 与 B 可共存：同一插件里放 `qwen`（DashScope）与 `qwen-web`（网页版）两个模型条目
3. B 的风险点：Bearer token 会过期需刷新；WAF 可能对非浏览器会话收紧

## 四、待验证项（进入实现前必须先确认）

1. **聊天端点具体路径与回复格式**
   未登录无法触发，需登录后抓 `/api/v2/chats/*` 的 SSE 结构。
2. **Bearer token 来源**
   `auth.qwen.ai/api/v2/auths/refresh` 返回什么？是 httpOnly cookie 还是可读 token？
3. **模型列表**
   `/api/v2/models/` 未登录是否返回？能否直接用于 catalog？
4. **DashScope 是否有免费额度**
   决定方案 A 是否开箱可用。

## 五、决定性验证结果（2026-11-16）

```
DashScope /compatible-mode/v1/chat/completions  → 401 Unauthorized
chat.qwen.ai  /api/v2/models/                   → 405 (Alibaba WAF page)
```

**这两行回答了全部问题：**

- `401` 而不是 `405` ⇒ DashScope 是**真正的 OpenAI 兼容端点**，只是缺有效 key。
  加一条 `sk-` 就能用，**不需要浏览器、不需要签名、不需要 cookie**。
- 网页版走 curl 仍是 `405` WAF 页 ⇒ 网页版**必须真实浏览器**（与豆包同规格）。

## 六、最终评估

| 方案 | 结论 | 工作量 | 稳定性 |
|---|---|---|---|
| **A. DashScope** | ✅ 推荐首选 | **小**（≈150 行，纯 HTTP，照抄 Kimi/WorkBuddy 的 openai-completions 范式） | **高**（官方，无风控） |
| **B. 网页版 Chrome profile** | ✅ 可行 | 中（Playwright + token 提取 + SSE 解析，照抄豆包范式但省掉签名层） | 中（WAF/token 过期） |
| C. 客户端逆向 | ⚠️ 无法验证 | — | — |

**关键判断：千问比豆包简单一个量级。**
豆包的全部痛苦（a_bogus 签名、semantic_reasoning 行为风控、账号封控、
completion→batch_get 两段式拉取）在千问这里**都不存在**。
千问网页版只是"WAF 拦纯 HTTP + Bearer 鉴权 + 标准 REST"。

## 七、建议的实现顺序

1. **先做 A（DashScope）**：一天内可用，立刻解决"能跑"的问题
2. 若需要网页版额度，再做 B
3. C 暂不投入

## 八、需要你确认的决策点

1. **走 A 还是 B？**（我建议 A，或 A+B 都做，同一插件两个 provider id）
2. **DashScope key 你有吗？** 没有的话需在阿里云百炼控制台申请（有免费额度）
3. **是否也要国内版 `tongyi.aliyun.com`**（走 `dashscope.aliyuncs.com` 即可，无需区分）

---

# 补充侦察（客户端已安装后）

日期：2026-11-16 11:00

## 客户端实况

| 项 | 值 |
|---|---|
| 安装路径 | `D:\Qwen客户端\QianwenApp\5.2.0.298\` |
| 运行状态 | 运行中（18 个 `qianwen.exe` 进程） |
| 架构 | Electron + Chromium（`User Data` 标准结构） |
| 用户数据 | `%LOCALAPPDATA%\Qianwen\User Data\` |
| 版本 | 5.2.0.298 |

## 关键发现

### 1. 客户端未登录（决定性前提）

```
Cookies 库: 28672 bytes，且不含任何 qwen/aliyun/qianwen 域名 cookie
Local Storage: 无 token / user_info / access_token 痕迹
```

**客户端装好但没登录**，所以暂时无法验证"登录后落盘什么凭据"。

### 2. 客户端不是简单 HTTP —— 是私有 RPC + WebSocket

从 `resources/quantum_apps/*.asar` 解包（1163 个文件）后确认：

- 协议层：`@ali/qwen-agent-client` + `@ali/qwen-agent-protocol`
  - `channel.js` → `createInProcPair` / `withRpcSender`（**进程内 RPC**）
  - 有 `rpcMeta.js` / `rpcScope.js` / `rpcErrors.js` → 自研 RPC 框架
- 网络层发现的真实端点：
  ```
  wss://qwen-voice-agent.qianwen.com/api/v1/pc/voice    ← 语音
  wss://dashscope.aliyuncs.com/api-ws/v1/realtime        ← 官方实时 API
  wss://qwen-voice-agent-daily.alibaba.net/...           ← 内部测试
  ```
- 主聊天域名**未硬编码在 asar 内**（云端下发）

### 3. 安全加固

安装目录含阿里系安全组件：
`SecurityGuardSDK64.dll`、`UTDID.dll`、`AliSafeProxy.dll`、`ThreatSieveSDK64.dll`

⇒ 客户端有反调试/完整性校验，**逆向难度远高于豆包网页版**。

## 修订后的评估

| 方案 | 修订结论 | 理由 |
|---|---|---|
| **A. DashScope 官方 API** | ✅ **仍然最优** | 已验证 `/compatible-mode/v1/chat/completions` 返回 401（真 OpenAI 兼容端点）。不受客户端任何影响。 |
| **B. 网页版 Chrome profile** | ✅ 可行 | 标准 REST `/api/v2/`，Bearer 鉴权，无自研签名。**比客户端简单得多**。 |
| **C. 客户端逆向** | ❌ **不建议** | 私有 RPC + WebSocket + SecurityGuard 反调试；且主域名云端下发。工程量最大、收益最低。 |
| **D. 客户端凭据提取**（Kimi 式读明文 key） | ⏳ **待登录后判定** | 需你先在客户端登录，我再查是否落盘明文 token/key。若落盘可读，这条会变成最省事的方案。 |

## 结论

**客户端的存在不改变主要结论：优先 A（DashScope），其次 B（网页版）。**
C（客户端逆向）因阿里安全加固，明确不推荐。

唯一新增的可能性是 **D**：若客户端登录后把 Bearer token 明文存在 `Local Storage`，
那就变成 Kimi 范式，最省事。**但这需要你先登录一次才能验证。**

## 下一步（需你操作）

1. **在千问客户端里登录你的账号**
2. 登录后告诉我，我再查 `Local Storage` / `Cookies` 里是否落盘可读的 token
3. 同时确认：**你有 DashScope API key 吗？**（阿里云百炼控制台申请，有免费额度）

若 D 成立 → 直接读 key，零浏览器，最简；
若 D 不成立 → 走 A（官方 API）或 B（网页版 Chrome profile）。

---

# 第二轮补充（客户端已登录后）

日期：2026-11-16 11:05

## 重要更正：国内版 ≠ 国际版

我第一轮侦察的是 `chat.qwen.ai`（**国际版**）。
客户端实际用的是 **`www.qianwen.com`（国内版）**，两套域名、两套 API。

| | 国际版 | 国内版（客户端用的） |
|---|---|---|
| 主站 | `chat.qwen.ai` | `www.qianwen.com` |
| 护照 | `auth.qwen.ai` | **`passport.qianwen.com`** |
| API | `/api/v2/*` | **`pc-unet.qianwen.com`（统一接入层）** |

## 登录态位置（已定位）

Local Storage（`%LOCALAPPDATA%\Qianwen\User Data\Default\Local Storage\leveldb`）：

```
000007.ldb → passport.qianwen.com, www.qianwen.com, key: qianwen-login
000009.ldb → www.qianwen.com, key: sessions, initial-session
000011.ldb → （登录后新写入，11:01 更新）
```

**登录态在 `qianwen-login` / `sessions`，不在 Chromium cookie 里**
（Cookies 库始终 28672 字节无变化）。这符合客户端把 token 存 Local Storage 的做法。

## 鉴权方式（从响应头直接读出，非猜测）

`https://www.qianwen.com` 的 `access-control-allow-headers`：

```
Authorization          ← Bearer token
x-xsrf-token           ← CSRF
X-PLATFORM             ← 平台标识
x-logintype            ← 登录类型
x-deviceid             ← 设备 ID
```
并返回 `set-cookie: XSRF-TOKEN=...`（双提交 CSRF 模式）。

⇒ **标准 REST + Bearer + CSRF，没有任何自研签名**。

## 真实网关

```
pc-unet.qianwen.com      ← 统一接入层（unet），HTTP 404（存在，需具体路径）
chat-side.qianwen.com    ← HTTP 200
sec.qianwen.com          ← 安全/风控
p.qianwen.com            ← 静态资源
```
业务路径不在 asar 内（云端下发），需登录后抓包才能拿到具体端点。

## 三方案最终结论

| 方案 | 结论 | 工作量 | 稳定性 |
|---|---|---|---|
| **A. DashScope 官方 API** | ✅ **强烈推荐** | 小（~150 行，纯 HTTP） | **高**（官方，无风控，`401` 已验证是 OpenAI 兼容端点） |
| **B. 网页版 Chrome profile** | ✅ 可行 | 中（Playwright + 从 Local Storage 取 Bearer） | 中（token 过期需刷新） |
| **C. 客户端逆向** | ❌ 不推荐 | 大（私有 RPC + SecurityGuard 反调试） | 低 |
| **D. 客户端 token 提取** | ⚠️ **路径已打通，但有障碍** | 小-中 | 中 |

### D 的实际情况（重要）

好消息：登录态确实在 Local Storage 的 `qianwen-login` / `sessions`，**可读**。

障碍：客户端运行时 `Cookies` 和 leveldb 被独占锁，需要：
- 关闭客户端后读取，或
- 用 Playwright 以该 profile 启动（但客户端 profile 非标准 Chromium 结构，兼容性未知）

## 建议

**优先 A（DashScope）**，理由不变且更强：
1. 已验证 `401`（真 OpenAI 兼容端点），加 key 即用
2. 零风控、零反爬、零维护
3. 不受客户端版本更新影响

若必须用网页版/客户端额度，走 B（比 D 稳定）。

## 需要你提供

**DashScope API Key**（阿里云百炼控制台 → API-KEY 管理）。
有 key 我可以立刻做出可用的 `qwen` provider（半天内）。
