# pi-rsi 桌面端内嵌集成设计

- 日期：2026-10-27
- 状态：已确认，待实施
- 工作副本：`D:\pi-agent-desktop-rsi`
- 分支：`feat/pi-rsi-embedded`
- 桌面端基线：`abcwyc/pi-agent-desktop` HEAD `56691c5a47189e2b803194e1755f345227b130eb`（2026-10-25）
- pi-rsi 基线：本地 pi 仓库 HEAD `0ec0feb713bf94f029062254cb21226c2274b7e2` 加上未提交的 pi-rsi Plan 3 改动

## 1. 背景

当前 pi-rsi 是 pi 的扩展，不能独立运行。用户希望获得一个基于 `abcwyc/pi-agent-desktop` 的 Windows 桌面端源码版本，启动后即可在项目会话中使用 pi-rsi，不需要单独安装扩展。

已确认的交付范围：

- 只做桌面端集成，不新增 RSI 专属界面。
- 复用 pi-rsi 的 `/rsi-improve` 和全部既有命令。
- 最终交付源码和验证结果，不生成 NSIS 安装包。
- 不在本机安装 Rust、MSVC 或 Tauri 构建工具。
- 不改 `src-tauri`、Tauri 打包配置和更新器配置。

## 2. 目标与非目标

### 2.1 目标

1. 把 pi-rsi 源码内嵌到桌面端仓库，使安装/运行桌面端后无需再执行 `pi install`。
2. 在普通项目会话中自动加载 RSI 扩展。
3. 保持 pi-rsi 的命令、工具、数据目录、自动提取和评测行为不变。
4. 让 `/rsi-improve` 使用桌面端自带的 Node 和打包后的 pi CLI 执行回放，不依赖系统 `pi`。
5. 通过桌面端现有检查：lint、TypeScript、单元测试和一次开发模式冒烟。
6. 保留可审计的上游来源和文件哈希，便于后续同步。

### 2.2 非目标

- 不新增 RSI 面板、设置页、仪表盘或状态卡片。
- 不改变 pi-rsi 的评分、提取、合并、评测或 gate 算法。
- 不把 RSI 加载到 Chat、chat-only 或 subagent 会话。
- 不修改 Tauri/Rust、NSIS 配置、自动更新配置。
- 不构建 `.exe`，不安装 Rust/MSVC。
- 不提交 git，除非用户明确要求。
- 不迁移或复制用户已有的 `~/.pi` 数据。

## 3. 关键决策

| 决策 | 选择 | 理由 |
| --- | --- | --- |
| 集成深度 | 仅内嵌扩展，复用 `/rsi-improve` | 改动最小，最快获得可用桌面端 |
| 最终目标形态 | Windows NSIS 安装包（本次不构建） | 沿用桌面端现有打包路径；本次交付源码与验证 |
| 构建方式 | 仅交付源码与验证 | 本机缺少 Rust/MSVC，C 盘空间不足 |
| 源码位置 | `D:\pi-agent-desktop-rsi` | 与原始仓库和临时目录隔离，D 盘空间充足 |
| 嵌入方式 | vendoring 到 `lib/pi-rsi/` | 无需发布 npm 包或维护 workspace |
| 注册范围 | 普通项目会话 | 避免 Chat 把 RSI 数据写进聊天目录 |
| 数据目录 | `PI_RSI_DIR` 或 `<agentDir>/rsi` | 与桌面端 `~/.pi/agent` 数据目录保持一致 |
| 回放 CLI | 桌面端 Node + 打包的 pi CLI | 不要求用户安装系统 `pi` |

## 4. 架构

### 4.1 工作副本

- 新建 `D:\pi-agent-desktop-rsi`，从上游浅克隆。
- 新建分支 `feat/pi-rsi-embedded`。
- 原始 pi 仓库、临时克隆目录都不作为最终交付位置。

### 4.2 文件布局

