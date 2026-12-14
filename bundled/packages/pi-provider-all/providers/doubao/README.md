# pi-provider-doubao

> **豆包网页版 → Pi Provider 插件（登录态复用 + 浏览器内签名）**
>
> 把豆包**网页版**（`www.doubao.com`）的登录态接入 Pi：扫码登录拿字节 passport
> cookie，再用 Playwright 维持一个已登录浏览器，在浏览器内调用豆包前端
> `window.bdms.frontierSign()` 计算反爬签名（`X-Bogus`），把 LLM 请求（带真实指纹）
> 发回豆包网关，并经 `completion → im/conversation/batch_get` 拉取 AI 回复，转成 Pi 增量事件。

> ⚠ **当前状态（2026-11-15）**：**全流程未跑通**。
> 登录 / 签名 / `completion` 请求链路已打通且可观测，但**从未拿到 AI 回复文本**：
> `batch_get` 单次拉取拿到的是未完成消息（text 为空），且账号处于
> `shark_admin / semantic_reasoning` 风控窗口。详见 [docs/conclusion.md](docs/conclusion.md)。
> `verify_e2e.mjs` 会打印诊断消息；请勿高频连跑（会自我强化风控）。

## 为什么需要浏览器（和 Kimi 的本质区别）

豆包（字节系）对**任何非官方通道**都加了动态反爬签名：

| 对比 | Kimi | 豆包 |
|---|---|---|
| 登录态 | 桌面端 daimon 落盘**明文 key** | passport cookie（无落盘 LLM key） |
| LLM 网关 | OpenAI 兼容，纯 HTTP | 需 **a_bogus/X-Bogus 动态签名** |
| 签名来源 | 无 | 只能由**真实浏览器 JS**（`bdms.frontierSign`）现算 |
| 插件形态 | 纯 HTTP ~150 行 | **常驻 Playwright 浏览器** 算签名 |

豆包桌面端把流量锁在 `wintun` 驱动 + ttnet 加密 ticket（已实证无法 HTTP 劫持）；
网页版则把 LLM 端点 `www.doubao.com/api/v1/chat` 暴露在标准 HTTPS，但每次请求必须带
浏览器实时算的签名——**这就是为什么本插件必须起一个真实浏览器**。

## 工作原理

```
1. /doubao.login
   纯 HTTP 复刻字节 passport 扫码流程（get_qrcode → 轮询 check_qrconnect → 跟 redirect）
   提取 sessionid + 全量 cookie + 设备指纹（fp/device_id/web_id）→ credential.json
        │
2. Pi 调 doubao 模型（或 /doubao.chat）
   起 Playwright Chromium（注入已登录 cookie + 设备指纹）
   等 window.bdms.frontierSign 就绪
   实时从 window._CHAT_APP_ 读动态 device_id / pc_version
   浏览器内：
     {X-Bogus} = bdms.frontierSign(queryString)     # 返回对象
     fetch('/chat/completion?...&X-Bogus=', {credentials:'include'})
       → SSE: DOWNLINK_CMD(cmd=50080, pull_msg_notify) → 拿到 conversation_id
     fetch('/im/conversation/batch_get?...')          # 重新签名
       → conversation_info_list[].messages[].content_block[]
         → block_type=10000 的 text_block.text = AI 回复
   文本经 expose_function 回传 → 转 Pi 的 text_delta 事件

   风控规避：会话复用（同一 conversation_id）+ msToken 轮换 + 单并发串行节流
```

> 注意：`page.evaluate` **必须传真函数**（传字符串函数不会执行，返回 `undefined`）。
> 这是本项目排查中定位到的总根因，见 docs/conclusion.md。

## 安装

```bash
npm install
# Playwright 需下载 Chromium：
npx playwright install chromium
```

## 登录

```bash
pi /doubao.login
```

扫码（豆包 App）→ 自动提取 cookie 存到 `%LOCALAPPDATA%\pi-provider-doubao\credential.json`。

> 备选（手动）：豆包网页版 F12 → Application → Cookies → `https://www.doubao.com`
> → 复制 `sessionid`（HttpOnly，`document.cookie` 拿不到），写进 credential.json。

## 使用

Pi 里 `/model` 选 `doubao/doubao-web` 即可对话。独立端到端验证（**冷却后单次运行**）：

```bash
npm run build          # tsc（或 npx esbuild 逐文件编 dist/*.js）
node verify_e2e.mjs    # completion → batch_get → AI 文本
node check_login.mjs   # 登录态自检 + 刷新 cookie
```

## 命令

| 命令 | 说明 |
|---|---|
| `/doubao.login` | 纯 HTTP 扫码登录，拿 passport cookie |
| `/doubao.status` | 登录态 + 浏览器签名状态 |
| `/doubao.chat` | 起浏览器签名 + SSE 对话（独立验证） |
| `/doubao.reload` | 重置浏览器实例（cookie 变更后） |

## 注意

- **必须常驻一个已登录的浏览器**（签名实时算）。这是豆包反爬的硬约束。
- 登录态（cookie）会过期，定期 `/doubao.login` 刷新。
- `bdms.frontierSign` 签名算法字节未公开且随时更新——若签名失效需重抓前端 JS。
- **行为风控**：`shark_admin / semantic_reasoning` 可能返回 `710022004`。
  高频重试会自我强化，验证务必冷却 + 单次。详见 docs/conclusion.md。
- 仅供个人账号自用；勿用于批量/多账号。

## 结构

```
src/
  index.ts      Pi 扩展入口（registerProvider + 命令面 + streamSimple 注入）
  stream.ts     豆包 LLM 流（真函数签名 + completion→batch_get 拉取 + 会话复用 + msToken 轮换 + 节流 → Pi 增量事件）
  browser.ts    Playwright：登录页维持 + bdms.frontierSign 真函数签名 + 浏览器内 fetch + SSE/文本回传 + 实时动态参数
  qrLogin.ts    纯 HTTP 复刻字节 passport 扫码登录（拿 cookie）
  cookie.ts     登录态（cookie）持久化（%LOCALAPPDATA%/pi-provider-doubao/credential.json）
```

## License

MIT

## 安装到 Pi

1. 在 Pi 的 `settings.json`（`%USERPROFILE%\.pi\agent\settings.json`）的 `packages` 里加本目录绝对路径：

```json
"packages": [
  "D:/AI代理插件/pi-provider-doubao"
]
```

2. 确保 `package.json` 有扩展声明（本仓库已包含）：

```json
"pi": { "extensions": ["./src/index.ts"] }
```

3. **必须完全退出 Pi 进程再重启**（`/reload` 不会重新扫描 packages）。
   重启后 `/` 菜单里才会出现 `/doubao.login`、`/doubao.status`、`/doubao.chat`、`/doubao.reload`。

> 排查提示：设置 `PI_TIMING=1` 启动 Pi，会打印每个扩展的 `module import` / `factory`
> 耗时。若看不到本插件，说明 packages 路径没生效；若看到 `factory: Xms`，说明已加载成功。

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
