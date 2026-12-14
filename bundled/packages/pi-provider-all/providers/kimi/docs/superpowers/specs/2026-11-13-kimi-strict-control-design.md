# Kimi 最严格封控规避策略（路线 A：静默守规矩型）

## 背景与意图

Kimi 网关当前无活跃封控（实测：最小头即 200、无 UA 校验、无频控头、无设备绑定）。
但抓包显示官方桌面端 chat 带一整套 `x-msh-*` 指纹头，其中 `shield-data` 是动态反篡改
签名。为"随时可能被封"做最坏打算，把请求塑形成**反欺诈最敏感的两类异常的反面**：

1. **身份跳变**：请求间 device-id / session-id 突然变化（最易触发反欺诈）。
2. **突发流量**：并发猛打、零间隔、失败后狂刷。

路线 A 选择**不伪造**任何无法稳定复刻的字段（`shield-data` 算错反而更可疑），只做两件事：
- **恒定身份**：所有请求用从本机凭据派生的**固定** msh 头（来自 web JWT 的 `device_id`/`ssid`/`sub`，版本号固定）。
- **节流守规**：客户端并发≤1（默认）、请求间抖动退避、429/401 指数退避、失败后停止猛刷。

## 目标

- 请求头携带稳定的 kimi 桌面端身份（UA、x-msh-version、device-id、session-id、traffic-id、x-language、r-timezone），但不含动态 `shield-data`。
- 客户端节流：单并发队列 + 最小间隔抖动 + 指数退避 + 失败熔断。
- key 失效（401/rotation）时给出精准提示，并在下次请求重新读取（自愈），不狂刷。

## 非目标（anti-goals）

- 不算、不伪造 `x-msh-shield-data`（动态反篡改签名，逆向成本高且算错更危险）。
- 不引入多 key 池 / 账号轮换（当前为单一 daimon key，超出本次范围）。
- 不伪装成更高频的"更像官方"——节流本身才是最大的封控规避。

## 约束

- 身份字段必须从本机凭据派生（web JWT 的 `device_id`/`ssid`/`sub`），**长期稳定**，不在进程内变化。
- 不影响正常对话体验：节流参数保守且不阻断单次交互。
- 保持"只读桌面端凭据"的安全模型，不写任何文件。

## 实现要点（供计划细化）

1. **`src/identity.ts`**（新增）：从 web JWT 读取 `device_id`/`ssid`/`sub`/`region`，
   导出 `kimiStaticHeaders()`：固定 `x-msh-version: <ver>`、`x-msh-device-id`、
   `x-msh-session-id`、`x-msh-platform: windows`、`x-traffic-id`（=userId）、
   `x-language: zh-CN`、`r-timezone: Asia/Shanghai`。version 取抓包值或固定常量。
2. **`src/upstream.ts`**：把 `chatHeaders` 合并 `kimiStaticHeaders()` + `Bearer sk-kimi`。
   （保留 `KIMI_CODE_API_KEY` 兜底。）
3. **`src/throttle.ts`**（新增）：单并发信号量 + 最小间隔（**默认 2000ms**，±抖动）+ 指数退避
   （429/5xx/401：base 500ms，上限 ~8s，连续失败熔断 N 次后报错而非续刷）。
   **默认保守档，所有参数经环境变量可配**：
   `KIMI_MIN_INTERVAL_MS`（默认 2000）、`KIMI_BACKOFF_BASE_MS`（500）、
   `KIMI_BACKOFF_MAX_MS`（8000）、`KIMI_CIRCUIT_TRIP_FAILURES`（如 5）、`KIMI_MAX_CONCURRENCY`（1）。
4. **`src/stream.ts`**：`createKimiStream` 经 throttle 发请求；401 视为 key 失效（清除缓存、
   提示"重开 Kimi 桌面端重新 provision"），不再重试狂打。
5. **`src/index.ts`**：`/kimi.status` 补"若 key 失效：重开 Kimi 桌面端"提示；
   throttle 失败信息明确化。

## 验证

- typecheck + esbuild 通过。
- 活体：单请求仍 200；节流参数生效（连续请求间隔≥2000ms）；401 时给出精准提示而非狂刷。
- 不依赖"无封控"现状——即便 Kimi 未来加设备/频控，恒定身份 + 节流仍站得住。
