# pi-provider-deepseek

> Pi 的 DeepSeek provider —— **纯 HTTP + PoW 本地求解**，不需要浏览器。

## 为什么可以不用浏览器（对比豆包/千问）

| 产品 | 防护机制 | 能否纯 HTTP |
|---|---|---|
| 豆包 | `a_bogus`（行为指纹签名） | ❌ 只能浏览器 |
| 千问 | `bx-ua`（baxia SDK） | ❌ 只能浏览器 |
| **DeepSeek** | **PoW（hash 计算）** | ✅ **可本地求解** |

PoW 是确定性的数学计算，DeepSeek 前端用 WASM 实现（`sha3_wasm_bg.*.wasm`），
本项目直接复用该 wasm 在 Node 里求解。

## 协议（全部实测确认）

```
1. POST /api/v0/chat_session/create           → chat_session_id
2. POST /api/v0/chat/create_pow_challenge     → {challenge, salt, signature, difficulty, expire_at}
3. 本地 wasm 求解：
     prefix = salt + "_" + expire_at + "_"
     answer = wasm_solve(challenge, prefix, difficulty)
4. POST /api/v0/chat/completion
     Headers: Authorization: Bearer <token>
              x-ds-pow-response: base64({algorithm,challenge,salt,answer,signature,target_path})
     → SSE，文本在三种事件里：
         {"v":{"response":{"fragments":[{"content":"..."}]}}}
         {"p":"response/fragments/-1/content","o":"APPEND","v":"..."}
         {"v":"..."}
```

## 安装

```json
// %USERPROFILE%\.pi\agent\settings.json
{
  "packages": ["D:/AI代理插件/pi-provider-DeepSeek"]
}
```

**必须完全退出 Pi 重启**（`/reload` 不重新扫描 packages）。

## 首次配置

```bash
cd D:/AI代理插件/pi-provider-DeepSeek

# 1) 复制 Chrome profile（Chrome 需先关闭）
node setup-profile.mjs

# 2) 浏览器登录 DeepSeek（UI 会自动侦察端点）
node login.mjs

# 3) 从 profile 提取 token 到 credential.json
node extract.mjs

# 4) 验证
npm run build
node verify.mjs "用一句话说明什么是TCP"
```

## 会话同步

Pi 会话与 DeepSeek 会话**自动对齐**：

| Pi 侧 | DeepSeek 侧 |
|---|---|
| 同一会话内连续提问（历史增长） | 复用同一 `chat_session_id`，上下文延续 |
| 新建会话（历史归零/骤减） | 新建 `chat_session_id`，上下文清空 |

原理：Pi 不暴露会话 ID，故用「历史消息条数」作代理信号。
第二轮起还会带上 `parent_message_id`（指向上一轮 AI 回复），
这是 DeepSeek 维持多轮上下文的关键字段。

状态全部落盘 `%LOCALAPPDATA%\pi-provider-deepseek\session-map.json`，Pi 重启后仍延续。
单会话超过 20 轮自动新建（避免异常检测）。

**实测验证**：

```
第1轮 会话 efa7e211…  "请记住7382"  → "记住了"
第2轮 会话 efa7e211…  "数字是多少"  → "7382"     ← 上下文延续成功
新建后 会话 6645cfa7…  "数字是多少"  → "不知道"   ← 正确隔离
```


## 风控防护（重要）

DeepSeek 的频率风控**相当敏感**。实测结果：

| 请求数 | 结果 |
|---|---|
| 前 3-4 次（间隔 6-10s） | 正常 |
| 累计 6-8 次后 | `40303 CHALLENGE_REQUIRED`（数美 spatial_select 验证）|

已实现防护（`src/risk.ts`）：
- **节流**：10s + 随机 0-5s 抖动
- **错误分诊**：`40002 token` / `40303 数美验证` / `网络` / `PoW` / `空回复`
- **落盘冷却**：40303 → 30 分钟；频率 → 10 分钟；渐进恢复 2x→1.5x→1x
- **冷却期内直接拒绝**，不发请求

**遇到 `40303` 怎么办**（完整恢复流程）：

```bash
node login.mjs        # 1) 打开浏览器，手动完成空间验证（点图）
node extract.mjs      # 2) 更新 token
node verify-done.mjs  # 3) 解除本地验证态拦截
```

完成即可恢复（不是封号）。

## 命令

| 命令 | 说明 |
|---|---|
| `/deepseek.status` | 凭据 / 冷却 / 模型 |
| `/deepseek.chat <问题>` | 独立验证 |

## 已知限制

- **不支持 agent/工具调用**：网页版无法把 `toolResult` 回传给模型。
  Pi 的工具循环中每轮发出的都是同一段 prompt（system prompt 已保留，
  但工具结果到不了模型）。**本 provider 仅适合纯聊天**，需要工具请用官方 API。
- **token 会过期**：失效时 `40002/40003`，重跑 `/deepseek.login`
  （oauth 的 `refreshToken` 只是重读凭据，不验证有效性）
- **Rate limit 敏感**：不要连续快速提问，内置 10s 节流 + 双层配额
- **依赖 wasm**：`assets/pow.wasm` 从 DeepSeek 前端静态资源获取；
  若对方更换，需重新下载（URL 在 `docs/recon.md`）
- 会话上下文用 `chat_session_id` + `parent_message_id` 维持

## 结构

```
src/
  index.ts       Pi 扩展入口（provider + 命令 + oauth 登录）
  stream.ts      streamSimple：节流 → client.ask → text_delta
  client.ts      HTTP 客户端（会话创建 / PoW 挑战 / SSE 解析）
  pow.ts         PoW 求解（wasm）
  credential.ts  从 Chrome profile 提取 token
  risk.ts        节流 + 错误分诊 + 冷却
assets/pow.wasm  DeepSeek 前端的 sha3 wasm（PoW 求解器）
*.mjs            setup-profile / login / extract / verify
```

## License

MIT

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
