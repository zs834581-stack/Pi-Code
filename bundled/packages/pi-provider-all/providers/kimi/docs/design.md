# Kimi Provider Plugin — 设计文档

## 目标

为 Kimi 桌面版（`D:\Kimi客户端\Kimi.exe` v3.2.27）做一个独立 pi 扩展 `pi-provider-kimi`，
放在 `D:\AI代理插件\pi-provider-kimi\`。复用 Kimi 桌面端的 **daimon（kimi-code）agent 登录态**，
通过 `sk-kimi-...` apiKey 打到 `agent-gw.kimi.com/coding/v1/chat/completions` 实现模型对话。

> 已验证：用 `sk-kimi-...` apiKey 打 `POST https://agent-gw.kimi.com/coding/v1/chat/completions`
> （OpenAI 兼容 JSON body）返回 200 且正常对话。

## 架构（已逆向确认）

| 组件 | 值 |
|------|----|
| chat 网关 | `https://agent-gw.kimi.com/coding/v1` |
| chat 端点 | `POST /coding/v1/chat/completions`（OpenAI 兼容） |
| 鉴权 | `Authorization: Bearer sk-kimi-xxxxxxxx`（`kimiCode.apiKey`） |
| 模型 | `k2p6` / `k3d1-agent` / `kimi-code`（实测都 200） |
| apiKey 来源 | Kimi 桌面端 daimon 配置 **`D:\KimiData\daimon-share\daimon\config.json`** 的 `credentials.kimiCode.apiKey` |
| apiKey 兜底来源 | `D:\KimiData\daimon-share\daimon\kimi-code-key.json` 的 `keys[0].apiKey` |
| shareDir 位置 | `C:\Users\<user>\AppData\Roaming\kimi-desktop\daimon-storage.json` → `shareDir` 字段 |
| 用户 access/refresh token | `Roaming/kimi-desktop/Local Storage/leveldb/*.log`（明文 JWT，字段 `access_token`/`refresh_token`） |
| refresh 端点 | `POST https://auth.kimi.com/api/account.gateway.v1.AuthService/RefreshToken`（Connect-RPC protobuf） |

## 关键发现（逆向过程）

1. **chat 不走用户 JWT**：`agent-gw.kimi.com/coding/v1` 拒绝 web `access_token`（401 "API Key invalid"），
   要求的是服务端下发的 **`kimiCode.apiKey`（`sk-kimi-...`）**。这是 daimon/kimi-code agent 的专用 key，
   由 `DaimonProvision` 流程签发，持久化在 daimon 的 `config.json` 里。
2. **Kimi 桌面端自带 daimon**：`D:\KimiData\daimon-share\` 是 Kimi 内置 agent 的工作区，
   `config.toml` 里 `type = "kimi"`、`base_url = "https://agent-gw.kimi.com/coding/v1"`、`api_key = "sk-kimi-..."`。
   我们的 provider 直接复用它的 key + 网关。
3. **chat 请求头（桌面端 apiv2 实测）**：`authorization: Bearer <jwt>`、`x-msh-version`、`x-msh-device-id`、
   `x-msh-session-id`、`x-msh-shield-data`、`x-msh-platform`、`x-traffic-id`、`x-language`、`r-timezone`。
   但 chat/completions **只需要 `Authorization: Bearer sk-kimi-...`** 即可（实测 200）。
4. **refresh 协议**：`RefreshTokenRequest` protobuf 是 `field 1 (refresh_token), wire type 2, length-delimited`。
   直接发裸 JWT 会 400，必须包成 protobuf（`0x0a <varint len> <jwt>`）。
5. **模型目录**：Kimi 桌面端的 `kimi-agent/kimi-work-models-cache.json` 含 `k3d1-agent`/`k2d8-preview`/`k3`。
   但 chat 实测 `k2p6` 也有效——优先用 daimon config 的模型（`k2p6`）作为默认，缓存目录作为补充。

## 实现模块

- `src/credential.ts` — 读 Local Storage 明文 JWT（access/refresh）+ 读 daimon config 的 `kimiCode.apiKey`
- `src/kimi-device.ts` — 独立设备盐 + 派生 ID（不耦合 workbuddy）
- `src/catalog.ts` — 读 `kimi-work-models-cache.json` + daimon config 模型，回退静态列表
- `src/upstream.ts` — 网关 base URL + 构造 chat 请求（Bearer apiKey，OpenAI 兼容）
- `src/stream.ts` — SSE 解析（复用 workbuddy 思路）
- `src/index.ts` — `registerProvider('kimi')` + 命令面 `/kimi.status` `/kimi.refresh` `/kimi.catalog`
- `probe-kimi-endpoints.ts` — 一次性端点探测脚本（已完成使命，保留参考）

## 命令面

- `/kimi.status` — 显示：daimon config 是否可读、apiKey 是否存在（前缀脱敏）、access token 有效期、模型数
- `/kimi.refresh` — 重新读取 daimon config + 模型缓存（apiKey 由桌面端维护，本插件只读）
- `/kimi.catalog` — 列出可用模型 id + 名称

## 安全说明

- apiKey（`sk-kimi-...`）来自用户本机 Kimi 桌面端的 daimon 配置，不接触任何第三方。
- 不抓包、不逆向解 token-store（safeStorage 加密我们放弃逆向——直接用桌面端已 provision 好的 apiKey）。
- 请求只发往 `agent-gw.kimi.com`（白名单约束，防凭据外泄）。
