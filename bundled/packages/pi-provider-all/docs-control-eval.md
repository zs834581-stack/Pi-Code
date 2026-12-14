# 各厂商封控现状评估（2026-11-18）

> **证据原则**：本文只陈述本项目实测/已验证的事实，不推测厂商未公开的规则。

## 一、上游可达性（刚实测）

| 厂商 | 端点 | HTTP |
|---|---|---|
| DeepSeek | `chat.deepseek.com/api/v0/chat_session/create` | **200** |
| 千问 | `www.qianwen.com` | **200** |
| 豆包 | `www.doubao.com/chat/` | **200** |
| Kimi | `agent-gw.kimi.com/coding/v1` | 404（需具体路径，属正常） |

⇒ 网络层全部正常，无新增封锁。

## 二、各厂商封控机制（本项目已实证）

### 1. DeepSeek — 数美 `spatial_select` + 账号禁言

| 现象 | 实测证据 |
|---|---|
| PoW 挑战 | `DeepSeekHashV1`，difficulty 144000，本地 wasm 45ms 求解，**被服务端接受** |
| 频率风控 | 累计 6-8 轮（间隔 6-10s）→ `40303 CHALLENGE_REQUIRED`（数美点图） |
| 账号禁言 | `{"code":0,"data":{"biz_code":5,"biz_msg":"user is muted","mute":{"mute_until":1795589057}}}` |
| 禁言范围 | **账号级**：换全新 deviceId 仍返回 muted |
| 真实浏览器 | 用真实 Chrome 打开网页版，页面明示"账号已被禁言至 2026 年 11 月 25 日 14:44" |
| token 失效 | 触发风控后 `40003 INVALID_TOKEN` |

**当前状态**：本地无凭据（已 reset），`auth.json` 也无 deepseek 条目 ⇒ 已断开。
上次实测时间 2026-11-17，禁言至 2026-11-25。

### 2. 豆包 — `shark_admin / semantic_reasoning` 账号级封控

| 现象 | 实测证据 |
|---|---|
| 签名 | `bdms.frontierSign` → 16 字符 `X-Bogus`（192 字符 a_bogus 未暴露） |
| 行为风控 | `710022004` + `shark_admin/type=verify/subtype=semantic_reasoning` |
| 设备隔离验证 | 换全新 profile + 仅 3 个登录 cookie → **同样 1053 字节 710022004** |
| 结论 | 绑 sessionid（账号级），任何基于该 cookie 的方案都绕不过 |
| 真实 UI | 收紧窗口内连 UI 手点也被拦（STREAM_CHUNK=false） |

**当前状态**：有 credential.json + pi-linked marker，但账号此前已被 710022004 封控。

### 3. 千问 — 数美空间验证 + 频率限流

| 现象 | 实测证据 |
|---|---|
| 签名 | `bx-ua`（baxia SDK 生成，含 DOM 指纹+行为数据），**手算 403 EX015** |
| 唯一可行 | 真实浏览器内由页面自己发请求（UI 驱动） |
| 游客限额 | `qianwen_guest_chat_limit_v1`：每会话 1 次问答 |
| 频率 | 高频后触发限流 |

**当前状态**：chrome-profile 存在，无 credential.json（未通过 Pi 登录）。

### 4. Kimi — 桌面端 key，风控最弱

| 现象 | 实测证据 |
|---|---|
| 鉴权 | 桌面端落盘 `kimiCode.apiKey`（`sk-kimi-...`），纯 HTTP |
| 签名 | **无** |
| 风控 | 未观察到行为风控；只需注意 role 必须用 `system`（`developer` 会 400） |

**当前状态**：未登录（无 credential.json，也无 chrome-profile）。

## 三、本地防护对照

| Provider | 节流 | 配额 | 冷却分级 | 错误分诊 | 验证态 | 并发锁 |
|---|---|---|---|---|---|---|
| DeepSeek | 10s+0-5s 抖动 | **60/h + 5/5min** | ✅ 0/1/2/5/10/30/120min | ✅ code 优先 | ✅ 持续拦截 | ✅ |
| 千问 | 见 risk.ts | — | ✅ 0/1/2/5/30/60min | ✅ | ✅ | ✅ |
| Kimi | 2s + 熔断 5 次 | — | ✅ circuit breaker | ✅ | — | ✅ |
| 豆包 | 12s+0-6s 抖动 | — | ✅ 10/30/60/120 自适应 | ✅ | — | ✅ |

## 四、评估结论

### 无需调整的（防护已对齐实测）

1. **DeepSeek** — 配额/分诊/禁言识别/验证态均覆盖实测信号
2. **豆包** — 自适应冷却 + 设备隔离结论已写入文档
3. **Kimi** — 无风控，现有节流+熔断足够

### 建议调整的 2 项

#### A. 豆包缺少"小时配额"（唯一明显缺口）

| | DeepSeek | 豆包 |
|---|---|---|
| 最小间隔 | 10s | 12s ✅ |
| 抖动 | 0-5s | 0-6s ✅ |
| 小时配额 | **60** | ❌ 无 |
| 短窗口 | **5/5min** | ❌ 无 |

