# Pi Agent（RSI 版）

[English](./README.md) | **简体中文**

一个面向 macOS 和 Windows 的本地 AI Agent 桌面应用——**内置递归自我改进（RSI/RRSI）能力**。它把 [pi](https://github.com/earendil-works/pi) 封装成可独立安装的 App，并在其之上加入一层 fork 子系统，让 Agent 能够**从自己的会话中学习、改进自己的技能**，整个过程有门控、可审计、可回滚。

> 这是 RSI 分支：Agent 不只是执行任务——它积累经验、把经验蒸馏成技能，并提出自我修改；这些修改只有在评测任务上回放并证明有收益后才会被采纳。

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

## 内置包

首次运行时内置到 Pi 数据目录：`superpowers`（工作流技能）、`pi-provider-all`（Kimi、Doubao、Qwen、DeepSeek、WorkBuddy 五合一 Provider 扩展，支持应用内登录）、`pi-web-access`（网页访问技能 + 扩展）。

## 基础 App 能力（来自 Pi / pi-web）

RSI 层运行在一个功能完整的 Pi 桌面之上：

- 按项目浏览和继续历史 Pi 会话，无需查找终端历史或 `.jsonl` 文件。
- 在桌面窗口中与 Agent 实时对话，查看思考、工具调用、上下文用量、成本和压缩状态；可从任意历史消息继续分支或 Fork 成新会话。
- 管理模型、OAuth/API Key、自定义模型、Skills 和 Plugins。
- 在侧边栏切换 Git worktree；预览源码、Diff、Markdown、图片、音频、PDF 和 DOCX。
- 在沙箱运行时中预览内联 HTML/SVG/React 工件。
- 定时任务：按每小时、每天、每周、cron 或仅一次运行；App 开启期间（窗口隐藏也算）会执行。
- 深色模式、会话自动命名、完成提示音、运行状态恢复，以及应用内签名升级。

![Pi Agent 浅色模式界面](./docs/screenshots/pi-agent-light.webp)

![Pi Agent 深色模式界面](./docs/screenshots/pi-agent-dark.webp)

**[⬇️ 下载 Pi Agent（macOS / Windows）](https://github.com/abcwyc/pi-agent-desktop/releases)**

项目仓库：[abcwyc/pi-agent-desktop](https://github.com/abcwyc/pi-agent-desktop)

## 安装与使用

### 安装桌面 App

发布版本可从 [GitHub Releases](https://github.com/abcwyc/pi-agent-desktop/releases) 下载：

- Mac：Apple Silicon 下载 `aarch64.dmg`，Intel 芯片下载 `x64.dmg`，打开后拖入 `Applications`。Intel 版从 0.8.5 起提供。
- 使用 [Homebrew](https://brew.sh) 的 Mac（首次需添加 tap）：

  ```bash
  brew tap abcwyc/pi-agent-desktop https://github.com/abcwyc/pi-agent-desktop
  brew install --cask pi-agent
  ```

  App 会在设置中自行升级，因此 `brew upgrade` 默认不处理它（除非加 `--greedy`）；`brew uninstall --cask --zap pi-agent` 会保留 `~/.pi`。
- Linux x64：用包管理器安装 `.deb`；社区 Flatpak 见 [flatpark.org](https://flatpark.org/apps/io.github.abcwyc.pi-agent-desktop/)。
- Windows x64：运行 `x64-setup.exe`（缺失时会自动安装 WebView2）。

正式 Release 支持 macOS 11+（Apple Silicon / Intel）、Windows 10/11 x64，以及 WebKitGTK 4.1 + GTK 3 的 Linux x64。桌面包内含 Next.js 服务、Node.js runtime 和 Pi SDK，无需另装 Node.js 或启动 Web Server。

> 安装 Pi Agent 后即可使用 App 内的 Agent 能力；它不会在系统全局安装 `pi` 命令。如需在终端使用 Pi CLI，请按 [pi 项目](https://github.com/earendil-works/pi) 单独安装。

> **macOS 首次打开被拦截**（未签名/公证）：在「系统设置 › 隐私与安全性」中点「仍要打开」，或执行 `xattr -dr com.apple.quarantine "/Applications/Pi Agent.app"`。

### 使用现有 Pi 数据

Pi Agent 默认读取 `~/.pi/agent/`，会话位于 `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`。已会话、模型和认证会自动继承；可用 `PI_CODING_AGENT_DIR` 指向其他目录。密钥和会话数据保留在本机；文件浏览 API 仅限当前会话、所选项目和显式授权目录。

## 配置（`PI_RSI_*` 摘要）

- 数据/模型：`PI_RSI_DIR`、`PI_RSI_MODEL`、`PI_RSI_SKILL`、`PI_RSI_PI_BIN`。
- 经验循环：`PI_RSI_AUTO_EXTRACT`（`off|signal|always`，默认 `signal`）、`PI_RSI_MAX_ACTIVE`、`PI_RSI_MERGE_THRESHOLD`、`maintenance.autoRetryPending`。
- 评测/改进：`PI_RSI_EVAL_RUNS`、`PI_RSI_EVAL_MAX_CALLS`、`PI_RSI_IMPROVE_MAX_EXPERIENCES`。
- 可信度：`PI_RSI_EVAL_CONTROL_RUNS`（噪声基线，默认 `0`）。
- 门控：`PI_RSI_GATE_MIN_CASES`、`PI_RSI_GATE_MIN_GAIN`、`PI_RSI_GATE_MIN_WIN_FRACTION`、`PI_RSI_GATE_MAX_REGRESSIONS`。

全部配置可在**设置 › RSI** 中编辑（`rsi-config.json` 文件值优先于环境变量）。

## HTTP 代理

开启**设置 › 通用 › 网络代理**并填入如 `http://127.0.0.1:7890`，即可让本 App 的出站请求走 HTTP(S) 代理；其他 App 保持直连。`localhost`/`127.0.0.1` 始终绕过代理，「测试连接」可验证可用性。配置保存在 `~/.pi/agent/pi-web/settings.json`（`networkProxy`）。关闭时仍遵循标准 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` 变量和 pi 的 `httpProxy`。

## 本地开发

环境要求：macOS 11+、Windows 10/11 x64 或 Linux x64（WebKitGTK 4.1 + GTK 3）；Node.js 22；npm；Rust 1.85+（及平台原生构建工具）。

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

App 最多每七天检查一次 `pi-agent-desktop` 最新稳定 Release，仅当安装版本落后时升级按钮才启用。升级下载一个完整的签名包（而非逐个替换 JS 包）并重启，保证 `pi → pi-web → pi-agent-desktop` 版本一致。详见 [桌面更新与发布](./docs/desktop-updates.md)。

## 上游同步与发布

`.github/workflows/` 中的自动化：

- `component-updates.yml`：每日检查 `pi` 与 `pi-web`，在合并前把上游改动与本分支拥有的文件（`scripts/fork-ownership.json`）取交集并跑完整门禁。高风险重叠会开 PR 而非自动发布。
- `release.yml`：为 Apple Silicon、Intel Mac、Linux x64 和 Windows x64 串行构建签名包；在签名、`latest.json` 和组件清单全部上传前，Release 保持草稿状态。

正式发布还需要 Tauri updater 密钥对、Apple Developer ID 签名与公证，以及（推荐）Windows Authenticode 签名。详见[所有权边界](./docs/ownership-boundaries.md)。

## 项目结构

```text
lib/pi-rsi/          vendored RSI 引擎（extension、extract/credit/score/consolidate/merge、improve/*）
lib/rsi-*.ts         fork 层：config、API、jobs、UI、guardrail、genealogy、sealed-lock、recursion 等
app/api/rsi/**       RSI HTTP API：status、config、evals、improvements、observe、export/import、lineage
components/Rsi*.tsx  设置 › RSI 面板及其子区块
lib/scheduled-tasks/ 定时任务，含无界面 rsi-runner.ts
app/api/             Pi API：agent、sessions、models、files、updates
components/          页面、聊天、侧边栏、设置、版本提示
src-tauri/           桌面窗口、本地服务、更新器、资源
.github/workflows/   组件同步与桌面发布自动化
```

## 相关文档

- [RSI 设计与实现记录](./docs/agents/rsi.md) · [RSI 路线图（R1–R13）](./docs/agents/rsi-roadmap.md)
- [所有权边界](./docs/ownership-boundaries.md) · [桌面更新](./docs/desktop-updates.md) · [Git worktrees](./docs/worktrees.md)
- [Pi 会话与项目架构](./AGENTS.md)

## 致谢与许可

RSI/RRSI 是 `pi-agent-desktop` 之上的 fork 层新增能力。核心 Agent 与 Web 界面来自 [earendil-works/pi](https://github.com/earendil-works/pi) 和 [agegr/pi-web](https://github.com/agegr/pi-web)，桌面集成来自 `pi-agent-desktop`；递归 harness 机制受 *Harness2* 论文启发。感谢这些项目及其贡献者。

仓库根目录下的代码采用 MIT 许可（[`LICENSE`](./LICENSE)）；内置的组件代码与依赖仍遵循各自仓库的许可。
