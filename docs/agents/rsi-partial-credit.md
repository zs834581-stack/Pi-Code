# P2 — 部分分评测契约（checks[]）实施方案

> 状态：**P2a 已落地**（评分内核 + checks 挂载 + 密封/溯源/筛选/夹具打通），P2b/P2c 待做。
> 落地顺序 P2a → P2b → P2c，每步可独立提交、独立回滚。
> 目标：让一个用例的得分从 0/1 变成「通过了多少条判据」，从而在 baseline 未饱和的用例上重新产生梯度。

## 1. 为什么需要它

现有 `EvalTask.check` 是单条、二值（`lib/pi-rsi/improve/types.ts:15`）。一个用例有两条断言时，只能表达「两条都过」，候选修好其中一条仍记 0 分：

- `gain = candidatePassRate - baselinePassRate`，二值下只要 baseline 已满，gain 恒为 0，门控在数学上不可能放行；
- `wins` 要求「多数轮翻盘」，一条断言修好但另一条没修好 = 既不算 win，也不算 regression，整轮被记为“没有可测收益”。

GUARD（arXiv 2611.23476）的做法是把一个 query 拆成多个 criteria，用 `S(τ)=100·Σr/|C|` 计分。P2 就是把这个思路移植到现有评测契约里。

**必须说清的边界**：P2 不能让一个 baseline 已经 100% 通过的用例产生梯度。本机当前唯一被评分的用例 baseline=1.0，所以 P2 对**那一轮**没有帮助；它帮助的是「baseline 部分通过」的用例，以及此后新生成的用例。真正的样本饱和仍要靠新用例/更大预算解决。

## 2. 调研结论（约束与落点）

### 2.1 硬约束：不能改 `lib/pi-rsi/**`

`lib/pi-rsi/` 是上游逐文件 vendored，`node scripts/sync-pi-rsi.mjs --check` 现在是通过的（28 files, 9 patches）。改 vendored 文件必须用 `--write-patches` 重新生成补丁，而本机没有 `pi-1.4.0-source` 归档，无法重放验证。因此：

- `Check`、`EvalTask`、`ImprovementSummary` 都不能加字段；
- `validateTask()`（`evalset.ts:82`）只重建已知字段，未知字段会被**静默丢弃**——这正是必须自带 fork loader 的原因。

### 2.2 为什么不能靠“拆成多个用例”

`dedupeEvalTasks()` 以 `(split, prompt)` 去重（`rsi-eval-ingest.ts:95`），同一 prompt 拆成两条会被合并。所以部分分只能作为**用例内的字段**存在。

### 2.3 需要同步改动的落点（已逐一确认）

| 落点 | 位置 | 为什么 |
|---|---|---|
| 载入 | `rsi-eval-ingest.ts:66 readEvalStore` → `loadEvalTasks` | vendored loader 会丢 `checks`，需在 fork 侧二次挂载 |
| 追加/校验 | `rsi-eval-ingest.ts:259 appendEvalTask`、`:312 validateTask` | 写入前要校验 `checks`，否则坏数据进库 |
| API | `app/api/rsi/evals/route.ts:50 parseCheck`、`:165` | 接受 `checks` 数组、GET 暴露 `checkCount` |
| 评分 | `rsi-harness-improve.ts:1118 scoreArm`、`rsi-trace.ts:340 evaluateWithTrace`、`pi-rsi/improve/checks.ts:46 evaluateCheck` | 现在是 `passes` 整数计数，需要并行的分数累计 |
| 汇总/门控 | `rsi-harness-improve.ts:483 summarize`、`rsi-soft-hurt.ts:57 hurtRateOf`、`:91 decide` | win/regression/hurt 的判定要识别部分分 |
| 噪声 | `rsi-harness-improve.ts:1250` control、`:1263` sealed | 二值通过率会低估部分分的噪声（case 恒 0 通过但分数抖动），改用 score |
| 账本 | `rsi-ledger.ts:38 cases`、`rsi-regret.ts:18/55` | 保留整数 passes，另存分数，regret 排序按分数 |
| 密封 | `rsi-sealed-lock.ts:51 sealedTaskHash` | 哈希只含 `check`，改 `checks` 而不改 `check` 会绕过防篡改 |
| 溯源 | `rsi-eval-provenance.ts:92 stableCheck`、`:104 artifactHash` | 同上，避免旧证据挂到新判据上 |
| 泄漏筛选 | `rsi-evidence.ts:58 sensitiveFragments` | 否则候选可照抄第二条断言 |
| 夹具 | `rsi-eval-fixtures.ts:84 fixtureTargets` | 第二条断言引用的文件不会被拷进 replay 工作区 |
| 契约探针 | `rsi-eval-contract.ts:597 sameProbeContent` | 比较内容时忽略 `checks` 会造成假“无变化” |
| 固化 | `rsi-eval-ingest.ts:446 extractDecidableCheck` | 现在把多个 anchor 合并成一条 assert，是部分分用例的天然来源 |
| 计数口径 | `rsi-improve-service.ts:419`、`rsi-holdout.ts:69` | “可裁决用例”要按 `checks` 判断是否含 rubric |

