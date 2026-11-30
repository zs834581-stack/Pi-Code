# pi-provider-kimi

把 **Kimi 桌面版内置的 kimi-code（daimon）agent** 接进 Pi：读取 Kimi 桌面端
签发的 `kimiCode.apiKey`（`sk-kimi-...`），通过它打到
`agent-gw.kimi.com/coding/v1`（OpenAI 兼容网关），让 Pi 能用 Kimi 的模型对话。

> 与 `pi-provider-workbuddy` 同构（「桌面客户端登录态提取 + 自定义 provider」），
> 但完全独立，不耦合 WorkBuddy 的目录或凭据。

## 工作原理（已逆向 + 实测确认）

Kimi 的 chat 网关 `agent-gw.kimi.com/coding/v1` **不接受**用户的 web
`access_token`，它要的是服务端下发的 `kimiCode.apiKey`（`sk-kimi-...`）。这个 key
由桌面端的 **DaimonProvision** 流程签发，持久化在：

```
<shareDir>/daimon/config.json        →  credentials.kimiCode.{apiKey, baseUrl}
<shareDir>/daimon/kimi-code-key.json →  keys[0].apiKey   （兜底）
```

其中 `<shareDir>` 由桌面端写在：

```
%APPDATA%/kimi-desktop/daimon-storage.json  →  "shareDir"   （实测 D:\KimiData\daimon-share）
```

本扩展**只读**这些文件（key 由桌面端维护/轮换），然后：

1. `registerProvider('kimi')` — 用 `openai-completions` wire 暴露 Kimi 模型；
2. 每次请求重新解析 key/base（`resolveKimiUpstream()`），key 轮换后无需重启；
3. `streamSimple` 委托给 pi-ai 的 `openai-completions` 实现，把真实
   `Authorization: Bearer sk-kimi-...` 写进 header（pi-ai 仍要个占位 `apiKey`）。

实测（非流式 + 流式）都返回 200 并正常对话。

## 安装

```bash
cd pi-provider-kimi
npm install            # 安装 pi-ai / pi-coding-agent 类型（peer）
# 作为 pi 扩展直接指向 src/index.ts（见 package.json 的 "pi.extensions"）
```

pi 会加载 `src/index.ts`。需要本机装了 Kimi 桌面端并登录过一次（让
`DaimonProvision` 生成 `kimiCode.apiKey`）。

## 环境变量（可选）

| 变量 | 作用 |
|------|------|
| `KIMI_DESKTOP_DATA_DIR` | 覆盖 Kimi 桌面端数据目录（默认 `%APPDATA%\kimi-desktop`） |
| `KIMI_SHARE_DIR` | 直接指定 daimon shareDir（默认读 `daimon-storage.json`） |
| `KIMI_CODE_API_KEY` | 手动提供 key（桌面端没装 / 不可读时兜底） |
| `KIMI_DEVICE_DIR` | 设备盐目录（本插件暂不启用 device-id 派生，保留接口） |
| `KIMI_MIN_INTERVAL_MS` | 节流：两次 chat 请求最小间隔，默认 **2000**（ms） |
| `KIMI_MAX_CONCURRENCY` | 节流：最大并发，默认 **1**（单并发） |
| `KIMI_BACKOFF_BASE_MS` / `KIMI_BACKOFF_MAX_MS` | 节流：指数退避基准/上限，默认 500 / 8000（ms） |
| `KIMI_CIRCUIT_TRIP_FAILURES` | 节流：连续失败达此数后熔断，默认 **5** |

> 节流参数仅接受合法正整数，任何非数字 / 0 / 负值一律回退到上述保守默认值。

## 命令

| 命令 | 说明 |
|------|------|
| `/kimi`、`/kimi.status` | 登录态 + kimi-code key 可用性 + 模型数 + 节流/电路状态 |
| `/kimi.catalog` | 列出可用模型 id |
| `/kimi.login` | 重新读取桌面凭据并重发布 provider（登录入口） |
| `/kimi.refresh` | 重新读取 daimon config + 模型缓存并重发布 provider |

## 在模型面板里用（与 workbuddy 同款入口）

1. **登录入口**：在 pi 的「模型」设置里，Kimi 会出现为带 **OAuth / 登录** 标签的卡片（与 WorkBuddy 同款），点它登录；
   或在 pi 交互模式里运行 `/login` 选择 `kimi`。登录即读取本机 Kimi 桌面端凭据。
2. **选模型**：登录后 `kimi/*` 模型进入 `/model` 选择器，直接选 `kimi/kimi-code`、`kimi/k2p6` 等。
3. **前提**：Kimi 桌面端已登录一次（生成 `kimiCode.apiKey`）；未登录时登录卡片会提示先去桌面端登录，再用 `/kimi.login` 重试。

