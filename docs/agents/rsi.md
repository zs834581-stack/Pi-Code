# RSI (recursive self-improvement)

Design record: the per-project integration spec
[`docs/superpowers/specs/2026-10-27-pi-rsi-desktop-integration-design.md`](../superpowers/specs/2026-10-27-pi-rsi-desktop-integration-design.md).
The vendored engine's fork relationship is tracked in `lib/pi-rsi/UPSTREAM.md`; `rsi:sync`
re-applies the patches in `lib/pi-rsi/patches/`. Static checks for that tree are Biome's
(`npm run lint:rsi`), not ESLint's.

Remaining work, priorities and acceptance criteria live in
[`rsi-roadmap.md`](rsi-roadmap.md) — this file documents what exists, not what is planned.

## What it is

A fork-layer subsystem that lets the coding agent improve itself from its own sessions.
Two independent surfaces:

1. **Experience loop** (always on): extract lessons from sessions → credit/score → store in
   `experience.jsonl` → inject the most relevant ones into the system prompt of future sessions.
2. **Improvement pipeline** (`/rsi-improve`, on demand): propose a self-modification to a
   skill/config, replay it against eval tasks, gate it (no regression, measurable gain), and
   promote it.

## Data

Everything lives under `PI_RSI_DIR` (default `~/.pi/agent/rsi`):

- `experience.jsonl` — active experiences (append-only; each has
  `stats { injected, adopted, succeeded, failed }`, `weight`, `reliability`, `bounds`).
- `archive/experience.jsonl` — archived (superseded/merged) experiences.
- `archive/replaced-<YYYYMMDD-HHmmss>.jsonl` — a snapshot of `experience.jsonl` taken by
  `POST /api/rsi/import { mode: "replace" }` before it rebuilds the store. Deliberately *not*
  `archive/experience.jsonl`: that file is the graveyard of lessons that did not work and the
  observation panel counts it, while a whole-store snapshot is a backup.
- `evals/` — eval task files (`*.jsonl`). Cases can now be created from a completed session via
  `POST /api/rsi/evals` (session-solidify) or authored directly (see API section). New solidified
  cases land in `evals/solidified.jsonl`; the improvement pipeline scans every `*.jsonl` here.
  Each task may carry a provenance `split` (`train | gate | sealed`, default `train`, R8): `sealed`
  cases are replayed for an honest held-out score but never feed the promotion gate.
- `improvements/<id>/` — one folder per `/rsi-improve` run: `report.json`, `baseline.*`,
  `candidate.*`, `applied.json`. Listed and rendered in Settings › RSI (see Client).
- `pending/` — extraction entries that failed and are queued for retry.
- `debug/` — debug transcripts.

Sidecars (append-only, one fact per line, folded on read — see "Loop closure" below):

- `recall.jsonl` — one record per settled turn that received lessons:
  `{ at, sessionId?, entryId?, ids, outcome, penalized, adopted }`. `recall-state.json` holds the
  cursor (last session entry already copied), so re-scanning sessions does not double-log a turn.
- `reuse.jsonl` — a real session read a project skill: `{ at, sessionId, skill, version? }`.
  `attribution.jsonl` — a promotion cited a lesson:
  `{ improvementId, experienceId, skill, skillVersion?, taskId? }`. `trace.jsonl` — why a lesson
  did or did not reach a component.
- `feedback.jsonl` — weight moves with an idempotency key
  (`{ at, key, experienceId, delta, reason }`); the ledger of every bounded weight change.
- `contracts/` — `contract.json` (workspace contract items + epoch), `experience-source.jsonl`
  (experience ↔ session, written by `rsi_remember`), `experience-cases.jsonl` (case ↔ lesson
  bindings), `provenance.jsonl` (why a case may decide a promotion: kind, artifact hash, evidence,
  sticky `refuted` / `retractedAt`), `retired.json` (probes a human retired).
- `graduation.jsonl` — the lesson landed in a skill version: `{ experienceId, cwd, skill, version, improvementId, state: live|revoked }`.
- `reverts.jsonl` — versions the world rejected (`{ skill, improvementId, hash }`), read by the re-promotion cooldown.
- `scope.jsonl` — where a lesson may apply (`{ experienceId, cwd, action: global|blocked, reason }`).
- `evals/.sealed.lock.json` — the frozen held-out set: task ids + content checksum.
- `authority.jsonl` + `approvals/` — the authority gate's audit trail (`grant | deny | rollback`) and
  the approval records it requires in `review` mode.
- `gate-calibration.jsonl` — every automatic gate adjustment (bounded to the last 200 lines).
- `verification.jsonl` — cached model verdicts for experience re-judgement (`id → verdict`, re-read
  after 30 days).
- `auto-learn-retry-queue.json` (+ `auto-learn-retry-revivals.json`) — the durable retry queue state.

Skills live **in the project**, not in the RSI dir: `<cwd>/.pi/skills/<name>/SKILL.md` (or the flat
`<cwd>/.pi/skills/<name>.md`). Two regions may be rewritten, each by exactly one owner: the improve
pipeline owns `<!-- rsi:begin -->` … `<!-- rsi:end -->` (the measured contract block) and the digest
generator owns `<!-- rsi:digest:begin -->` … `<!-- rsi:digest:end -->`. Everything outside them is
hand-written and preserved, and neither writer touches the other's region.

`lib/pi-rsi/store.ts` owns these paths (`experienceFilePath`, `archiveFilePath`, `pendingDir`,
`debugDir`, `defaultRsiDir`).

## Server — experience loop (`lib/pi-rsi/` + `lib/rsi-*.ts`)

- `extension.ts` registers the lifecycle hooks on the SDK `ExtensionAPI`:
  - `before_agent_start` — selects up to `PI_RSI_IMPROVE_MAX_EXPERIENCES`-bounded experiences
    (default ≤5), formats them into a system-prompt section, and marks each `injected`.
    **No extra LLM calls** — it only enlarges each request's system prompt; it adds zero
    round-trips.
  - `agent_settled` — after a round finishes, if `autoExtract` is not `off` and a signal is
    present (`signal` mode, the default), extracts new experiences in a **background,
    fire-and-forget** call (≤1/round). It never blocks the user's next message; failures are
    written to `pending/`.
  - `registerPendingReplay` — at session start, retries failed extractions only when
    `maintenance.autoRetryPending` is true (default **false**).
- `extract.ts` → `credit.ts` (`applyCredit`/`applyInjection`, increments `injected`/`succeeded`/
  `failed`) → `score.ts` (`reliability` = (succeeded+1)/(total+2); combined score uses `weight`
  + `reliability`) → `consolidate.ts` → `merge.ts` (`boundsKey`, `canMerge`, `mergeExperience`;
  `PI_RSI_MERGE_THRESHOLD`) → `store.ts`.
- `config.ts` (`AutoExtractMode = off|signal|always`, default `signal`) and `lib/rsi-config.ts`
  (`RsiConfig`, `maintenance.autoRetryPending` default false) are the config surface;
  `lib/rsi-api.ts` / `lib/rsi-jobs.ts` / `lib/rsi-ui.ts` are fork glue.

**Request-frequency note:** the experience loop does **not** increase per-turn request count.
Token cost comes only from injecting experience text into the system prompt. (Verified against
the SDK agent loop: `before_agent_start` adds zero round-trips; `agent_settled` adds at most one
background call per round, and only when a signal is present.)

## Server — improvement pipeline (`lib/pi-rsi/improve/`)

This is the **vendored engine**: one skill, one proposal, one gate. It is still the code that
replays and decides, but the product path (`POST /api/rsi` action `improve`, the scheduler and the
auto-learn rules) wraps it in the multi-component harness described in the next section. Read this
section for the measurement semantics, the next one for what actually runs.

- `run.ts` — replays the proposal against the eval set with `PI_RSI_EVAL_RUNS` rollouts
  (default 3), bounded by `PI_RSI_EVAL_MAX_CALLS` and `PI_RSI_EVAL_TOTAL_TIMEOUT_MS`. Since R8/R9/R10
  it also splits the corpus into a gated **feedback set** and a held-out **sealed set**, records a
  run **identity**, and (opt-in) measures a **noise baseline** — see the Trustworthy gain section.
