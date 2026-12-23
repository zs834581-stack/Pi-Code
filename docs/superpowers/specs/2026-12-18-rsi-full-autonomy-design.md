# RSI/RRSI 全场景自主递归进化 — 设计文档

- 日期：2026-12-18
- 仓库：`D:\pi-agent-desktop-rsi-V9`
- 状态：待批准（本轮只写设计，不改产品代码）
- 方案：A（源头净化）为主 + C（一次性数据清理助推）；B（放宽守卫）不采用

## 1. 意图与 Why

让本仓库的 RSI/RRSI 在**无人值守**下自主完成八场景：写入 → 修改 → 入库 → 整改 → 引用 → 验证 → 落地 → 闭环，并能产生 **skill 组件的实质改进**，无需人工介入（无需 `rsi_retry_now`、无需审批、无需手工改文件）。

当前权威状态（`rsi_evidence_status`）：前 6 环已可自主（模型 HTTP 200 可达、死任务自愈生效、experience-level reuse 12），但漏斗停在 `cased 10 → necessary 0 → landed 0 → graduated 0 → reused 0`；连续 3 轮被泄漏守卫拒绝：`candidate copies benchmark content: 用户问某处改动是否已生效…`。

## 2. 根因（已核实到代码行）

1. **提案上下文混入评测原文（双通道）**：`lib/rsi-route.ts:196` `FRAMES.skill.render` 把 experience 的 `action/trigger/bounds`（各截 320 字）注入提案；**更主要的泄漏源**是 `lib/rsi-eval-provenance.ts:704` `failureEvidence` 与 `lib/rsi-regret.ts:127` `regretEvidence` 把 `measured-failure.prompt` 正文喂给提案者。已证实 `contracts/provenance.jsonl:18` 的 prompt 正是被拒的那句题面（"用户问某处改动是否已生效…"）。这违背了 `:911`"提案者不接触评测题"的隔离原则。
2. **守卫在评分前击杀**：`lib/rsi-evidence.ts:98` `screenLeakage` 用 `sensitiveFragments(tasks, minMatchChars=8)` 扫描提案**新增行**，命中即整轮拒绝；`sensitiveFragments` 收 id/锚点/引号片段/rubric 引文但**不收 prompt 正文**，故与脱敏器不同源。
3. **重写不彻底**：`lib/rsi-harness-improve.ts:990` 已有"引用草稿重写一次"，传 `quoted.join(" | ")` 但提示词再 `slice(0,200)` 截断，模型常再次带入其余原文。
4. **necessity 不可达**：`lib/rsi-eval-provenance.ts:474` `checkCarriesNecessity` + `baseline===0` + 稳定翻转 + `cited` 四条件；派生用例多为 `model_rubric` 且被 `admitGateTasks` 降级，`necessary` 永不产生。
5. **毕业结构性为 0**：`lib/rsi-harness-improve.ts:2427-2501` 的 `recordAttribution`/`recordGraduations` 要求 skill 组件 + version；历史唯一提升是 recall-prompt-only，故 `landed/graduated/reused` 恒为 0。且 target 由 `coldComponents`（`rsi-ledger.ts:212`）按冷度选，anneal 后 `targetLimit=1`，skill 不一定入选；attribution 还需 lesson 被路由到 target，否则 `misrouted:true` 排除出 graduation。
6. **旧 champ 压制新轮**：`best.json` 无 identity 字段，`checkNoiseFloor`（`rsi-evidence.ts:184-222`）直接用 `bestScore ?? baselineScore` 比较，无身份比对；`report.identity` 仅 API 暴露。evalSetHash 变化并不会自动隔离旧 0.722。
7. **数据助推对象**：`experience.jsonl` 有直接引用用户问句的记录（如 `exp_..._d1a5d70a`）；`evals/solidified.jsonl` 有 4 条 cwd 指向大工作区 `D:\项目开发`（历史 EBUSY 根因）。

## 3. 目标 / 非目标 / 反目标