## 模块

| 文件 | 职责 |
|------|------|
| `src/daimon.ts` | 读 `kimiCode.apiKey` / `baseUrl`（主：config.json，兜底：key 文件 / env） |
| `src/credential.ts` | 读 Local Storage leveldb 明文 JWT（账号态 + refresh） |
| `src/catalog.ts` | 模型目录（桌面缓存 + 实测可运行的 `kimi-code`/`k2p6` 合并） |
| `src/upstream.ts` | 网关 base URL + chat 请求头（Bearer apiKey + 恒定 msh 身份头） |
| `src/identity.ts` | 恒定身份头（device-id/session-id/version）从本机 JWT 派生，请求间不跳变 |
| `src/throttle.ts` | 客户端节流：单并发 + 最小间隔 + 指数退避 + 连续失败熔断 |
| `src/status.ts` | `/kimi.status` 的节流配置 + 电路状态行 |
| `src/stream.ts` | `streamSimple`：委托 openai-completions，叠加 Kimi 头 + 节流 + 401 提示 |
| `src/index.ts` | `registerProvider('kimi')` + 命令面 |
| `src/kimi-device.ts` | 独立设备盐（预留，当前不启用） |

## 封控规避（路线 A · 静默守规矩）

本扩展内置客户端侧风控规避层，让流量“像人、不像刷”：

1. **身份头恒定** — 所有 chat 请求复用同一组 `x-msh-device-id` / `x-msh-session-id` /
   `x-msh-version`（从本机 web JWT 的 `device_id`/`ssid`/`sub` 派生）。
   **避免请求间身份跳变** —— 这是 Kimi 反欺诈最敏感的信号。不伪造动态 `x-msh-shield-data`。
2. **客户端节流** — 单并发（`maxConcurrency=1`）+ 两次请求最小间隔 2000ms（±15% 抖动），
   杜绝零间隔连发。全部参数可配（见环境变量表）。
3. **401 精准熔断** — 鉴权失败不盲目重试：给出「重开 Kimi 桌面端重新 provision，再试一次
   `/kimi.refresh`」的精准提示，并重置节流，避免把已失效的 key 顶死。

`/kimi.status` 会回显当前生效的节流配置与电路状态，用户可随时确认风控层状态。

## 安全

- key 只来自用户本机 Kimi 安装，**不接触任何第三方**；
- 请求只发往 `agent-gw.kimi.com`（可被 `KIMI_CODE_API_KEY` + 自配 base 覆盖）；
- 不解密 `bridge-store/token-store.json`（safeStorage.v1）——直接用桌面端
  已 provision 好的明文 `kimiCode.apiKey`，绕开逆向加密的复杂度；
- 身份头（device-id/session-id）只读自本机 JWT，不上传、不改动，不伪造动态签名。

## 已知限制

- `kimiCode.apiKey` 由桌面端 DaimonProvision 签发/轮换；桌面端未登录或
  shareDir 不可读时，需手动设 `KIMI_CODE_API_KEY`。
- 模型 id 以桌面端 `config.toml` / 网关实际接受为准（实测 `kimi-code`、`k2p6` 有效）。

## 断开连接（两种方式）

**方式 1：Pi 设置面板的「断开连接」按钮**（推荐）

从 v-latest 起，四个插件不再声明占位 `apiKey`，因此：

| 操作 | 效果 |
|---|---|
| 面板点「断开连接」 | Pi 删除 `~/.pi/agent/auth.json` 中该 provider 的条目 |
| 之后的状态 | `auth check` 返回 `not_ready / credentials_not_configured` |
| 再次使用 | Pi 会要求重新登录（`/xxx.login`） |

> 之前按钮无效的原因：插件声明了占位 `apiKey: "xxx-extension-managed"`，
> 使 Pi 的 `getProviderAuthStatus()` 恒返回 `configured: true`，
> 且 `auth logout` 因 `auth.json` 里没有条目而直接返回 "No stored credentials"。

**方式 2：插件命令 `/xxx.reset`**

清除插件自己的凭据文件（`%LOCALAPPDATA%/pi-provider-xxx/credential.json`）+ 所有状态。

**建议**：两个都执行，确保干净：
```
（面板点断开）+  /deepseek.reset
```

## 为什么要两步

Pi 的凭证存储（`auth.json`）和插件自己的存储（`credential.json`）是**两套独立机制**：

- Pi 的 `oauth.login` 返回值 → 写入 `auth.json`（Pi 管）
- 插件提取的 token → 写入 `credential.json`（插件管）

Pi 的 `logout` 只清前者，无法通知插件清后者 —— Pi 扩展 API **没有 auth 变更事件**。
所以插件提供了 `/xxx.reset` 作为补充。
