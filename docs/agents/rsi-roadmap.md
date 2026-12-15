# RSI roadmap — remaining work

What is still missing from the RSI fork layer, why it matters, the order to do it in, and how
"done" is judged. [`rsi.md`](rsi.md) is the as-built description; this file is the forward-looking
counterpart. Do not duplicate as-built detail here — link to it.

Priority is about *unblocking*, not size:

- **P0** — either blocks the next upstream sync / release, or gates our ability to tell whether
  RSI works at all. Do these before the next feature.
- **P1** — closes a loop that is currently half-open (scheduled work, vendored-tree lint).
- **P2** — makes the value portable (share experiences across machines).
- **P3** — nice to have, only with a concrete ask.

## Status at a glance (2026-10-30)

| ID | Item | Pri | Status | Depends on |
|----|------|-----|--------|------------|
| R1 | Vendored-tree integrity: `rsi:sync:check` is red | P0 | **Closed 2026-10-28** | — |
| R2 | Experience observation panel (conversion / decay / zombie) | P0 | **Closed 2026-10-28** | — |
| R3 | RSI end-to-end test (`e2e/rsi.mjs`) | P0 | **Closed 2026-10-28** | R1 (stable sync check), R2 (numbers to assert) |
| R4 | Scheduled-task one-click RSI presets + maintenance window | P1 | **Closed 2026-10-28** | — |
| R5 | Static check for `lib/pi-rsi/` (Biome) | P1 | **Closed 2026-10-28** | R1 |
| R6 | Experience import / export / share | P2 | **Closed 2026-10-29** | R2 |
| R7 | Event-driven auto-learn rules (task end / session end → consolidate / improve / solidify) | P1 | **Closed 2026-10-29** | R4 (scheduled path), R6 |
| R8 | Sealed eval split (train / gate / sealed) — honest held-out generalization set | P0 | **Closed 2026-10-30** | — |
| R9 | Run provenance + fixed comparison identity (eval-set / gate / judge / runtime hashes) | P0 | **Closed 2026-10-30** | R8 (identity hashes the split) |
| R10 | Noise baseline / control runs — reject a gain inside 2σ of unmodified-skill variance | P0 | **Closed 2026-10-30** | R8 (measures the feedback set) |
| R13 | Frozen evaluator: sealed set read-only + checksum, no mutation path | P1 | **Closed 2026-10-30** | R8, R9, R10 |
| R12 | Declared mutation surface + CheckSurface + Novelty / Validate guardrails | P1 | **Closed 2026-10-30** | R8, R9, R10 |
| R11 | Candidate genealogy + versioned parent selection (champion / lineage) | P1 | **Closed 2026-10-30** | R8, R9, R10 |
| R14 | Swappable per-stage operators (recipe abstraction) | P3 | **Not planned** — over-engineering | — |

**R8/R9/R10 closed on 2026-10-30** form the *trustworthy-gain minimum closed loop*: a held-out
sealed set, a provenance identity that makes runs comparable, and a noise baseline that stops a
run-to-run variance gain from being promoted. They were done first, in that order, at the user's
direction. The **second (robustness) wave R13 → R12 → R11 is now closed**, done in that order at the
user's direction.
R14 (swappable operators), a cross-machine sync service, and gate auto-tuning are deliberately not
planned — see "Deliberately not planned". The **second (robustness) wave R13 → R12 → R11 is now closed**
as well, in that order. An evidence row for every closed item is below.

The later **loop-closure wave (2026-11-27 → 2026-11-30)** is tracked in its own table below the
closed list; it has no R ids because it came from an audit of the loop's hops, not from this plan.

### Closed (kept here so the list is trustworthy)

| Item | Closed | Evidence |
|------|--------|----------|
| Improve-report UI + per-run rollback | 2026-10-28 | `app/api/rsi/improvements/route.ts`, `components/RsiImprovementsSection.tsx` |
| Session → eval solidify (API, panel, session-row right-click) | 2026-10-28 | `lib/rsi-eval-ingest.ts`, `app/api/rsi/evals/route.ts`, `components/SessionSidebar.tsx` |
| Experience → skill skeleton (A3) | 2026-10-28 | `lib/rsi-skill-gen.ts`, `app/api/rsi/skill/route.ts`, `components/RsiSkillSkeletonSection.tsx` |
| Scheduled tasks can run RSI work | 2026-10-28 | `rsiIntent` in `lib/scheduled-tasks/types.ts`, `lib/scheduled-tasks/rsi-runner.ts` |
| `replay.ts` local patch recorded | already | `lib/pi-rsi/patches/improve/replay.ts.patch` + `patches/manifest.json` |
| R1 — vendored-tree integrity | 2026-10-28 | `lib/rsi-eval-ingest.ts`, `lib/pi-rsi/patches/improve/evalset.ts.patch`, `npm run rsi:sync:check` → *matches (28 files, 3 patches)* |
| R2 — experience observation panel | 2026-10-28 | `lib/rsi-observe.ts` (+ 7 unit tests), `app/api/rsi/observe/route.ts` (+ route test), `components/RsiObservationSection.tsx`, `rsiArchive` in `lib/rsi-api.ts` |
| R3 — RSI end-to-end test | 2026-10-28 | `e2e/rsi.mjs` (13 s, proposal-only, three counter-proofs) + `npm run test:e2e:rsi` |
| R4 — RSI presets + maintenance window | 2026-10-28 | `RSI_PRESETS` in `schedule-presets.ts`, `lib/scheduled-tasks/window.ts` (+6 tests), `decideSlot` `outside-window` drop |
| R5 — Biome for `lib/pi-rsi/` | 2026-10-28 | `biome.json`, `npm run lint:rsi` → 30 files clean; unused variable fails the gate |
| R6 — experience import/export | 2026-10-29 | `lib/rsi-transfer.ts` (+13 tests), `app/api/rsi/{export,import}/route.ts` (+14 route tests), `components/RsiTransferSection.tsx` (+6), e2e round trip |
| R7 — event-driven auto-learn rules | 2026-10-29 | `lib/rsi-autolearn.ts` (+12 tests), `lib/rsi-autolearn-presets.ts`, `lib/rsi-extension.ts` (`registerAutoLearn`), `components/RsiAutoLearnSection.tsx`, `app/api/rsi/config/route.ts` (exposes `autoLearn`) + route test |
| R8 — sealed eval split | 2026-10-30 | `lib/pi-rsi/improve/{types,evalset,run}.ts` + recorded patches; `app/api/rsi/evals/route.ts`, `lib/rsi-eval-ingest.ts`, `components/RsiSettingsSection.tsx` (split badge + form select), `components/RsiImprovementsSection.tsx` (held-out report); `lib/rsi-credible-gain.test.mjs` (+6 tests) |
| R9 — run provenance / fixed identity | 2026-10-30 | `ImprovementIdentity` in `lib/pi-rsi/improve/types.ts`, `computeIdentity()` in `run.ts` (`evalSetHash` + `gateConfigHash` + judge + runtime + createdAt), `app/api/rsi/improvements/route.ts`, `components/RsiImprovementsSection.tsx` (identity block) |
| R10 — noise baseline / control runs | 2026-10-30 | `ImprovementControl` in `types.ts`, `measureControlRuns()` + `PI_RSI_EVAL_CONTROL_RUNS` in `run.ts`, `NOISE_SIGMAS = 2` guard in `gate.ts`, `components/RsiImprovementsSection.tsx` (control block); `lib/rsi-credible-gain.test.mjs` (within-noise rejection end-to-end) |
| R13 — frozen evaluator | 2026-10-30 | `lib/rsi-sealed-lock.ts` (lock / checksum / freeze), `lib/rsi-eval-ingest.ts` (write choke-point intercept), `app/api/rsi/evals/route.ts` (sealed integrity in GET, 403 on conflicting writes, freeze entry, DELETE guard), `lib/rsi-improve-service.ts` (defense-in-depth before improve); `lib/rsi-sealed-lock.test.mjs` (+20 tests); `rsi:sync:check` still *28 files, 6 patches* (zero vendored changes) |
| R12 — declared mutation surface + guardrails | 2026-10-30 | `lib/rsi-guardrail.ts` (`resolveGuardrailConfig` / `createGuardrail` / `checkSurface` / Novelty, default managed block `<!--rsi:begin/end-->`), `ImproveGateOptions.guardrail?` + hard block before `force` in `lib/pi-rsi/improve/gate.ts`, recorded patch; `lib/rsi-config.ts` + `app/api/rsi/config/route.ts` expose `guardrail`; `components/RsiSettingsSection.tsx` draft/save/UI, `components/RsiImprovementsSection.tsx` report badge; i18n `rsi.guardrail*` in 3 locales; `lib/rsi-guardrail.test.mjs` (+16 tests) |
| R11 — candidate genealogy + parent selection | 2026-10-30 | `lib/rsi-genealogy.ts` (`lineage.json`, version numbers, parent/children, champion, evolution tree, parent baseline reader), `lib/rsi-improve-service.ts` (record lineage, branch from selected parent baseline), `app/api/rsi/route.ts` (`parentImprovementId` passthrough), new `app/api/rsi/lineage/route.ts`; `components/RsiImprovementsSection.tsx` (evolution-tree viewer + parent block) and `components/RsiSettingsSection.tsx` (parent `<select>` in the improve form); i18n `rsi.lineage*`/`rsi.impParentId`/`rsi.impBaselineHash` in 3 locales; `lib/rsi-genealogy.test.mjs` (+9 tests) |