- **G1** 提案上下文不含评测题原文（恢复 `:911` 的"提案者看不到评测题"隔离原则）。
- **G2** 守卫仍拒绝真正照抄者（不自欺、评分不建立在见过答案之上）。
- **G3** 至少一次 skill 组件实质提升落地，产生 `necessary/landed/graduated/reused` 与 `attributions>0`、`weight moves>0`。
- **G4** 全程无人值守：无 `rsi_retry_now`、无审批、无手工改文件。
- **非目标**：不改 noise/cost 门语义、不改评分公式、不放宽 `authority`（保持 allow）、不删除用户数据。
- **反目标**：候选在见过答案上评分、静默替换模型、写越权文件。

## 4. 方案对比与选择

| 方案 | 做法 | 取舍 | 结论 |
|---|---|---|---|
| **A 源头净化** | 提案注入前用 `sensitiveFragments` 脱敏；增强重写；补 skill 臂与 necessity | 改 4-5 文件、需重跑验证 | ✅ 主方案：治本，保留证据制度 |
| B 放宽守卫 | 调高 minMatchChars / 关 leakage | 零代码 | ❌ 评分建立在见过答案上，违背递归进化可信度 |
| C 数据清理 | 清理含题面的 lesson / 缩小 eval cwd | 不动代码逻辑 | ⚠️ 治标、会复发 → 仅作一次性助推 |

最终选择：**A 为主；C 作为一次性助推**（让下一轮能立刻落地一次 skill 提升、打通 landed/graduated）；**B 不采用**。

## 5. 详细设计

### 改动 1 — 提案上下文脱敏（A 核心，覆盖两条泄漏通道）
- 文件：`lib/rsi-route.ts:148-217`、`lib/rsi-harness-improve.ts:1414-1423`（experience 通道），以及 negative/regret 通道（`failureEvidence` 调用点、`regretEvidence` 调用点）。
- 建立统一 `redactBenchmarkText(text, tasks, minMatchChars)`：对经验片段**和** failure/regret prompt 正文做脱敏，把与评测重合的字面片段替换为 `[redacted:benchmark-wording]`。
- 基准字符串须包含 eval task 的 **prompt 全文**（当前 `sensitiveFragments` 不收 prompt 正文，仅收 id/锚点/引号片段/rubric 引文），并显式加入 provenance 中 measured-failure 的 prompt——这才是本轮真实泄漏源。
- 报告增 `redactedFragments` 计数（可观测）；仍保留 lesson 的通用规则与失败场景的可执行要点，只剥掉题面原文。
- 效果：真正恢复":911 提案者不接触评测题"的隔离原则。注意脱敏器与守卫基准不同（守卫在评分前扫新增行、脱敏在提示词构造时），不声称"同源检查同一 haystack"，而是"用同一 sensitiveFragments + prompt 全文基准尽量对齐"。

### 改动 2 — 重写拿到全部命中片段（A）
- 文件：`lib/rsi-harness-improve.ts:883-975`。
- `screenLeakage` 返回全部 `matches`（最多 5），重写提示词列全部命中并要求逐条改写；仍只重写一次（成本约束），再命中按原样拒为负面证据（不入重试队列，上一轮已修）。

### 改动 3 — skill 臂稳定参与 + 记账（A）
- 文件：`lib/rsi-harness-improve.ts:1157-1185`（`ensureProjectSkill` 播种）、`:1329`（surface 解析）、`:2427-2501`（attribution/graduation）、`rsi-ledger.ts:212`（coldComponents 选 target）。
- 播种之外，**强制或优先让 skill 进入 targets**（否则 `targetLimit=1` anneal 后 skill 可能因冷度落选）；并确保被引用 lesson 路由到该 target，避免 `misrouted:true` 把 graduation 排除。
- 加测试：managed skill 被播种且稳定进入 targets；提升时 `recordAttribution`/`recordGraduations` 拿到 `skillVersion`。
- `harness.components` 三项默认全开（当前无 harness 段即默认），无需改配置。

