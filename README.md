# Pi Agent (RSI Edition)

**English** | [简体中文](./README.zh-CN.md)

A local AI agent desktop app for macOS and Windows — with **recursive self-improvement (RSI/RRSI)** built in. It packages [pi](https://github.com/earendil-works/pi) into an installable application and adds a fork-layer subsystem that lets the agent **learn from its own sessions and improve its own skills**, with a gated, auditable, rollback-able evidence regime.

> This is the RSI fork: the agent does not just run tasks — it accumulates experience, distills it into skills, and proposes self-modifications that are replayed against eval tasks and promoted only when the gain is provable.

## Why this fork: RSI / RRSI

Two independent, closed-loop mechanisms run on top of the stock agent:

1. **Experience loop (always on)** — extract lessons from finished sessions → credit and score them → store them in `experience.jsonl` → inject the most relevant ones into future sessions' system prompts. No extra model round-trips per turn.
2. **Improvement pipeline (`/rsi-improve`, on demand)** — propose a self-modification to a skill, replay it against eval tasks, gate it on *provable* gain, then promote it. Every run produces a full report, a baseline↔candidate diff, and a one-command rollback.

The improvement pipeline is itself recursively improved: the engine is fed back its own behavioral contrast and confirmed directions, uses two-lens (invariant + domain) proposal scoping, and can chain multiple gated rounds — a recursive self-improvement (RRSI) loop layered on the evidence regime.

### The experience lifecycle

```text
extract → recall → credit → score → consolidate → merge → store
```

- `before_agent_start` recalls up to `PI_RSI_IMPROVE_MAX_EXPERIENCES` (default ≤5) relevant lessons and injects them into the system prompt — **zero extra LLM calls**.
- `agent_settled` extracts new lessons in a background, fire-and-forget call (≤1 per round, only when a signal is present); it never blocks the next message. Failed extractions queue in `pending/` for retry.
- `reliability = (succeeded+1)/(total+2)`; combined score uses `weight` + `reliability`. Duplicates merge above `PI_RSI_MERGE_THRESHOLD`.
- Secrets (API keys, JWTs, bearer tokens, emails, local paths) are redacted before a lesson is written or exported.

### The gated improvement pipeline

```text
propose → replay → gate → promote   (with rollback at every step)
```

- **Eval cases** (`~/.pi/agent/rsi/evals/*.jsonl`): author them by hand or solidify any completed session into a regression case from the session right-click menu (`autoRubric` drafts a `model_rubric`). Each case carries a `split` of `train | gate | sealed`.
- **Replay**: run the candidate against the eval set with `PI_RSI_EVAL_RUNS` rollouts (default 3), bounded by call/timeout limits; a configurable `pi` CLI or the bundled CLI is preferred, otherwise replay runs in-process through the pi SDK.
- **Gate** (`decideImprovement`): enforces `minCases`, `minRuns`, measurable gain, win fraction, and a regression cap. With `tasks === 0` it refuses to promote — no eval cases, no self-edit.
- **Promote**: writes `improvements/<id>/` with `report.json`, `baseline.*`, `candidate.*`, `applied.json`. The Settings panel renders the diff, the gate reason, and a per-run rollback button.

Only the text between `<!-- rsi:begin -->` and `<!-- rsi:end -->` in a project skill (`<cwd>/.pi/skills/<name>/SKILL.md`) may be rewritten; everything a human wrote outside the block is preserved byte-for-byte.

### Trustworthy gain — credibility safeguards (R8/R9/R10)

A single run is only meaningful if the gain is real. Three derived-from-RSIHub safeguards make promotion credible:

- **R8 — sealed eval split.** `sealed` cases are replayed and reported (`sealedSummary`) but never feed the gate, so a held-out regression cannot be hidden and a feedback-only gain cannot masquerade as generalization.
- **R9 — run provenance.** Every report carries an `identity` (eval-set / gate hashes, judge model, runtime). Reports with different identities are flagged as not comparable.
- **R10 — noise baseline.** `PI_RSI_EVAL_CONTROL_RUNS` replays the *unmodified* skill to measure run-to-run variance; a gain below `2σ` is rejected as noise (unchanged agents typically swing 12–18.9%).

### Robustness — frozen evaluator, declared surface, genealogy (R11–R13)

- **R13 — frozen evaluator.** Once a case is `sealed`, its text, rubric and split are read-only (content checksum + lock, single write choke point). Conflicting writes get **403**, and improve aborts if the sealed set is tampered with — a gain can no longer be manufactured by quietly relaxing the gate's inputs.
- **R12 — declared surface + guardrails.** The candidate is confined to a declared mutation surface, and near-duplicate candidates are skipped. The guardrail is checked **before** `force`, so it cannot be bypassed by the override.
- **R11 — candidate genealogy.** `lineage.json` records every run as a node (parent id, version, candidate hash, gate outcome), derives the champion, and builds a cycle-safe evolution tree. A new run can branch from a chosen parent's candidate.

### Feedback & recursive scaling (Harness2 borrowings)

Influenced by the *Harness2: Recursive Agent Harnessing* paper, five opt-in mechanisms sharpen the improver without weakening the evidence regime:

- **Two-lens scoping** — the proposer considers cross-domain (invariant) defects and task-specific (domain) defects separately.
- **Behavioral contrast** — task-free before/after outcome signals are fed back as positive evidence for the next round.
- **Recursive rounds** — `recursionDepth` (1–5) chains fully-gated improvement steps; stop on the first rejection.
- **Anonymous selection** — the best round is chosen by score alone, without source identifiers.
- **Adoption ≠ optimality** — reports mark a promoted change as *selected by the gate, not proven optimal*.

These live entirely in `lib/rsi-recursion.ts` (fork glue); the default single-round pipeline is unchanged.

### Observation, auto-learning & scheduling

- **Experience health (R2)** — adoption/success rates, freshness buckets, "zombie" lessons (recalled but never used, with one-click archive), and best/worst converters in Settings › RSI.
- **Event-driven auto-learn (R7)** — consolidate / improve / eval-solidify triggered by `agent_settled` or `session_shutdown`, bounded by cooldown / daily cap / `requireEvals`.
- **Scheduled RSI tasks** — a task can run consolidate / extract / improve headlessly (`rsiIntent`), with no chat session and no tokens spent on a prompt.
- **Skill skeletons (A3)** — distill proven experiences into a project `SKILL.md` (preview before writing; regeneration touches only the managed block).
- **Portable store (R6)** — export/import the whole experience store as JSON/JSONL (merge or replace, with `dryRun` preview).

### Where RSI data lives

Everything is under `PI_RSI_DIR` (default `~/.pi/agent/rsi`): `experience.jsonl`, `archive/`, `evals/`, `improvements/<id>/`, `pending/`, `lineage.json`, plus settings in `rsi-config.json` (file values override env vars). Manage it all in **Settings › RSI**.

**Commands**: `/rsi-status`, `/rsi-remember`, `/rsi-credit`, `/rsi-extract`, `/rsi-consolidate`, `/rsi-improve`.
**Tools**: `rsi_remember` (store) and `rsi_recall` (search across all projects).
**Developer checks**: `npm run rsi:smoke` (proposal-only, no model/CLI), `npm run test:e2e:rsi` (full closed-loop E2E), `npm run rsi:sync:check` (vendored engine integrity), `npm run lint:rsi`.

`lib/pi-rsi/` is a vendored upstream copy managed through `rsi:sync` + recorded patches (`UPSTREAM.md`); all fork-only behavior lives in `lib/rsi-*.ts`. Do not install a second copy of pi-rsi in the same project — duplicate command registration is unsupported.

The complete design record is in [`docs/agents/rsi.md`](./docs/agents/rsi.md) and [`rsi-roadmap.md`](./docs/agents/rsi-roadmap.md) (R1–R13 closed).

## Built-in packages

Bundled at first run into the Pi data directory: `superpowers` (workflow skills), `pi-provider-all` (five-in-one provider extension for Kimi, Doubao, Qwen, DeepSeek and WorkBuddy, with in-app login), and `pi-web-access` (web-access skill + extension).

## Base app capabilities (from Pi / pi-web)

The RSI layer runs on a full-featured Pi desktop:

- Browse and resume past Pi sessions by project, without digging through terminal history or `.jsonl` files.
- Talk to the agent in real time in a desktop window — thinking, tool calls, context usage, cost and compaction all visible; branch from any message or fork into a new session.
- Manage models, OAuth/API keys, custom models, skills and plugins.
- Switch Git worktrees from the sidebar; preview source, diffs, Markdown, images, audio, PDF and DOCX.
- Preview inline HTML/SVG/React artifacts with a sandboxed runtime.
- Scheduled tasks on a schedule (hourly, daily, weekly, cron or once), running while the app is open.
- Dark mode, automatic session naming, completion sound, restored run state, and in-app signed upgrades.

![Pi Agent light mode](./docs/screenshots/pi-agent-light.webp)

![Pi Agent dark mode](./docs/screenshots/pi-agent-dark.webp)

**[⬇️ Download Pi Agent (macOS / Windows)](https://github.com/abcwyc/pi-agent-desktop/releases)**

Repository: [abcwyc/pi-agent-desktop](https://github.com/abcwyc/pi-agent-desktop)

## Installation And Usage

### Install The Desktop App

Builds are available from [GitHub Releases](https://github.com/abcwyc/pi-agent-desktop/releases):

- Mac: `aarch64.dmg` on Apple Silicon or `x64.dmg` on Intel; open it and drag the app into `Applications`. Intel builds start at 0.8.5.
- Mac with [Homebrew](https://brew.sh) (once to add the tap):

  ```bash
  brew tap abcwyc/pi-agent-desktop https://github.com/abcwyc/pi-agent-desktop
  brew install --cask pi-agent
  ```

  The app upgrades itself from Settings, so `brew upgrade` leaves it alone unless `--greedy`. `brew uninstall --cask --zap pi-agent` keeps `~/.pi`.
- Linux x64: install the `.deb` with your package manager; a community Flatpak exists at [flatpark.org](https://flatpark.org/apps/io.github.abcwyc.pi-agent-desktop/).
- Windows x64: run the `x64-setup.exe` installer (it installs WebView2 if missing).

Official releases support macOS 11+ (Apple Silicon / Intel), Windows 10/11 x64, and Linux x64 with WebKitGTK 4.1 + GTK 3. The package bundles the Next.js server, Node.js runtime and Pi SDK, so no separate terminal or Node.js install is needed.

> Installing Pi Agent gives you the agent inside the app but does not install a global `pi` command; see the [pi project](https://github.com/earendil-works/pi) to install the CLI separately.

> **macOS blocks the first launch** (unsigned/unnotarized): click "Open Anyway" in System Settings › Privacy & Security, or run `xattr -dr com.apple.quarantine "/Applications/Pi Agent.app"`.

### Use Existing Pi Data

Pi Agent reads Pi's local data directory `~/.pi/agent/`; sessions live under `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`. Existing sessions, models and authentication are picked up automatically. Set `PI_CODING_AGENT_DIR` to use another directory. Keys and session data stay on your machine; the file-browsing API is restricted to the current session, selected project and explicitly authorized directories.

## Configuration (`PI_RSI_*` highlights)

- Data/model: `PI_RSI_DIR`, `PI_RSI_MODEL`, `PI_RSI_SKILL`, `PI_RSI_PI_BIN`.
- Experience loop: `PI_RSI_AUTO_EXTRACT` (`off|signal|always`, default `signal`), `PI_RSI_MAX_ACTIVE`, `PI_RSI_MERGE_THRESHOLD`, `maintenance.autoRetryPending`.
- Eval/improve: `PI_RSI_EVAL_RUNS`, `PI_RSI_EVAL_MAX_CALLS`, `PI_RSI_IMPROVE_MAX_EXPERIENCES`.
- Credibility: `PI_RSI_EVAL_CONTROL_RUNS` (noise baseline, default `0`).
- Gate: `PI_RSI_GATE_MIN_CASES`, `PI_RSI_GATE_MIN_GAIN`, `PI_RSI_GATE_MIN_WIN_FRACTION`, `PI_RSI_GATE_MAX_REGRESSIONS`.

All settings are editable in **Settings › RSI** (file values in `rsi-config.json` override env vars).

## HTTP Proxy

Enable **Settings › General › Network proxy** and enter e.g. `http://127.0.0.1:7890` to route this app's outbound requests through an HTTP(S) proxy; other apps keep their direct connection. `localhost`/`127.0.0.1` always bypass it, and **Test connection** verifies it. Stored in `~/.pi/agent/pi-web/settings.json` (`networkProxy`). When off, the standard `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` variables and pi's `httpProxy` still apply.

## Local Development

Requirements: macOS 11+, Windows 10/11 x64, or Linux x64 (WebKitGTK 4.1 + GTK 3); Node.js 22; npm; Rust 1.85+ (plus the platform's native build tools).

```bash
npm install && npm run dev          # dev server at http://localhost:30141
npm run desktop:dev                 # open in a native Tauri window
npm test && npm run lint            # tests (incl. RSI + components) and lint (incl. rsi:sync:check, lint:rsi)
```

`npm run dev` / `npm start` bind to `127.0.0.1` only. LAN modes (`dev:lan`, `start:lan`) listen on all interfaces — **set `PI_WEB_PASSWORD` first**, as anyone who can reach the port gets your shell/file access. See [Web profile](./docs/web-profile.md).

```bash
npm run desktop:build               # .app/.dmg, NSIS -setup.exe, or .deb
```

Local builds do not register the production updater. Official releases inject the updater key through GitHub Actions and sign the build.

## Update Checks And Upgrades

The app checks the latest stable `pi-agent-desktop` release at most once every seven days; the upgrade button enables only when the installed version is older. Upgrades download one complete signed build (not individual JS packages) and restart, keeping `pi → pi-web → pi-agent-desktop` consistent. Details: [Desktop updates and releases](./docs/desktop-updates.md).

## Upstream Sync And Releases

Automation in `.github/workflows/`:

- `component-updates.yml` — daily checks of `pi` and `pi-web`; intersects incoming changes with fork-owned files (`scripts/fork-ownership.json`) before merging and running the full gate. High-risk overlap opens a PR instead of auto-releasing.
- `release.yml` — serial signed builds for Apple Silicon, Intel Mac, Linux x64 and Windows x64; the release stays a draft until signatures, `latest.json` and the component manifest are uploaded.

An official release also needs a Tauri updater key pair, Apple Developer ID signing/notarization, and (recommended) Windows Authenticode signing. See [Ownership boundaries](./docs/ownership-boundaries.md).

## Project Structure

```text
lib/pi-rsi/          vendored RSI engine (extension, extract/credit/score/consolidate/merge, improve/*)
lib/rsi-*.ts         fork glue: config, API, jobs, UI, guardrail, genealogy, sealed-lock, recursion, …
app/api/rsi/**       RSI HTTP APIs: status, config, evals, improvements, observe, export/import, lineage
components/Rsi*.tsx  Settings › RSI panel and its sub-sections
lib/scheduled-tasks/ scheduled tasks incl. headless rsi-runner.ts
app/api/             Pi APIs: agent, sessions, models, files, updates
components/          Pages, chat, sidebar, settings, version notices
src-tauri/           Desktop window, local server, updater, resources
.github/workflows/   Component sync and desktop release automation
```

## Related Documents

- [RSI design & as-built record](./docs/agents/rsi.md) · [RSI roadmap (R1–R13)](./docs/agents/rsi-roadmap.md)
- [Ownership boundaries](./docs/ownership-boundaries.md) · [Desktop updates](./docs/desktop-updates.md) · [Git worktrees](./docs/worktrees.md)
- [Pi session and project architecture](./AGENTS.md)

## Credits And License

RSI/RRSI is a fork-layer addition to `pi-agent-desktop`. The core agent and web interface come from [earendil-works/pi](https://github.com/earendil-works/pi) and [agegr/pi-web](https://github.com/agegr/pi-web); the desktop integration from `pi-agent-desktop`. The recursive-harness mechanisms are inspired by the *Harness2* paper. Thanks to all these projects and their contributors.

Code in the repository root is under the MIT License ([`LICENSE`](./LICENSE)); bundled component code and dependencies keep the licenses of their own repositories.