---

## Loop closure wave, 2026-11-27 → 2026-11-30 (closed, not R-numbered)

The R-series closed the *evidence* around a single run. This wave closed the *hops* between runs;
it was driven by an audit of the loop's final form (input → recall → verification → evidence →
ingest → skill → reuse) rather than by a roadmap item, so it carries no R id. As-built detail is in
[`rsi.md`](rsi.md#loop-closure--recall-earned-evidence-and-scope-2026-11-27--2026-11-30).

| Item | Closed | Evidence |
|------|--------|----------|
| Recall → adoption foreign key (`recall.jsonl`, cursor) | 2026-11-28 | `lib/rsi-recall-log.ts` (+ tests), `lib/rsi-extension.ts` copy step |
| Experience ↔ session key + derived eval case | 2026-11-29/30 | `lib/rsi-experience-source.ts`, `lib/rsi-experience-case.ts`, `contracts/experience-{source,cases}.jsonl` |
| Earned provenance, majority `necessary`, retraction | 2026-11-30 | `lib/rsi-eval-provenance.ts` (`retractEvidenceForImprovement`), `lib/rsi-feedback.ts` (`necessary-revoked`) |
| Held-out floor of 8 | 2026-11-30 | `lib/rsi-holdout.ts`, `ensureSealedFloor` in `lib/rsi-harness-improve.ts`, `writeEvalSplit` |
| Digest region split from the measured block | 2026-11-30 | `lib/rsi-skill-gen.ts`, `lib/rsi-harness-surface.ts`, `lib/rsi-skill-segments.test.mjs` |
| Graduation state (`graduation.jsonl`) | 2026-11-30 | `lib/rsi-graduation.ts`, consumers in `rsi-skill-gen` / `rsi-route` / `rsi-status` |
| Regression auto-rollback + 7-day revert cooldown | 2026-11-30 | `lib/rsi-regression.ts`, `lib/rsi-reverts.ts`, `reverts.jsonl` |
| Cross-project scope (`scope.jsonl`) | 2026-11-30 | `lib/rsi-scope.ts`, `promoteFromEvidence`, `blockInProject` |
| Per-component routing frames | 2026-11-30 | `lib/rsi-route.ts` (skill / rules / prompt / default) |
| Funnel + stall signal | 2026-11-30 | `lib/rsi-status.ts` (`funnel.steps`, `STALLED_ROUNDS`) |

Verification for the wave: `lib/rsi-*.test.mjs` **442/442**, app/components RSI suites 46/46,
`npx tsc --noEmit` clean, `npm run lint` exit 0, `rsi:sync:check` still *28 files, 6 patches*,
`rsi:smoke` proposal-only pass. A real scoring round on the fork's own store reports
`cases 45 (gate 6, train 31, sealed 8)` with a frozen, integrity-ok holdout.

---

## R1 — Vendored-tree integrity (P0)

**Why.** `npm run rsi:sync:check` currently exits 1:

```
- eval-ingest.ts: vendored without an UPSTREAM.md hash (run a sync instead of copying by hand)
- improve/evalset.ts: vendored file changed (expected c00fcbd…, found a72d053…)
```

Two causes, both from the A2 work (2026-10-28):

1. `lib/pi-rsi/eval-ingest.ts` is fork-only code placed **inside** the vendored tree. `UPSTREAM.md`
   says fork-only behavior stays outside this directory (in `lib/rsi-*.ts`) and needs no patch —
   so this file has no upstream hash and never can.
2. `lib/pi-rsi/improve/evalset.ts` was hand-edited (`validateTask` gained `export`) without a
   patch in `patches/` and without refreshing its hash.

This blocks the next `rsi:sync` (a real pi release will now conflict or silently drop the export),
which is exactly the failure mode `patches/` exists to prevent.

**Scope.**

- Move `eval-ingest.ts` → `lib/rsi-eval-ingest.ts`; update the single importer
  (`app/api/rsi/evals/route.ts`) and the doc references in `rsi.md`. Its imports move up a level
  (`./pi-rsi/episode`, `./pi-rsi/improve/evalset`, `./session-reader`) — no behavior change.
- Record the `evalset.ts` change the same way the replay patch is recorded: add
  `lib/pi-rsi/patches/improve/evalset.ts.patch`, declare it in `patches/manifest.json`, add the
  bullet under "Local patches" in `UPSTREAM.md`, and refresh the file's hash in
  `UPSTREAM.md` (or regenerate both with `node scripts/sync-pi-rsi.mjs --source … --write-patches`
  when the pi checkout is available).
- Run the existing `npm run rsi:sync:check` in CI (or from `npm run lint`) so drift is caught in the
  same place as type/lint errors instead of only when someone remembers; document the command in
  `AGENTS.md` if it is not already there.

**Acceptance criteria.** *(done 2026-10-28 — see the note at the end of this item)*

- [x] `npm run rsi:sync:check` exits 0 and prints no drift lines.
- [x] Every file under `lib/pi-rsi/` has a hash row in the `UPSTREAM.md` table, and no fork-only
      file remains inside that directory.
- [x] `patches/manifest.json` declares every `*.patch` on disk and vice versa (the script's own
      invariant).
- [x] `npx tsc --noEmit` clean; `app/api/rsi/evals` route tests still pass.
- [x] The new patch replays without fuzz: feeding `applyPatch` the reconstructed pre-patch file
      reproduces the vendored file byte-for-byte (hash `a72d053…`, the value `UPSTREAM.md` now
      records). Applying it to a real pi tarball still needs a checkout and is part of the next
      `rsi:sync`.

**Risks.** Moving the file changes nothing at runtime, but `rsi.md` and `AGENTS.md` reference the
old path; grep for `pi-rsi/eval-ingest` and fix all hits in the same change.

**Outcome (2026-10-28).** `eval-ingest.ts` → `lib/rsi-eval-ingest.ts` (imports re-pointed, one
caller updated); `patches/improve/evalset.ts.patch` added, declared in `patches/manifest.json`, and
`UPSTREAM.md` bumped to *Patches: 3* with the post-patch hash. `npm run lint` now ends with the
check, so drift fails locally and in CI instead of at the next upstream sync. The patch-count
assertion in `scripts/sync-pi-rsi.test.mjs` was bumped to 3 on purpose.

## R2 — Experience observation panel (P0)

**Why.** The engine records `stats { injected, adopted, succeeded, failed }` and `weight` for every
experience, and the API already ships both (`RsiExperienceInfo`). The UI throws that away: four
counters and a top-5 list. Without conversion rate, decay and zombies we cannot answer "is RSI
earning its tokens?" — so every later optimisation is unmeasurable.

**Scope.**

- `lib/rsi-observe.ts` (new, pure — no fs): given `RsiExperienceInfo[]` and `now`, return
  `{ totals, rows, decay, zombies, best, worst, thresholds }`:
  - `conversion` per experience: `adopted / max(1, injected)`, and success
    `succeeded / max(1, succeeded + failed)`;
  - `decay`: bucket by `updatedAt` age (≤7d / ≤30d / older) with the average weight per bucket;
  - `zombies`: `injected >= N && adopted === 0` (N configurable, default 3) — recalled, never used;
  - `best`/`worst`: highest/lowest conversion with a `minInjected` floor so 1-shot noise does not rank.
- `GET /api/rsi/observe` (or `?view=observe` on the existing route — the store is global, so no
  `cwd` is involved) returning that aggregate, computed server-side from the same
  `loadExperiences` the list uses.
- `components/RsiObservationSection.tsx` in Settings › RSI, above the experience list: stat row,
  a small bar/spark visual for the buckets, zombie list with a per-row archive action (a new
  `POST /api/rsi` action `archive`, so the counters survive in `archive/experience.jsonl`).
- i18n `rsi.observe*` in en / zh-CN / zh-TW; CSS in `app/native-theme.css` next to the other
  `settings-rsi-*` rules.

**Acceptance criteria.** *(done 2026-10-28 — see the note at the end of this item)*

- [x] `lib/rsi-observe.test.mjs` covers: empty input; one experience with `injected: 0`
      (no divide-by-zero); zombie rule boundary (N−1 vs N); `minInjected` floor excludes a
      1-injection lucky experience; decay buckets ascend by age with empties dropped; an
      unreadable `updatedAt` does not produce NaN.
- [x] A seeded store produces exactly the numbers the pure function produces: `route.test.mjs`
      asserts the same totals, zombie ids and bucket order from `GET /api/rsi/observe`.
- [x] Panel renders a zero state ("No active experiences yet") without NaN/Infinity anywhere.
- [x] Archiving a zombie removes it from the active list and appends it to
      `archive/experience.jsonl` with its counters intact (`rsiArchive` tests, plus a 404 path).
- [x] All three locales have the keys (the i18n parity test stays green).

**Out of scope.** Trend history over time (needs a snapshot file); auto-archiving zombies.

**Outcome (2026-10-28).** `lib/rsi-observe.ts` (pure, no fs) → `GET /api/rsi/observe` →
`components/RsiObservationSection.tsx` placed above the eval/cases sections. Archiving needed a new
`POST /api/rsi` action `archive` (`rsiArchive`), because `delete` threw the evidence away and
consolidation wants to see that a lesson was tried and did not take. Verification: 7 pure tests,
2 route tests, 2 archive tests, i18n parity — all green; `tsc` and `eslint` clean.

## R3 — RSI end-to-end test (P0)

**Why.** Every RSI layer has unit coverage, but nothing proves the flywheel is connected end to
end: the panel, the API and the files on disk are wired together only at runtime, and a unit test
by construction cannot see a wire come loose between them.

**Scope.** `e2e/rsi.mjs`, in the style of the existing script-style checks (`e2e/run.mjs`,
`e2e/mcp-manager.mjs`) — playwright against a temp `agentDir`, **no model calls, no `pi` CLI**:

1. Point `PI_RSI_DIR` at a temp dir; seed `experience.jsonl` (3 experiences, one zombie), one
   finished session file, one hand-authored eval task.
2. Open Settings › RSI: assert the experience list, the observation numbers (from R2), and the
   eval list.
3. Right-click the seeded session → "Solidify as RSI regression case"; assert a new line in
   `evals/solidified.jsonl` with the session's first user message as `prompt`.
4. Run the pipeline through the proposal-only path (`runImproveForProject` with `proposalOnly`,
   the same call `rsi:smoke` uses): assert `improvements/<id>/report.json`,
   `baseline.md`/`candidate.md`, and that the managed block only changed between
   `<!-- rsi:begin -->`/`<!-- rsi:end -->`.
5. Open Improvement history: assert the run is listed with its gate decision and diff; trigger
   rollback; assert `applied.json` records it and the skill file is restored byte-for-byte.
6. Wire into `npm run test:e2e` and the CI job; document in `e2e/README.md`.

**Acceptance criteria.** *(done 2026-10-28 — see the note at the end of this item)*

- [x] `node e2e/rsi.mjs` passes locally from a clean checkout (the script starts and stops its own
      dev server on a free loopback port, like the other checks).
- [x] Deleting the solidify call, the report viewer, or rollback makes it fail — verified by
      temporarily breaking each of the three (see Outcome).
- [x] Runtime stays far under 90 s (13 s with a warm `.next`, 30–45 s cold) and makes zero network
      requests; the improvement run is proposal-only, so there are no model calls either.
- [x] Temp dirs are cleaned up on failure (same harness pattern, `--keep` keeps the agent dir).

**Dependencies.** R1 (a red `sync:check` would mask real failures in CI), R2 (numbers to assert).

**Outcome (2026-10-28).** `e2e/rsi.mjs` + `npm run test:e2e:rsi`, appended to `npm run test:e2e`.
It seeds `PI_RSI_DIR` with three experiences (one zombie), one completed session, one hand-written
eval case, one skill with a managed block and one already-applied improvement whose apply state is
the skill file itself — so rollback has real bytes to restore.

Coverage, in order: session row menu → `evals/solidified.jsonl` (prompt = first user message,
check = `model_rubric` from the final answer) → `POST /api/rsi action=improve proposalOnly` →
`report.json` + `baseline.md` + `candidate.md`, with `outsideBlock(baseline) === outsideBlock(candidate)`
and the hand-written skill text intact → Settings › RSI renders the same observation numbers the API
returns → improvement history lists both runs with their gate reasons → report view shows both `+`
and `-` diff lines → **Roll back** restores the skill byte-for-byte and stamps `rolledBackAt`.

Two things this found, both fixed here:

1. **A flaky selector of my own**: the zombie list reuses `.settings-rsi-improve-item`, and the
   observation section loads asynchronously, so a page-wide item count raced. The history section is
   now scoped by its heading.
2. **A local-only gap**: Playwright's own Chromium is often not downloaded on a workstation. The
   script falls back to an installed Edge/Chrome (`launchBrowser`) instead of failing, and CI keeps
   using the bundled browser.

Counter-proofs (the value of an e2e is that it can go red):

| Break | Result |
|-------|--------|
| `onClick` of the solidify menu item no longer calls `solidifySession()` | red: *timed out waiting for evals/solidified.jsonl* |
| `doRollback` returns before posting | red: *timed out waiting for "Rolled back imp_…"* |
| `/api/rsi/improvements?id=` returns an empty diff | red: *AssertionError: diff records additions* |

## R4 — Scheduled-task presets + maintenance window (P1)

**Why.** A task can now run `rsiIntent` (closed 2026-10-28, see the table above), but the user must
know to pick "Improve", set a cron, clear the prompt and set a time limit. And once someone
schedules `improve` hourly, nothing stops it from running all day next to interactive work.

**Scope.**

- **Presets.** In `components/scheduled/ScheduledTaskEditor.tsx`, when RSI is selected offer one
  click that fills the whole form: `Nightly improve` (cron `0 3 * * *`, `rsiIntent: "improve"`,
  `toolPreset: "none"`, `maxDurationMin: 30`), `Hourly consolidate` (`0 * * * *`, `consolidate`,
  20 min). Implement as a `RSI_PRESETS` table next to `lib/scheduled-tasks/schedule-presets.ts`
  (pure, so it is unit-testable) rather than inline JSX.
- **Maintenance window.** New optional `window?: { start: string; end: string; timezone: string }`
  on `ScheduledTask` (`start`/`end` as `"HH:MM"`, end may be past midnight). `decideSlot` in
  `lib/scheduled-tasks/catch-up.ts` returns `{ action: "drop", reason: "outside-window" }` for a
  fire outside the window; extend `RunSkipReason` and show the reason in the run history.
  Editor gets the two fields; detail view shows the window.
- Optional guard: for `rsiIntent === "improve"`, warn (not block) when `schedule` is more frequent
  than daily, because each run replays every eval task.

**Acceptance criteria.** *(done 2026-10-28 — see the note at the end of this item)*

- [x] `decideSlot` unit tests: inside window → fire; outside → drop with `outside-window`;
      window crossing midnight (22:00–02:00) fires at 23:00 and 01:00, drops at 12:00;
      a task without a window behaves exactly as today.
- [x] Preset click produces exactly the cron + fields above (`RSI_PRESETS` unit test), and the
      task passes `buildTask` validation without the user typing a prompt.
- [x] Run history renders the new skip reason in all three locales (`skip-reason.test.mjs` asserts
      every `RunSkipReason` has a message in every locale).
- [x] Editing an existing task keeps its window (round-trip through `applyTaskPatch`, both keeping
      and clearing it).

**Out of scope.** Adaptive scheduling (back off after a rejected gate); global quiet hours shared
by chat sessions.

**Outcome (2026-10-28).**

- `lib/scheduled-tasks/window.ts` (new, pure): `parseWindowClock`, `isValidTimezone`,
  `minutesInZone` (via `Intl` with `hourCycle: "h23"`), `isWithinWindow` (half-open, wraps past
  midnight), `windowCrossesMidnight`.
- `ScheduledTask.window?: { start, end, timezone }`; `task-input` inherits the cron schedule's zone
  when the field is omitted, so an edit that changes both schedule and window picks up the new zone.
- `SlotDecision` gained a `reason`, and the scheduler records `skipReason: "outside-window"`
  instead of pretending the app was asleep. `RunSkipReason` extended; `RUN_SKIP_REASONS` added as a
  runtime list so the locale test can enumerate it.

**One semantic decision worth knowing.** The window is checked against `now` (the moment a run would
start), not against the slot time, and an out-of-window slot is **dropped, not delayed**. A window
that only filtered slot times would still let a catch-up start the 03:00 job at noon — exactly what
the window exists to prevent. The cost is that a slot coming due while the app is asleep is lost; the
run history says why (`Outside the maintenance window`), which is better than silent work at noon.

`RSI_PRESETS` lives in `schedule-presets.ts` (pure, so the table is unit-tested and the editor only
renders buttons). The editor fills name/cron/intent/tools/time limit in one click and leaves the form
editable; `improve` with a sub-daily cron shows a warning (not a block), because each run replays the
whole eval corpus.

## R5 — Static check for `lib/pi-rsi/` (P1)

**Why.** `eslint.config.mjs` ignores `lib/pi-rsi/**` with the comment "upstream lint is Biome" —
but Biome is not installed, so the vendored engine (the code that mutates our own skills) has no
static checking at all.

**Scope.**

- Add `@biomejs/biome` as a devDependency and a `biome.json` scoped to `lib/pi-rsi/**` with
  `formatter.enabled: false` (do not reformat the vendored tree — that would fight the patch
  machinery) and a ruleset close to `recommended`, with only the rules the upstream copy already
  violates turned off.
- `"lint:rsi": "biome check lib/pi-rsi"`; keep the eslint ignore but rewrite the comment to point
  at the new script; run both from `npm run lint`.
- Document the constraint in `UPSTREAM.md`: never run `biome format --write` on `lib/pi-rsi/`.

**Acceptance criteria.** *(done 2026-10-28 — see the note at the end of this item)*

- [x] `npm run lint:rsi` exits 0 on the current tree (30 files, no diagnostics).
- [x] Adding `let unused = 1;` to a vendored file makes it fail — verified: exit 1 with
      `--error-on-warnings`, back to 0 after reverting.
- [x] `patches/manifest.json` and `rsi:sync:check` stay green.
- [x] `npm run lint` still passes for the rest of the repo.

**Outcome (2026-10-28).** `@biomejs/biome` 2.6.3 as a devDependency, `biome.json` scoped to
`lib/pi-rsi/**` with `formatter.enabled: false` and the `recommended` preset migrated to the 2.6
schema. `npm run lint:rsi` runs `biome check --error-on-warnings lib/pi-rsi` and is now the last
step of `npm run lint`; the eslint ignore comment points at it.

Two constraints recorded rather than automated:

- The **formatter stays off** for this tree. Formatting would rewrite every hash in `UPSTREAM.md`
  and fight `patches/`, so `UPSTREAM.md` now says never to run `biome format --write` (or
  `biome check --write`) on `lib/pi-rsi/`; fix the code, then regenerate the patch and hash.
- `--error-on-warnings` is deliberate: Biome reports unused variables as warnings, and a gate that
  only fails on errors would have let the vendored engine rot silently.

The check is cheap (35 ms for 30 files) and found no violations on the tree as vendored — the point
is that the next hand edit, or the next upstream sync, has something watching it.

## R6 — Experience import / export (P2)

**Why.** The store is a single global `~/.pi/agent/rsi/experience.jsonl`, so "promote to global"
is moot — everything already is. What is missing is moving that knowledge between machines and
teammates, and reconciling it when it arrives.

**Scope.**

- `GET /api/rsi/export` → `{ version: 1, exportedAt, experiences: [...] }`; optional `?ids=` for a
  selection, and `?archived=1` to include the archive.
- `POST /api/rsi/import` with `{ experiences, mode: "merge" | "replace" }`, `dryRun` returning
  `{ added, duplicate, skippedInvalid, renamed }`. Validate with the existing
  `isExperience`/`normalizeExperience`; on id collision keep the higher `weight` (and keep our
  `stats`), or rename when the content differs — never silently overwrite a local experience.
- UI in the observation/experiences section: "Export" (download JSONL) and "Import" (file picker →
  dry-run summary → confirm).
- **Not** a sync service; no server-side sharing, no auto-pull.

**Acceptance criteria.**

- [x] Round trip: export from a seeded dir → import into an empty dir → same active count and the
      same ids/weights. (`app/api/rsi/import/route.test.mjs` → "round trip"; `e2e/rsi.mjs` does it
      through the panel's own buttons.)
- [x] Importing the same file twice reports `added: 0, duplicate: N` and leaves the file unchanged.
      (Byte comparison in the route test; the panel shows the same numbers from its dry run.)
- [x] A truncated/invalid line is reported as `skippedInvalid` and does not abort the rest.
- [x] Collision with different content does not lose the local row (the local row wins *and* the
      incoming row is kept under a new id, reported in `renamed`).
- [x] `replace` mode archives the current file rather than deleting it
      (`archive/replaced-<stamp>.jsonl`; the test re-reads the archived ids).

**Outcome (2026-10-29).**

Shipped as `GET /api/rsi/export` (+`?format=jsonl`), `POST /api/rsi/import`
(`mode: merge|replace`, `dryRun`), the rules in `lib/rsi-transfer.ts` and the panel's
`components/RsiTransferSection.tsx`.

Three decisions worth keeping:

1. **A collision renames, it never overwrites.** Same id + same content keeps the higher weight but
   the *local* `stats` — those counters describe what happened on this machine, and letting a remote
   file raise them would fake adoption. Same id + different content gets a new id for the incoming
   row: dropping the local lesson is the one outcome an import must never produce.
2. **A snapshot is not an archive.** `replace` writes `archive/replaced-<stamp>.jsonl` instead of
   appending to `archive/experience.jsonl`, because the observation panel counts that file as
   dead lessons. A whole-store backup and a graveyard are different things and should not share a
   counter.
3. **Both directions redact.** Export and import both run the extractor's `redact()`, so a
   hand-edited file cannot smuggle a token or a home path into the store, and round-tripping an
   already-redacted store is a no-op.

Import also refuses an envelope whose `version` is newer than this build (`415`) rather than
importing half of it, and caps the body at 5 MiB.

The e2e proves the wire rather than the rules: it clicks **Export**, saves the download, checks the
three fixture ids are in it, re-imports it through the **Import** picker and expects
`Would add 0, already present 3` with the merge button disabled, then imports a one-row file and
expects `Imported: 1 added …` plus the row visible in the list and `active: 4` from `/api/rsi`.
Counter-proof: emptying `serializeJsonl` fails it with `actual: []` at `e2e/rsi.mjs:454`, and making
`planMerge` overwrite instead of rename fails two unit tests.

---

## R7 — Event-driven auto-learn rules (P1)

**Why.** The experience loop already runs automatically (`before_agent_start` recalls, `agent_settled`
extracts), and the heavy steps — consolidate / improve / eval-solidify — already run on a **schedule**
via `rsiIntent` (R4) or by hand. What was missing is *event-driven* triggering: "when a task finishes"
or "when the session ends, run the self-improvement". Today that gap forces either a manual click or a
cron guess; the user asked for it directly ("能否让 RSI 在任务完成 / 特定命令后自动触发总结自学习").

**Scope.**

- `lib/rsi-autolearn-presets.ts` — client-safe type + the four preset rules (`extract-on-task`,
  `consolidate-on-task`, `improve-on-session`, `solidify-on-session`); no server imports so the
  settings UI can import it without pulling the RSI server graph into the browser.
- `lib/rsi-autolearn.ts` — `sanitizeAutoLearn`, `shouldRunRule` (cooldown / max-per-day /
  `requireEvals` guardrails), `buildAutoLearnTask`, a per-rule run-state file
  (`auto-learn-state.json`), and `runAutoLearnRule` which maps each rule onto the **existing** code
  paths: extract/consolidate → `runRsiTask`, improve → `runImproveForProject` (honors
  `proposalOnly`), eval-solidify → `solidifySessionIntoEval`. No new model path, no fork of the gated
  pipeline.
- `lib/rsi-extension.ts` — `registerAutoLearn` hooks `agent_settled` (`task_complete`) and
  `session_shutdown` (`session_end`); fire-and-forget, never breaks the session. This is fork glue, so
  the vendored tree (`rsi:sync:check`) stays untouched.
- Config: `autoLearn` block in `rsi-config.json` (added to `lib/rsi-config.ts` +
  `RsiConfigResponse`); `GET/PUT /api/rsi/config` round-trips it.
- `components/RsiAutoLearnSection.tsx` — four toggles + per-rule cooldown / max-per-day, plus
  improve-only `proposalOnly` / `requireEvals` / target-skill, and global default cooldown / max-per-day.
- i18n `rsi.autoLearn*` in en / zh-CN / zh-TW.

**Acceptance criteria.** *(done 2026-10-29 — see the note at the end of this item)*

- [x] A disabled / cooldown-not-elapsed / max-per-day-exceeded / `requireEvals`-without-evals rule does
      not dispatch (`shouldRunRule` unit tests).
- [x] Each action dispatches through the right dependency under a mocked engine: extract/consolidate →
      `runRsiTask` with the matching `rsiIntent`; improve → `runImproveForProject` with `proposalOnly`;
      eval-solidify → `solidifySessionIntoEval` with the session id.
- [x] State is recorded *before* the action, so a slow/failed run still counts against the cooldown
      (no runaway loop).
- [x] `PUT /api/rsi/config` with `autoLearn` persists it and `GET` reports it back (route test).
- [x] i18n parity test stays green; `tsc --noEmit` and `npm run lint` (incl. `rsi:sync:check`) clean.

**Out of scope.** Triggering on a *specific command / tool call* (`tool_call` is available but the
user did not select it); a sync service; promoting to global. The `task_complete` trigger reuses
`agent_settled`, which fires after every settled round, so cooldowns are the practical rate limiter.

**Outcome (2026-10-29).** Four preset rules surfaced as toggles in Settings › RSI; the fork extension
registers `agent_settled` / `session_shutdown` and runs enabled rules through the same gated code the
scheduled tasks use. Guardrails (cooldown, max-per-day, `requireEvals`, and for improve the existing
`decideImprovement` gate) keep unattended self-edits bounded. Verification: 12 engine tests
(`lib/rsi-autolearn.test.mjs`), a `autoLearn` config route round-trip, `tsc` clean, `npm run lint`
green including `pi-rsi copy matches UPSTREAM.md (28 files, 3 patches)`.

---

## R8 — Sealed eval split (P0)

**Why.** Against the RSIHub framework this was the single largest gap. The same `evals/*.jsonl`
pool both feeds proposal feedback (the LLM reads replay scores while iterating the candidate) and
decides promotion — so the loop can overfit the very set it is graded on, with no honest estimate of
generalization. RSIHub's central rule is a **train / gate / sealed** division: `sealed` tasks never
enter the mutation-feedback loop. pi-rsi had no split concept at all (grep for
`sealed|train|gate|split` across `lib/` returned only unrelated hits).

**Scope.**

- `EvalSplit = "train" | "gate" | "sealed"`, `EvalTask.split?`, `ImprovementTaskResult.split?`,
  and `ImprovementReport.sealedSummary? / sealedDetail?` in the vendored `improve/types.ts`.
- `validateTask` (vendored `improve/evalset.ts`) parses and carries `raw.split`, accepting only the
  three legal values (illegal/missing → `undefined`). It **rebuilds** the object from known fields,
  so `split` had to be added explicitly or a solidify→reload round-trip would silently drop it.
- `run.ts`: `feedbackTasks = split !== "sealed"` (train+gate, this is what gates) and
  `sealedTasks = split === "sealed"` (measured, reported, **never** gated); the inline aggregation
  was extracted into a reusable `summarize()` so both sets are aggregated independently;
  `sealedSummary` / `sealedDetail` appear only when sealed tasks exist.
- Fork glue: `GET /api/rsi/evals` returns `split: task.split ?? "train"`, both `POST` modes carry
  `split` through; `solidifySessionIntoEval` defaults new cases to `train`.
- UI: a split badge per eval case and a split select in the solidify form
  (`components/RsiSettingsSection.tsx`); a held-out results block in the improvement report
  (`components/RsiImprovementsSection.tsx`). i18n `rsi.evalSplit*` in all three locales.

**Acceptance criteria.** *(done 2026-10-30)*

- [x] `validateTask` keeps only train/gate/sealed and discards illegal values; a write→read
      round-trip through `loadEvalTasks` preserves the split.
- [x] With sealed tasks present, the gate uses **only** the feedback summary: a sealed set with
      heavy regressions does not flip a promoting gate to reject — asserted in
      `lib/rsi-credible-gain.test.mjs` (`summary.regressions === 0` while
      `sealedSummary.regressions === 2`).
- [x] Sealed tasks are replayed and reported (`sealedSummary`, `sealedDetail`) but never reach
      `decideImprovement`.
- [x] Backward compatible: with no sealed tasks `sealedSummary === undefined` and behavior is
      unchanged from before the split.
- [x] Zero-model end-to-end fixture (`lib/rsi-credible-gain.test.mjs`) drives the whole pipeline
      with a mocked runner/judge.

**Outcome (2026-10-30).** Landed across four vendored files as recorded patches (hashes refreshed,
`rsi:sync:check` → *28 files, 6 patches*) plus fork-glue/UI. Sealed is opt-in by tagging a case —
nothing is held out by default, so an existing eval set keeps its previous meaning.

## R9 — Run provenance / fixed comparison identity (P0)

**Why.** Without provenance you cannot answer "where did this gain come from", nor tell whether two
runs are comparable. RSIHub requires recording the candidate commit, evaluator fingerprint, dataset
hash, runtime/model and an integrity receipt. pi-rsi wrote a `report.json` per run but recorded no
model, eval-set hash, or runtime — so a delta across runs was never trustworthy.

**Scope.**

- `ImprovementIdentity { evalSetHash, gateConfigHash, judgeModel?, runtime, createdAt }` in the
  vendored `improve/types.ts`.
- `computeIdentity()` in `run.ts`: the corpus is each task's `id|prompt|check.type|split` sorted and
  joined, hashed with `hashText`; the gate policy is `JSON.stringify(config.gate)` hashed the same
  way; `runtimeLabel()` derives `"pi-cli"` / `"in-process"` from `PI_RSI_PI_BIN`.
- Computed **early**, so even a proposal-only report (zero model calls) carries provenance.
- `GET /api/rsi/improvements?id=` passes `identity` through; the report renders short hashes,
  runtime, judge model, and an explicit "only runs with the same identity are comparable" hint.

**Acceptance criteria.** *(done 2026-10-30)*

- [x] Every run has an `identity` with a 64-hex `evalSetHash` and `gateConfigHash`.
- [x] Changing a task's split/prompt/check or the gate config changes the corresponding hash —
      the fixed comparison identity.
- [x] A proposal-only run still records identity and spends `actualCalls: 0`.
- [x] The comparability contract is surfaced in the UI (identity block + hint).

**Outcome (2026-10-30).** Identity is advisory, not enforced — the pipeline does not yet refuse to
compare two reports with different hashes; R9 makes the difference *visible* so a human (or a later
R11 genealogy layer) can act on it. It deliberately stops short of immutability certification.

## R10 — Noise baseline / control runs (P0)

**Why.** RSIHub measures 12–18.9% run-to-run inconsistency for an *unmodified* agent. Comparing a
candidate only against zero mistakes variance for real gain. pi-rsi's `PI_RSI_EVAL_RUNS=3` does
several rollouts to estimate the gain, but never measures the unmodified skill's own variance — so
there was no noise floor to clear.

**Scope.**

- `ImprovementControl { runs, mean, stddev }` in the vendored `improve/types.ts`.
- `controlRunsFromEnv()` reads `PI_RSI_EVAL_CONTROL_RUNS`, default **0** (off — no added cost),
  clamped to 0–20. Kept as an env var rather than a new `ImproveConfig` field so only four vendored
  files change instead of five.
- `measureControlRuns()` replays the **unmodified baseline** skill over the feedback set
  `controlRuns` times, collects each round's pass rate, and returns the population mean / stddev.
  It runs only when `controlRuns > 0 && modelAvailable && feedbackTasks.length > 0`, goes through
  the budgeted judge and total deadline, and records (never throws) on failure.
- `gate.ts`: `NOISE_SIGMAS = 2`; a gain below `2σ` of the control is rejected with
  `"gain within noise (… < 2σ of …)"` **before** the absolute-gain check.
- UI renders the control block (runs / mean / stddev / 2σ threshold).

**Acceptance criteria.** *(done 2026-10-30)*

- [x] `decideImprovement` unit tests: a gain inside the noise band is rejected, a gain above 2σ is
      promoted, and with no `control` the decision is unchanged.
- [x] End-to-end: with control enabled the report carries `control.runs / mean / stddev > 0` and a
      within-noise gain is rejected with reason containing `"gain within noise"`.
- [x] With the env var unset, no extra model calls are spent and `report.control === undefined`.
- [x] i18n parity, `tsc --noEmit`, and `npm run lint` (incl. `rsi:sync:check`) all green.

**Outcome (2026-10-30).** The control is off by default: opting in costs `controlRuns × feedbackTasks`
extra baseline evaluations. It closes the loop R8/R9/R10 set out to close — a gain is now measured
on a held-out set, tagged with a comparable identity, and cleared against measured noise.

---

## R13 — Frozen evaluator (P1)

**Why.** R8 carved out a `sealed` set that is measured but never gated — an honest held-out
generalization estimate. But nothing stopped a later `improve`, a stray `solidify`, or a `DELETE` from
*mutating* that very set, which would silently poison the one number that is supposed to be trustworthy.
The held-out set must be read-only once it is curated.

**Scope.**

- `lib/rsi-sealed-lock.ts` — a lock file (`sealed-lock.json`) holding a content checksum over all sealed
  tasks, a `frozen` flag, and per-entry hashes; `writeSealedLock` / `readSealedIntegrity` /
  `freezeSealed` / `recordSealedAppend`.
- `lib/rsi-eval-ingest.ts` is the *only* write path to `evals/`; it intercepts `appendEvalTask`,
  `deleteEvalTask`, and `solidifySessionIntoEval` to refuse any rewrite/delete of a **frozen** sealed
  task and to extend the checksum when a new sealed case is appended (so an append is allowed, an edit
  is not).
- `GET /api/rsi/evals` returns the sealed integrity (frozen / count / checksum / violations); conflicting
  writes return **403**; a new "freeze sealed set" curation entry; `DELETE` of a frozen sealed task is
  refused.
- `lib/rsi-improve-service.ts` runs a defense-in-depth integrity check *before* the improve loop: if the
  sealed set is tampered with, missing locked cases, or has unfrozen additions, improve refuses rather
  than promote against a bad held-out set.

**Acceptance criteria.** *(done 2026-10-30)*

- [x] Writing or deleting a frozen sealed task is rejected (403 / error); appending a new sealed case
      updates the checksum and stays allowed.
- [x] `readSealedIntegrity` detects any checksum mismatch or unfrozen addition and reports violations.
- [x] `improve` aborts with a clear message when the sealed set integrity check fails.
- [x] Zero vendored-tree changes: `rsi:sync:check` stays *28 files, 6 patches*; `npx tsc --noEmit`,
      `npm run lint`, and `lib/rsi-sealed-lock.test.mjs` (+20 tests) all green.

**Outcome (2026-10-30).** The sealed set is now a real read-only contract: curate it, freeze it, and the
improvement loop can no longer edit its way to a better held-out number. Fork-only code, so no patch
churn.

## R12 — Declared mutation surface + guardrails (P1)

**Why.** Even with R13 freezing the eval set, the *candidate skill* itself can still drift outside the
block RSI is allowed to edit. RSIHub's Mutate stage is bounded by a declared surface and a novelty /
validate guardrail; pi-rsi had neither, so a candidate could rewrite the whole `SKILL.md` (or produce a
near-duplicate of a past attempt) undetected.

**Scope.**

- `lib/rsi-guardrail.ts` — `resolveGuardrailConfig` (from RSI config), `createGuardrail`, `checkSurface`
  (baseline→candidate diff confined to the declared surface; default surface is the managed block
  `<!--rsi:begin-->` … `<!--rsi:end-->`), and `Novelty` (skip a near-duplicate candidate against recent
  `candidate.md`s within a similarity window).
- Vendored hook: `ImproveGateOptions.guardrail?` on `decideImprovement` (`lib/pi-rsi/improve/gate.ts`);
  a failed guardrail returns `promote: false` **before** `force` can override it — the guardrail sits
  ahead of the force switch so it can never be bypassed.
- Config + UI: `RsiFileConfig.guardrail?` in `lib/rsi-config.ts`, exposed via
  `app/api/rsi/config/route.ts`; `components/RsiSettingsSection.tsx` draft/save/UI; the report shows a
  guardrail badge (`components/RsiImprovementsSection.tsx`). i18n `rsi.guardrail*` in all three locales.

**Acceptance criteria.** *(done 2026-10-30)*

- [x] A candidate with changes outside the declared surface is blocked and reported.
- [x] A near-duplicate candidate is skipped by Novelty with the similar id surfaced.
- [x] The guardrail beats `force`: `force: true` does not promote a guardrail-failed candidate.
- [x] Disabled config leaves `guardrail` absent, so the engine behaves exactly as before.
- [x] `npx tsc --noEmit`, `npm run lint`, `writePatches`/`sync:check` replay the gate patch, and
      `lib/rsi-guardrail.test.mjs` (+16 tests) green.

**Outcome (2026-10-30).** The mutate step is now bounded by a declared surface and a novelty check, and
the guardrail is placed *before* `force` so it cannot be turned off by the override switch. Landed as a
vendored `gate.ts` patch plus fork-glue `lib/rsi-guardrail.ts`.

## R11 — Candidate genealogy + versioned parent selection (P1)

**Why.** R8/R9/R10 make a single run trustworthy, but the engine still keeps no lineage: every
`improve` overwrites the skill with no record of *which* run produced it or what came before, so you
cannot "continue from the champion" or branch from an older version. RSIHub tracks Select lineage;
pi-rsi had nothing.

**Scope.**

- `lib/rsi-genealogy.ts` — `<rsiDir>/lineage.json` of nodes (`id`, `parentId?`, `version?` assigned to
  applied runs, `createdAt`, `status`, `gatePromote`, `candidateHash?`); `recordLineage` (idempotent,
  assigns the next skill version to applied runs exactly once), `lineageTree` (forest from parent links,
  cycle-safe), `listLineage` (nodes + tree + champion derived from `findLastApplied` + current version),
  and `readParentBaseline` (reads a parent improvement's `candidate.md`).
- `lib/rsi-improve-service.ts` — records lineage after every run, and when a parent is selected reads its
  baseline and passes it as the candidate's starting skeleton (so improve branches from the chosen
  version, not the live skill).
- API: `parentImprovementId` passthrough in `app/api/rsi/route.ts`; new `app/api/rsi/lineage/route.ts`
  returning the full view.
- UI: `components/RsiImprovementsSection.tsx` renders the evolution tree (version, champion tag, status
  badge, jump-to-report) and a per-report parent block; `components/RsiSettingsSection.tsx` adds a parent
  `<select>` to the improve form (default = current skill / champion). i18n `rsi.lineage*` /
  `rsi.impParentId` / `rsi.impBaselineHash` in all three locales.

**Acceptance criteria.** *(done 2026-10-30)*

- [x] Every run is recorded; applied runs get an incrementing skill version; rollback moves the champion
      back and the tree reflects it.
- [x] Selecting a parent feeds that parent's `candidate.md` into the next improvement as its baseline.
- [x] The evolution tree renders roots/children/depth/champion correctly, including a no-crash cycle.
- [x] `npx tsc --noEmit`, `npm run lint`, and `lib/rsi-genealogy.test.mjs` (+9 tests) green; the
      `e2e/rsi.mjs` flywheel still passes.

**Outcome (2026-10-30).** Improvement runs are now a lineage, not a single overwrite: each applied run
is a version, the champion is derivable, and a new improvement can branch from any past version. Fork-only
code plus the `run.ts` parent-baseline hook and the `gate.ts` guardrail hook already landed in R12.

---

## Deliberately not planned

- **R14 — swappable per-stage operators (a "recipe" abstraction)** — RSIHub models Select / Mutate /
  Gate as replaceable operators. pi-rsi is a local desktop tool with one fixed, gated pipeline, not a
  multi-method research harness; turning it into an operator registry is the single biggest
  architectural lift and there is no concrete ask for it. Do not build it "because the framework
  has it". The robustness wave (R13 → R12 → R11) is deliberately ahead of it.
- **Cross-machine sync service / shared team store** — R6 exports a file; anything more needs a
  backend and a threat model for prompt-injection via imported experiences.
- **Auto-tuning the gate thresholds** (`minAbsoluteGain`, `minWinFraction`) — tempting, but the
  gate is the only thing keeping a bad self-modification out; tune it by hand with data from R2.
  R10 adds a *measured* noise floor to that decision, not a self-adjusting threshold.
- **Per-project experience stores** — one global store is a deliberate choice (cross-project recall);
  splitting it would need a scoping design first. The 2026-11-30 wave built the *scoping* half
  (`scope.jsonl`: a lesson becomes global after two independent `necessary` flips, and is hidden in
  one project after two failing sessions) while keeping a single `experience.jsonl`. Separate stores
  per project are still not planned.
- **Reformatting `lib/pi-rsi/`** — would invalidate `patches/` on every sync.

The **robustness wave is closed and ordered R13 → R12 → R11**: the sealed evaluator is frozen first
(R13, so R8's holdout cannot be mutated by any improve/solidify path), then the declared mutation
surface + CheckSurface + Novelty/Validate guardrails were formalized (R12), then candidate genealogy and
versioned parent selection with an evolution-tree viewer landed (R11). All three are now Closed with
their own Scope / acceptance write-ups above.

## Keeping this honest

An item moves to "Closed" only when its acceptance boxes are ticked, `docs/agents/rsi.md` describes
the as-built behavior, and the work is recorded in `.workbuddy/memory/<date>.md`. If an item is
dropped, delete it here and say why in the same commit — a roadmap with stale rows is worse than
no roadmap.

## Change log

- 2026-12-15 — **third-opinion audit, all severities fixed** (user-directed "按严重→高危→中危→低危
  全部修复", same no-regression constraint). Three high, three medium and five low defects, all on
  the default harness path or the store write paths:
  (high 1) `GET /api/rsi/improvements` called the vendored `readApplied` on every `applied.json`,
  whose parse error on the harness shape `{ at, components }` turned both the list and the detail
  into **500** after any harness promotion — harness ids now read through `readHarnessApplied`.
  (high 2) a harness round could not be rolled back through `POST /api/rsi { rollback }`: explicit
  `harness-*` ids were rejected by `validateImprovementId`, and `appliedRecordsFor` required every
  component path inside `cwd`, excluding the shared `recall-prompt.md`/`tool-policy.json` (RSI data
  dir) and global-scope skills — records now scope by recorded `cwd` (path fallback for old
  records), explicit ids accept `harness-*`, and ownership accepts project, skills root and shared
  RSI files. (high 3) retry replay built `RuleContext` without `skillCwd`/`skillsRoot`, so
  `generate_skill`/`improve` replays wrote to the wrong directory — both are derived from
  `rsi-config.json` exactly like the original round. (medium 1) import planned outside the store
  lock and overwrote concurrent experience writes — plan + snapshot + rewrite now share one lock
  (dry-run stays read-only). (medium 2) backfill held the eval store lock (30s stale / 10s wait)
  while copying fixture files — copies now happen outside the lock; the lock covers a fresh read
  and rewrite of only the exact planned line. (medium 3) lineage champion came from vendored
  `findLastApplied`, which only knows `imp_*`, so harness rounds never became champion —
  `findLastAppliedRecord` reads both shapes and skips rolled-back records. Low: dry/proposal-only
  rounds no longer write (`ensureProjectSkill`, `ensureSeedSkill`, `ensureTraceEvals`);
  `writeSealedLock` is atomic via `replaceFileAtomicSync` and `PUT /api/rsi/evals { freeze }` runs
  under `withEvalStoreLock`; a budget-truncated noise control loop is reported (`noiseControlNote`)
  instead of silently reporting σ=0; `settleFeedback` plans/applies/append under `withStoreLock`;
  `rotateIfLarge` overwrites a stale `.rotating` file. New regression tests across the route,
  genealogy, feedback, sealed-lock, autolearn-retry, autolearn-events, harness and improvements
  route suites; `lib/rsi-*.test.mjs` + `app/api/rsi/**` **653/653**, `scripts/rsi-*.test.mjs` 9/9,
  `npx tsc --noEmit` clean, `npm run lint` exit 0, `rsi:sync:check` still *28 files, 9 patches*
  (zero vendored changes).
- 2026-12-14 — **second-opinion audit, all severities fixed** (user-directed "按严重/高危/中危/低危
  全部修复", with the hard constraint that no existing behavior may regress). Six real defects, none
  of them new features — every one is a case where the loop could *look* like it worked:
  (1, severe) `backfillEvalFixtures` rewrote **every** file-shaped eval line, including `sealed` ones,
  so a curation pass moved frozen cases to a snapshot `cwd` and — because `sealedTaskHash` folds `cwd`
  into the content hash — invalidated the whole sealed lock; it now skips sealed lines (`report.frozen`)
  and additionally `repairSealedCwdDrift()` reverts such drift *only* when the `.bak-*` `cwd` re-hashes
  to the locked value (all-or-nothing, never a re-freeze). (2, medium) both store writers bypassed the
  cross-process lock: backfill ran outside `withEvalStoreLock` and wrote with a bare `writeFile`, so a
  concurrent append could be lost — `withEvalStoreLock` is now exported and every read-modify-replace
  path (backfill / split / append) goes through it with `replaceFileAtomicSync`.
  (3, medium) the retry queue was keyed by bare rule id, i.e. one global slot per rule: project B's
  success cleared project A's backlog and B's failure overwrote A's attempt count. Key is now
  `retryKeyFor(ruleId, cwd)` = `rule@sha1(projectKey)[0:12]`, old queues migrate in
  `sanitizeRetryQueue`, `deadRuleIds` feeds the rule-level status, and auto-learn state is dual-written
  under the scoped key. (4, high) a replay that never ran was read as a −100pp regression: cases whose
  either arm did not reach `runs` are now `unmeasured` and dropped from both sides (they no longer
  reach `summarize`, control runs, `recordMeasuredFailures`, settlement, or the gate denominator), a
  truncated sealed arm now yields no `sealedScore` plus a `sealedNote` instead of a fake floor, and a
  zero-measurement round refuses to gate. (5, high) harness rollback had no continuity anchor — it
  restored a snapshot over a file edited since apply; `applied.json` now records per-component
  `hash` and the rollback refuses with the drifted paths named (this is the harness counterpart of the
  vendored `skill changed since apply`). (6, high) the 409 "newer promotion in effect" check compared
  ids, so a run touching **disjoint** files was blocked; it is now a path-overlap test
  (`sharesPath`, unknown paths conservatively conflict), which also un-breaks rolling back an older
  record. Low: claim TTL / disk-lock stale raised to the call's real worst case
  (`IMPROVEMENT_WORST_CASE_MS = 5 × 2h`); operator `key` truncation 64 → 96 in both the route and the
  agent tool (a scoped key was silently unmatchable, so "clear" did nothing); `rollbackHarnessRun`
  uses the normalised `cwd`. Six new/updated test files, `lib/rsi-*.test.mjs` + `app/api/rsi/**`
  **644/644**, `scripts/rsi-*.test.mjs` 9/9, `npx tsc --noEmit` clean, `npm run lint` exit 0,
  `rsi:sync:check` still *28 files, 9 patches* (zero vendored changes).
- 2026-11-30 — **loop diagnosis + telemetry backfill** (user-directed fixes 1→3, re-measured).
  Re-checking the three "stuck" observations against the live store found one real gap, one
  self-healed environment fault, and one non-defect: (1) `recall.jsonl`/adoption had no writer until
  the loop-closure wave, so 105 historical `rsi-usage` entries (427 injected ids) left `adopted`
  at 0/418 — added `lib/rsi-telemetry-backfill.ts` + `npm run rsi:backfill` (dry-run by default,
  entry-id keyed, idempotent, no `reuse.jsonl` fabrication); on the real store, 105 recall rows and
  57 credited adoptions, second pass adds 0. (2) `improve-on-session`'s 11-29 `ENOTFOUND
  apihub.agnes-ai.com` was a transient DNS fault — the configured Agnes endpoint now answers
  HTTP 200 on a real model call, no config change made. (3) lesson freshness stopping at 11-25 is
  an input problem, not a code bug: the recent sessions are WorkBuddy subagent sessions, not V6
  runtime turns; `auto-learn` cross-day reset, `before_agent_start`/`agent_settled` pairing and
  `pickContextModel` were all verified correct. Added `npm run rsi:doctor` for a repeatable,
  evidence-based check of all four. `lib/rsi-*.test.mjs` 469/469; 3 new backfill tests.
- 2026-11-30 — **measured-surface pass** (user-directed fixes 1→4). The loop existed but every
  gate case was demoted and both replay arms were identical by construction: (1) `ensureTraceEvals`
  now repairs `trace-policy` provenance on an existing probe file instead of skipping forever, and
  `recordContractProvenance` no longer reaps `trace-policy` records — a real-store copy went from
  2/6 to 6/6 admitted gate cases; (2) `encodeHarnessBundle` emits pi-compatible frontmatter so the
  replay skill is actually loaded (a bare `baseline.md` was dropped silently, so 49 rounds measured
  nothing), asserted against pi's own `loadSkills`; (3) skill generation now admits only lessons with
  `succeeded`, `adopted`, or `injected ≥ 2` and at most half blamed — weight cannot gate because
  416/418 records sit at the ceiling — so an unearned digest refuses to generate instead of calling
  itself "validated"; (4) recall now tries a *relevant* cross-project match before prompt-blind
  rotation (`CROSS_PROJECT_MIN_SCORE`, floor raised so a lone bigram cannot inject), verified by
  `scripts/rsi-recall-report.mjs`: 0/12 → 6/12 real prompts recall the matching lesson. Fork glue +
  one rebuilt `score.ts` patch (still *28 files, 8 patches*); `lib/rsi-*.test.mjs` 466/466.
- 2026-11-30 — **conduction pass** (after the loop-closure wave): the seven hops existed but only
  15% of the store was reachable and no turn ever recorded a success. Four fixes, measured against a
  real store (418 lessons, 49 rounds, all rejected): CJK bigrams + a `MIN_SCORE` floor + an opt-in
  rotation fallback that prefers the project and spills over to fill (two new vendored patches,
  `score.ts` and `types.ts` — `rsi:sync:check` is now *28 files, 8 patches*); automatic credit on a
  settled turn that contains a successful `toolResult`; two-anchor `assert` plus "a `model_rubric`
  case may be measured but never decides"; and the independent refuter moved onto the unattended
  path (daily, epoch-throttled, veto-only, skipped for proposal/dry rounds).
- 2026-11-30 — loop-closure wave closed (no R ids; table above the R sections). Ten hops gained a
  writer and a file: recall attribution (`recall.jsonl`), the `rsi_remember` experience↔session key
  + derived `train` cases, earned provenance with majority `necessary` and sticky retraction, a
  held-out floor of 8, digest/measured region split, graduation (`graduation.jsonl`), regression
  auto-rollback with a 7-day re-promotion cooldown (`reverts.jsonl`), cross-project scope
  (`scope.jsonl`), per-component routing frames, and a seven-hop funnel + `stalled` signal in
  `rsi_evidence_status`. Fork glue only — `rsi:sync:check` stays *28 files, 6 patches*; `lib/rsi-*.test.mjs`
  442/442.
- 2026-10-30 — R11 / R12 / R13 closed as the "robustness wave", done in that order at the user's
  direction: R13 froze the sealed evaluator (read-only + checksum, write choke-point at `rsi-eval-ingest`,
  defense-in-depth before improve), R12 added the declared mutation surface + `checkSurface` + Novelty
  guardrails gating before `force` (vendored `gate.ts` patch), and R11 added candidate genealogy
  (`lineage.json`, version numbers, champion, evolution tree, parent-baseline branching, parent selector
  in the improve form). R12/R11 reused the R8 `gate.ts`/`run.ts`/`types.ts` patches (now full
  R8+R12/R11 deltas, replay byte-exact, `rsi:sync:check` → *28 files, 6 patches*); R13 added zero
  vendored changes. New `lib/rsi-genealogy.ts` / `lib/rsi-guardrail.ts` / `lib/rsi-sealed-lock.ts` fork
  glue and three test files (+45 tests). R14 (swappable operators) remains deliberately not planned.
- 2026-10-30 — R8 / R9 / R10 closed as the "trustworthy-gain minimum closed loop", done first at the
  user's direction: sealed eval split (held-out generalization), run provenance / fixed comparison
  identity (eval-set + gate + judge + runtime hashes), and a noise baseline / control runs that
  rejects a gain inside 2σ of unmodified-skill variance. Landed in the vendored engine as four more
  recorded patches (`rsi:sync:check` → *28 files, 6 patches*), fork-glue API + Settings/history UI,
  three locales, and `lib/rsi-credible-gain.test.mjs` (6 zero-model tests). The second (robustness)
  wave R13 → R12 → R11 is now the open work; R14 (swappable operators) is deliberately not planned.
- 2026-10-29 — R7 closed. Event-driven auto-learn: four preset rules (extract / consolidate after a task
  completes, improve / solidify after a session ends) fire from `agent_settled` / `session_shutdown`
  through the existing gated paths; cooldown / max-per-day / `requireEvals` keep them bounded. The
  roadmap now has no open rows.
- 2026-10-29 — R6 closed; the roadmap has no open rows. Export/import is a file you carry, not a
  sync service: `mode: replace`, redaction on both sides, and a rename (never an overwrite) when an
  id arrives with different content.
- 2026-10-28 — R3, R4 and R5 closed. Only R6 (experience import/export) is left, and it waits for a
  concrete ask. The three R-item sections keep their original Scope text as history and end with an
  Outcome paragraph instead of being rewritten.
- 2026-10-28 — created; A1/A2/A3 and the scheduled-task integration recorded as closed. Note: the
  `replay.ts` patch debt previously listed in `rsi.md` was already paid (`patches/improve/`), and
  the *actual* debt is the eval-ingest/evalset drift in R1.