```text
lib/
  pi-rsi/                         # 从 pi 仓库 vendoring 的源码
    UPSTREAM.md                   # 来源、commit、复制日期、SHA-256 清单
    extension.ts
    index.ts
    attribution.ts
    config.ts
    consolidate.ts
    credit.ts
    episode.ts
    extract.ts
    format.ts
    gate.ts
    lock.ts
    merge.ts
    redact.ts
    score.ts
    store.ts
    types.ts
    improve/
      checks.ts
      config.ts
      evalset.ts
      gate.ts
      judge.ts
      promote.ts
      proposal.ts
      replay.ts
      run.ts
      skill-block.ts
      types.ts
  rsi-extension.ts                # 桌面端包装器
  rsi-extension.test.mjs          # 包装器与路径解析测试
  rpc-manager.ts                  # 仅在普通项目会话注册 RSI
```

### 4.3 包装器

`lib/rsi-extension.ts` 导出：

```ts
export function createPiWebRsiExtension(): InlineExtension;
```

行为：

- 返回 `{ name: "rsi", factory, replaceable: true, builtin: true }`。
- 数据目录解析：
  - `process.env.PI_RSI_DIR` 非空时使用该值。
  - 否则使用 `join(getAgentDir(), "rsi")`。
- 回放命令解析：
  - `process.env.PI_RSI_PI_BIN` 非空时，不注入 runner，让 pi-rsi 读取该环境变量。
  - 否则查找桌面端打包的 pi CLI：
    1. `<cwd>/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`
    2. `<dirname(process.execPath)>/../server/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`
  - 找到时注入 `createReplayRunner({ piBin: process.execPath, argsPrefix: [cliPath] })`。
  - 都找不到时回退到 pi-rsi 默认的 `pi` 命令。
- 调用 vendored `rsiExtension(pi, options)`，传入数据目录和可选 runner。
- 用 `try/catch` 捕获加载期异常，写入 `console.error`（进入 `server.log`），不向会话创建流程抛出。
- 不修改 vendored 代码的行为。

### 4.4 注册点

`lib/rpc-manager.ts` 的普通项目会话分支：

```ts
extensionFactories: [
  ...(builtins?.extensions ?? []),
  createPiWebRsiExtension(),
  createReadOnlyMcpPolicyExtension(),
  createArtifactGuideExtension(),
  createProjectCommandBashExtension({ cwd: sessionCwd, settings: settingsManager }),
  createSubagentExtension(...),
]
```

不在以下分支加入：

- `chatWorkspace` 分支
- `chatOnly` 分支
- `subagentResources` 分支

定时任务如果复用普通项目会话创建路径，也会加载 RSI；本次不额外排除。若后续需要避免定时任务产生自动提取费用，应另立需求增加开关。

### 4.5 依赖

- `package.json` 增加 `typebox` 运行时依赖，锁定为 `1.3.27`，与 SDK 的传递依赖保持一致。
- 更新 `package-lock.json`。
- 不新增 Vitest；桌面端使用现有 `node --experimental-strip-types --test`。

## 5. 数据流

### 5.1 会话开始

1. 桌面端创建普通项目会话。
2. 资源加载器执行 `createPiWebRsiExtension()` 返回的 factory。
3. pi-rsi 注册：
   - `before_agent_start`
   - `agent_settled`
   - 工具 `rsi_remember`
   - 命令 `/rsi-remember`、`/rsi-credit`、`/rsi-extract`、`/rsi-consolidate`、`/rsi-status`、`/rsi-improve`

### 5.2 每轮对话

1. `before_agent_start`：
   - 读取 `<rsiDir>/experience.jsonl`。
   - 按当前提问、cwd 和权重选择最多 5 条经验。
   - 把 `Experiences` 区块写入系统提示。
   - 记录本轮使用的经验 ID。
2. `agent_settled`：
   - 根据本轮工具错误、成功结果和注入记录更新经验权重。
   - 默认 `signal` 模式下自动提取新经验。
   - 提取失败写入 `<rsiDir>/pending/`。
3. 后台提取失败不阻塞用户下一条消息。

### 5.3 `/rsi-improve`

1. 在项目 cwd 下解析目标 skill：
   - `.pi/skills/<name>.md`
   - `.pi/skills/<name>/SKILL.md`