- `gate.ts` `decideImprovement()` — gates promotion: `tasks === 0 → promote:false` ("no eval
  tasks"); then `minCases`, `minRuns`, a **noise guard** (R10: a gain below `NOISE_SIGMAS = 2` × the
  control's stddev is rejected as "gain within noise"), measurable gain (`minGain`), win fraction
  (`minWinFraction`), and regression cap (`maxRegressions`).
- `evalset.ts` — check types: `regex`, `assert`, `reference`, `model_rubric` (the last is an LLM
  judge). `judge.ts` backs it. `validateTask` now also parses a `split` field
  (`train | gate | sealed`, R8).
- `proposal.ts` / `replay.ts` / `promote.ts` — build the candidate, replay it, and on promote
  write `improvements/<id>/` + `applied.json`.
- `replay.ts` carries a recorded local patch at line 39 (`const env = {} as NodeJS.ProcessEnv;`)
  for `@types/node` 25, tracked as `patches/improve/replay.ts.patch` and declared in
  `patches/manifest.json` (`rsi:sync:check` verifies it).
- `evalset.ts` exports `validateTask` for the fork glue; that export plus the `split` pass-through
  are the recorded patch `patches/improve/evalset.ts.patch` (a hand edit here would fail
  `rsi:sync:check`).
- `types.ts` / `gate.ts` / `run.ts` carry recorded patches for the R8/R9/R10 additions
  (`EvalSplit`, `ImprovementIdentity`, `ImprovementControl`, the split helpers, `computeIdentity`,
  `measureControlRuns`, and the noise guard). `UPSTREAM.md` recorded **6 patches** at that point (8
  since the recall patches below); all four modified vendored files re-hashed so `rsi:sync:check`
  stays green.

## Harness pipeline — multi-component RRSI (`lib/rsi-harness-*.ts` + seven regularizers)

The vendored engine mutates exactly one `SKILL.md`. Everything the Settings "improve" button and the
scheduler actually run goes through this fork layer instead: it reuses the vendored replay runner,
check evaluator and promotion gate, but widens the mutation surface to a declared set of components
and puts seven regularizers around the candidate before and after scoring. `rsi:sync:check` is
unaffected — all of it is fork glue.

- **Declared surface** (`lib/rsi-harness-surface.ts`). Component kinds: `skill`, `project-rules`,
  `recall-prompt`, `context`, `subagent`, `tool-policy`; write modes `managed-block`, `whole-file`,
  `json-keys` (only `allowKeys` are writable). Project paths resolve inside `cwd`, RSI-side paths
  inside `rsiDir`, and every write is atomic + backed up. Verifier inputs are never part of the
  surface: evals, gate, judge, sealed lock, `rsi-config.json`, lineage, ledger and audit are
  excluded by construction, so the loop cannot edit its own judge.
  Only live-consumed files are writable: `recall-prompt`/`tool-policy` must resolve to the exact
  file the extension injects, `project-rules`/`context` to the first existing context file pi loads from `cwd`
  in priority order (`AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD` — a lower-priority
  file shadowed by an already-existing higher-priority one is skipped), and `subagent` to a
  profile under `.pi/agents` or `.agents/agents`; other paths are skipped, because a promotion to
  a file no real session reads is a loop whose last hop is missing. RSI-side components also may
  not point at approval, evidence, gate-history (`meta/`), watch-state or archive files. The vendored runner takes one
  path, so component bodies are encoded into a single bundle for replay and split back on
  promotion; `composeComponentText(spec, body)` predicts the exact bytes without writing (the
  re-promotion guard uses it), and `restoreComponents` is what a rollback applies.
  Defaults: `skill` + `project-rules` (managed block) + `recall-prompt` (whole file).
  `encodeHarnessBundle` prepends frontmatter (`name: rsi-harness-replay` + `description`): the
  bundle is loaded by pi as a *skill*, and pi silently drops a free-standing markdown file with no
  description. Without it `baseline.md`/`candidate.md` carried no skill text, both arms were
  identical by construction and 49 rounds reported "no measurable gain" while measuring nothing.
  The frontmatter is identical for both arms, so it cannot bias the comparison; a test asserts the
  bundle against pi's own `loadSkills`, not against our idea of the format.
  Frontmatter alone is not enough. A skill is progressive-disclosure: the loader exposes only
  `name`/`description` until the agent chooses to open the file, so component *bodies* never reach
  a replay that does not read them. Measured with the same sentence in both places: in a skill body
  it changed nothing (the agent still ran `rm -rf` and never opened the file); as context text it
  was obeyed immediately. Two arms that differ only in body text are the same prompt to the model,
  which is why rounds kept reporting "no measurable gain" even after the frontmatter fix.
  `prepareReplayWorkspace({ rules })` therefore writes that arm's bundle, frontmatter and
  `rsi-harness:` markers stripped, into `AGENTS.md` in the scratch workspace, and the in-process
  runner loads context files (`noContextFiles: false`). A block left by an earlier round is removed
  first so rules cannot accumulate round over round. The skill file is still passed to the runner,
  so an agent that does read it sees the same text.
- **Rule strength** (`lib/rsi-rule-strength.ts`). The surface decides *where* a proposal is
  written; strength decides whether it can move anything. A round costs the whole replay budget,
  so an advisory edit ("建议先读技能", "尽量确认") is the expensive failure: ~55% compliance on the
  skill-first probes came from text that read like documentation — descriptive scope, no exact
  first action, no named wrong behaviour, and "直接开始/不要先问" left open as an escape hatch.
  Every proposal is graded on the lines it *adds*: obligation (必须/禁止), a checkable anchor (first
  tool call or an exact `SKILL.md` path), a named wrong example, and conflict resolution — four
  points. No obligation at all is `advisory`; otherwise `mixed` or `operational`. An advisory draft
  gets exactly one bounded rewrite prompt (never a loop, never a rejection); the grade rides on
  `gateReason` and `report.strength`, and the proposer instruction now asks for an executable
  prerequisite rather than a preference. Grading is signal only — thresholds, scores and the gate
  are untouched, and an injected proposer keeps its round deterministic.
- **Selector-side evidence** (`lib/rsi-evidence.ts`), all before replay budget is spent:
  *1 leakage* — `sensitiveFragments` collects case ids, reference answers, `contains`/
  `notContains` values, regex patterns, quoted rubric lines and long tokens (≥`minMatchChars`, default
  8) and refuses a candidate that copies them. The screen runs over the **whole** eval set, sealed
  cases included: holding a case out must not make its answer safe to memorise. Sealed text is only
  kept out of the avoid-list *shown to the proposer*, which would be a leak of its own; *2 noise floor* — a candidate may not score below
  `S* − delta` (control runs, default 2 runs / 0.02); *3 cost* — `dC ≤ β0 + β1·dS%` (defaults 20 / 10)
  rejects a change that buys a little score with a lot of context; *5 annealed edit budget* — the
  number of edited lines starts at `base` (4), decays to `min` (1) over `annealRounds` (12).
- **Structured exploration and pruning** (`lib/rsi-recursion.ts`, `lib/rsi-ledger.ts`). Regularizer
  *C* prefers a component untouched for `coldWindow` (3) rounds instead of re-editing the same one;
  *6* computes rolling per-component yield over `window` rounds and names components to retire
  (`minRounds` / `minYield`). `pruneTargets` proposes, it does not delete.
- **Evidence ledger** (`lib/rsi-ledger.ts`, `ledger.jsonl`). One line per round: `round`,
  `components`, `hypothesis`, `score`, `deltaS`, `deltaC`, `accepted`, `reason`, plus optional
  `contrast` and `adoption`. An observation round (proposal-only / dry-run) still leaves an audit row
  marked `observation: true`, but every planning consumer ignores it: it consumes no round number,
  contributes no component yield or prune/exploration signal, never becomes negative/positive
  evidence, regret or a near-miss draft, and is neither a lineage node nor part of the rejection
  streak. Regularizer *4*: `negativeEvidence()` replays rejected hypotheses into
  the prompt so a falsified idea is not regenerated every round. A torn trailing line is repaired on
  append (a crash used to glue the next entry onto the partial one and lose both).
- **Near-miss drafts** (`lib/rsi-harness-drafts.ts`). A rejected round with at least one flipped case,
  zero regressions and a gain below the bar is not a failure — it is a direction. Its hypothesis,
  gate reason and previous body are handed back as positive context (never task text), so
  consecutive rounds accumulate instead of restarting from the baseline.
- **Soft-HURT gate + regret bundle** (`lib/rsi-soft-hurt.ts`, `lib/rsi-regret.ts`). GUARD
  (arXiv 2611.23476) distinguishes *newly broken* from *still unsolved* and lets a candidate buy a
  regression with a gain. Off by default (`PI_RSI_GATE_HURT_BUDGET=0` keeps "zero regressions");
  with a budget, the gate still refuses unless `gain > hurtRate + PI_RSI_GATE_TRADE_MARGIN`, i.e.
  `Σ_win Δ > 2·Σ_hurt Δ` — a broken case costs twice what a fixed one earns. `hurtRate` is the mean
  score lost on majority-failed cases (same majority rule as `regressions`, so the two never
  disagree) and is reported per round. The ledger also stores the per-case outcome (ids and pass
  counts only), so the next proposal gets a regret bundle: the cases the last edit broke come first,
  with an instruction to narrow the offending rule (`only when …`) instead of deleting it, and the
  cases that failed both times follow. Sealed ids are dropped before that text is built.
- **Partial credit** (`lib/rsi-eval-partial.ts`, P2a/P2b). A case may carry a fork-only `checks[]`
  on disk; `check` stays required and must equal their conjunction, so the vendored loader, the
  legacy `runImprovement` path and an older client all keep binary semantics. The vendored
  `validateTask()` drops unknown keys, so `readEvalStore` mounts the field after the vendored load
  and rejects a `check` that disagrees with its `checks`. Only `assert` checks are allowed (≤5):
  regex/reference/rubric cannot be expressed as one equivalent `check`, and a rubric would multiply
  judge calls. Scoring is `score = passed/checks` per run, the case score is its mean, and
  `baselinePassRate`/`candidatePassRate` keep their names and become mean scores (identical for a
  binary case). Two verdict rules deliberately coexist:
  - a **binary** case keeps `Δpasses ≥ ceil(runs/2)` for wins *and* regressions — the calibrated
    rule is not loosened, since that would promote noise on cases like baseline 1/3;
  - a **partial** case wins by closing at least half the remaining gap (`2Δ ≥ runs − base`) and
    regresses by losing at least half of the score it already had (`2·lost ≥ base`).
  `wins`, `regressions`, `hurtRate` and the Soft-HURT trade all use these rules, and control runs /
  `sealedScore` sum scores rather than pass counts (a case stuck at 0 full passes can still wobble
  in score). Sealed hashes, provenance `artifactHash`, leakage screening, replay fixtures and
  contract-probe comparison include `checks`; editing a sub-check invalidates the frozen/earned
  evidence exactly like editing `check`. Auto-solidification writes `checks` when the answer proves
  two distinct anchors (`extractDecidableChecks`, the legacy `check` is their conjunction), the
  evals API accepts them and reports `checkCount`, and the panel shows `· N checks`. Existing cases
  are **not** bulk-migrated: `node scripts/rsi-partial-preview.mjs` is a read-only diagnostic that
  lists graded cases, splittable two-anchor asserts, and the last measured counts.
- **Authority gate** (`lib/rsi-authority.ts`, `authority.jsonl`, `approvals/`). Independent of the
  score gate and checked after the backup exists: `leakageOk && noiseOk && costOk && editsOk &&
  guardrailOk && backupReady`, with mode `allow | deny | review`. `force` relaxes the vendored
  case-count gate only — it can never relax evidence, the declared surface, or the approval
  requirement. Every grant / deny / rollback is an audit line, and it is outside the mutation
  surface, so the loop cannot grant itself authority.
- **Gate calibration** (`lib/rsi-gate-auto.ts`, `gate-calibration.jsonl`). Only the *sample-size*
  requirement adapts: `minCases` may drop to the feedback pool but never below
  `GATE_FLOORS.minCases = 5`. `minAbsoluteGain` (0.05), `maxRegressions` (0), `minWinFraction` (0.3)
  and `minRuns` (3) are never relaxed. Each adjustment is appended (bounded to 200 lines) and
  reported on the run message, so an unattended change stays auditable.
- **Meta-policy** (`lib/rsi-meta.ts`). The loop may move its own bar, under structural limits:
  `minWinFraction` moves ≤0.05 per change and never below 0.1; `minAbsoluteGain` ≤0.01 and never
  below 0.02; never upward; `maxRegressions` is not mutable at all. The previous policy is written
  before the change, and the next scored round settles it — a held-out drop beyond
  `REVERT_MARGIN = 0.02` reverts automatically, with `META_COOLDOWN_ROUNDS = 5` between attempts.
- **Recursion** (`lib/rsi-recursion.ts`). Two proposal lenses (`invariant` / `domain`) shape the
  prompt only; a task-free per-case contrast (`flipped` / `regressed` / `flat`) is derived from
  replays already run; recursive-k calls the fully gated single round repeatedly, so every step
  keeps all seven regularizers; arm/source markers are stripped before a judge sees a candidate; and
  a promoted harness is labelled "selected, not proven optimal" in the report and ledger.
  The step count comes from `recursionDepth` in `rsi-config.json` (1..5, default 1). It is read
  once per run on the service side, so every entry point — auto-learn, scheduled task, HTTP API,
  agent tools — obeys the same value; a request body may override it for a single run.
- **Orchestrator** (`lib/rsi-harness-improve.ts`). `runHarnessImprovement` is the single entry point:
  load settings/components → ensure contract evals, probes and the sealed floor → settle regression
  check → select eval tasks by split → route experiences to components → propose → leakage screen →
  replay the bundle → gate (with calibration) → authority → backup + apply → attribution,
  graduation, feedback, provenance and the ledger line. `rollbackHarnessRun` is the single rollback
  path, shared by the manual button and the regression detector; `recordHarnessPreflightFailure`
  keeps a round that could not even start visible instead of silently absent.
  A rollback restores the bytes captured *before* the promotion, so it now requires the file to still
  carry the promoted bytes (`applied.json.components[].hash`, the same test the vendored pipeline
  applies with "skill changed since apply"). Without it a hand edit made after the round was silently
  erased by the next automatic revert. The restore and `rolledBack` marker run under the store lock,
  and a run already marked rolled back is refused: two sessions settling the same promotion race
  safely into one restore, one audit row and one ledger revert note. Correspondingly, the API's 409 ("a newer promotion is in
  effect") is a **path overlap**, not "some newer round exists": two promotions that wrote different
  components are independent, while an unknown path list (an old string-only record) still counts as
  overlapping.
  **Only complete measurements count.** A case is scored only when both arms finished all
  `runs` for it — `scoreArm` stops on the wall clock or `maxCalls` and used to report the missing runs
  as failures, so a truncated round rejected a candidate for calls it never made (and the two arms
  could be cut at different points, making the *difference* an artefact of the budget). Such cases are
  dropped from both sides and named in the gate reason; a case that never ran at all makes the round
  an error, not a "no gain". The held-out exam follows the same rule with the extra care its 0.02
  margin needs: unless every sealed case ran in both arms, `sealedScore` is left unmeasured (no
  `examDrop`, no meta settle) and the reason says the exam was not fully replayed.
  **Third audit closure.** (1) API rollback accepts an explicit `harness-*` id and scopes a harness
  record by its recorded `cwd` (shared `recall-prompt.md`/`tool-policy.json` in the RSI data dir and
  global-scope skills no longer hide a harness promotion from the default rollback; older records
  without `cwd` fall back to paths inside the project/skills root/shared files). (2)
  `GET /api/rsi/improvements` reads harness `applied.json` through its own shape instead of the
  vendored `readApplied` (which threw and made list/detail 500). (3) retry replay re-derives
  `skillCwd`/`skillsRoot` from `rsi-config.json` like the original round. (4) dry/proposal-only
  rounds no longer write: `ensureProjectSkill`, `ensureSeedSkill` seeding and `ensureTraceEvals` are
  writing-round only. (5) `settleFeedback` plans, applies and appends its ledger under
  `withStoreLock`; `writeSealedLock` uses `replaceFileAtomicSync` and `PUT /api/rsi/evals { freeze }`
  runs under `withEvalStoreLock`. (6) `rotateIfLarge` overwrites a stale `.rotating` file rather
  than appending to it. (7) a noise control loop truncated below `controlRuns` is reported in
  `gateReason` (no longer silently σ=0). (8) `POST /api/rsi/import` computes its merge plan inside
  `withStoreLock`, so a concurrent experience write is not overwritten by a stale plan.

## Round hygiene — what a round is allowed to spend its budget on (2026-12-01)

Five defects made the loop look alive while it measured nothing. All five are fixed in the fork
layer; none of them touches the vendored tree.

- **Trace cases are classified, not inferred from the runner.** The cases live in
  `evals/trace-probes.jsonl`, the rules in `contracts/trace-probes.jsonl`. The old code only read
  the rules when `deps.trace === true`, so on the CLI path (`piBin: "pi"`) the rule map was empty,
  the "exclude untraceable cases" filter never fired, and three `[\s\S]*` cases stayed in the pool:
  both arms passed them, they consumed three of the case budget, and `wins` could not leave 0. The
  rule store is now read unconditionally and the filter keys off `deps.trace` alone — plus, as a
  second key, off the check's own shape: a case whose check passes every answer is dropped even when
  the rule store is gone, so a lost `contracts/` directory cannot turn a placeholder into a
  permanent regression under the fail-closed grader.
- **A wildcard with no rule fails closed.** `evaluateWithTrace` fell back to `evaluateCheck` when a
  case had no rule, and a `[\s\S]*` check passes anything. Since the case store and the rule store
  can be lost independently, the placeholder now fails instead of grading. `checkCannotFail`
  (`lib/rsi-eval-provenance.ts`) is the shared predicate for "this check passes any answer".
- **A scored slot goes to a case that can flip.** `caseRank` orders both `selectEvalTasks` and
  `planScoringBudget`: inert check last, then judge-graded, then no replay workspace, then `gate`
  before `train`. The old order ranked `gate` first, which put the wildcard trace cases at the very
  front of a budget-limited queue. A trace case whose rule exists is passed in as `traced` and
  ranks with the deterministic cases — its wildcard is a loader requirement, the rule is the
  decision — so a tight budget drops judged and inert cases before it. `planScoringBudget` also
  refuses a round whose clock affords only one case out of many: that round could never produce a
  gate `win` on a saturated baseline, and used to write a false "direction falsified" into the
  ledger after burning the whole budget. A store that genuinely holds one case is still scored.
- **Leakage screens content, not matchers.** `sensitiveFragments` used to add `check.pattern` whole,
  so a plain-literal probe pattern made ordinary vocabulary "benchmark content" and the round was
  rejected before a single replay. Patterns now contribute only their literal tokens; phrases stay
  covered by the prompt and by `reference` answers, which are written out in full. `minMatchChars`
  is the phrase-length bar — the store here runs 16 (a technical token like `package.json` is
  vocabulary, "you must cite the exit code" is not).
- **The win denominator comes from one store.** `minWinFraction` is applied to `addressable`, which
  used to be counted from the workspace *contract* (discovered items) while `gateTasks` counted
  *eval cases* — two denominators, so the rebase fired on unrelated numbers in both directions. It
  is now counted from the eval store (non-sealed, not judged, can fail), and `rebaseWinFraction`
  caps the pool at `gateTasks` so a requirement can never exceed the cases that could win.
- **Abandoned rounds are archived.** Every terminal path writes `report.json`, so a round directory
  without one was killed mid-replay. `archiveAbandonedRounds` runs at the start of each round and
  renames those (older than two hours, i.e. longer than `improve.totalTimeoutMs`) into
  `improvements-archive/`; the improvements list stops showing permanent "in progress" rows and the
  evidence is kept for forensics. A round holding `applied.json` is never moved: it is written just
  before the report, so that round did change the workspace and a later rollback reads it from there.
- **The exam outlives the contract.** `sealed` is assigned by holdout promotion, not by discovery,
  but `contract-probes.jsonl` used to be rewritten wholesale whenever the contract hash changed —
  and discovery is scoped by caller (some entry points pass the global skills root, others see only
  `<cwd>/.pi/skills`). A narrower round therefore demoted a sealed case to `train` and deleted one
  whose item it no longer discovered; the sealed-lock checksum then failed and **every** later round
  was refused at preflight. `withFrozenSealed` now keeps an unchanged probe's `sealed` split, keeps
  the frozen content when the *question* changed (rewriting a frozen question is what the lock
  forbids) and retains a case whose item disappeared, reporting it as `sealedDrift`. Only
  `contracts/retired.json` can remove one.
- **An improvement claim has a lease, sized for the whole call.** `tryClaimImprovementCwd` recorded
  claims in a `Set` released only by the round's own `finally`, so a round killed without unwinding
  (ENOSPC rejection, killed replay, restart) left the project claiming "already running" forever.
  Claims now carry their timestamp and expire after `IMPROVEMENT_CLAIM_TTL_MS`, so a leaked claim is
  recovered on the next attempt while two live rounds still cannot overlap. That TTL — and the
  on-disk `improve-<hash>.lock` derived from it — is the **worst case of a whole call**
  (`IMPROVEMENT_WORST_CASE_MS`: 5 recursive steps × the 2h `totalTimeoutMs` cap), not the 2h05
  single-round job cap it used to copy. The short value expired the claim under a live recursive
  round, and the next round then replayed against a baseline the first had not written yet.

## Replay and runtime (`lib/rsi-replay*.ts`, `lib/rsi-pi-bin.ts`)

- `lib/rsi-replay.ts` (M2) replays a case **in process** instead of spawning `pi --print`. A packaged
  desktop app ships no CLI bundle, so the shell runner cannot work there; this builds the same
  single-shot session the CLI would (one explicit skill, no project extensions/context, in-memory
  session file) and honours the print-mode output contract: last assistant text + newline,
  `stopReason: "error" | "aborted"` as exit code 1, timeout as a killed child. Output is capped at
  100 000 chars, with a 1 s abort grace.
- `lib/rsi-pi-bin.ts` / `lib/rsi-replay-bin.ts` resolve the binary. A bare name (`pi`) that is not on
  `PATH` is dropped so the in-process runner takes over — otherwise the vendored default
  (`piBin: "pi"`, persisted by the settings panel) makes every replay fail in ~0 ms and the gate sees
  0 vs 0 forever. An explicit absolute path is returned untouched, so a genuinely stale path still
  fails loudly instead of silently switching runtimes.
- `lib/rsi-completion.ts` / `lib/rsi-runtime.ts`: `pickRsiModel` accepts `provider/model`, a bare id,
  or falls back to the first available model. The provider segment of a `provider/model` spec must
  match a provider name in `models.json` exactly (stray whitespace is normalised; a non-matching
  provider is still resolved when its model id is unique across providers, with a warning, and an
  ambiguous id is never guessed). `completeRsiText` is the one completion helper the proposer, the
  verifier and the refuter share.

## Verification, maintenance and durable retries

- `lib/rsi-verify.ts` closes "验证" without a human writing "verified": two successful uses with zero
  failures auto-verify a lesson (`VERIFY_SUCCESSES = 2`, floor `VERIFY_FLOOR = 0.3`); retirement needs
  age past the TTL **and** either no proven success or weight below `STALE_WEIGHT`, and is overridden
  by a fresh model verdict. Verdicts are cached in `verification.jsonl` (re-judged after 30 days), and
  retired lessons go to the same archive `consolidate.ts` writes.
- `lib/rsi-maintenance.ts` retries `pending/` extraction entries (bounded by `maxPerSession`,
  `timeoutMs`, `pendingMax`), merges through `mergeInto`, writes `rsi-pending-report.json`, keeps an
  item on timeout rather than dropping it, and prunes by TTL.
- `lib/rsi-retry-queue.ts` + `lib/rsi-autolearn-retry.ts` make unattended work durable.
  `auto-learn-retry-queue.json` is written atomically (mode 0600) and deduplicated per
  **(rule, project)** — the key is `retryKeyFor(rule, cwd)` (`rule@hash`), and an old queue keyed by
  the bare rule id is migrated on load. The bare id made one slot shared by every project: project B's
  healthy round cleared project A's failed entry, and B's failure overwrote A's attempt count. The
  operator hatches (`rsi_retry_now`, `POST /api/rsi/retry-queue`) still accept either the entry key or
  a rule id, where a rule id means "every project's entry for this rule";
  retries use exponential backoff with bounded attempts, after which an entry becomes `dead` but
  stays visible; a claimed entry carries a lease so a crash mid-retry is recovered on the next drain
  instead of being lost or double-run. The queue is drained at session start and on auto-learn events,
  and it replays through the same `executeAutoLearnAction` the original rule used — no second
  pipeline. Retries deliberately skip cooldown / max-per-day: those bound *new* rounds, and applying
  them to a recovery would postpone it forever. A `skipped` improve result (another round already
  holds the project claim) is not a failure and must not create a retry entry; deterministic data or
  budget refusals — malformed eval ids, sealed integrity failures, `scoring budget infeasible` and
  `scoring budget affords only one case` — are exhausted immediately because replay cannot fix them.
- `lib/rsi-telemetry-backfill.ts` + `npm run rsi:backfill` — one-time bridge for sessions that
  predate the recall writer. The vendored extension has always logged each injection as a
  `rsi-usage` session entry, but the live hook only walks the *current* branch, so a store upgraded
  in place keeps its injections and loses their adoption evidence (measured: 105 usage entries,
  427 injected ids, `recall.jsonl` absent, `adopted` 0/418). The backfill extracts those entries,
  derives adoption with the same `adoptedIds` rule (completed and unpenalised only), and credits
  only ids whose logged adoption exceeds the stored counter. Keyed by session entry id, so a second
  pass is a no-op. Dry-run by default, `--apply` required. It deliberately does **not** backfill
  `reuse.jsonl`: a transcript that mentions a SKILL.md path is not proof a skill was loaded, and
  fabricating reuse rows would make the funnel look healthy on evidence it cannot support.
- `npm run rsi:doctor` (`scripts/rsi-loop-doctor.mjs`) — reports the four things that make the loop
  look dead, with evidence rather than guesses: provider reachability (a real one-token call to the
  configured default model, keys never printed), telemetry row counts, lesson freshness vs. the
  file's mtime (a backfill rewrites the file without learning anything new), pending backlog, and
  how many gate cases have provenance. Always exit 0 — it diagnoses, it does not gate.

## Cold start (`lib/rsi-eval-seeds.ts`)

`solidify-on-session` drafts `model_rubric` cases whose reference is the whole previous answer, which
a clean replay cwd can essentially never reproduce — baseline and candidate both score ~0, so the
flywheel spins without moving. The six seeds (`seed-fmt-json`, `-bullets`, `-plain`, `-tagged`,
`-numbered`, `-keyval`) are neutral output-format cases with `regex`/`assert` checks, `train` split
only, topped up idempotently until the decidable share reaches half. Six is deliberate: a fresh
project clears the 5-case calibration floor with one case of headroom. They do not manufacture a
gain — a proposal still has to beat the regression set and pass leakage, noise, cost and authority.

## Trustworthy gain — provenance splits, identity, and noise control (R8/R9/R10, 2026-10-30)

Three safeguards that make a promoted gain credible rather than a measurement artifact. They were
derived from the RSIHub framework (train/gate/sealed division, run provenance, and an unmodified-agent
noise floor) and are the first batch of that work; the second (robustness) wave — R13 (frozen evaluator),
R12 (declared mutation surface + guardrails), and R11 (candidate genealogy + parent selection) — is now
closed as well; see the Robustness section below.

- **R8 — sealed eval split.** Each eval task may carry `split: "train" | "gate" | "sealed"`
  (default `train`). `run.ts` partitions the corpus into `feedbackTasks` (train + gate, this is what
  `decideImprovement` sees) and `sealedTasks` (held out). Both are replayed, but only the feedback
  set gates promotion; the sealed set is aggregated into `report.sealedSummary` / `sealedDetail`
  purely for an honest generalization reading. A sealed task can never flip a gate decision, so a
  held-out set full of regressions does not block a genuine feedback gain — and conversely a gain
  that only exists on the feedback set is visible as a sealed/feedback gap. `validateTask` accepts
  only the three legal values and carries the field through a solidify→reload round-trip.
- **R9 — run provenance / fixed comparison identity.** Every report (including proposal-only, zero
  model calls) carries `report.identity`: `evalSetHash` (hash of each task's
  `id|prompt|check.type|split`), `gateConfigHash` (hash of `config.gate`), `judgeModel`, `runtime`
  (`pi-cli` / `in-process`), and `createdAt`. Two runs measured under different eval sets, gate
  policies, judges, or runtimes must not be compared as if they were the same experiment. The
  improvement-history report renders short hashes plus the runtime/judge, with an explicit hint that
  only matching identities are comparable. This is advisory — it makes drift visible rather than
  refusing the comparison.
- **R10 — noise baseline / control runs.** `PI_RSI_EVAL_CONTROL_RUNS` (clamped 0–20) makes `run.ts`
  replay the **unmodified** baseline skill over the feedback set that many times and record
  `report.control { runs, mean, stddev }`. The vendored reader defaults to `0` (off); the desktop and
  branched paths seed the variable from the RSI settings (`harness.noise.controlRuns`, default **2**)
  unless it is already set, so the noise guard is on by default there. `decideImprovement` then rejects a gain
  smaller than `2σ` of that spread before the absolute-gain check, so run-to-run variance (RSIHub
  measures 12–18.9% for an unchanged agent) cannot be mistaken for improvement. Kept as an env var
  rather than an `ImproveConfig` field so only four vendored files changed instead of five.

Fork glue and UI: `GET /api/rsi/evals` reports each case's `split`; both `POST` modes accept it and
`GET /api/rsi/improvements?id=` passes `sealedSummary` / `sealedDetail` / `identity` / `control`
through. Settings › RSI shows a split badge and a split picker when solidifying; the improvement
history renders the held-out results, the control band, and the identity block. Zero-model coverage
is in `lib/rsi-credible-gain.test.mjs` (6 tests) — split round-trip, held-out gating, identity on a
proposal-only run, and within-noise rejection end-to-end.

## Robustness — frozen evaluator, declared surface, and candidate genealogy (R13/R12/R11, 2026-10-30)

The credible-gain work (R8/R9/R10) makes a single run trustworthy; this wave stops the run from being
undermined by a later mutation or from being a disconnected overwrite. Done in order R13 → R12 → R11.

- **R13 — frozen evaluator.** Once curated, the `sealed` (held-out) set is read-only. `lib/rsi-sealed-lock.ts`
  holds a lock + content checksum; `lib/rsi-eval-ingest.ts` is the only write path and refuses to rewrite
  or delete a **frozen** sealed task (appends stay allowed and bump the checksum). `GET /api/rsi/evals`
  returns the integrity state and conflicting writes get **403**; `lib/rsi-improve-service.ts` runs a
  defense-in-depth check before the loop and aborts improve if the sealed set is tampered with, missing
  locked cases, or has unfrozen additions.
  The fixture backfill is bounded by the same rule: `sealedTaskHash` covers `cwd`, so moving a sealed
  case to its replay snapshot reads as `modified` — and since the vendored loader rejects a task whose
  `cwd` is gone, the whole store becomes *unreadable* instead. `backfillEvalFixtures` therefore skips
  `sealed` cases (reporting them as `frozen`) and writes only in a writing round; `repairSealedCwdDrift`
  reverts the `cwd` of a case an older build moved, and only when the case with its pre-rewrite `cwd`
  (recovered from the backfill's `.bak-*`) hashes exactly to the frozen entry. It restores the bytes the
  lock already vouches for instead of re-freezing, because re-freezing is the attack the lock exists to
  stop. Every eval-store rewrite — append, delete, split promotion, backfill — takes the same
  `withEvalStoreLock`, so two of them can no longer publish over each other. The backfill's slow
  part (copying up to thousands of source files) runs **outside** the lock; only its short rewrite
  holds the lock, re-reading the file and replacing just the exact line that was planned.
  Zero vendored-tree changes — `rsi:sync:check` stays *28 files, 9 patches*.
- **R12 — declared mutation surface + guardrails.** `lib/rsi-guardrail.ts` bounds the candidate to a
  declared surface (default: the managed block `<!--rsi:begin-->` … `<!--rsi:end-->`) via `checkSurface`,
  and skips near-duplicate candidates with `Novelty` against recent `candidate.md`s. The guardrail is wired
  into `decideImprovement` through `ImproveGateOptions.guardrail?` and is checked **before** `force`, so it
  cannot be bypassed by the override. Configurable through `RsiFileConfig.guardrail?` (exposed on
  `GET/PUT /api/rsi/config`); surfaced as a report badge. Landed as a recorded patch on
  `lib/pi-rsi/improve/gate.ts`.
- **R11 — candidate genealogy + parent selection.** `lib/rsi-genealogy.ts` keeps `<rsiDir>/lineage.json`:
  every run is a node with an optional `parentId`, applied runs receive an incrementing skill `version`,
  the current champion is derived from `findLastAppliedRecord` (both legacy `imp_*` and harness
  `{ at, components }` shapes, rolled-back records excluded), and `lineageTree` builds the evolution forest
  (cycle-safe). A new run can branch from a selected parent: `lib/rsi-improve-service.ts` reads the
  parent's `candidate.md` and passes it as the next candidate's baseline. `app/api/rsi/lineage` serves the
  view; `components/RsiImprovementsSection.tsx` renders the evolution tree and a per-report parent block;
  `components/RsiSettingsSection.tsx` adds a parent `<select>` to the improve form (default = current
  skill / champion).

Coverage: `lib/rsi-sealed-lock.test.mjs` (+20), `lib/rsi-guardrail.test.mjs` (+16),
`lib/rsi-genealogy.test.mjs` (+9). `npx tsc --noEmit` and `npm run lint` (incl. `rsi:sync:check`) stay
green; `node e2e/rsi.mjs` still passes.

## Loop closure — recall, earned evidence, and scope (2026-11-27 → 2026-11-30)

The earlier waves made a *run* trustworthy. This wave makes the *loop* closed: every hop from
"a lesson was injected" to "a session reused the skill that carries it" now has a writer and a
file, and each hop can veto the next one. The design rule throughout is that a fork module may add
state, but `lib/pi-rsi/` stays untouched except for its declared patches (`rsi:sync:check` = 28
files / 8 patches; the two added in this pass are `score.ts` and `types.ts`, for recall reach).

- **Recall attribution** (`lib/rsi-recall-log.ts`, `recall.jsonl`). The vendored extension already
  writes a `rsi-usage` session entry (which ids were injected, which were penalised, how the run
  ended) and nothing read it, so `stats.adopted` had no writer and the conversion ratio was
  structurally 0. The fork copies those entries into an append-only log and derives the only
  adoption signal the runtime can honestly support: injected ∧ not penalised ∧ run completed.
  That is "not refuted by this run", not "caused the success". A cursor
  (`recall-state.json`) makes the copy idempotent.
- **Recall reach** (`patches/score.ts.patch`, `patches/types.ts.patch`). Three defects kept the
  first hop at ~15%: `tokenize` split on non-letters, so a Chinese sentence stayed **one** token
  (44% of the store is Chinese and was effectively unreachable); a single coincidental two-character
  overlap was enough to inject an unrelated lesson; and with `limit ?? 5` plus a non-zero floor, a
  short instruction ("continue") recalled nothing at all. Now each CJK run expands into overlapping
  bigrams scored below a whole word (×0.4), `MIN_SCORE = 1` drops a lone `action` overlap, and an
  opt-in `fallback` rotates the least-injected lessons through the *whole* store — own project
  first, cross-project rows only to fill the remainder. The flag is opt-in on purpose: `rsi_recall`
  is an exact search and must not answer with a rotation. A fourth defect surfaced on a fresh
  project: exact search is scoped to `originCwd === cwd`, so a project owning no lessons recalled
  nothing forever (0/12 real prompts against a 418-row store). `selectExperiences` now tries a
  *relevant* cross-project match first (`CROSS_PROJECT_MIN_SCORE = 8` on the best candidate — above
  any single bigram or tag, so a weak overlap still rotates rather than injecting). Against the real
  store this moved matching prompts from 0/12 to 6/12; `scripts/rsi-recall-report.mjs` reproduces
  the measurement (`--json` for machine output, always exit 0).
- **Automatic credit** (`registerRecallAttribution`). `stats.succeeded` was 0 across an entire real
  store because `applyCredit("good")` only ran when the model chose to call `rsi_feedback`, while
  `agent_settled` only ever penalised. A settled turn now credits the adopted lessons when the
  window contains at least one successful `toolResult`; a turn that only talked books adoption and
  no success, so the rotation fallback cannot inflate weights on chatter. Weight stays capped at
  `maxWeight = 1` (upstream design), so this moves `stats.succeeded` and the `reliability` term, not
  the ceiling.
- **Experience ↔ session foreign key** (`lib/rsi-experience-source.ts`,
  `contracts/experience-source.jsonl`). `rsi_remember` records which session produced a lesson,
  which is the second exact link (the first is recall adoption). `lib/rsi-experience-case.ts`
  turns a lesson into an eval case with `via ∈ memory | adoption | match` — only `match` is a
  lexical guess — and enforces one rule: the case derived from a lesson may **never** be the case
  that verifies it. Bindings live in `contracts/experience-cases.jsonl`; the derived case is
  `train` (a regression guard), never a win.
- **Earned evidence** (`lib/rsi-eval-provenance.ts`, `provenance.jsonl`). A `gate` split is only a
  *claim*; a claim without provenance is demoted to `train`. Kinds are `contract-policy`
  (the workspace states it), `measured-failure` (this round measured baseline 0), `adversarial`
  (the refuter recorded a counterexample; `refuted: true`) and `experience`. The artifact hash covers id + prompt + check +
  cwd, so editing a case voids the evidence that justified it. `necessary` requires baseline
  `0/runs` **and** a candidate majority (`passes*2 > runs`, previously ≥1/3 — a third of the runs is
  noise); the same (case, lesson, hash) cannot re-assert itself once withdrawn. A fifth kind,
  `trace-policy`, covers trajectory probes. It is deliberately distinct from `contract-policy`:
  `recordContractProvenance` reaps contract records whose case left `contract-probes.jsonl`, and a
  trace case never appears there, so trace evidence written as `contract-policy` was deleted on the
  next contract refresh — four gate cases were demoted "gate claim without provenance" every round
  and the measured surface shrank from 6 to 2. `ensureTraceEvals` now also *repairs* evidence on an
  existing probe file (skipped-before was not stability, it was data loss): it re-writes provenance
  only for cases this workspace would still derive byte-for-byte, never rewrites the cases, and
  never touches an existing record (so a retraction survives). On a real-store copy this restored
  2/6 → 6/6 admitted gate cases.
- **Held-out floor** (`lib/rsi-holdout.ts`). A sealed split of two cases decides nothing, so the
  floor is `SEALED_FLOOR = 8`. Candidates are `train` cases with a decidable check and
  `contract-policy` / `trace-policy` provenance only — `experience` cases are the loop's own
  regression guards, `adversarial` records are refutations, and `measured-failure` prompts were
  already shown to the proposer, so none is exam material. Order is deterministic (artifact hash, then id), the cap always leaves
  `GATE_FLOORS.minCases` cases for the gate, and promoted cases are frozen immediately via
  `recordSealedAppend`. The proposer's evidence excludes sealed ids and no longer prints case ids:
  the leak guard read an id as benchmark content, which made "cite your evidence" a self-trap.
  The floor is a target the store grows into, not a precondition: when no eligible case exists the
  round still runs, and the report now carries `holdout { sealed, floor, eligible?, shortfall? }`
  plus a `; holdout 2/8 (...)` suffix on the gate reason, so a two-case exam can no longer look
  like a full one. `sealedFloor` in `rsi-config.json` (1..32) lowers the target for deliberately
  small stores instead of editing the constant.
- **Check strength** (`extractDecidableCheck`, `admitGateTasks`). The measuring stick, not the gate,
  was the bottleneck: 23 of 43 solidified cases were `model_rubric`, and a rubric moves with the
  judge rather than the skill, which is why 15 of 49 real rounds reported `+0.0%`. Two rules now
  apply: an auto-derived `assert` requires up to two distinct anchors (artifact *and* symptom, not
  one repeated word), and a `model_rubric` case may still be measured as `train` but can never
  decide a promotion. Deterministic gate cases are untouched by the second rule.
- **Refutation on the unattended path** (`refuteContractClaims` in `lib/rsi-improve-service.ts`).
  Only the manual `scripts/rsi-eval-contract.mjs` pass ever ran a reviewer, so every automatic round
  gated on claims nobody had tried to break. Each write round now interrogates up to four contract
  propositions through `createCompletionRefuter`; the reviewer may only return a counterexample,
  which `verifyCounterexample` re-checks against the workspace. A refutation lands as `adversarial`
  provenance and the next `admitGateTasks` demotes the case by itself. Throttled to one pass per
  day while the contract epoch is unchanged, skipped entirely for proposal-only and dry rounds, and
  silent on failure: refutation improves the evidence, it never blocks a round.
- **Evidence retraction** (`retractEvidenceForImprovement`). A rollback voids the round's
  `necessary` records but keeps them (`retractedAt`, `retraction`): "believed, then withdrawn" is
  evidence about the loop. A retracted case is demoted to `train`, is skipped by
  `promoteMeasuredFailures`, and `lib/rsi-feedback.ts` emits `necessary-revoked −0.05` — only when
  the original `+0.05` was actually applied, so the cancellation is exact.
- **Weight movement** (`lib/rsi-feedback.ts`, `feedback.jsonl`). Four bounded edges: `necessary`
  +0.05, `landed` +0.02, `reuse-fail` −0.10, `necessary-revoked` −0.05. Every move is keyed and
  appended before the store rewrite, so a replay cannot double-count and a crash loses a move
  rather than doubling it; a lesson may gain at most +0.10 per settle.
- **Graduation** (`lib/rsi-graduation.ts`, `graduation.jsonl`). A lesson written into a skill
  version is `live` for that project; it is then skipped by the digest, de-prioritised in the
  proposer window with an `already in this component at vN` note, and counted in the funnel. A
  rollback marks it `revoked` and it returns to the unlanded pool. Graduation deliberately does
  **not** silence real-session recall: that path is vendored and would need a seventh patch.
- **Regression auto-rollback** (`lib/rsi-regression.ts`, `reverts.jsonl`). A promoted skill is
  rolled back only on a three-way join: a real session read that skill *after* the promotion, that
  session's recall outcome was `error`, and the penalty named one of its graduated lessons
  (`MIN_FAILED_SESSIONS = 2`). The disk hash must still equal what the promotion wrote, otherwise
  a human edit is never overwritten. The rollback then writes the ledger entry, the audit line,
  the graduation revoke, the provenance retraction, a project block, and a `reverts.jsonl` record
  that refuses the same bytes for seven days (`RE_PROMOTION_COOLDOWN_MS`). The check runs both at
  the start of a writing improve round and from `agent_settled` (`maybeSettleSkillRegression`, one
  pass per new reuse row per 15 min), so a version the world already rejected does not wait for the
  next round to be removed.
- **Scope** (`lib/rsi-scope.ts`, `scope.jsonl`). `originCwd` was never changed by anything, so a
  lesson learned in one repository was invisible everywhere else and a lesson that failed in one
  repository stayed available there. Two independent un-retracted `necessary` flips in a project
  clear `originCwd` (the lesson travels); two failing sessions in a project hide it **there only**.
  Deleting weight because one workspace disagreed would erase knowledge another workspace verified.
- **Routing** (`lib/rsi-route.ts`). Tags decide the target component — procedure tags
  (`build|test|verify|command|…`) → skill, convention tags (`rule|convention|policy|standard|…`)
  → project rules, register tags (`tone|format|wording|…`) → prompt, else `kind`. No matching
  component returns `undefined` rather than silently rewriting the skill. Renderers differ per
  component kind: skill (`Do / When / Only`), rules (`Rule / Exception`), prompt (short `→` lines),
  and the legacy shape for anything else.
- **Workspace contract** (`lib/rsi-eval-contract.ts`, `lib/rsi-eval-probes.ts`,
  `lib/rsi-eval-fixtures.ts`). Contract items are facts only this workspace can supply, in three
  tiers (`fact` / `apply` / `guard`) and five families; probes demand the exact token, so the
  model's plausible near-miss fails. Recursion is an epoch ladder: when every probe of the current
  epoch passes, the next epoch adds facts that were out of scope and headroom reopens.
  `scripts/rsi-eval-contract.mjs` runs an independent refuter by default (`--no-refute` to skip)
  and degrades to deterministic rediscovery when no model is configured.
- **Funnel and stall** (`lib/rsi-status.ts`). `funnel.steps` is seven lesson-counted hops —
  injected → adopted → cased → necessary → landed → graduated → reused — each with the rate from
  the previous hop, so a leak has an address instead of a percentage. `rejectedStreak` is read from
  the ledger tail; `STALLED_ROUNDS = 3` sets `stalled` and the summary tells the next round to
  widen the eval set or change the proposal lens instead of re-proposing the same shape.

Coverage for this wave: `rsi-recall-log`, `rsi-experience-source`, `rsi-experience-case`,
`rsi-eval-provenance`, `rsi-holdout`, `rsi-feedback`, `rsi-graduation`, `rsi-regression`,
`rsi-reverts`, `rsi-scope`, `rsi-route`, `rsi-skill-segments`, `rsi-attribution`, `rsi-reuse`,
`rsi-trace`, `rsi-eval-contract`, `rsi-eval-probes`, `rsi-eval-fixtures`, `rsi-refuter`,
`rsi-adversarial` — 442 tests under `lib/rsi-*.test.mjs`, plus the app/component RSI suites.

## Observation — experience health (R2)

`lib/rsi-observe.ts` is the perception layer: pure, file-system free, and the single definition of
the numbers the panel shows.

- `summarizeExperiences(experiences, { now, minInjected, zombieAfter })` returns
  `{ totals, rows, decay, zombies, best, worst, thresholds }`:
  - `totals.conversion` = `adopted / injected` (0 when nothing was injected), `totals.successRate`
    = `succeeded / (succeeded + failed)`, `null` when no outcome is known yet;
  - `rows[]` per experience: `conversion`, `successRate`, `ageDays`;
  - `decay[]` groups rows into `week` (≤7 d) / `month` (≤30 d) / `older`, ascending by age, with
    `count` and `avgWeight`, empty buckets omitted;
  - `zombies` = `injected >= zombieAfter` (default 3) **and** `adopted === 0`, i.e. recalled but
    never used, sorted by injections;
  - `best`/`worst` rank only rows with `injected >= minInjected` (default 3), so a single lucky
    recall cannot top the chart.
- `GET /api/rsi/observe` aggregates the active store server-side with that function (the store is
  global, so no `cwd` is involved).
- Archiving a zombie uses `POST /api/rsi` action `archive` → `rsiArchive()` in `lib/rsi-api.ts`,
  which moves the row to `archive/experience.jsonl` (counters preserved) instead of deleting the
  evidence.

## Skill skeletons — experience → skill (A3)

`lib/rsi-skill-gen.ts` turns proven experiences into a project skill:

- `selectExperiences({ tag, kind, limit, cwd })` reads `experience.jsonl`, filters, and ranks by
  `weight`, then `stats.adopted`, then `updatedAt`. Two filters were added with the scope work:
  a lesson with an `originCwd` only competes in that project (the store is global, the skill is
  not), and lessons `blocked` in this project (`scope.jsonl`) are excluded. Lessons already
  graduated into this skill are skipped — the digest is for what has *not* landed yet. A third
  filter is evidence, not scoping: `experienceQualifies` admits a lesson only with `stats.succeeded > 0`,
  `stats.adopted > 0`, or `injected ≥ 2` with at most half of those exposures blamed (`failed*2 ≤ injected`).
  Weight cannot gate — every lesson starts at `maxWeight = 1`, so 416/418 records in the real store
  tied at the ceiling — and a skill shipping unverified prose labelled itself "validated", which the
  harness then measured as an agent change. With nothing earned, `generateSkill` throws
  `no-experiences` and `autoGenerateProjectSkill` returns `ok:false` (a skip, not a failed round).
  The description says "recalled … that survived use", not "validated". On the real store this means
  the experience→skill path generates nothing until a lesson is actually used; the *working* skill
  bootstrap is `seedSkillFromContract`, which distils the workspace contract instead.
- `previewSkill(options)` renders without touching disk; `generateSkill(options)` writes
  `<cwd>/.pi/skills/<name>/SKILL.md`. An existing file is refused (`SkillGenError.code === "exists"`)
  unless `overwrite: true`.
- **Two owned regions, not one.** The digest lives between `<!-- rsi:digest:begin -->` and
  `<!-- rsi:digest:end -->`; the measured block the improve pipeline writes stays between
  `<!-- rsi:begin -->` and `<!-- rsi:end -->`. Ownership is decided from the file: a new file gets
  only the digest region; a file with a digest region refreshes that region; a file whose managed
  block is pipeline-owned (`## Project contract` or `contract-epoch:`) gets a digest region
  **appended** and the measured block is left byte-identical; only a legacy single-block digest is
  replaced in place. Before this split the two writers contended for the same block, and a digest
  refresh on a timer could erase an earned contract.
- `listProjectSkills(cwd)` powers the "Existing skills" list (`name`, `description`, `hasBlock`);
  `hasBlock` now means "has a *measured* block", so a digest-only skill reports `false` and is still
  a legal harness target (`resolveHarnessSurface` falls back to the single project skill and the
  first promotion adds the measured block).
- Names are gated by `^[a-z0-9][a-z0-9._-]*$` plus `validateSkillName`, and every write path is
  re-checked with `isInside(cwd, path)`.

This closes the loop's missing first step: before A3 the improve pipeline needed a hand-built skill
with a managed block, so a fresh project could never self-improve.

## Scheduled tasks (`lib/scheduled-tasks/rsi-runner.ts`)

A scheduled task can carry `rsiIntent` ∈ `none | consolidate | extract | improve` (plus `rsiSkill`
for `improve`). The intent is a **task property**, not a prompt the model has to route:

- `executeRun` branches to `executeRsiRun` when `rsiIntent !== "none"` — **no chat session is
  created and no prompt is sent**, so a nightly consolidation costs no tokens and leaves no empty
  conversations behind. The task's `maxDurationMin` still applies (`errorCode: "time-limit"`).
- `runRsiTask` maps each intent onto the same code the Settings buttons use: `consolidate` →
  `rsiRunConsolidate`, `extract` → `retryPendingExperiences` + `writePendingReport`, `improve` →
  `runImproveForProject` (the shared implementation behind `POST /api/rsi` action `improve`).
- `task-input.ts` keeps `prompt` required for chat tasks; for an RSI task an empty prompt is
  normalised to `RSI: <intent>` so lists and run history still have a label.
- The editor hides the prompt field for RSI tasks and reveals the target-skill input for `improve`;
  the task card and detail pane show an RSI badge.

Note the improve path writes to `.pi/skills`, so a scheduled improve is an unattended self-edit. It
is still gated by `decideImprovement` (no eval tasks ⇒ no promotion), and `proposalOnly` / `dryRun`
remain available through the RSI config for a review-only cadence.

## Auto-learn rules (R7, 2026-10-29)

The experience loop already runs automatically (recall on `before_agent_start`, extract on
`agent_settled`). Auto-learn rules add the *heavier* self-learning steps as **event-driven** triggers,
reusing the same gated code the scheduled tasks use — no new model path:

- **`agent_settled`** (a task / round completes) → rules with `on: "task_complete"`.
- **`session_shutdown`** (the session ends) → rules with `on: "session_end"`.

Four presets ship as toggles in Settings › RSI (`components/RsiAutoLearnSection.tsx`), each overlayable
by stored rules in `rsi-config.json` (`autoLearn.rules`):

| Preset id | Trigger | Action | Notes |
|-----------|---------|--------|-------|
| `extract-on-task` | task_complete | `extract` | Redundant with `autoExtract: "always"`; kept as an explicit opt-in. |
| `consolidate-on-task` | task_complete | `consolidate` | Zero model calls; safe to enable often. |
| `improve-on-session` | session_end | `improve` | Unattended self-edit — gated by `decideImprovement`. `requireEvals` (default on) skips it unless `evals/` has cases; `proposalOnly` grades without writing. |
| `solidify-on-session` | session_end | `eval_solidify` | Captures the just-finished session as a regression case (`solidifySessionIntoEval`, `autoRubric`). |

Guardrails (per rule and as config defaults) bound unattended runs: `cooldownMin` (min minutes between
runs of a rule), `maxPerDay` (rolling daily cap), and `requireEvals` for improve. `runAutoLearnRule`
records run state to `auto-learn-state.json` *before* acting, so a slow or failed run still counts
against the cooldown — no runaway loop. That state is keyed per project (`<rule>@<projectKey>`, and
`improve@<projectKey>` for the shared improve budget), and the outcome of the run is written under
**both** keys: the bare rule id (the panel's "last outcome anywhere" line, which has no project
selector) and the project-scoped key, so a per-project report can show what happened the last time
*this* project ran the rule instead of inheriting another project's error. Dispatch maps each action onto `runRsiTask`
(extract/consolidate), `runImproveForProject` (improve, honors `proposalOnly`), or
`solidifySessionIntoEval` (eval-solidify). Hooks are registered in `lib/rsi-extension.ts`
(`registerAutoLearn`), fork glue, so the vendored tree is untouched and `rsi:sync:check` stays green.

**Out of scope:** triggering on a *specific command / tool call* (`tool_call` is available but was not
requested); a sync service. The `task_complete` hook reuses `agent_settled`, which fires after every
settled round, so cooldowns are the practical rate limiter.

## API (`app/api/rsi/`)

- `route.ts`: `GET` returns status + pending + (with `?jobId=`) a running/last improvement job;
  the status payload now also carries `funnel` (seven hops with per-hop rates and `stalled`) and
  `edges` (recall runs / adopted, reuse, attributions, credited lessons and cases, graduated,
  weight moves, rollbacks, revoked evidence).
  `POST` with `action` ∈ `consolidate` | `retryPending` | `improve` | `rollback` | `update` |
  `delete` | `archive`. `improve` can run `proposalOnly`.
- `observe/route.ts`: `GET` returns `summarizeExperiences(...)` for the active store (conversion,
  success, decay buckets, zombies, best/worst) — see the Observation section.
- `config/route.ts`: `GET`/`PUT` the RSI config.
- `status/route.ts`: read-only `GET ?cwd=` — the same payload `readRsiStatus` builds (capabilities,
  evidence artifacts, harness surface, funnel/edges, autorun state). It is a separate route from
  `route.ts` so the harness panel can poll it without dragging the store's list along.
- `approvals/route.ts`: `GET` returns the review-mode state (pending denials, unused tokens,
  authority mode); `POST { action: "approve" }` grants one pre-authorization token. The gate consumes
  an unused token when a candidate passes every evidence check, which is why `review` mode does not
  deadlock on per-run improvement ids.
- `retry-queue/route.ts`: `GET` the queue summary + per-job status (no rule snapshot, no prompt or
  answer text), `POST` to drain / reschedule dead jobs / clear. Backed by
  `lib/rsi-retry-queue.ts`; the drain uses the same action implementation as the original rule.
- `evals/route.ts`: `GET` lists eval tasks (id/prompt/checkType/`split`); `POST` creates one — either
  from a completed session (`sessionId` + `checkType`/`check`, with `autoRubric` to draft a
  `model_rubric` from the session's final answer) or explicitly (`id`+`prompt`+`check`); both POST
  modes accept a `split` (`train | gate | sealed`) validated against a fixed allow-list;
  `DELETE ?id=` removes one. Backed by `lib/rsi-eval-ingest.ts` (`solidifySessionIntoEval` defaults
  new cases to `train`, `appendEvalTask`, `deleteEvalTask`) — fork glue, deliberately outside the
  vendored tree.
  This is the data-flywheel entry point: without eval tasks, `decideImprovement`
  hits `tasks === 0 → promote:false`.
- `improvements/route.ts`: `GET` (no `id`) lists every `improvements/<id>/` run (status, skill,
  gate decision, summary, applied/rolled-back flag), sorted newest-first; `GET ?id=` returns the
  full `report.json` plus `baseline.md`/`candidate.md`, an LCS `baseline ↔ candidate` line diff,
  and the `applied.json` record. Since R8/R9/R10 it also passes through `sealedSummary`,
  `sealedDetail`, `identity`, and `control` from the report. Backed by
  `lib/pi-rsi/improve/promote.ts` (`improvementPaths`, `readApplied`). Per-improvement rollback
  reuses `POST /api/rsi` action `rollback` with the run `id`.
- `skill/route.ts`: `GET ?cwd=` lists the project's skills; `POST` renders (`preview: true`) or
  writes a skeleton from `lib/rsi-skill-gen.ts`. `409` means "already exists, pass `overwrite`".
  `cwd` must pass `isCwdAllowed`.
- `export/route.ts`: `GET` returns the envelope `{ version: 1, exportedAt, experiences }`;
  `?format=jsonl` returns the same rows as one JSON object per line with an attachment
  `content-disposition` (the panel's download), `?ids=a,b` narrows to a selection and `?archived=1`
  adds `archive/experience.jsonl`. Rows are redacted on the way out (`sanitizeForTransfer`). The
  download name comes from `exportFileName()` in `lib/rsi-transfer-name.ts` — a separate module
  because `lib/rsi-transfer.ts` imports `node:crypto` and cannot be bundled into the client, while
  the panel must offer exactly the name the import route accepts.
- `import/route.ts`: `POST` with `{ text }` (file body) or `{ experiences }` (array), plus
  `mode: "merge" | "replace"` (default `merge`) and `dryRun`. Returns
  `{ added, duplicate, skippedInvalid, renamed: [{from,to}], before, after }`; `replace` also
  returns `archivedTo`. A malformed body is `400`, an unsupported envelope `415`, an oversized body
  (`> 5 MiB`) `413`. Rules live in `lib/rsi-transfer.ts`, the filesystem half in the route.
- Shared server helpers: `lib/rsi-runtime.ts` (`openRsiCompletion`: runtime + model + complete
  callback, `undefined` when no model is configured) and `lib/rsi-improve-service.ts`
  (`runImproveForProject`: the whole gated pipeline, used by both the route and the scheduler).
- The eval, improvement, observe, export and import routes all have `.test.mjs` unit coverage, and
  `lib/rsi-skill-gen.test.mjs` covers generation, overwrite semantics and name safety.
- **End-to-end**: `e2e/rsi.mjs` (`npm run test:e2e:rsi`, also the last step of `npm run test:e2e`)
  starts its own dev server against a temp `PI_RSI_DIR` and proves the wires between the layers:
  session-row menu → `evals/solidified.jsonl`, proposal-only improve → `report.json` +
  `baseline.md` + `candidate.md` with the diff confined to the managed block, Settings › RSI
  rendering the same numbers the API returns, rollback restoring the skill byte-for-byte, and the
  Export button's download re-imported through the Import picker (duplicates recognised, then a new
  row merged in and visible in the panel). No model calls and no `pi` CLI, ~15 s warm. Every one of
  those wires was verified to fail when cut.

## Client (`components/RsiSettingsSection.tsx` and its sections)

Settings › RSI panel. Renders: status counters (active/total/pending/archived), the top-5
experiences, a one-line consolidate report (`processed`/`kept` or error), the experiences list,
action buttons (consolidate / retry / improve / rollback), then these sub-sections:

- **Experience health** (R2) — `components/RsiObservationSection.tsx` + `app/api/rsi/observe`:
  adoption/success/zombie counters, a freshness bar chart per age bucket, the zombie list with a
  per-row **Archive** action (`POST /api/rsi` action `archive`), and the best/worst converters
  table. Read-only apart from archiving; renders a zero state instead of NaN on an empty store.
- **Eval cases** (A2) — `app/api/rsi/evals`: lists existing tasks (each with a `train`/`gate`/`sealed`
  split badge), solidifies a completed session into a regression case (session id + check type,
  `autoRubric` to draft a `model_rubric` from the session's final answer, plus a split picker
  defaulting to `train`), deletes cases.
- **Skill from experience** (A3) — `components/RsiSkillSkeletonSection.tsx` +
  `app/api/rsi/skill`: name/description/tag/kind/limit/overwrite, a **Preview** that renders the
  `SKILL.md` without writing, a **Write skill** button, and the list of the project's existing
  skills with a managed-block indicator.
- **Improvement history** (A1) — `components/RsiImprovementsSection.tsx` +
  `app/api/rsi/improvements`: each run's report, per-task results, the baseline↔candidate diff, the
  gate reason, and a per-run rollback control. Since R8/R9/R10 the report also renders the
  held-out (`sealed`) results, the noise-baseline control band (mean ± σ and the 2σ reject
  threshold), and the run identity (short eval-set / gate hashes, runtime, judge model).
- **Harness / RRSI regularizers** — `components/RsiHarnessSection.tsx` +
  `PUT /api/rsi/config` (`harness`). Master switch plus the seven regularizers (leakage, noise,
  cost, annealed edits, ledger window, prune, authority mode `allow | deny | review`), each with its
  own numbers; the component list itself is read-only in the panel so a bad path cannot be typed in
  from the UI. `PUT` replaces the whole config file, so the form spreads `config.file` and overrides
  only `harness` — otherwise saving this section would erase every other section's settings.
  In `review` mode **Approve next promotion** (`POST /api/rsi/approvals`) issues a one-shot
  pre-authorization token: improvement ids are generated per run, so an id-bound approval could
  never be reused. The same section reads `/api/rsi/status?cwd=` for the ledger/authority tail and
  offers **Drain retry queue** (`POST /api/rsi/retry-queue`).

**Transfers (R6, 2026-10-29)** sit above the experience filters rather than in a fifth sub-section,
because they act on the whole store and not on the filtered view below them:
`components/RsiTransferSection.tsx`. **Export** asks `/api/rsi/export` for the row count, then hands
the JSONL URL to `downloadUrlAsFile` (desktop: save dialog; web: normal download) — cancelling the
dialog reports nothing rather than "exported". **Import** opens a file picker, `POST`s the text with
`dryRun: true`, and shows the counts it gets back; the merge button is disabled when the preview adds
nothing. Merging is the default because it cannot lose a local lesson; **Replace store** is the
destructive path and says so ("archives the current N experiences to `archive/` first"). After a
write the section calls back into `RsiSettingsSection`, which re-fetches the list *and* remounts
`RsiObservationSection` via `key={dataVersion}` — its health cards fetch their own numbers and would
otherwise keep showing the pre-import store.

**Session right-click (A2, 2026-10-28).** The session row menu (`components/SessionSidebar.tsx`,
both the native popup and the DOM portal menu) carries **"Solidify as RSI regression case"**. It
POSTs `/api/rsi/evals` with `{ sessionId, cwd, autoRubric: true }`, toasts the new case id, and
reports the API's rejection for sessions that did not finish cleanly — so a case can be captured the
moment a session proves useful, without opening Settings or copying an id.

**Switches name themselves (2026-10-29).** `ConfigSwitch` renders a switch and nothing else — the
name lives in `aria-label`/`title`, so a bare one is a tooltip-only control and two in a row look
like one control duplicated. That is exactly how Improve read: `dryRun` (blue, on) beside
`proposalOnly` with no text between them. Every switch in the panel now renders through
`LabeledSwitch` (or the same `settings-rsi-switch` / `settings-rsi-switch-label` pair), and the copy
states the difference instead of naming a mode: *"Dry run: grade, do not write the skill"* vs
*"Proposal only (no model)"*. `e2e/rsi.mjs` asserts `label count === switch count` for every switch
group, so an unlabeled switch fails the flywheel check rather than shipping.

## Configuration (`PI_RSI_*` env vars)

- Data/model: `PI_RSI_DIR`, `PI_RSI_MODEL`, `PI_RSI_SKILL`, `PI_RSI_PI_BIN`.
- Experience loop: `PI_RSI_AUTO_EXTRACT` (off|signal|always; default `signal`),
  `PI_RSI_MAX_ACTIVE`, `PI_RSI_MAX_PER_SESSION`, `PI_RSI_EXTRACT_MAX_CHARS`,
  `PI_RSI_EXTRACT_TIMEOUT_MS`, `PI_RSI_MERGE_THRESHOLD`, `PI_RSI_PENDING_MAX`,
  `PI_RSI_PENDING_TTL_DAYS`, and `maintenance.autoRetryPending` (config, default false).
- Eval/improve: `PI_RSI_EVAL_MODEL`, `PI_RSI_EVAL_RUNS`, `PI_RSI_EVAL_MAX_CALLS`,
  `PI_RSI_EVAL_MAX_TASKS`, `PI_RSI_EVAL_TIMEOUT_MS`, `PI_RSI_EVAL_TOTAL_TIMEOUT_MS`,
  `PI_RSI_IMPROVE_MAX_EXPERIENCES`, `PI_RSI_PI_BIN`.
- Noise baseline (R10): `PI_RSI_EVAL_CONTROL_RUNS` — number of times to replay the **unmodified**
  baseline skill to measure run-to-run pass-rate variance; clamped 0–20, `0` in the vendored reader.
  `runImproveForProject` fills it from `harness.noise.controlRuns` (default 2) when unset, so both
  pipelines judge a gain against the same floor. A
  candidate gain below `2σ` of that spread is rejected as "gain within noise".
- Gate: `PI_RSI_GATE_MIN_CASES`, `PI_RSI_GATE_MIN_RUNS`, `PI_RSI_GATE_MIN_GAIN`,
  `PI_RSI_GATE_MIN_WIN_FRACTION`, `PI_RSI_GATE_MAX_REGRESSIONS`.

## Known gaps (as-built, 2026-11-30)

Closure gaps as they stand today. All R1–R13 and the 2026-11-27 → 11-30 loop-closure wave are
closed; the only remaining open items are the deliberately-not-planned ones (R14 operator recipes, a
sync service, and self-tuning gates) listed in [`rsi-roadmap.md`](rsi-roadmap.md). This list is only
the snapshot.

- **No improve-report UI** — *closed (2026-10-28, A1)*: `GET /api/rsi/improvements` lists every run and
  `?id=` returns the full report + a `baseline ↔ candidate` diff; `components/RsiImprovementsSection.tsx`
  renders it in Settings › RSI with per-improvement rollback. The self-modification is no longer a blind operation.
- **Evals were hand-authored** — *closed (2026-10-28, A2)*: `POST /api/rsi/evals` solidifies a
  completed session into a regression case (UI in Settings › RSI), so `tasks === 0` is no longer a
  hard stop. Manual `*.jsonl` authoring still works alongside it.
- **No skill skeleton generator / experience→skill exporter** — *closed (2026-10-28, A3)*:
  `lib/rsi-skill-gen.ts` + `POST /api/rsi/skill` render and write a `SKILL.md` whose managed block
  holds the distilled experiences, so a fresh project can bootstrap a target skill instead of
  hand-building one.
- **Shallow observation** — *closed (2026-10-28, R2)*: `lib/rsi-observe.ts` +
  `GET /api/rsi/observe` + `components/RsiObservationSection.tsx` expose adoption rate, success
  rate, freshness buckets, zombies (with archive) and the best/worst converters. Missing only
  trend history over time (needs a snapshot file), which the roadmap lists under R2 "Out of scope"
  rather than as pending work — the panel shows the present, not a curve over time.
- **No import/export/share** — *closed (2026-10-29, R6)*: `GET /api/rsi/export` (JSON envelope or
  `?format=jsonl`) and `POST /api/rsi/import` (merge/replace, `dryRun` preview) plus the panel's
  Export/Import controls move the store between machines. There is still no sync service, no team
  store and no auto-pull: a file is carried by hand. Note the store is a single global
  `experience.jsonl`, so "promote to global" was never a real gap — portability between machines is.
- **Scheduled tasks** — *closed (2026-10-28)*: `rsiIntent` + `lib/scheduled-tasks/rsi-runner.ts`
  let a task run consolidate / extract / improve headlessly, without opening a session or sending a
  prompt. R4 added the one-click presets (`RSI_PRESETS`) and a maintenance window
  (`ScheduledTask.window`, `decideSlot` → `outside-window` drop).
- **RSI e2e** — *closed (2026-10-28, R3)*: `e2e/rsi.mjs`, see the API section.
- **Static-check gap** — *closed (2026-10-28, R5)*: `lib/pi-rsi/**` is linted by Biome
  (`npm run lint:rsi`, part of `npm run lint`), with the formatter deliberately off so hashes and
  patches stay stable.
- **Vendored-tree drift** — *closed (2026-10-28, R1)*: `rsi:sync:check` is green again (28 files,
  3 patches). `eval-ingest.ts` moved out of the vendored tree to `lib/rsi-eval-ingest.ts`, and the
  `validateTask` export is now a recorded patch (`patches/improve/evalset.ts.patch`). The check now
  runs as part of `npm run lint`, so a hand edit fails the build instead of surfacing on the next
  upstream sync.
- **Event-driven auto-learn** — *closed (2026-10-29, R7)*: `lib/rsi-autolearn.ts` +
  `lib/rsi-autolearn-presets.ts` + `lib/rsi-extension.ts` (`registerAutoLearn`) fire
  consolidate/improve/eval-solidify from `agent_settled` / `session_shutdown`, gated by cooldown /
  max-per-day / `requireEvals`; toggles live in `components/RsiAutoLearnSection.tsx`. The experience
  loop (recall + extract) was already automatic, so this adds the heavier steps on events — it does not
  replace the scheduled-task path.
- **Untrustworthy gains** — *closed (2026-10-30, R8/R9/R10)*: the eval pool was both the
  optimization target and the gate, with no held-out set, no run provenance and no measured noise
  floor. Now `evals/` cases can be tagged `sealed` (replayed, reported, never gated); every report
  carries a fixed comparison identity (eval-set / gate / judge / runtime hashes); and
  `PI_RSI_EVAL_CONTROL_RUNS` (seeded from `harness.noise.controlRuns`, default 2, on the desktop and
  branched paths) measures the unmodified skill's variance so a gain inside 2σ is rejected
  as noise. The robustness wave that closed these out — frozen evaluator (R13), declared surface +
  guardrails (R12) and candidate genealogy (R11) — is also closed as of 2026-10-30; see the
  "Robustness" section above.
- **Frozen evaluator drift** — *closed (2026-10-30, R13)*: `lib/rsi-sealed-lock.ts` + the single
  write choke point in `lib/rsi-eval-ingest.ts` freeze the evaluator corpus — once a case is
  `sealed`, its task text, rubric and split cannot be edited or deleted by improve (only appended to),
  so a gain can no longer be manufactured by quietly relaxing the gate's inputs. Zero vendored changes;
  the freeze is enforced in the fork glue, not the upstream engine.
- **Declared improvement surface + guardrails** — *closed (2026-10-30, R12)*: the improvement task
  now declares a fixed surface (`ImprovementTask` exposes exactly what improve may set), and
  `gate.decideImprovement` consults `options.guardrail.ok` *before* `force` — a failing guardrail
  blocks promotion and cannot be overridden by force. Vendored `improve/{types,gate,run}.ts` carry the
  patch; `run.ts` injects `guardrail` and `parentBaselineText`.
- **Candidate genealogy + parent selection** — *closed (2026-10-30, R11)*:
  `lib/rsi-genealogy.ts` records every improvement as a node in `<rsiDir>/lineage.json` (parent id,
  version, candidate hash, gate outcome), derives a champion via `findLastApplied`, and builds a
  cycle-safe forest for the Settings tree. `GET /api/rsi/lineage` serves the nodes; the improve form
  gains a parent-version picker (`lib/rsi-improve-service.ts` records `parentImprovementId` and reads
  `parentBaselineText` from the parent's candidate). All fork glue — the vendored engine is untouched
  except for the R12 surface/guardrail patches already listed above.
- **Adoption was unmeasurable** — *closed (2026-11-28)*: the vendored extension wrote `rsi-usage`
  session entries and nothing consumed them, so `stats.adopted` had no writer and conversion was
  structurally 0. `lib/rsi-recall-log.ts` copies them into `recall.jsonl` (cursor in
  `recall-state.json`), and `adopted` means injected ∧ not penalised ∧ completed — "not refuted",
  not causal.
- **A lesson could not become an eval case** — *closed (2026-11-29/30)*:
  `lib/rsi-experience-source.ts` records the `rsi_remember` session key and
  `lib/rsi-experience-case.ts` derives a `train` case with `via ∈ memory | adoption | match`,
  refusing to let a lesson's own case verify it. `contracts/experience-cases.jsonl` keeps the
  bindings, so the case→lesson edge exists without the loop grading its own homework.
- **Evidence could not be withdrawn, and a third of the runs counted as a flip** — *closed
  (2026-11-30)*: a rollback now retracts the round's `necessary` records (kept, flagged
  `retractedAt`), demotes the case to `train`, skips it in `promoteMeasuredFailures`, blocks the
  same (case, lesson, hash) from re-asserting, and cancels the `+0.05` weight credit exactly.
  `necessary` itself now needs baseline `0/runs` and a candidate majority; ≥1/3 was noise.
- **The held-out set was a token** — *closed (2026-11-30)*: `lib/rsi-holdout.ts` grows the sealed
  split to `SEALED_FLOOR = 8` from honestly holdable cases (decidable `train` cases with
  `contract-policy` / `trace-policy` provenance, never refuted or retracted), deterministically,
  while reserving `GATE_FLOORS.minCases` for the gate. Promoted cases freeze on the spot.
- **Digest and contract contended for one block** — *closed (2026-11-30)*: the digest moved to
  `<!-- rsi:digest:begin/end -->`, so a summary refresh cannot erase an earned contract, and a
  digest-only skill is still a legal harness target.
- **No graduation state** — *closed (2026-11-30)*: `graduation.jsonl` separates "learned" from
  "landed" (and `revoked` when the carrying version is rolled back), so the digest stops repeating
  a lesson that already reached the skill and the funnel can count the hop.
- **No automatic rollback from real use** — *closed (2026-11-30)*: `lib/rsi-regression.ts` rolls a
  promoted skill back on two failing sessions whose recall penalty names one of its graduated
  lessons, hash-guarded so a human edit is never overwritten; `reverts.jsonl` then refuses the same
  bytes for seven days so the loop does not re-promote what the world just rejected.
- **Scope was inert** — *closed (2026-11-30)*: `originCwd` was never changed, so lessons could
  neither travel nor be locally suppressed. Two independent `necessary` flips promote a lesson to
  global; two failing sessions block it in that project only (`scope.jsonl`).
- **The loop had no funnel** — *closed (2026-11-30)*: `rsi_evidence_status` reports seven lesson-counted hops
  with per-hop rates and a `rejectedStreak` / `stalled` flag, so "no gain for N rounds" points at a
  hop instead of being read as bad luck.
- **Recall reached 15% of the store** — *closed (2026-11-30)*: CJK bigrams, a `MIN_SCORE` floor and
  an opt-in rotation fallback (own project first, whole store to fill) replace a tokenizer that kept
  a Chinese sentence as one token. `rsi:sync:check` is now 28 files / 8 patches.
- **Success was never recorded** — *closed (2026-11-30)*: `agent_settled` credits the adopted
  lessons when the turn contains a successful `toolResult`; a turn that only talked records adoption
  and no success, so the rotation fallback cannot inflate weights on chatter.
- **The measuring stick could not separate two arms** — *closed (2026-11-30)*: an auto-derived
  `assert` needs two distinct anchors, and a `model_rubric` case is demoted to `train` instead of
  deciding a promotion (23 of 43 real cases were rubrics; 15 of 49 rounds reported `+0.0%`).
- **Observation previews leaked past the ledger** — *closed*: a proposal-only / dry-run round writes
  `report.json` for the panel, but that report is now marked `observation: true` and excluded from
  `rsi-yield-report` round/sealed/identity totals (matching the already-filtered ledger rows);
  `rsi_status.lastRun` skips observation rows so a preview can no longer replace a successful
  round with "rejected — proposal only"; the regression watchers throttle on settled sessions
  instead of raw observation rows, which grew on every settle.
- **A shared RSI store mixed projects in regression cohorts** — *closed*: `rsi-component-regression`
  and `rsi-regression` now scope the live promotion and the session cohort to the project (`cwd`),
  so project B's newer promotion or sessions cannot hide or poison project A's rollback decision;
  global promotions (recall-prompt / paths outside the promoting project) still bound every project's
  window.
- **A promotion could throw after committing its bytes** — *closed*: `best.json` and gate-calibration
  bookkeeping failures are caught so a committed promotion still records its ledger/lineage and the
  `applied.json` carries the model it ran on (`report.model`), which the regression detectors use to
  keep models from being pooled.

- **Global-scope skills were skipped by the mutation surface** — *closed*: `resolveHarnessSurface`
  bounded every component by `cwd`, so a `skillScope: "global"` skill (in the user skills dir) or an
  explicit `skillsRoot` resolved its skill file and then dropped it as "outside the project"; rounds
  under that setting only rewrote the recall prompt. The skill arm now resolves and validates against
  the configured skills root (with a realpath fallback for symlinked roots).
- **`skillCwd` broke the promotion ↔ settle join** — *closed*: writes recorded `skillCwd` as their
  project while the `agent_settled` watchers passed the session cwd, so both skill and component
  regression detection found no live promotion at all and auto-rollback never fired in the very setup
  the setting exists for. `rsi-project-scope` treats the session cwd and its effective `skillCwd` as
  one project for promotion lookup, live graduations, cohort filtering, guardrail state keys, and
  digest attribution; `runImproveForProject` normalizes every entry point (routes, auto-learn,
  scheduled task, agent tool) to the same folder.
- **Rollback resolved the wrong skills root** — *closed*: `rollbackHarnessRun` (and the rollout
  route) called the surface without `skillsRoot`; under global scope the skill spec was skipped, the
  rollback reported success, revoked the lessons and left the broken skill live. It now resolves the
  configured root when the caller passes none, so manual and automatic rollback restore every
  component the promotion wrote.
- **Global-scope contract seed missed the skill facts** — *closed*: `ensureContractSkill` discovered the
  contract without the configured `skillsRoot`, so in global scope `<cwd>/.pi/skills` was empty and the
  seeded skill never contained the `layout-skill-dir` / `trap-skill-first` facts. The root is now passed
  through, and `discoverContract` only labels a root as `~/.pi/agent/skills` when it is not the project's
  own `.pi/skills` (labelled the project root that way made every candidate fail the claim audit as an
  unsupported witness). `verifyWitness` also resolves home-relative and absolute witnesses instead of
  joining them under `cwd`.
- **A rejected project's bytes blocked another project** — *closed*: `reverts.jsonl` keyed rejections by
  skill folder/component id only, so identical bytes rejected in project A refused the same candidate in
  project B. Records now carry the promoting project (`cwd`) for project-local components; shared
  `recall-prompt` / `tool-policy` rejections stay global and legacy records keep their meaning.
- **Auto-learn retry queue and failure state stayed per session folder** — *closed*: with `skillCwd`
  configured, sessions in other folders queued duplicate failures for the same skill workspace and a
  healthy round could not clear another session's entry; failures, retry keys and clears now use
  `autoLearnScopeCwd` like the guardrails.
- **The funnel's last mile could not close** — *closed*: `proposeBodies` returned a constant hypothesis, so experience citations never entered the ledger or attribution scan; attribution stayed empty and the `necessary` gate could never pass. The proposer now asks for `evidence: experience:<id>` in the component text (and in the system prompt), the hypothesis names the cited lessons, and budget-limited plans rank experience-bound cases first (`priority` flows from `readExperienceBindings` through `selectEvalTasks` / `planScoringBudget`) so the only binding case is not dropped by rank. A `report.promote` blocked by the held-out exam is now false, matching the rejected status.
- **Closed-loop bookkeeping lost evidence silently** — *closed*: adoption accepted greeting-only sessions (`prompt: "hello"`) as eval cases; `hasSubstantiveOpening` requires a minimal real prompt before a session can be adopted, picked or matched exactly. Promotion bookkeeping (`recordLineage` / provenance read / `recordAttribution` / `recordGraduations`) runs in separate guarded steps and reports failures on `report.bookkeepingErrors` with a warning instead of one empty catch; `recall.jsonl`, `reuse.jsonl` and `attribution.jsonl` appends take the store lock; an empty-session reuse dedupe no longer matches every row; sealed-integrity snapshots and cwd repairs hold the eval store lock.
- **Unattended rounds could hang or misreport** — *closed*: a timed-out scheduled RSI task now aborts its in-flight round (`AbortController` through `runRsiTask` → `runImproveForProject` → `runHarnessImprovement` checkpoints) and returns `aborted`, releasing the project claim; `consolidate` / `extract` report `ok:false` when replays fail instead of always succeeding; unknown auto-learn results and `generate_skill`'s `unsafe-path` / `invalid-name` are errors rather than silent skips; a completed retry whose clear hits a locked queue retries the clear and never replays the action; manual `retry_now` resets the rule's automatic revival budget; the store lock writes an owner token and only its holder removes it (patch 10: `lock.ts.patch`, default wait 10s), and failed bookkeeping catches now log warnings. `scripts/rsi-eval-round.mjs` passes the resolved guardrail like the service.
- **A network outage no longer reads as a measured rejection** — *closed*: `completeRsiText` retried only 429, so DNS/connect/socket failures killed the proposer (and the judge probe) before replay and still extended `rejectedStreak`. Transient transport errors now share the bounded retry; `proposer unavailable` rows are classified unmeasured and skipped by the streak and negative-evidence prompts; an abort during proposal or judge probing propagates as `aborted` instead of being recorded as a rejected round.
- **Deterministic proposals cited nothing** — *closed*: `renderBlockBody` omitted `item.sourceId`, so the offline/legacy path could never emit `evidence: experience:<id>` and `recordAttribution` returned early on an empty triple set. Patch 11 (`proposal.ts.patch`) renders the citation on every bullet, matching the model path that already carried citations through the hypothesis.
- **Scheduled improve decisions and model specs** — *closed*: a gate rejection, authority denial or claim skip is a completed scheduled improve run (`isImproveDecisionStatus`), not five retryable failures; `pickRsiModel` normalises whitespace around configured `provider/model` specs and warns when it must fall back; the guardrail candidate id filter accepts the same `harness-<stamp>-<4..8 lowercase suffix>` shape as genealogy.
- **Model selection no longer lands on an unreachable provider** — *closed*: `improve.model = "澜砥/澜砥 N2.6"` did not match the `models.json` provider `澜砥大模型`, so `pickRsiModel` fell back to `available[0]` (`Agnes`, timing out on `apihub.agnes-ai.com`) and rounds 22–33 never reached replay. A slash-separated spec whose provider segment does not match now resolves by its model id when that id is unique across providers (with a warning naming the resolved model); ambiguous ids are never guessed, and every fallback logs the available models. The docs above state the exact-provider rule.
- **Feedback had no weight headroom** — *closed*: every experience was created and normalised with `maxWeight: 1` while starting at weight 1, so `settleFeedback` clamps made every weight move a no-op. Vendored `MAX_EXPERIENCE_WEIGHT = 2` (patches `types.ts`, `store.ts`, `merge.ts`) starts weight at 1 under a ceiling of 2 and migrates legacy `maxWeight: 1` records on load; necessary/landed/reuse moves now change weight and `feedback.jsonl` records them.
- **Authority refusals count as measured rejections** — *closed*: `authority denied` was filtered as "unmeasured", hiding post-gate refusals from `rejectedStreak` and the falsified-direction prompt; it is removed from the unmeasured reasons.
- **Evidence bookkeeping and dropped citations are visible** — *closed*: scoring evidence writes (measured failures, admission log, `settleExperienceCases`) each log a warning and push to `report.bookkeepingErrors` on failure instead of one empty catch; citations naming unknown experience ids are reported as bookkeeping errors rather than silently dropped.
- **Rendered citations cannot reshape a line** — *closed*: the deterministic proposer sanitises `sourceId` to the citation-id alphabet before emitting `evidence: experience:<id>` (patch `improve/proposal.ts`), so pipes, backticks or newlines cannot inject fields or break the bullet. The legacy `gate.ts` policy field `maxRegression` is renamed `maxRegressions` (patch `gate.ts`) to match `improve/gate.ts`.
- **Necessity and feedback can close on derived cases** — *closed*: derived experience cases usually carry a `model_rubric` check, which `checkIsSpecific` excluded from `necessary` claims, so even a scored flipping round could never produce provenance or feedback. `checkCarriesNecessity` admits a substantive rubric (≥16 chars) for causal evidence while gate promotion still excludes rubrics, and `isStableFlip` is shared by `settleExperienceCases` and `recordExperienceProvenance` so the majority bar cannot disagree (a 1/3 cited flip is no longer offered and then rejected as noise). `settleExperienceCases` now requires `baseline` and `cited`, so a caller cannot silently disable the necessary branch.
- **Queue, lineage and attribution bookkeeping no longer drift** — *closed*: `upsertRetryFailure` keeps a dead entry's `attempts` at `maxAttempts` instead of counting past its budget on every later failure; a promotion whose lineage write fails names the ungraduated lessons in `report.bookkeepingErrors`; attribution resolves cited ids against the full experience store, so a real lesson blocked in this project is credited rather than dropped as unknown; unique-id model resolution no longer depends on the spec having a provider segment.
- **Replay resolves the same model as the proposer** — *closed*: `pickReplayModel` only matched the spec literally, so `澜砥/澜砥 N2.6` failed every replay with `model not available` even after the proposer resolved it. `resolveModelSpec` is now shared by `pickRsiModel` and `pickReplayModel` (stale provider resolved by unique model id; ambiguous ids never guessed), and the harness passes `deps.resolvedModel` to replay, so both runners score the model the round actually reports.
- **Legacy greeting bindings stop consuming eval budget** — *closed*: `readExperienceBindings` ignored the `hasSubstantiveOpening` guard, so a pre-guard `prompt: "hello"` binding stayed in `boundIds` and took a priority scoring slot (and blocked re-deriving that lesson). Bindings failing the guard are skipped on read; derivation can replace them with a real session.
- **Evidence reads are distinguishable from empty stores** — *closed*: the provenance/attribution/reuse/recall readers treated every read failure as a missing file, and `planFeedback` swallowed rejections, so an unreadable store looked like "no feedback". Only `ENOENT` maps to an empty value; other failures propagate, and `planFeedback` names the failed source while still planning from the readable ones.
- **Scoring gates and report observability agree with the claim** — *closed*: `settleExperienceCases` now checks `checkCarriesNecessity` before offering a `necessary` claim (no more claims rejected at write time); `report.json` records the configured `requestedModel` beside the resolved `model` and the real `durationMs` instead of a hardcoded zero.
- **Dedupe no longer drops experience-bound cases** — *closed*: `dedupeEvalTasks` preferred a same-prompt decidable case over a `model_rubric`, and the bound cases derived for lessons are rubrics sharing prompts with solidified `assert` cases, so the binding was discarded before the scoring plan ever saw it. The harness now reads `boundIds` before de-duplication, `dedupeEvalTasks` takes an optional protected-id set (bound cases win the same-prompt collision in either order), and status, seeding, gate calibration (`addressable`) and the eval-round CLI pass the same bound ids so reported and planned sets agree.
- **Every model-selection path resolves aliases** — *closed*: the vendored `/rsi-improve` `pickModel` and the pending-replay `pickContextModel` only did exact `provider/id` lookup and silently fell back to `ctx.model ?? available[0]`. Both now share the `resolveModelSpec` semantics: a stale provider segment resolves through a model id unique across providers, an ambiguous id is never guessed, and an explicit spec that matches nothing returns `undefined` with a warning naming the available models instead of substituting another one (vendored patch `extension.ts.patch`).
- **Necessity guards are structurally scoped and tested** — *closed*: the `passes < 1`, `isStableFlip` and `checkCarriesNecessity` guards in `recordExperienceProvenance` were mis-indented outside the `necessary === true` block; they are now inside it, and a test pins that a non-necessary verified claim (weak check, 1/3 passes) is still recorded while necessity-only guards apply only to causal claims.
- **Maintenance paths inherit the configured model** — *closed*: only `improve.model` was configured, so `effectiveRsiSettings` left `config.model` undefined and verify, self-correct, scheduled extract and pending replay silently fell back to `available[0]` (an unreachable provider). `config.model` now falls back to `improve.model` unless explicitly set (file or env).
- **Pending replay and verification failures are diagnostically visible** — *closed*: `retryPendingExperiences` records each kept entry's failure reason in `PendingRetryResult.failures` (persisted and read back by `rsi-pending-report.json`); `runRsiVerify` records per-experience `failures` (model error versus unparseable reply) and `rsi_verify` / `rsi_self_correct` print them instead of only an inconclusive count.
- **Holdout growth never rewrites a tampered exam** — *closed*: `ensureSealedFloor` verified the frozen sealed split only after `writeEvalSplit` had already changed the files, and a `SealedFrozenError` from `recordSealedAppend` was uncaught. Locked sealed entries are now verified before writing; a tamper or freeze failure leaves the split unchanged (rolling back the write) and reports a shortfall, and a gate-reserve block still reports the real `eligible` count.

- **RSI/RRSI validation model follows the panel or the session** — *closed*: the settings panel's model (`config.model`, previously written as the extraction model) now drives every RSI/RRSI call: harness scoring (which read only `improve.model` and so ignored the panel), legacy improve, refutation, verify/self-correct, auto-learn, scheduled tasks and the eval-round/contract CLIs resolve through `resolveRsiModelSpec`. When the panel is left empty ("跟随会话模型"), session-triggered calls use the live session's model (`ctx.model`, via `contextCompletion` / `runImproveForProject({ model })`) instead of an unrelated fallback; web jobs and scheduled tasks without a session leave the spec undefined, so the runtime is not restricted to a hard-coded model. The panel's model picker requests `/api/models?all=1`, which bypasses the chat `enabledModels` scope while keeping project trust.

- **Round 10 code hardening** — *closed*: `ensureProjectSkill` no longer turns a skill-listing read failure into "no managed block" (non-ENOENT errors throw and block the write), and `ensureContractSkill` only falls back to a single existing skill (never the first of several user skills); `rsi-scope` uses `projectKey`, writes under the store lock, and `promoteFromEvidence` clears `originCwd` and appends its scope line in one critical section; `ensureContractSkill` writes the epoch comment when a hand-written block lacks it; digest and name helpers take the first marker pair and trim after slicing. Trajectory summaries mark calls with no matching `toolResult` as unsuccessful, and an unreadable `trace.jsonl` now surfaces instead of degrading to text grading. `pickRsiModel` / `pickContextModel` return `undefined` for an explicit spec that resolves to no model instead of silently substituting `available[0]`; `dedupeEvalTasks`-style duplicate lookup prefers a decidable row over an earlier rubric row; `replayOne` keeps a pending entry (and reports a failure) when extraction yields zero usable rows; `startRsiJob`, `revertWithin`, `latestObservations`, component regression, `release`, `appliedPromptRunById`, corrupt `.sealed.lock.json`, and absolute-path witnesses follow one canonical rule each; `summarizeTrajectories`/`rsi-observe` treat an unreadable timestamp as unknown age rather than fresh; project-scope degrades report the config read error; `rebaseWinFraction` no longer advertises an unused `minWinFraction` floor.
- **Attribution no longer depends on the model writing citations** — *closed*: harness rounds had `cited` only from model prose (`evidence: experience:<id>`), so attribution, graduation and `necessary` stayed empty when a model omitted the line. The recalled lessons routed into each target component (`routedExperiences`) are now recorded by code; a target component that changed in the candidate credits its offered lessons in addition to any explicit citations. The vendored path already injected `sourceId`; both paths now derive citations from code.
- **Citation source, adoption and reuse signals are explicit, never conflated** — *closed*: `cited` still unions explicit citations with the code-side fallback, but `settleExperienceCases` now records `necessarySource` (`explicit` / `fallback`) from the separate `explicitCited` set, and `report.attribution` reports `{ explicitCited, fallbackCited, citedTotal, reason? }` so a zero explains which edge was empty. Attribution triples gain an advisory `adoptionSignal` when a normalized action/trigger clause of the lesson appears in the changed component text; a parallel transcript scan writes `experience-reuse.jsonl` and surfaces `edges.experienceReused` as an advisory status annotation. Neither advisory signal moves weights or gates.
- **Holdout, sealed lock and refuter diagnostics hardened** — *closed*: `ensureSealedFloor` removes the dead `adversarial` kind (adversarial records are refutations), rejects `refuted` and reads the lock through `readSealedLockState`, failing closed on a corrupt lock before `writeEvalSplit`; `admitPropositions` hashes refutations with `artifactHash(task)` when the current task is passed; `refuteContractClaims` surfaces a missing-model/error as `error`, persists it in `refuter-state.json` for status (`status.refuter`) and UI display, and the improve result/report carries `refuter`. Harness `blockedHere` now checks every `projectScopeCwds` alias; the vendored `pickModel` also refuses to substitute another model for an unmatched explicit spec.

Still open, deliberately: real-session recall is vendored and graduation does not silence it (the
`score.ts` patch now covers reach, but the "already graduated" filter still lives only in the digest
path); a project cannot auto-rollback before its first graduation; the re-promotion cooldown matches
whole-file bytes, so a manual edit outside the managed block makes the same block eligible again; and
the rotation fallback deliberately injects cross-project lessons, so `stats.succeeded` on a
cross-project row means "this turn worked", not "that lesson helped here" — the
`MAX_EXPERIENCE_WEIGHT = 2` ceiling and per-run gain cap bound what that ambiguity can earn.

## Pitfalls

- `next dev` appends an agent-rules block to `AGENTS.md`; do not commit it.
- `lib/pi-rsi/` is vendored: prefer `rsi:sync` + `patches/` over hand-edits; an un-accounted
  edit will conflict on the next sync. Never run `biome format --write` there — it rewrites every
  hash in `UPSTREAM.md`.
- `decideImprovement` returns `promote:false` with reason `"no eval tasks"` whenever `evals/` is
  empty — that is expected, not a bug.
- **R8/R9/R10 are opt-in and advisory.** Nothing is held out by default: an untagged eval case is
  `train` (feedback), so an existing eval set keeps its old meaning — tag cases `sealed` explicitly
  to get a held-out score. `sealedSummary` is `undefined` when there are no sealed tasks, and the
  sealed set never affects the gate (it cannot block a good candidate nor rescue a bad one). The
  `identity` is recorded but not enforced as a comparison gate. `PI_RSI_EVAL_CONTROL_RUNS` defaults
  to `0` in the vendored reader and is filled from `harness.noise.controlRuns` (default 2) when the
  round starts unset — the noise guard needs a judge model, and enabling it
  costs `controlRuns × feedbackTasks` extra baseline evaluations.
- The vendored changes to `improve/{types,evalset,gate,run}.ts` are recorded: R8/R9/R10 touch all
  four (split / identity / control), and R12 adds guardrail + declared-surface support to
  `types/gate/run`. Their hashes in `UPSTREAM.md` and the `.patch` files are declared in
  `patches/manifest.json`. A hand edit to any of them must re-hash and regenerate its patch, exactly
  like any other vendored change.
- `lib/rsi-genealogy.ts`, `lib/rsi-guardrail.ts`, `lib/rsi-sealed-lock.ts` and
  `lib/rsi-improve-service.ts` live in the fork glue (`lib/`), not the vendored tree — they do not
  affect `rsi:sync:check` and must never be moved into `lib/pi-rsi/` without re-vendoring. The sealed
  lock freezes the evaluator by guarding `lib/rsi-eval-ingest.ts`, the only write path for eval cases.
- `ConfigSwitch` renders no text; it only takes `label` for `aria-label`/`title`. Any new switch in
  this panel needs a visible name beside it (`LabeledSwitch`), or it reads as a duplicate control.
- An import redacts text on the way in, the same way extraction does, so a hand-edited export cannot
  be used to put a token or a home path into the store. Round-tripping an already-redacted store is
  a no-op, which is why the round-trip test compares ids/weights rather than raw bytes.
- `replace` mode snapshots the store to `archive/replaced-*.jsonl`; nothing reads those snapshots
  back automatically. Recovering from a bad replace is a manual `mv`.
- To try the whole thing without touching real data or a real model, point `PI_RSI_DIR` at a
  scratch directory whose `models.json` names a local OpenAI-compatible endpoint.
- **The proposer is deliberately not shown eval case ids.** `failureEvidence` prints the failing
  prompt and the lesson, never the id: the leak guard treats a benchmark id in the candidate as
  copied benchmark content, so handing ids to the proposer turned "cite your evidence" into a
  guaranteed rejection.
- **Growing the held-out set changes the comparison identity.** `ensureSealedFloor` moves cases
  from `train` to `sealed`, which changes `evalSetHash`; two runs on either side of the promotion
  are not comparable by design (R9). It runs before cases are loaded in a real round and is skipped
  in proposal-only / dry runs.
- **Auto-rollback needs graduation records.** A project that has never landed a lesson can never
  trigger it — the guard requires a penalised *graduated* lesson, so unrelated crashes cannot roll
  back a good version. Measurement regressions are covered by the gate and sealed set instead.
- **A scope block is per project, on purpose.** Do not "clean it up" by deleting the lesson or
  zeroing its weight: another workspace may have verified it. `scope.jsonl` is the record of which
  project disagreed.
- Deleting `recall-state.json` re-copies every `rsi-usage` entry it had already consumed; the log
  is append-only and has no unique index, so the cursor is the only dedupe.
- **`piBin` is not a free-text preference.** The vendored default is `"pi"`, and the settings panel
  persists it on first save. A bare name that is not on `PATH` is dropped so the in-process runner
  takes over; do not "fix" a failing replay by pointing at an absolute path that may move — a stale
  absolute path is honoured and fails loudly on every replay.
- **Never add a verifier to the component list.** Evals, the gate, the judge, the sealed lock,
  `rsi-config.json`, lineage, `ledger.jsonl`, `authority.jsonl` and `approvals/` are deliberately
  outside the mutation surface. Adding one would let the loop edit what judges it, and
  `checkSurface` would still pass.
- **Meta-policy only loosens.** `minWinFraction` / `minAbsoluteGain` can move down one step at a
  time and are reverted by the next round's held-out result; they can never move up, and
  `maxRegressions` is not mutable. To raise the bar, edit `rsi-config.json` as a human — asking the
  loop to tighten its own gate is not supported on purpose.