豆包只有间隔控制，没有总量限制。若长时间使用仍可能累积触发。
**建议**：对齐 DeepSeek，加 `40/h + 4/5min`（豆包风控更严，取更保守值）。

#### B. 千问缺少每小时配额（同上）

千问有冷却分级但无总量配额。建议加 `30/h + 3/5min`（千问要开浏览器，本身频率低）。

### 不建议做的

| 不做 | 原因 |
|---|---|
| TLS/JA3 指纹伪造 | 实测 WAF 均未拦（返回正常 JSON），零收益且破坏兼容性 |
| 升级 PoW 算法 | 实测本地求解被服务端接受，无需改动 |
| 更换架构（如浏览器托管） | DeepSeek 纯 HTTP 已通；豆包/千问本就依赖浏览器 |
| 加随机延迟 | 已有抖动；额外延迟只降低体验 |

## 五、前置条件提醒

⚠️ **豆包的 credential + marker 存在，但账号此前被 710022004 封控**。
加配额不能解除封控——需换账号或等冷却。配额只是防止"再次触发"。

⚠️ **DeepSeek 账号禁言至 2026-11-25 14:44**。同理，配额无法绕过禁言。

⇒ 加配额的价值在于**解禁后的长期使用保护**，不是当前恢复手段。

---

# 补充：WorkBuddy 评估（2026-11-18）

## 一、实时实测

| 检查 | 结果 |
|---|---|
| CN 网关 `copilot.tencent.com/v3/config` | **200** |
| Global `www.codebuddy.ai/v3/config` | **200** |
| Global `www.workbuddy.ai/v3/config` | 超时（用 codebuddy.ai 域名即可，见 upstream.ts） |
| **真实对话请求（stream）** | **HTTP 200 + 正常 SSE 流**（`glm-5.3` 返回 `收到`） |
| 凭据有效期 | 至 **2026-12-14**（有效） |

⇒ **WorkBuddy 当前无任何封控信号，完全可用。**

## 二、WorkBuddy 的封控处理能力（五家中最完善）

它有 **12 类结构化错误分类**（`UpstreamErrorKind`），比其它四家更细：

| 类型 | 含义 | 处置 |
|---|---|---|
| `hard_credit` | 积分/额度用尽（code 14018、`积分不足` 等） | 充值 |
| `soft_rate` | 账号级限流（数小时） | 等待重置 |
| `model_busy` | **模型**繁忙（不是账号） | 换模型，不换号 |
| `session_dead` | 会话失效（`Offline user session not found` / 12153） | 重新登录 |
| `policy_reject` | 内容策略（code 11140） | 换内容 |
| `account_restricted` | 账号被限制（`账号存在异常行为` / `restricted due to unusual activity`） | 换账号 |
| `channel_reject` | 通道指纹拒绝 | 换通道 |
| `model_queue` | 上游排队（带队列位置） | **明确告知不要重试**（`x-should-retry: false`） |
| `not_found` / `server` / `client` / `transport` | 其它 | 常规 |

### 相比其它四家的优势

1. **错误码表驱动**（`CREDITS_EXHAUSTED_CODE = 14018`、`CONTENT_POLICY_CODE = 11140`），不靠正则猜文本
2. **区分「模型繁忙」与「账号受限」**——这是关键：换模型 vs 换账号是完全不同的动作
3. **主动阻止无效重试**：`model_queue` 时设 `x-should-retry: false`，避免排队位置在千位时白白消耗请求
4. **双区隔离**：CN/Global 各自 baseUrl 与凭据，token 不互通

## 三、唯一可补的点：默认无抖动

```ts
function requestJitterMs(): number {
  const raw = process.env['WORKBUDDY_REQUEST_JITTER_MS']
  if (raw === undefined) return 0   // ← 默认关闭
  ...
}
```

抖动是**可选环境变量**（`WORKBUDDY_REQUEST_JITTER_MS`），默认 0。
考虑到实测无任何封控信号，**保持默认关闭是合理的**（不增加延迟）。

## 四、WorkBuddy 结论

| 项 | 结论 |
|---|---|
| 是否需要调整 | **不需要** |
| 理由 | 实测完全正常；错误分类已是五家中最完善的；抖动可选且实测无必要 |
| 与其它四家的差异 | 它是唯一有结构化错误分类 + 重试策略控制的 |

## 五、五家横向总结

| Provider | 实测可用 | 封控机制 | 本地防护 | 需调整 |
|---|---|---|---|---|
| **WorkBuddy** | ✅ 200 | 无限流信号 | 12 类错误分类（最完善） | ❌ 不需要 |
| DeepSeek | 账号禁言至 11-25 | 数美 + 禁言 | 配额 + 分诊 + 验证态 | ⚠️ 已有，等解禁 |
| 豆包 | 账号曾 710022004 | shark_admin | 自适应冷却 | ✅ 建议加配额 |
| 千问 | 需浏览器 | bx-ua + 游客限额 | 冷却分级 | ✅ 建议加配额 |
| Kimi | 无凭据 | 无风控 | 节流 + 熔断 | ❌ 不需要 |