2. 读取 `<rsiDir>/evals/*.jsonl`。
3. 生成候选 skill 块，写入 `<rsiDir>/improvements/<id>/`。
4. `--proposal-only`：只写提案和报告，不调用模型、不跑回放。
5. 正常评测：
   - 使用注入的 runner 或 `PI_RSI_PI_BIN`/`pi`。
   - 每个任务运行 baseline 和 candidate。
   - judge 使用当前会话模型或 `PI_RSI_EVAL_MODEL`。
6. gate 通过后应用候选，备份原 skill 到 `<rsiDir>/backups/<id>.md`。
7. `--rollback` 只恢复 skill 和 applied 记录。

## 6. 配置与环境变量

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `PI_RSI_DIR` | `<agentDir>/rsi` | 经验、pending、改进报告和备份目录 |
| `PI_RSI_PI_BIN` | 空 | 覆盖回放使用的 pi 命令 |
| `PI_RSI_AUTO_EXTRACT` | `signal` | 自动提取模式 |
| `PI_RSI_MODEL` | 当前模型 | 经验提取模型 |
| `PI_RSI_EVAL_MODEL` | 当前模型 | judge 和回放模型 |
| `PI_RSI_EVAL_RUNS` | `3` | 每任务每侧运行次数 |
| `PI_RSI_EVAL_TIMEOUT_MS` | `120000` | 单次回放超时 |
| `PI_RSI_EVAL_TOTAL_TIMEOUT_MS` | `1800000` | 总评测预算 |
| `PI_RSI_GATE_*` | 见上游 README | gate 阈值 |

桌面端不新增环境变量。所有变量由 pi-rsi 原有逻辑读取。

## 7. 错误处理

| 场景 | 行为 |
| --- | --- |
| 扩展加载期异常 | 包装器捕获并写 `server.log`；会话继续创建 |
| 找不到打包的 CLI | 回退到 `PI_RSI_PI_BIN` 或系统 `pi` |
| 回放 spawn 失败 | 该任务记为失败，报告写入错误，不崩溃 |
| 回放超时 | 使用现有 Windows 子进程清理逻辑，任务失败 |
| 数据目录不可写 | 命令通过 `ctx.ui.notify` 报错；后台提取写 pending 失败时静默 |
| 评测文件损坏 | `/rsi-improve` 返回 `eval loading failed` |
| skill 解析失败 | `/rsi-improve` 返回 `skill resolution failed` |
| 同一项目并发写入 | 沿用 pi-rsi 的文件锁 |

安全约束：

- 不新增网络访问。
- 不记录 API key、prompt 或模型密钥。
- 回放继续使用 `--offline`。
- 不扩大桌面端已有的文件访问范围。

## 8. 验证计划

### 8.1 静态检查

在 `D:\pi-agent-desktop-rsi` 执行：

```powershell
npm ci
npm run lint
npx tsc --noEmit
npm test
```

验收标准：以上四条检查全部通过。

### 8.2 新增测试

`lib/rsi-extension.test.mjs` 覆盖：

1. 包装器返回 `name: "rsi"`、`builtin: true`、`replaceable: true`。
2. factory 注册以下命令：
   - `rsi-remember`
   - `rsi-credit`
   - `rsi-extract`
   - `rsi-consolidate`
   - `rsi-status`
   - `rsi-improve`
3. factory 注册工具 `rsi_remember`。
4. `PI_RSI_DIR` 覆盖默认数据目录。
5. `PI_RSI_PI_BIN` 优先于内置 CLI。
6. 内置 CLI 存在时返回 `piBin = process.execPath` 和 `argsPrefix = [cliPath]`。
7. 加载期异常被捕获，不向调用方抛出。

测试使用临时目录和临时环境变量，不读写真实用户数据。

### 8.3 开发模式冒烟

使用临时 `PI_CODING_AGENT_DIR` 和临时项目目录：

1. 创建临时项目：
   - `.pi/skills/demo/SKILL.md`，正文包含 `<!-- rsi:begin -->` 与 `<!-- rsi:end -->` 标记块。
   - 临时 `PI_RSI_DIR` 下的 `evals/basic.jsonl`，至少一条离线 regex 评测任务。
   - 临时 `PI_RSI_DIR` 下的 `experience.jsonl`，至少一条与评测任务 prompt 相关的经验。
