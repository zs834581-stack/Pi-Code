# Pi Code（RSI 版）

[English](./README.md) | **简体中文**

`pi-agent-desktop` 是一个面向 macOS、Windows 和 Linux 的本地 AI Agent 桌面应用。它将 [pi](https://github.com/earendil-works/pi) 的 Agent 能力封装成一个可独立安装的 App。

| 层 | 能力 |
|---|---|
| **RSI / RRSI** | Agent 从自己的会话中学习，把经验蒸馏成技能，并提出自我修改；这些修改只有在评测任务上回放并证明有收益后才会被采纳——全过程有门控、可审计、可回滚。 |
| **Agent 指挥台** | 多 Agent 工作区：带阶段门控的任务看板，以及由主 Agent 向子 Agent、外部 CLI Agent 派活的群聊，二者共享记忆与运行状态。 |
| **原生能力** | 原生桌面外壳、真实 PTY 终端、安全文件工作区、MCP、子 Agent 配置、通知、定时任务和平台原生主题——构建在 Pi 的会话与模型管理之上。 |

> 这是 RSI 分支：Agent 不只是执行任务——它积累经验、改进自己的技能，还能调度其他 Agent 协作完成工作，全部在本地桌面应用内完成。

## 为什么是这个分支：RSI / RRSI

在原生 Agent 之上运行着两套独立、闭环的机制：

1. **经验循环（常开）**：从完成的会话中提取经验 → 归因与评分 → 存入 `experience.jsonl` → 把最相关的经验注入未来会话的系统提示。每一轮都不增加额外的模型请求。
2. **改进管线（`/rsi-improve`，按需）**：提出对某个技能的自我修改 → 在评测任务上回放 → 以**可证明的收益**门控 → 采纳。每次运行都会产出完整报告、baseline↔candidate 对比 Diff，以及一条命令即可回滚的能力。

改进管线本身也在**递归地自我改进**：引擎会获得自身的行为对比与已确认方向作为反馈，采用双视角（通用不变量 + 领域特定）的候选构思，并能串联多轮全门控改进——即在证据制度之上再叠加一层递归自我改进（RRSI）循环。

### 经验生命周期

```text
extract → recall → credit → score → consolidate → merge → store
```

- `before_agent_start` 检索最多 `PI_RSI_IMPROVE_MAX_EXPERIENCES`（默认 ≤5）条相关经验并注入系统提示——**零额外 LLM 调用**。
- `agent_settled` 在后台以 fire-and-forget 方式提取新经验（每轮 ≤1 条，仅在出现有效信号时），从不阻塞用户的下一条消息；失败的提取进入 `pending/` 等待重试。
- `reliability = (succeeded+1)/(total+2)`，综合得分由 `weight` + `reliability` 决定；重复经验在 `PI_RSI_MERGE_THRESHOLD` 之上合并。
- 经验写入或导出前会脱敏 API Key、JWT、Bearer token、邮箱和本机用户路径等敏感信息。

### 门控改进管线

```text
propose → replay → gate → promote   （每一步都可回滚）
```

- **评测集**（`~/.pi/agent/rsi/evals/*.jsonl`）：可手工编写，也可在会话右键菜单中把任意已完成的会话固化为回归用例（`autoRubric` 会从会话最终答案草拟 `model_rubric`）。每条用例带有 `train | gate | sealed` 的 `split` 标记。
- **回放**：以 `PI_RSI_EVAL_RUNS` 次 rollout（默认 3）在评测集上运行候选，受调用次数/超时上限约束；优先使用配置的 `pi` CLI 或内置 CLI，否则通过 pi SDK 在当前进程内回放。
- **门控**（`decideImprovement`）：检查 `minCases`、`minRuns`、可度量收益、胜出比例和回归上限。`tasks === 0` 时拒绝采纳——没有评测用例，就不做自我修改。
- **采纳**：写入 `improvements/<id>/`，包含 `report.json`、`baseline.*`、`candidate.*`、`applied.json`。设置面板会渲染 Diff、门控理由和每次运行的回滚按钮。

项目技能（`<cwd>/.pi/skills/<name>/SKILL.md`）中，只有 `<!-- rsi:begin -->` 与 `<!-- rsi:end -->` 之间的文本可被改写；标记块之外人工编写的内容逐字节保留。

### 可信收益——可信度保障（R8/R9/R10）

一次运行的收益必须真实才有意义。三项源自 RSIHub 的保障让采纳结果可信：

- **R8 — sealed 评测划分**：`sealed` 用例会回放并单独报告（`sealedSummary`），但**永不参与门控**——因此被留出集上的回归不会被掩盖，仅在反馈集上的收益也不会被误当成泛化能力。
- **R9 — 运行溯源**：每份报告都带有 `identity`（评测集/门控哈希、评判模型、运行时）。identity 不同的报告会被标记为不可直接比较。
- **R10 — 噪声基线**：`PI_RSI_EVAL_CONTROL_RUNS` 会回放**未修改**的技能以测量运行间波动；收益低于 `2σ` 即被判为噪声（未改动的 Agent 通常有 12–18.9% 的波动）。

### 韧性——冻结评测器、声明式改动面、候选谱系（R11–R13）

- **R13 — 冻结评测器**：用例一旦标记为 `sealed`，其文本、评分规则和划分即只读（内容校验和 + 锁 + 唯一写入口）。冲突写入返回 **403**，若 sealed 集合被篡改则改进直接中止——无法再通过悄悄放宽门控输入来"制造"收益。
- **R12 — 声明改动面 + 护栏**：候选被限制在声明的改动面内，近似重复的候选会被跳过。护栏在 `force` 强制覆盖**之前**检查，因此无法被强制覆盖绕过。
- **R11 — 候选谱系**：`lineage.json` 把每次运行记录为一个节点（父 id、版本、候选哈希、门控结果），推导当前冠军并构建无环的演化树。新运行可从指定父节点的候选分叉。

### 反馈与递归缩放（借鉴 Harness2 论文）

受《Harness2: Recursive Agent Harnessing》论文启发，五项可选机制在不削弱证据制度的前提下打磨改进器：

- **双视角构思（scoping）**：proposer 分别考虑跨领域通用缺陷（invariant）和当前任务领域缺陷（domain）。
- **行为对比（behavioral contrast）**：把无任务文本的改进前后结果信号作为正面证据反馈给下一轮。
- **递归轮次（recursionDepth 1–5）**：串联多个全门控改进步骤，遇到未采纳即停止。
- **匿名选择**：仅按分数选出最佳轮次，不暴露来源标识。
- **采纳 ≠ 最优**：报告把被采纳的改动标注为"由门控选中，并非已证明最优"。

这些逻辑全部位于 `lib/rsi-recursion.ts`（fork 层）；默认单轮管线保持不变。

### 观测、自动学习与定时任务

- **经验健康度（R2）**：设置 › RSI 中展示采纳率/成功率、新鲜度分布、"僵尸"经验（被检索却从未采用，可一键归档）以及最佳/最差转化经验。
- **事件驱动自动学习（R7）**：由 `agent_settled` 或 `session_shutdown` 触发 consolidate / improve / eval-solidify，受冷却时间 / 每日上限 / `requireEvals` 约束。
- **定时 RSI 任务**：任务可无界面运行 consolidate / extract / improve（`rsiIntent`），不创建会话、不在提示词上花费 token。
- **技能骨架（A3）**：把已验证的经验蒸馏为项目 `SKILL.md`（写入前可预览；重新生成只改托管块）。
- **经验库可迁移（R6）**：把整个经验库导出/导入为 JSON/JSONL（merge 或 replace，支持 `dryRun` 预览）。

### RSI 数据存放在哪里

所有数据位于 `PI_RSI_DIR`（默认 `~/.pi/agent/rsi`）：`experience.jsonl`、`archive/`、`evals/`、`improvements/<id>/`、`pending/`、`lineage.json`，以及配置 `rsi-config.json`（文件值优先于环境变量）。全部可在**设置 › RSI** 中管理。

**命令**：`/rsi-status`、`/rsi-remember`、`/rsi-credit`、`/rsi-extract`、`/rsi-consolidate`、`/rsi-improve`。
**工具**：`rsi_remember`（保存经验）、`rsi_recall`（跨所有项目检索经验）。
**开发检查**：`npm run rsi:smoke`（proposal-only，无需模型/CLI）、`npm run test:e2e:rsi`（全闭环 E2E）、`npm run rsi:sync:check`（vendored 引擎完整性）、`npm run lint:rsi`。

`lib/pi-rsi/` 是通过 `rsi:sync` 与已记录补丁管理的上游副本（`UPSTREAM.md`）；所有仅本分支的行为都在 `lib/rsi-*.ts`。不要在同一项目中再安装一份 pi-rsi——重复注册命令不受支持。

完整设计记录见 [`docs/agents/rsi.md`](./docs/agents/rsi.md) 与 [`rsi-roadmap.md`](./docs/agents/rsi-roadmap.md)（R1–R13 已全部完成）。

## Agent 指挥台：编排与群聊

**Agent 指挥台**是本分支的多 Agent 工作区，从侧栏进入，两个 tab 共享同一份 mission / 会话家族数据：

- **看板**：带阶段、测试与提交门控的任务流水线。
- **群聊**：把主 Agent、子 Agent 和外部 CLI Agent 合并在一条消息流里，工作时显示活动气泡。

### 一次任务如何运行

```text
澄清 → 拆解 → 阶段（develop → test，或自定义阶段） → 门控 → 提交
             ↑                                  │
             └──── 测试失败 → 修复任务 ──────────┘
```

1. **派发前澄清**：先把目标提炼为最多 3 个问题，回答合并回目标。看板和群聊的「规划派发」都走这一步。
2. **拆解**：显式任务优先，其次是 LLM 拆解，最后是机械降级。每个任务带一个角色；`ext:<名称>` 会派给外部 CLI Agent。
3. **审阅计划**：派发卡片可修改描述、切换角色、增删任务、填写自定义阶段，格式为 `名称 | 类型 | 完成标准 | manual`。`manual` 阶段会暂停等待你确认后再继续。
4. **过程可控**：可暂停、继续、停止或修改目标；`修改目标` 会保留已完成任务。长时间无进展的任务会被标记为停滞（默认：60 分钟预算内连续 10 分钟无变化），而不是静默重试。
5. **测试 → 修复 → 复测**：测试失败会按责任角色生成修复任务并复测，最多 3 轮；"测试没跑成"和"产品缺陷"分开处理。提交默认需手动确认，也可勾选测试通过后自动提交。

mission 持久化在 `~/.pi/agent/orchestrator/missions.json`（可用 `PI_WEB_ORCHESTRATOR_DIR` 覆盖）：原子写、保留 7 天 / 最多 200 条，重启时把中断的运行对账为 interrupted。看板是这份存储的实时视图——重启 App 后任务仍在。

### 群聊

- 普通消息发给主 Agent；`@角色` 则把任务指派给指定成员，或续聊该成员。主 Agent 自己拆解目标并派发计划。
- 消息流合并主 Agent、子 Agent 和外部 Agent 的发言；成员思考、调用工具时显示活动气泡。
- **成员连续性**：同一批任务里某角色只有一件事时，会续聊该成员上次会话，成员记得之前做过什么。并行任务和测试任务仍各自新建。
- **群级记忆**：每个群保留 `~/.pi/agent/groups/<id>/MEMORY.md`（可用 `PI_WEB_GROUPS_DIR` 覆盖）。完成的 mission 会追加简短摘要；新派发时注入最多 2,000 字符，让成员知道这个群之前做过什么。
- **引用对话**：可把另一群/会话的最近几条消息作为上下文附在当前消息上，不必切走；引用读取失败不会阻断发送。

### 外部 CLI Agent

本地 CLI Agent 可作为 `ext:<名称>` 角色参与任务。内置预设覆盖 opencode、codex、deepseek、kimi、claude、qwen、doubao、grok、workbuddy 和 desktop-bridge；自定义命令支持 `{task}`、`{cwd}`、`{model}` 占位符与 JSON/NDJSON 输出。可在全局（`~/.pi/agent/external-agents.json`）或项目（`<cwd>/.pi/external-agents.json`）配置，入口在**设置 › Agents › 外部 Agent**；运行记录保存在 `~/.pi/agent/external-runs.json`。

指挥台由 HTTP API 支撑（`/api/mission-control`、`/api/orchestrate`、`/api/orchestrate/{grill,control,commit}`、`/api/group-chat`、`/api/group-chat/{plan,action}`、`/api/external-agents`），脚本和 UI 访问的是同一份数据。

## 原生能力

本分支把 Pi 放进 Tauri 桌面外壳，并在周围保持本地优先的边界。

- **桌面外壳**：原生窗口状态、系统托盘、开机自启、原生对话框、剪贴板、外部链接打开、通知和签名升级。本地构建不注册正式更新器。
- **真实终端**：内置 PTY 终端（node-pty + xterm.js），可配置默认 shell、终端主题、tab 和扩展按键——不只是聊天输入框。
- **文件工作区**：浏览项目树、切换 Git worktree，预览源码、Diff、Markdown、图片、音频、PDF 和 DOCX；内联 HTML/SVG/React 工件在沙箱运行时里预览。
- **MCP**：可从 `~/.pi/agent/mcp.json` 或项目 `.pi/mcp.json` 接入 MCP Server，带项目信任门控与应用内登录流程；子 Agent 角色可独立选择是否启用 MCP 和 Code 模式。
- **子 Agent**：内置 `general-purpose` / `explore` / `plan` 角色和自定义角色，可限定工具、技能和扩展；切换器展示整个 Agent 家族的耗时、token 和成本，子 Agent 可在侧边 tab 打开。
- **定时任务**：每小时、每天、每周、五段 cron + 时区或仅一次；错过的运行补跑一次，可在 App 开启期间无界面执行（包括 RSI 任务）。
- **原生主题与语言**：跟随系统 / 浅色 / 深色三态主题 + 系统强调色，按平台呈现设置面板（macOS 工具栏、Windows Fluent、Linux GNOME），支持本机安装字体与 en / zh-CN / zh-TW 三种界面语言。所有 fork 样式集中在 `app/native-theme.css`，上游 CSS 保持逐字节一致并在每次测试时校验哈希。
- **安全**：数据默认留在本地；文件 API 仅限当前会话、所选项目和显式授权目录，并阻止 `..` 与符号链接逃逸。桌面 API 有 token 与回环校验，LAN 模式要求 `PI_WEB_PASSWORD`，Tauri 外壳启用 CSP 与 capability 白名单。
- **内置网页访问**：`pi-web-access` 技能与扩展让 Agent 在 App 内访问网页。

## 内置包

首次运行时内置到 Pi 数据目录：`superpowers`（工作流技能）、`pi-provider-all`（Kimi、Doubao、Qwen、DeepSeek、WorkBuddy 五合一 Provider 扩展，支持应用内登录）、`pi-web-access`（网页访问技能 + 扩展）。

## 基础会话体验（来自 Pi / pi-web）

fork 层之下是原本的 Pi 桌面体验：

- 按项目浏览和继续历史 Pi 会话，无需查找终端历史或 `.jsonl` 文件。
- 与 Agent 实时对话，查看思考、工具调用、上下文用量、成本和压缩状态；可从任意历史消息继续分支或 Fork 成新会话。
- 管理模型、OAuth/API Key、自定义模型、Skills 和 Plugins。
- 深色模式、会话自动命名、完成提示音、运行状态恢复和应用内签名升级。

![Pi Code 浅色模式界面](./docs/screenshots/pi-agent-light.webp)

![Pi Code 深色模式界面](./docs/screenshots/pi-agent-dark.webp)

**[⬇️ 下载 Pi Agent（macOS / Windows / Linux）](https://github.com/abcwyc/pi-agent-desktop/releases)**

项目仓库：[abcwyc/pi-agent-desktop](https://github.com/abcwyc/pi-agent-desktop)

## 安装与使用

### 安装桌面 App

上游基础 App 的构建可从 [GitHub Releases](https://github.com/abcwyc/pi-agent-desktop/releases) 下载（不含本分支的 RSI / 指挥台能力）。要构建包含全部能力的本分支，请使用下方的[本地开发](#本地开发)；本地构建对应 `v0.9.4` 源码分支。

- Mac：Apple Silicon 下载 `aarch64.dmg`，Intel 芯片下载 `x64.dmg`，打开后拖入 `Applications`。Intel 版从 0.8.5 起提供。
- 使用 [Homebrew](https://brew.sh) 的 Mac（首次需添加 tap）：

  ```bash
  brew tap zs834581-stack/pi-agent-desktop-rsi https://github.com/zs834581-stack/pi-agent-desktop-rsi
  brew install --cask pi-agent
  ```

  App 会在设置中自行升级，因此 `brew upgrade` 默认不处理它（除非加 `--greedy`）；`brew uninstall --cask --zap pi-agent` 会保留 `~/.pi`。
- Linux x64：用包管理器安装 `.deb`；社区 Flatpak 见 [flatpark.org](https://flatpark.org/apps/io.github.abcwyc.pi-agent-desktop/)。
- Windows x64：运行 `x64-setup.exe`（缺失时会自动安装 WebView2）。

正式 Release 支持 macOS 11+（Apple Silicon / Intel）、Windows 10/11 x64，以及 WebKitGTK 4.1 + GTK 3 的 Linux x64。桌面包内含 Next.js 服务、Node.js runtime 和 Pi SDK，无需另装 Node.js 或启动 Web Server。

> 安装 Pi Code 后即可使用 App 内的 Agent 能力；它不会在系统全局安装 `pi` 命令。如需在终端使用 Pi CLI，请按 [pi 项目](https://github.com/earendil-works/pi) 单独安装。

> **macOS 首次打开被拦截**（未签名/公证）：在「系统设置 › 隐私与安全性」中点「仍要打开」，或执行 `xattr -dr com.apple.quarantine "/Applications/Pi Code.app"`。

### 使用现有 Pi 数据

Pi Code 默认读取 `~/.pi/agent/`，会话位于 `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`。已会话、模型和认证会自动继承；可用 `PI_CODING_AGENT_DIR` 指向其他目录。密钥和会话数据保留在本机；文件浏览 API 仅限当前会话、所选项目和显式授权目录。

## 配置（`PI_RSI_*` 摘要）

- 数据/模型：`PI_RSI_DIR`、`PI_RSI_MODEL`、`PI_RSI_SKILL`、`PI_RSI_PI_BIN`。
- 经验循环：`PI_RSI_AUTO_EXTRACT`（`off|signal|always`，默认 `signal`）、`PI_RSI_MAX_ACTIVE`、`PI_RSI_MERGE_THRESHOLD`、`maintenance.autoRetryPending`。
- 评测/改进：`PI_RSI_EVAL_RUNS`、`PI_RSI_EVAL_MAX_CALLS`、`PI_RSI_IMPROVE_MAX_EXPERIENCES`。
- 可信度：`PI_RSI_EVAL_CONTROL_RUNS`（噪声基线，默认 `0`）。
- 门控：`PI_RSI_GATE_MIN_CASES`、`PI_RSI_GATE_MIN_GAIN`、`PI_RSI_GATE_MIN_WIN_FRACTION`、`PI_RSI_GATE_MAX_REGRESSIONS`。
- 指挥台数据：`PI_WEB_ORCHESTRATOR_DIR`（mission）、`PI_WEB_GROUPS_DIR`（群记忆）；默认都在 `~/.pi/agent/` 下。

RSI 配置可在**设置 › RSI** 中编辑（`rsi-config.json` 文件值优先于环境变量）。

## 版本检查与升级

Pi Code 最多每天检查一次以下仓库的最新稳定 Release（关掉的提醒随后七天内不再出现）：

- `zs834581-stack/pi-agent-desktop-rsi`
- `earendil-works/pi`
- `agegr/pi-web`

版本与升级规则如下：

1. `pi-agent-desktop` 一旦存在 Release，就以最新稳定 Release 作为可升级版本来源。
2. 三个组件中任意一个版本落后，设置中的统一升级按钮都会启用。
3. 如果多个组件需要更新，发布自动化按 `pi → pi-web → pi-agent-desktop` 的顺序同步和验证。
4. 用户侧不会修改已安装 App 内的单个 JavaScript 包，而是下载一个同时包含三个最新版组件的完整签名 App。
5. 安装完成后 App 自动重启，使三个组件一次性进入同一个经过验证的发布状态。

这种方式可以保持桌面安装包的组件一致性，也能避免独立替换 `pi` 或 `pi-web` 导致运行时不兼容。

如果上游新版已经被检测到，但包含该版本的签名 `pi-agent-desktop` Release 尚未发布，设置页会提示暂时没有可安装的签名整包；App 不会退回到下载未签名文件或局部覆盖依赖。

更完整的同步、签名和 Release 配置见 [桌面升级与发布说明](./docs/desktop-updates.md)。

## HTTP 代理

开启**设置 › 通用 › 网络代理**并填入如 `http://127.0.0.1:7890`，即可让本 App 的出站请求走 HTTP(S) 代理；其他 App 保持直连。`localhost`/`127.0.0.1` 始终绕过代理，「测试连接」可验证可用性。配置保存在 `~/.pi/agent/pi-web/settings.json`（`networkProxy`）。关闭时仍遵循标准 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` 变量和 pi 的 `httpProxy`。

## 错误报告与使用情况

为了在后续版本中修复问题，应用会发送脱敏后的错误报告，并附带匿名的功能使用次数。默认开启，可以在 **设置 › 常规 › 隐私 › 发送错误报告与使用情况** 中关闭。

发送的内容（每个已结束的自然日最多一次，发往 `https://pi-telemetry.348580.xyz`）：

- **错误**：服务端和页面中未被捕获的错误，包括错误类型、错误信息的第一行、调用栈、发生位置（路由模式或页面名），以及当天的次数和首次、末次发生时间。路径只保留应用自身的文件（`node_modules/…`、`.next/…`、`<app>/…`）；其余路径、家目录、URL 查询参数、邮箱地址以及任何像密钥或令牌的内容，在保存前都会被替换掉。
- **功能使用次数**：按天统计，例如 `cmd.prompt: 12`、`session.new.project: 2`、`page.tasks: 1`、`settings.mcp: 1`。
- 一个随机安装 ID（在本机生成，不关联任何账号或设备序列号）、应用版本、操作系统与 CPU 架构，以及是桌面版还是 Web 服务。

绝不发送：对话、提示词、回复、文件名或文件内容、项目名、模型名、API 密钥，以及你的 IP 地址（接收端不保存）。

待发送的报告保存在 `~/.pi/agent/pi-web/telemetry.json`（最多 14 天），关闭开关会立即删除。在环境变量中设置 `DO_NOT_TRACK=1` 或 `PI_WEB_TELEMETRY=0` 可在该机器上关闭；`CI` 环境下也会自动关闭。

## 本地开发

### 环境要求

- macOS 11+（Apple Silicon 或 Intel）、Windows 10/11 x64，或使用 WebKitGTK 4.1 和 GTK 3 的 Linux x64
- Node.js 22（推荐）
- npm
- Rust 1.85+
- macOS：Xcode Command Line Tools
- Windows：Microsoft C++ Build Tools 与 WebView2

### 启动 Web 开发服务器

```bash
npm install && npm run dev          # 开发服务 http://localhost:30141
npm run desktop:dev                 # 在原生 Tauri 窗口中打开
npm test && npm run lint            # 测试（含 RSI + components）与 lint（含 rsi:sync:check、lint:rsi）
```

`npm run dev` / `npm start` 仅监听 `127.0.0.1`。LAN 模式（`dev:lan`、`start:lan`）监听所有网卡——**请先设置 `PI_WEB_PASSWORD`**，因为能访问该端口的人将获得与你相同的 Shell/文件权限。详见 [Web profile](./docs/web-profile.md)。

```bash
npm run desktop:build               # .app/.dmg、NSIS -setup.exe 或 .deb
```

本地构建不会注册正式更新器；正式发布通过 GitHub Actions 注入更新公钥并签名。

## 版本检查与升级

App 最多每七天检查一次**本分支仓库**（`zs834581-stack/pi-agent-desktop-rsi`）的最新 Release，仅当安装版本落后时升级按钮才启用。升级下载一个完整的签名包（而非逐个替换 JS 包）并重启，保证 `pi → pi-web → pi-agent-desktop` 版本一致。详见 [桌面更新与发布](./docs/desktop-updates.md)。

## 上游同步与发布

`.github/workflows/` 中的自动化：

- `component-updates.yml`：每日检查 `pi` 与 `pi-web`，在合并前把上游改动与本分支拥有的文件（`scripts/fork-ownership.json`）取交集并跑完整门禁。高风险重叠会开 PR 而非自动发布。
- `release.yml`：为 Apple Silicon、Intel Mac、Linux x64 和 Windows x64 串行构建签名包；在签名、`latest.json` 和组件清单全部上传前，Release 保持草稿状态。

# TypeScript
node_modules/.bin/tsc --noEmit

# ESLint 与品牌保护测试
npm run lint

# 与 pi-web 上游的偏离度：区分「样式类」与「结构类」改动
npm run drift

# Rust/Tauri
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings

# 检查打包组件是否与最新稳定 Release 一致
npm run release:verify
```

`release:verify` 会访问 GitHub，并要求内置的 `pi`、`pi-web` 精确匹配各自最新稳定 Release，同时检查组件清单是否与实际依赖一致。

## 桌面打包

```bash
npm run desktop:build
```

桌面构建流程会：

1. 在隔离目录中生成 Next.js standalone 服务。
2. 打包当前架构的 Node.js runtime。
3. 将服务和运行时作为 Tauri Resources 放入 App。
4. 为 Apple Silicon 和 Intel Mac 生成 `.app`、`.dmg` 和 updater 产物；在 Windows x64 上生成 NSIS `-setup.exe` 和 updater 产物。

本地构建默认不注册生产 updater，不能接受正式更新。正式 Release 必须通过 GitHub Actions 注入 updater 公钥，并使用对应私钥签名。

## 上游同步与 Release

仓库包含两条串联的自动化工作流：

- [`component-updates.yml`](./.github/workflows/component-updates.yml)：运行时检查 `pi` 和 `pi-web` 的稳定 Release（手动触发，没有定时计划）。发现新版后，**先**把上游改动集与 [`scripts/fork-ownership.json`](./scripts/fork-ownership.json) 记录的「本仓库改过的上游文件」求交集，上游改动如果碰到本仓库改过、但清单里没登记的文件，也算有交集，清单过时时会要求审核而不是直接放行。然后合并 Tag、更新依赖和组件清单，并运行完整门禁（`npm test`、`tsc`、`lint`、真实 standalone 构建）。
  - 交集为空 → 直接推送到 `main`；发版仍需手动运行 `release.yml`；
  - 命中高/中风险文件 → 推送 `sync/pi-web-<tag>` 分支并开 PR，附上边界报告，**不**触发发布。合并该 PR 才会发版。
- [`release.yml`](./.github/workflows/release.yml)：手动触发后，串行构建 Apple Silicon (`aarch64`) DMG、Intel Mac (`x64`) DMG（在 Apple Silicon runner 上用 x64 Node 交叉编译）、Linux x64 `.deb` 和 Windows x64 NSIS `-setup.exe`。Release 在所有平台的 updater 签名文件、`latest.json` 和组件清单全部上传完成前保持草稿状态 —— `manifest` job 依赖**整个**构建矩阵，任一平台失败就不会转正。构建失败会创建/更新 `release-failure` Issue。

上游同步使用 Git 合并，因此本仓库维护的 Pi Agent 品牌、设置入口和升级逻辑会作为本地修改保留。合并冲突会让工作流停止——这是安全的失败方式。真正危险的是**无冲突但语义错误**的合并：上游改了本仓库也改过的区域，Git 干净地合上了，测试也全绿。上面的边界求交就是为此设置的，规则见 [维护边界说明](./docs/ownership-boundaries.md)。

同步失败会自动创建/更新 `component-sync-failure` Issue，不会静默积压。

正式发布前需要配置：

- Tauri updater 公私钥；
- 面向外部用户分发时所需的 Apple Developer ID 签名和公证；
- 面向 Windows 外部用户分发时建议配置 Authenticode 代码签名证书；未签名的 `.exe` 可能触发 SmartScreen 提示。

## 项目结构

```text
app/
  api/                  Next.js API：Agent、会话、模型、文件和更新检查
components/             页面、聊天、侧边栏、设置和版本提醒
hooks/                  会话流、音频、拖放、主题等客户端状态
lib/                    AgentSession、HTTP 代理、会话读取、文件安全和升级逻辑
scripts/                桌面打包、组件版本同步和 Release 校验脚本
src-tauri/
  capabilities/         Tauri 权限配置
  resources/            桌面资源与组件版本清单
  src/                   桌面窗口、本地服务和 updater 注册
.github/workflows/      组件同步与桌面 Release 自动化
instrumentation.ts     Next.js 服务端 HTTP 代理初始化
lib/pi-rsi/            vendored RSI 引擎（extension、extract/credit/score/consolidate/merge、improve/*）
lib/rsi-*.ts           fork 层：config、API、jobs、UI、guardrail、genealogy、sealed-lock、recursion 等
lib/orchestrator*.ts   mission 流水线：拆解、阶段/门控、控制、澄清、持久化
lib/group-*.ts         群聊、群记忆与角色解析
lib/session-quote.ts   对话引用
lib/external-agent*.ts 外部 CLI Agent 预设、配置与运行器
lib/mcp-*.ts           MCP host/配置/导入与信任门控
lib/terminal-*.ts      PTY 终端、shell/主题设置
lib/scheduled-tasks/   定时任务，含无界面 rsi-runner.ts
app/api/rsi/**         RSI HTTP API：status、config、evals、improvements、observe、export/import、lineage
app/api/orchestrate/** mission control、澄清、控制、提交
app/api/group-chat/**  群计划、动作与历史
components/Rsi*.tsx             设置 › RSI 面板及其子区块
components/agent-console/       Agent 指挥台（看板 + 群聊 tab）
components/mission-control/     mission 看板与编排面板
components/group-chat/          群聊、派发计划卡片、活动气泡
```

## 相关文档

- [RSI 设计与实现记录](./docs/agents/rsi.md) · [RSI 路线图（R1–R13）](./docs/agents/rsi-roadmap.md)
- [原生主题与视觉层](./docs/native-theme.zh-CN.md) · [所有权边界](./docs/ownership-boundaries.md)
- [桌面更新](./docs/desktop-updates.md) · [Git worktrees](./docs/worktrees.zh-CN.md) · [Web profile](./docs/web-profile.md)
- [Pi 会话与项目架构](./AGENTS.md)

## 致谢与许可

RSI/RRSI、Agent 指挥台（编排、群聊、外部 Agent）以及原生桌面/主题层都是 `pi-agent-desktop` 之上的 fork 新增能力。核心 Agent 与 Web 界面来自 [earendil-works/pi](https://github.com/earendil-works/pi) 和 [agegr/pi-web](https://github.com/agegr/pi-web)，桌面集成来自 `pi-agent-desktop`；递归 harness 机制受 *Harness2* 论文启发。感谢这些项目及其贡献者。

仓库根目录下的代码采用 MIT 许可（[`LICENSE`](./LICENSE)）；内置的组件代码与依赖仍遵循各自仓库的许可。
