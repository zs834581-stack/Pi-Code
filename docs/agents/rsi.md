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
- `improvements/<id>/` — one folder per `/rsi-improve` run: `report.json`, `baseline.*`,
  `candidate.*`, `applied.json`. Listed and rendered in Settings › RSI (see Client).
- `pending/` — extraction entries that failed and are queued for retry.
- `debug/` — debug transcripts.

Skills live **in the project**, not in the RSI dir: `<cwd>/.pi/skills/<name>/SKILL.md` (or the flat
`<cwd>/.pi/skills/<name>.md`). Only the text between `<!-- rsi:begin -->` and `<!-- rsi:end -->` may
be rewritten by the improve pipeline; everything outside it is hand-written and preserved.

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

- `run.ts` — replays the proposal against the eval set with `PI_RSI_EVAL_RUNS` rollouts
  (default 3), bounded by `PI_RSI_EVAL_MAX_CALLS` and `PI_RSI_EVAL_TOTAL_TIMEOUT_MS`.
- `gate.ts` `decideImprovement()` — gates promotion: `tasks === 0 → promote:false` ("no eval
  tasks"); then `minCases`, `minRuns`, measurable gain (`minGain`), win fraction
  (`minWinFraction`), and regression cap (`maxRegressions`).
- `evalset.ts` — check types: `regex`, `assert`, `reference`, `model_rubric` (the last is an LLM
  judge). `judge.ts` backs it.
- `proposal.ts` / `replay.ts` / `promote.ts` — build the candidate, replay it, and on promote
  write `improvements/<id>/` + `applied.json`.
- `replay.ts` carries a recorded local patch at line 39 (`const env = {} as NodeJS.ProcessEnv;`)
  for `@types/node` 25, tracked as `patches/improve/replay.ts.patch` and declared in
  `patches/manifest.json` (`rsi:sync:check` verifies it).
- `evalset.ts` exports `validateTask` for the fork glue; that export is the recorded patch
  `patches/improve/evalset.ts.patch` (a hand edit here would fail `rsi:sync:check`).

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

- `selectExperiences({ tag, kind, limit })` reads `experience.jsonl`, filters, and ranks by
  `weight`, then `stats.adopted`, then `updatedAt`.
- `previewSkill(options)` renders without touching disk; `generateSkill(options)` writes
  `<cwd>/.pi/skills/<name>/SKILL.md`. An existing file is refused (`SkillGenError.code === "exists"`)
  unless `overwrite: true`, and overwriting replaces **only** the managed block, so the prose a human
  added survives a regeneration.
- `listProjectSkills(cwd)` powers the "Existing skills" list (`name`, `description`, `hasBlock`).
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
against the cooldown — no runaway loop. Dispatch maps each action onto `runRsiTask`
(extract/consolidate), `runImproveForProject` (improve, honors `proposalOnly`), or
`solidifySessionIntoEval` (eval-solidify). Hooks are registered in `lib/rsi-extension.ts`
(`registerAutoLearn`), fork glue, so the vendored tree is untouched and `rsi:sync:check` stays green.

**Out of scope:** triggering on a *specific command / tool call* (`tool_call` is available but was not
requested); a sync service. The `task_complete` hook reuses `agent_settled`, which fires after every
settled round, so cooldowns are the practical rate limiter.

## API (`app/api/rsi/`)

- `route.ts`: `GET` returns status + pending + (with `?jobId=`) a running/last improvement job;
  `POST` with `action` ∈ `consolidate` | `retryPending` | `improve` | `rollback` | `update` |
  `delete` | `archive`. `improve` can run `proposalOnly`.
- `observe/route.ts`: `GET` returns `summarizeExperiences(...)` for the active store (conversion,
  success, decay buckets, zombies, best/worst) — see the Observation section.
- `config/route.ts`: `GET`/`PUT` the RSI config.
- `evals/route.ts`: `GET` lists eval tasks (id/prompt/checkType); `POST` creates one — either from a
  completed session (`sessionId` + `checkType`/`check`, with `autoRubric` to draft a `model_rubric`
  from the session's final answer) or explicitly (`id`+`prompt`+`check`); `DELETE ?id=` removes one.
  Backed by `lib/rsi-eval-ingest.ts` (`solidifySessionIntoEval`, `appendEvalTask`,
  `deleteEvalTask`) — fork glue, deliberately outside the vendored tree.
  This is the data-flywheel entry point: without eval tasks, `decideImprovement`
  hits `tasks === 0 → promote:false`.
- `improvements/route.ts`: `GET` (no `id`) lists every `improvements/<id>/` run (status, skill,
  gate decision, summary, applied/rolled-back flag), sorted newest-first; `GET ?id=` returns the
  full `report.json` plus `baseline.md`/`candidate.md`, an LCS `baseline ↔ candidate` line diff,
  and the `applied.json` record. Backed by `lib/pi-rsi/improve/promote.ts` (`improvementPaths`,
  `readApplied`). Per-improvement rollback reuses `POST /api/rsi` action `rollback` with the run `id`.
- `skill/route.ts`: `GET ?cwd=` lists the project's skills; `POST` renders (`preview: true`) or
  writes a skeleton from `lib/rsi-skill-gen.ts`. `409` means "already exists, pass `overwrite`".
  `cwd` must pass `isCwdAllowed`.
- `export/route.ts`: `GET` returns the envelope `{ version: 1, exportedAt, experiences }`;
  `?format=jsonl` returns the same rows as one JSON object per line with an attachment
  `content-disposition` (the panel's download), `?ids=a,b` narrows to a selection and `?archived=1`
  adds `archive/experience.jsonl`. Rows are redacted on the way out (`sanitizeForTransfer`).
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

## Client (`components/RsiSettingsSection.tsx` and its four sections)

Settings › RSI panel. Renders: status counters (active/total/pending/archived), the top-5
experiences, a one-line consolidate report (`processed`/`kept` or error), the experiences list,
action buttons (consolidate / retry / improve / rollback), then four sub-sections:

- **Experience health** (R2) — `components/RsiObservationSection.tsx` + `app/api/rsi/observe`:
  adoption/success/zombie counters, a freshness bar chart per age bucket, the zombie list with a
  per-row **Archive** action (`POST /api/rsi` action `archive`), and the best/worst converters
  table. Read-only apart from archiving; renders a zero state instead of NaN on an empty store.
- **Eval cases** (A2) — `app/api/rsi/evals`: lists existing tasks, solidifies a completed session
  into a regression case (session id + check type, `autoRubric` to draft a `model_rubric` from the
  session's final answer), deletes cases.
- **Skill from experience** (A3) — `components/RsiSkillSkeletonSection.tsx` +
  `app/api/rsi/skill`: name/description/tag/kind/limit/overwrite, a **Preview** that renders the
  `SKILL.md` without writing, a **Write skill** button, and the list of the project's existing
  skills with a managed-block indicator.
- **Improvement history** (A1) — `components/RsiImprovementsSection.tsx` +
  `app/api/rsi/improvements`: each run's report, per-task results, the baseline↔candidate diff, the
  gate reason, and a per-run rollback control.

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
  `PI_RSI_IMPROVE_MAX_EXPERIENCES`.
- Gate: `PI_RSI_GATE_MIN_CASES`, `PI_RSI_GATE_MIN_RUNS`, `PI_RSI_GATE_MIN_GAIN`,
  `PI_RSI_GATE_MIN_WIN_FRACTION`, `PI_RSI_GATE_MAX_REGRESSIONS`.

## Known gaps (as-built, 2026-10-28)

Closure gaps as they stand today. Everything still open is scheduled, sized and given acceptance
criteria in [`rsi-roadmap.md`](rsi-roadmap.md) (R1–R6); this list is only the snapshot.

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

## Pitfalls

- `next dev` appends an agent-rules block to `AGENTS.md`; do not commit it.
- `lib/pi-rsi/` is vendored: prefer `rsi:sync` + `patches/` over hand-edits; an un-accounted
  edit will conflict on the next sync. Never run `biome format --write` there — it rewrites every
  hash in `UPSTREAM.md`.
- `decideImprovement` returns `promote:false` with reason `"no eval tasks"` whenever `evals/` is
  empty — that is expected, not a bug.
- `ConfigSwitch` renders no text; it only takes `label` for `aria-label`/`title`. Any new switch in
  this panel needs a visible name beside it (`LabeledSwitch`), or it reads as a duplicate control.
- An import redacts text on the way in, the same way extraction does, so a hand-edited export cannot
  be used to put a token or a home path into the store. Round-tripping an already-redacted store is
  a no-op, which is why the round-trip test compares ids/weights rather than raw bytes.
- `replace` mode snapshots the store to `archive/replaced-*.jsonl`; nothing reads those snapshots
  back automatically. Recovering from a bad replace is a manual `mv`.
- To try the whole thing without touching real data or a real model, point `PI_RSI_DIR` at a
  scratch directory whose `models.json` names a local OpenAI-compatible endpoint.