2. 启动桌面端 Web 服务。
3. 创建普通项目会话，cwd 指向临时项目。
4. 确认命令列表包含 `/rsi-status` 和 `/rsi-improve`。
5. 执行 `/rsi-improve demo --proposal-only`。
6. 确认临时 `PI_RSI_DIR` 下生成 `improvements/<id>/report.json`。
7. 确认真实 `~/.pi/agent/rsi` 未被修改。

`--proposal-only` 不调用模型，也不验证真实回放；回放命令只验证路径解析和 runner 注入。真实模型回放、judge、安装包内 CLI 路径属于本次不验证范围。

如果开发服务器在无 Rust 环境下无法启动，则记录原因，并用包装器单元测试和直接调用 `runImprovement` 的集成脚本替代。

### 8.4 上游基线

- 原 pi 仓库的 pi-rsi 测试已通过：27 个测试文件、135 个测试，连续 3 次通过。
- 本次 vendoring 不修改源码，因此不重复移植上游测试框架。
- `UPSTREAM.md` 记录每个复制文件的 SHA-256，证明与上游工作树一致。

## 9. 验收标准

满足以下全部条件即视为完成：

1. `lib/pi-rsi/` 包含与上游一致的 28 个源码文件。
2. `lib/rsi-extension.ts` 实现本文第 4.3 节行为。
3. `lib/rpc-manager.ts` 只在普通项目会话注册 RSI。
4. `typebox` 已加入 `package.json` 和 `package-lock.json`。
5. README 增加 RSI 使用说明。
6. `npm run lint` 通过。
7. `npx tsc --noEmit` 通过。
8. `npm test` 通过，包含新增测试。
9. 开发模式冒烟通过，或记录无法执行的具体原因和替代验证。
10. `git status` 只包含本次预期的源码、测试、文档和锁文件改动。
11. 未生成 exe，未修改 `src-tauri`，未提交 git。

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| vendored 源码与上游漂移 | 后续同步困难 | `UPSTREAM.md` 记录 commit 和哈希 |
| 用户另行安装 pi-rsi | 命令重复注册 | 文档说明不建议同时安装；`replaceable: true` |
| 打包后 CLI 路径变化 | `/rsi-improve` 回放失败 | 双路径查找 + `PI_RSI_PI_BIN` 覆盖 |
| 桌面端 `agentDir` 与默认不同 | 读写错误目录 | 使用 `getAgentDir()`，尊重 `PI_CODING_AGENT_DIR` |
| 自动提取产生模型费用 | 用户意外消耗 | 保持上游默认；README 说明 `PI_RSI_AUTO_EXTRACT=off` |
| 长评测阻塞命令 | 用户等待较久 | 沿用上游超时和取消语义，本次不改 |
| 无 Rust/MSVC 无法验证真实安装包 | 打包问题后置 | 本次明确交付边界；后续在 CI 或装好工具链的机器构建 |

## 11. 实施步骤概览

1. 在 `D:\pi-agent-desktop-rsi` 创建分支。
2. 复制 pi-rsi `src/` 到 `lib/pi-rsi/`。
3. 生成 `UPSTREAM.md` 和 SHA-256 清单。
4. 新增 `lib/rsi-extension.ts`。
5. 修改 `lib/rpc-manager.ts` 注册普通项目会话。
6. 增加 `typebox` 依赖并更新锁文件。
7. 新增 `lib/rsi-extension.test.mjs`。
8. 更新 README。
9. 运行 lint、tsc、test。
10. 执行开发模式冒烟。
11. 记录验证结果和未验证项。

## 12. 本次不验证

- 真实模型驱动的经验提取、judge 和完整 replay。
- 打包后安装目录中的 CLI 路径与 `--offline` 回放。
- NSIS 安装、升级、卸载。
- Tauri 窗口、托盘、自动更新。
- 非 Windows 平台。
- 定时任务场景下的 RSI 自动提取费用。

## 13. 未决事项

无。后续如要求生成 NSIS 安装包，需要另立计划，在具备 Rust、MSVC 和足够磁盘空间的机器上执行，或使用 GitHub Actions。