### 改动 4 — necessity 可达（A，需绕过自相矛盾）
- 文件：`lib/rsi-experience-case.ts`（派生用例）、`lib/rsi-eval-provenance.ts:474`、`lib/rsi-evidence.ts:59`（sensitiveFragments）。
- 关键矛盾：`assert.contains` 锚点（≥8 字）会被 `sensitiveFragments` 加入敏感列表，候选写出该锚点即被 leakage 击杀，翻转永远到不了评分。
- 解法（择一，实施时定）：(a) 为 necessity-only 派生用例设专用检查通道，其锚点加入"带 `evidence: experience:<id>` 引用标注时豁免"；(b) 锚点取自 experience 但用**语义等价的判定**（如 regex 结构式而非字面句），使 candidate 自然通过而不照抄字面。推荐 (b)，不削弱守卫。
- 仍受 `cited` + noise + cost + authority 全门禁；加测试：翻转→necessary，回滚→撤回。

### 改动 4b — identity-aware 噪声门 / 旧分隔离（A，C4 修复）
- 文件：`lib/rsi-evidence.ts:184-222`（checkNoiseFloor）、`best.json` 写入处、`lib/rsi-harness-improve.ts:384-404`（roundIdentity）。
- `best.json` 增加 identity 字段；`checkNoiseFloor` 在比较前校验 `evalSetHash/gateConfigHash/judgeModel`，不一致时不得以旧 S*=0.722 压制新轮（应以本轮 baseline 为噪声基准或明确要求跨身份重校准）。
- 加测试：身份变化时旧 best 不压制；身份一致时噪声门仍生效。

### 改动 5 — 一次性数据清理助推（C）
- 对象（先列后清理，可恢复）：
  - `experience.jsonl` 中直接引用用户问句/题面的 lesson（如 `exp_..._d1a5d70a`）；改为通用化表述（脱敏后重写），**不删除**。
  - `evals/solidified.jsonl` 中 4 条 cwd=`D:\项目开发` 的用例：迁到小目录或直接剔除（历史 EBUSY 根因）。
- 执行前列出清单、备份；不删用户数据；清理后跑一轮验证。

### 改动 6 — 重启与验证（执行阶段）
- 代码改完须重启 node 进程（PID 6428，16:53 启动早于改动）；配置已实时生效。
- 验证命令：`node --test lib/rsi-*.test.mjs`（当前 708 通过）、`node scripts/rsi-eval-round.mjs`（无人值守跑 2-3 轮）、`rsi_evidence_status`。
- 通过标准：`necessary>0 ∧ landed>0 ∧ graduated>0 ∧ reused>0`；0 dead 队列；无手工 retry；至少一次 skill 实质提升 + `attributions>0`、`weight moves>0`。

## 6. 风险与缓解
- 脱敏过度使 lesson 失效 → 仅替换与评测重合的字面片段，报告记录计数。
- 派生用例自证嫌疑 → 仍受全门禁；`evalSetHash` 变化防旧分压制。
- 旧 champ 0.722 不可比 → 由改动 4b 的 identity-aware 噪声门修复；未修复前验收标准不可达。
- 连续无提升 → 自愈重试已生效；按报告指引扩大 eval 集/换提案视角，自动进负面证据。
- Builder 审阅发现的 C1（真实泄漏源是 prompt 通道）、C2（necessity 锚点与 leakage 矛盾）、C3（skill 不保证入选 target）、C4（旧分无身份隔离）均已纳入改动 1/3/4/4b；若跳过任一，相应验收指标仍不可达。

## 7. 实施顺序（批准后）
1. 改 1-4（代码）+ 各自单测 → 跑 `lib/rsi-*.test.mjs`。
2. 做 5（C 助推，先列清单+备份）。
3. 重启进程 → 跑 6（2-3 轮无人值守）→ `rsi_evidence_status` 验收。
4. 全部达标才提交 commit。

## 8. 代定决策（供复核）
- 平台/语言：沿用 Next.js + TypeScript + jiti，不引入新依赖。
- 脱敏占位符：`[redacted:benchmark-wording]`；报告字段 `redactedFragments`。
- 设计文档落点：本文件（批准后提交）。