## 3. 设计

### 3.1 数据模型（向后兼容）

磁盘上一个 v2 用例：

```json
{"id":"sess-ab12cd34","prompt":"…",
 "check":{"type":"assert","contains":["router.ts","ECONNRESET"]},
 "checks":[{"type":"assert","contains":["router.ts"]},{"type":"assert","contains":["ECONNRESET"]}],
 "split":"train"}
```

- `check` **仍然必填**，且必须等于 `checks` 的合取（union）。旧 loader、旧版客户端、legacy `runImprovement` 路径读到的仍是原来的二值语义，不会误判。
- `checks` 可选。缺省 = 单判据 = 今天的行为，逐字节不变。
- P2 阶段只允许 `assert` 类型（`contains`/`notContains`/`exitCode`）。理由：`regex`/`reference`/`model_rubric` 之间无法用一个 `check` 表达合取，硬合并会让 legacy 与 harness 两条路径给出不同结论；rubric 还会放大 judge 调用成本。
- 上限 `MAX_PARTIAL_CHECKS = 5`：防止用一堆廉价判据稀释分母。

### 3.2 评分

```
s(run)   = 通过的 checks 数 / checks 总数      ∈ [0,1]
r(case)  = Σ_runs s / runs                     ∈ [0,1]    ← 用例得分
passes   = “s === 1” 的轮数                    ← 仍是整数，供 provenance/necessary claim 使用
gain     = mean_c r(cand) − mean_c r(base)
```

`summary.baselinePassRate` / `candidatePassRate` 的字段名不变，值改为“平均得分”。二值用例下二者完全相等，历史报表无需改。

### 3.3 门控数学

| 判定 | 二值用例（`checks` 缺省） | 部分分用例（`checks.length ≥ 2`） |
|---|---|---|
| win | `Σcand − Σbase ≥ ceil(runs/2)`（不变） | `gap = 1 − r_base > 0` 且 `Δ ≥ gap/2`（关掉一半差距） |
| regression | `Σbase − Σcand ≥ ceil(runs/2)`（不变） | `r_base > 0` 且 `r_base − r_cand ≥ r_base/2`（丢掉一半已有得分） |
| hurtRate | `Σ_reg (r_base − r_cand)/tasks` | 同左，按分数 |
| 噪声带 | control 用 passes 合计 | control 改用 score 合计（二值下数值相同） |

保留二值规则是刻意的：它已经被测试和线上数据校准过，改成“半分差距”会在 baseline=1/3 这类噪声用例上悄悄放宽门控。

`minAbsoluteGain`（默认 5%）、`minCases`、`minWinFraction`、`minRuns`、`complete` 全部不动。Soft-HURT 的 `gain > hurt + margin` 在分数语义下自动成立（`Σ_win Δ > 2·Σ_hurt Δ` 的推导不变）。

### 3.4 代码结构

新增一个 fork 模块 `lib/rsi-eval-partial.ts`，集中放类型与纯函数，避免逻辑散落：

```ts
export type CheckedTask = EvalTask & { checks?: Check[] };
export const MAX_PARTIAL_CHECKS = 5;

export function checksOf(task: EvalTask): Check[];            // checks ?? [check]
export function isPartial(task: EvalTask): boolean;
export function validateChecks(raw: unknown, where: string): Check[] | undefined;
export function mergeChecks(checks: readonly Check[]): Check | undefined;   // 合取视图
export function evaluatePartial(task, outcome, judge): Promise<{ score; pass; reason; perCheck }>;
export function caseVerdict(baseRate, candRate, runs, partial): "win" | "regression" | "flat";
export function hurtOf(baseRate, candRate, partial): number;
```

- 载入：`readEvalStore` 先走 vendored `loadEvalTasks`（校验/去重/排序/上限都不重复实现），再扫一遍原始 JSONL 建 `id → checks`，`validateChecks` 校验后挂到对象上；`checks` 与 `check` 不合取 → 抛 `file:line` 错误（沿用现在“坏文件可诊断”的行为）。
- 评分：`scoreArm` 的 `passes[id]` 只统计满分轮，另加 `scores[id]` 累计；`details[id]` 改存分数和并带 `checks` 数量。
- 密封/溯源：`sealedTaskHash`、`stableCheck` 把 `checks` 纳入哈希；缺省时 JSON 不变，因此**现有封印校验和不受影响**。
- 泄漏/夹具：`checksOf()` 遍历全部判据。