---

# 配额补充完成（2026-11-18）

## 已实施

| Provider | 小时配额 | 5分钟窗口 | 位置 |
|---|---|---|---|
| DeepSeek | 60 | 5 | `risk.ts`（已有） |
| **豆包** | **40** | **4** | `cookie.ts`（本轮新增） |
| **千问** | **30** | **3** | `risk.ts`（本轮新增） |
| Kimi | — | — | 无风控，不需要 |
| WorkBuddy | — | — | 实测无风控信号，不需要 |

### 取值依据

- **豆包 40/h + 4/5min**：豆包实测是**账号级**封控（换 deviceId 仍 1053 字节同样错误），
  比 DeepSeek 更严，故取更保守值。
- **千问 30/h + 3/5min**：千问需开浏览器，天然频率低；且游客每会话仅 1 次问答，
  留足余量。

### 实现要点

1. **滑动窗口**：记录每次请求的精确时间戳，非固定 5 分钟对齐
2. **双层拒绝**：`reason: 'hour'` 与 `reason: 'short-window'` 分别给出不同的等待时间
3. **配额检查位置**：豆包在 `throttle()` 内（节流后、请求前）；千问在 `stream.ts` 入口
4. **千问额外补了冷却检查**：聚合版的 qwen stream 之前连 `cooldownRemainingMs` 都没调用

## 测试

| Provider | 测试数 |
|---|---|
| DeepSeek | 69 |
| 豆包 | 29（含新增 5 条配额测试） |
| 千问 | 32（含新增 4 条配额测试） |
| **合计** | **130/130 通过** |

### 测试基础设施修复

聚合仓库原先的测试从 `providers/*/dist/` 导入，但 `dist/` 被 gitignore（不存在），
导致测试无法运行。本轮统一迁移到：
- 导入 `providers/*/src/*.ts`（由 tsx 直接加载）
- `pi-auth` 从 `shared/pi-auth.ts` 导入
- `pullbatch.test.mjs` 的外部 `captures/*.json` 改为内联 fixture
- `pipeline.test.mjs` 从 `src/browser.ts` 抽取 jsCode（原从 dist）
- `package.json` 加 `test` 脚本，固定 `--test-concurrency=1`（多测试共用状态文件）

## 仍需注意（非代码可解）

| Provider | 状态 | 说明 |
|---|---|---|
| DeepSeek | 账号禁言至 **2026-11-25 14:44** | 配额无法绕过，需等待或换账号 |
| 豆包 | 账号曾 `710022004` | 同上 |

配额的价值在**解禁后的长期保护**，不是当前恢复手段。

---

# 回归测试发现的遗留问题与修复（2026-11-18）

## 回归覆盖

| 检查 | 结果 |
|---|---|
| `tsc --noEmit` | ✓ |
| 串行测试 | 130 → **132/132** |
| **并发测试**（不带 concurrency 限制） | ✓ 132/132（状态目录已隔离） |
| 构建 5 个 bundle | ✓ |
| Pi 实际加载 5 个 provider | ✓ factory 0-257ms |
| WorkBuddy 真实请求 | ✓ HTTP 200 + SSE，返回"收到" |
| 未登录 provider 错误提示 | ✓ 四家均清晰拦截并给 `/login` 指引 |
| provider ID / 状态目录冲突 | ✓ 无冲突 |
| 敏感文件 / 凭据扫描 | ✓ 干净 |

## 发现并修复的 2 个遗留问题

### 1. 配额失败白耗（三家都有）

`refundQuota()` 被定义了但**从未被调用**——死代码。

**真实影响**：千问需开浏览器，失败率较高。连续 3 次失败（浏览器启动/登录问题）
就会占满 5 分钟窗口的全部 3 次配额 → 即使问题已修复，用户 5 分钟内也无法重试。

**修复**：
| Provider | 位置 | 做法 |
|---|---|---|
| DeepSeek | `stream.ts` | `quotaConsumed` 标志 + catch 里退还（非 aborted） |
| 豆包 | `stream.ts` `throttle()` | `fn()` 抛错时 `refundQuota()` 后重抛 |
| 千问 | `stream.ts` | 同 DeepSeek 的标志位模式 |

实测：连续 3 次失败后 `shortUsed` 仍为 0，可立即重试 ✓

### 2. status 命令不显示配额（豆包 + 千问）

DeepSeek 的 `/deepseek.status` 有配额显示，豆包/千问没有——用户看不到已用次数和重置时间。

**修复**：两家的 status 命令都加上：
```
配额: 小时 N/40 · 5分钟 N/4
      小时窗口约 N 分钟后重置
```
千问还额外显示冷却状态。

## 明确未修改的项

- `markSuccess()` 不清配额（正确：防止成功刷量绕过配额）—— 三家均确认 ✓
- 无 provider ID / 状态目录冲突
- 仓库已跟踪的 112 个文件干净无敏感内容
