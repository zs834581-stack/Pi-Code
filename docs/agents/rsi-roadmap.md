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

## Status at a glance (2026-10-28)

| ID | Item | Pri | Status | Depends on |
|----|------|-----|--------|------------|
| R1 | Vendored-tree integrity: `rsi:sync:check` is red | P0 | **Closed 2026-10-28** | — |
| R2 | Experience observation panel (conversion / decay / zombie) | P0 | **Closed 2026-10-28** | — |
| R3 | RSI end-to-end test (`e2e/rsi.mjs`) | P0 | **Closed 2026-10-28** | R1 (stable sync check), R2 (numbers to assert) |
| R4 | Scheduled-task one-click RSI presets + maintenance window | P1 | **Closed 2026-10-28** | — |
| R5 | Static check for `lib/pi-rsi/` (Biome) | P1 | **Closed 2026-10-28** | R1 |
| R6 | Experience import / export / share | P2 | **Closed 2026-10-29** | R2 |
| R7 | Event-driven auto-learn rules (task end / session end → consolidate / improve / solidify) | P1 | **Closed 2026-10-29** | R4 (scheduled path), R6 |

**Nothing is open.** R1–R5 closed on 2026-10-28, R6 and R7 on 2026-10-29; see the table above and
the sections below for the evidence behind each. What is deliberately *not* built is listed under
"Deliberately not planned" — a roadmap with no open rows is only trustworthy if it says so.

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

## Deliberately not planned

- **Cross-machine sync service / shared team store** — R6 exports a file; anything more needs a
  backend and a threat model for prompt-injection via imported experiences.
- **Auto-tuning the gate thresholds** (`minAbsoluteGain`, `minWinFraction`) — tempting, but the
  gate is the only thing keeping a bad self-modification out; tune it by hand with data from R2.
- **Per-project experience stores** — one global store is a deliberate choice (cross-project recall);
  splitting it would need a scoping design first.
- **Reformatting `lib/pi-rsi/`** — would invalidate `patches/` on every sync.

## Keeping this honest

An item moves to "Closed" only when its acceptance boxes are ticked, `docs/agents/rsi.md` describes
the as-built behavior, and the work is recorded in `.workbuddy/memory/<date>.md`. If an item is
dropped, delete it here and say why in the same commit — a roadmap with stale rows is worse than
no roadmap.

## Change log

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