## 4. 分阶段落地

### P2a — 评分内核（不改任何现有数据）

1. 新增 `lib/rsi-eval-partial.ts` + `lib/rsi-eval-partial.test.mjs`
2. `readEvalStore` 挂载 `checks`
3. `scoreArm` 产出 `scores`，`summarize`/`hurtRateOf`/`caseVerdict` 接部分分
4. control / sealed 改按分数
5. `sealedTaskHash`、`stableCheck`、`sensitiveFragments`、`fixtureTargets`、`sameProbeContent` 纳入 `checks`
6. `rsi-regret` / ledger：`cases` 增可选 `baseScore`/`candScore`，旧账本照旧

验收：`node --test` 覆盖——2 判据用例 baseline 1/2、candidate 2/2 时 `gain=0.5`、`wins=1` 并晋升；反向时 `regressions=1`、`hurtRate=0.5`；单判据用例的 summary 与今天逐字段相同。

### P2b — 生产部分分用例

1. `extractDecidableChecks(answer)`：把两个 anchor 拆成两条 `assert`，`check` 仍为合取（`extractDecidableCheck` 保留，行为不变）
2. `solidifySessionIntoEvalDetailed` 写 `checks`（长度 ≥ 2 时）
3. `POST /api/rsi/evals` 接受 `checks`，GET 返回 `checkCount`
4. `components/RsiSettingsSection.tsx` 列表显示 `2 checks`
5. 可选：只读诊断脚本 `scripts/rsi-partial-preview.mjs`，按 `checks` 数与账本里最近一次 baseline 分数列出“改成分数后能产生梯度”的用例

验收：从一条真实 session 固化出的用例磁盘上带 `checks`，replay 后 `tasksDetail` 显示 0.5/1.0。

### P2c — 观测与文档

1. `HarnessImproveReport` 增可选 `partialCases`（`api-types.ts` 同步）
2. `components/RsiImprovementsSection.tsx` 在 wins 旁显示 `partial` 数量
3. `docs/agents/rsi.md` 增一节，说明 win/regression 的两套规则与为什么保留二值规则
4. 全量验证：`tsc --noEmit`、`npm run lint`、`node scripts/sync-pi-rsi.mjs --check`（必须仍绿，证明没碰 vendored）

**不做 bulk 迁移**：已有用例保持二值。要把旧的两 anchor 用例改成部分分，需要单独一次人工迁移脚本，且会改变 `artifactHash`（gate 证据降级为 train，需要一轮重新挣回）并让 sealed 校验和失效（必须人工 re-freeze）。这属于数据决策，不放进 P2a/b/c。

## 5. 如何生效

- 代码生效：下一次安装的构建。本轮约束下不本地构建，只做 `tsc`/`lint`/`node --test`。
- 数据生效：现有 16 个用例全部保持二值；**只有 P2b 之后新固化的用例**带 `checks`。所以 P2a 合入后行为应完全不变（可用同一份 store 前后对比 report 验证）。
- 门控生效：部分分用例进入评分池后，`wins`/`regressions`/`hurtRate` 自动按 3.3 的规则计算，无需改配置；`PI_RSI_GATE_*` 全部保留。
- 密封生效：sealed 用例的 `checks` 参与校验和；任何改动都会被 `verifySealed` 拒绝，必须走 `PUT /api/rsi/evals {action:"freeze"}` 人工重封。

## 6. 风险与回滚

| 风险 | 处理 |
|---|---|
| 门控被悄悄放宽 | 二值用例规则逐字保留；单测锁死旧断言；部分分 win 需要“关掉一半差距” |
| 分母游戏（多写廉价判据） | 只允许 assert；每条必须 `checkCannotFail === false`；上限 5 条 |
| 噪声被低估 | control 改用分数合计；2σ 门限不变 |
| 旧账本/旧报表不兼容 | 新字段全部可选；`cases` 旧条目无分数则按二值解释 |
| sealed 被误改 | 哈希覆盖 `checks`；改了就拒绝运行，要求人工重封 |
| 回滚 | 无数据迁移：revert 提交即可；已写入的 `checks` 会被旧 loader 忽略（退回二值），不会坏库 |

## 7. 已否决的替代方案

- **改 vendored `EvalTask.checks`**：本地无上游归档，无法 `--write-patches` 重放，`sync --check` 会红。否决。
- **在 `assert` 内加 `weights`**：同样要改 vendored 类型；且无法表达“不同判据类型”。否决。
- **拆成多个同 prompt 用例**：被 `dedupeEvalTasks` 合并。否决。
- **只改门控、不改评分（按 pass 比例算 win）**：没有分数就没有“部分修好”的信号，等于没做。否决。
