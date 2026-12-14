# Pi Code (RSI Edition)

**English** | [简体中文](./README.zh-CN.md)

A local AI agent desktop app for macOS, Windows and Linux — with **recursive self-improvement (RSI/RRSI)** built in. It packages [pi](https://github.com/earendil-works/pi) into an installable application and adds three fork-layer subsystems:

| Layer | What it adds |
|---|---|
| **RSI / RRSI** | The agent learns from its own sessions, distils lessons into skills, and proposes self-modifications that are replayed against eval tasks and promoted only when the gain is provable — gated, auditable and rollback-able. |
| **Agent console** | A first-class view for multi-agent work: a gated mission board plus a group chat where a lead agent dispatches to subagents and external CLI agents, with shared memory and controls. |
| **Native capabilities** | A native desktop shell, real PTY terminal, safe file workspace, MCP, subagent profiles, notifications, scheduled tasks and a platform-native theme — on top of Pi's session and model management. |

> This is the RSI fork: the agent does not just run tasks — it accumulates experience, improves its own skills, and coordinates other agents to carry out work, all inside a local desktop app.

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

## Agent console: orchestration and group chat

The **Agent console** is the fork's multi-agent workspace. Open it from the sidebar; it has two tabs over the same mission/session-family data:

- **Board** — a gated mission pipeline with stages, tests and commits.
- **Group chat** — one conversation that merges the lead agent, subagents and external CLI agents, with activity bubbles while they work.

### How a mission runs

```text
clarify → decompose → stages (develop → test, or custom) → gate → commit
                     ↑                                  │
                     └──── fix task ← failing test ─────┘
```

1. **Clarify before dispatch.** The goal is grilled for up to three questions; answers are merged back into the goal. Both the board and the group-chat `Plan dispatch` button use this step.
2. **Decompose.** Explicit tasks beat an LLM split, which beats a mechanical fallback. Each task carries a profile; `ext:<name>` routes it to an external CLI agent.
3. **Review the plan.** The dispatch card lets you edit descriptions, change roles, add/remove tasks and choose custom stages in `name | type | done-when | manual` form. A `manual` stage waits for your confirmation before the mission continues.
4. **Run with control.** Pause, resume, stop or revise a running mission. `revise` changes the goal while keeping finished tasks. A mission with no progress is marked stalled (default: 10 minutes of no change after a 60-minute budget) instead of being silently retried.
5. **Test → fix → retest.** A failed test spawns fix tasks for the responsible profile, then retests, up to three rounds. A test that never ran is treated differently from a product defect. Commits are manual by default, or automatic after tests pass if you opt in.

Missions are persisted in `~/.pi/agent/orchestrator/missions.json` (override with `PI_WEB_ORCHESTRATOR_DIR`): atomic writes, a 7-day / 200-mission cap, and restart reconciliation that marks interrupted runs. The board is a live view of this store — restart the app and the missions are still there.

### Group chat

- One message goes to the lead agent; `@profile` assigns or steers a specific member. The lead decomposes the goal and dispatches the plan itself.
- Every member has an identity in the flow: root/lead agent, subagents and `ext:<name>` external agents. Activity bubbles show thinking / tool use as they work.
- **Member continuity:** when a profile has exactly one task in a batch, that task resumes the member's last session, so the member remembers previous work. Parallel tasks and test tasks still start fresh.
- **Group memory:** each group keeps `~/.pi/agent/groups/<id>/MEMORY.md` (override with `PI_WEB_GROUPS_DIR`). Completed goals append a short summary; new dispatches inject up to 2,000 characters so members know what the group already did.
- **Quote a conversation:** attach the last few lines of another group/session to a message as context, without switching away. Quote lookup failures never block sending.

### External CLI agents

Local CLI agents can join a mission as `ext:<name>` profiles. Presets cover opencode, codex, deepseek, kimi, claude, qwen, doubao, grok, workbuddy and desktop-bridge; custom commands use `{task}`, `{cwd}` and `{model}` placeholders with JSON/NDJSON output. Configure them globally (`~/.pi/agent/external-agents.json`) or per project (`<cwd>/.pi/external-agents.json`) in **Settings › Agents › External agents**; run history is kept in `~/.pi/agent/external-runs.json`.

The console is backed by HTTP APIs (`/api/mission-control`, `/api/orchestrate`, `/api/orchestrate/{grill,control,commit}`, `/api/group-chat`, `/api/group-chat/{plan,action}`, `/api/external-agents`), so the same data is available to scripts as well as the UI.

## Native capabilities

The fork runs Pi in a Tauri desktop shell and keeps a local-first boundary around it.

- **Desktop shell:** native window state, tray, autostart, native dialogs, clipboard, external-link opening, notifications, and signed in-app upgrades. Local builds do not register the production updater.
- **Real terminal:** an embedded PTY terminal (node-pty + xterm.js) with configurable default shell, terminal themes, tabs and extra keys — not just a chat input.
- **File workspace:** browse the project tree, switch Git worktrees, and preview source, diffs, Markdown, images, audio, PDF and DOCX. Inline HTML/SVG/React artifacts run in a sandboxed preview.
- **MCP:** connect MCP servers from `~/.pi/agent/mcp.json` or the project's `.pi/mcp.json`, with project-trust gating and in-app sign-in flows. Subagent profiles can opt into MCP and Code mode independently.
- **Subagents:** built-in `general-purpose` / `explore` / `plan` profiles and custom profiles with tool, skill and extension scoping; a switcher shows the whole agent family with time, token and cost totals, and each child can be opened in a side tab.
- **Scheduled tasks:** hourly, daily, weekly, five-field cron with timezone, or once; missed runs are caught up once, and runs can execute headlessly (including RSI jobs) while the app is open.
- **Native theme and languages:** auto / light / dark theme with system accent colour, platform-shaped Settings (macOS toolbar, Windows Fluent, Linux GNOME), custom installed fonts, and en / zh-CN / zh-TW UI. All fork CSS lives in `app/native-theme.css`; the upstream CSS files stay byte-identical and are hash-checked on every test run.
- **Security:** local data by default; file APIs restricted to the current session, selected project and explicitly authorized roots, with `..` / symlink escape checks. The desktop API uses token and loopback checks, LAN modes require `PI_WEB_PASSWORD`, and the Tauri shell applies a CSP and capability allowlist.
- **Bundled web access:** the `pi-web-access` skill and extension give the agent web access from inside the app.

## Built-in packages

Bundled at first run into the Pi data directory: `superpowers` (workflow skills), `pi-provider-all` (five-in-one provider extension for Kimi, Doubao, Qwen, DeepSeek and WorkBuddy, with in-app login), and `pi-web-access` (web-access skill + extension).

## Base session experience (from Pi / pi-web)

Under the fork layers is the normal Pi desktop experience:

- Browse and resume past Pi sessions by project, without digging through terminal history or `.jsonl` files.
- Talk to the agent in real time — thinking, tool calls, context usage, cost and compaction are visible; branch from any message or fork into a new session.
- Manage models, OAuth/API keys, custom models, skills and plugins.
- Dark mode, automatic session naming, completion sound, restored run state and in-app signed upgrades.

![Pi Code light mode](./docs/screenshots/pi-agent-light.webp)

![Pi Code dark mode](./docs/screenshots/pi-agent-dark.webp)

**This fork's source:** [`zs834581-stack/pi-agent-desktop-rsi`](https://github.com/zs834581-stack/pi-agent-desktop-rsi) · current branch [`v0.8.8`](https://github.com/zs834581-stack/pi-agent-desktop-rsi/tree/v0.8.8). The fork's updater is wired to this repository, not to the upstream app. The upstream installer below installs the **base app** and does not contain the RSI layers or the Agent console; to get those, build this repository locally (or use a fork release when one is available).

## Installation And Usage

### Install The Desktop App

Upstream base-app builds are available from [GitHub Releases](https://github.com/abcwyc/pi-agent-desktop/releases) (they do not include this fork's RSI / console features). To build this fork with all features, use [Local Development](#local-development) below; a local build matches the `v0.8.8` source branch.

- Mac: `aarch64.dmg` on Apple Silicon or `x64.dmg` on Intel; open it and drag the app into `Applications`. Intel builds start at 0.8.5.
- Mac with [Homebrew](https://brew.sh) (once to add the tap):

  ```bash
  brew tap zs834581-stack/pi-agent-desktop-rsi https://github.com/zs834581-stack/pi-agent-desktop-rsi
  brew install --cask pi-agent
  ```

  The app upgrades itself from Settings, so `brew upgrade` leaves it alone unless `--greedy`. `brew uninstall --cask --zap pi-agent` keeps `~/.pi`.
- Linux x64: install the `.deb` with your package manager; a community Flatpak exists at [flatpark.org](https://flatpark.org/apps/io.github.abcwyc.pi-agent-desktop/).
- Windows x64: run the `x64-setup.exe` installer (it installs WebView2 if missing).

Official releases support macOS 11+ (Apple Silicon / Intel), Windows 10/11 x64, and Linux x64 with WebKitGTK 4.1 + GTK 3. The package bundles the Next.js server, Node.js runtime and Pi SDK, so no separate terminal or Node.js install is needed.

> Installing Pi Code gives you the agent inside the app but does not install a global `pi` command; see the [pi project](https://github.com/earendil-works/pi) to install the CLI separately.

> **macOS blocks the first launch** (unsigned/unnotarized): click "Open Anyway" in System Settings › Privacy & Security, or run `xattr -dr com.apple.quarantine "/Applications/Pi Code.app"`.

### Use Existing Pi Data

Pi Code reads Pi's local data directory `~/.pi/agent/`; sessions live under `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`. Existing sessions, models and authentication are picked up automatically. Set `PI_CODING_AGENT_DIR` to use another directory. Keys and session data stay on your machine; the file-browsing API is restricted to the current session, selected project and explicitly authorized directories.

## Configuration (`PI_RSI_*` highlights)

- Data/model: `PI_RSI_DIR`, `PI_RSI_MODEL`, `PI_RSI_SKILL`, `PI_RSI_PI_BIN`.
- Experience loop: `PI_RSI_AUTO_EXTRACT` (`off|signal|always`, default `signal`), `PI_RSI_MAX_ACTIVE`, `PI_RSI_MERGE_THRESHOLD`, `maintenance.autoRetryPending`.
- Eval/improve: `PI_RSI_EVAL_RUNS`, `PI_RSI_EVAL_MAX_CALLS`, `PI_RSI_IMPROVE_MAX_EXPERIENCES`.
- Credibility: `PI_RSI_EVAL_CONTROL_RUNS` (noise baseline, default `0`).
- Gate: `PI_RSI_GATE_MIN_CASES`, `PI_RSI_GATE_MIN_GAIN`, `PI_RSI_GATE_MIN_WIN_FRACTION`, `PI_RSI_GATE_MAX_REGRESSIONS`.
- Agent console data: `PI_WEB_ORCHESTRATOR_DIR` (missions), `PI_WEB_GROUPS_DIR` (group memory); both default to subdirectories of `~/.pi/agent/`.

RSI settings are editable in **Settings › RSI** (file values in `rsi-config.json` override env vars).

## Update Checks And Upgrades

Pi Code checks the latest stable release of `zs834581-stack/pi-agent-desktop-rsi` at most once a day (a dismissed reminder then stays quiet for seven days):

- `zs834581-stack/pi-agent-desktop-rsi`
- `earendil-works/pi`
- `agegr/pi-web`

The versioning and upgrade rules are:

1. The latest stable `pi-agent-desktop` release is the only source used for update reminders.
2. The upgrade button in Settings becomes enabled only when the installed desktop app version is older.
3. When several components need updating, the release automation syncs and verifies them in the order `pi → pi-web → pi-agent-desktop`.
4. Nothing patches an individual JavaScript package inside an installed app. The app downloads one complete signed build containing all three components at their latest versions.
5. The app restarts after installation, so all three components land in the same verified release state at once.

This keeps the components in a desktop install consistent, and avoids the runtime incompatibilities that come from swapping `pi` or `pi-web` on their own.

If a new upstream version has been detected but the signed `pi-agent-desktop` release containing it is not published yet, Settings says that no signed complete build is installable for now. The app never falls back to downloading unsigned files or partially overwriting dependencies.

The full sync, signing, and release configuration is described in [Desktop updates and releases](./docs/desktop-updates.md).

## HTTP Proxy

Enable **Settings › General › Network proxy** and enter e.g. `http://127.0.0.1:7890` to route this app's outbound requests through an HTTP(S) proxy; other apps keep their direct connection. `localhost`/`127.0.0.1` always bypass it, and **Test connection** verifies it. Stored in `~/.pi/agent/pi-web/settings.json` (`networkProxy`). When off, the standard `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` variables and pi's `httpProxy` still apply.

## Error Reports And Usage Data

To fix problems in upcoming releases, the app sends sanitized error reports, together with anonymous counts of which features were used. It is on by default and can be turned off in **Settings › General › Privacy › Send error reports and usage data**.

What is sent, at most once per day per finished day, to `https://pi-telemetry.348580.xyz`:

- **Errors** the app did not catch, on the server and in the page: error type, the first line of the message, stack frames, where it happened (a route pattern or page name), and how often and when (first and last time) it occurred that day. Paths are cut to the app's own files (`node_modules/…`, `.next/…`, `<app>/…`); every other path, the home directory, URL queries, email addresses and anything that looks like a key or token is replaced before the report is stored.
- **Feature counts** per day, such as `cmd.prompt: 12`, `session.new.project: 2`, `page.tasks: 1` or `settings.mcp: 1`.
- A random install ID (generated on this computer, not tied to any account or device serial), the app version, the OS and CPU architecture, and whether it is the desktop app or a web server.

Never sent: conversations, prompts, replies, file names or contents, project names, model names, API keys, or your IP address (the receiver does not store it).

Waiting reports are kept in `~/.pi/agent/pi-web/telemetry.json` (14 days at most). Turning the switch off deletes them. Setting `DO_NOT_TRACK=1` or `PI_WEB_TELEMETRY=0` in the environment turns it off for that machine; it is also off under `CI`.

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

The app checks the latest release of **this fork's** repository (`zs834581-stack/pi-agent-desktop-rsi`) at most once every seven days; the upgrade button enables only when the installed version is older. Upgrades download one complete signed build (not individual JS packages) and restart, keeping `pi → pi-web → pi-agent-desktop` consistent. Details: [Desktop updates and releases](./docs/desktop-updates.md).

## Upstream Sync And Releases

Automation in `.github/workflows/`:

- [`component-updates.yml`](./.github/workflows/component-updates.yml): checks the stable releases of `pi` and `pi-web` when it is run (it is dispatched manually; there is no schedule). When a new version appears, it **first** intersects the incoming upstream changeset with the "upstream files this fork has modified" recorded in [`scripts/fork-ownership.json`](./scripts/fork-ownership.json), An upstream change to a fork-modified file that the manifest does not list counts as an overlap too, so a stale manifest asks for review instead of letting it through. It then merges the tag, updates dependencies and the component manifest, and runs the full gate (`npm test`, `tsc`, `lint`, a real standalone build).
  - Empty intersection → pushes the sync to `main`. Publishing still takes a manual run of `release.yml`.
  - High or medium risk files hit → pushes a `sync/pi-web-<tag>` branch and opens a PR with the boundary report, and does **not** trigger a release. Merging that PR is what ships a version.
- [`release.yml`](./.github/workflows/release.yml): dispatched manually, serially builds the Apple Silicon (`aarch64`) DMG, the Intel Mac (`x64`) DMG (cross-compiled on the Apple Silicon runner with an x64 Node), the Linux x64 `.deb`, and the Windows x64 NSIS `-setup.exe`. The release stays a draft until the updater signature files, `latest.json`, and the component manifest for all platforms are uploaded — the `manifest` job depends on the **entire** build matrix, so a failure on any platform keeps it from being published. Build failures create or update a `release-failure` issue.

An official release also needs a Tauri updater key pair, Apple Developer ID signing/notarization, and (recommended) Windows Authenticode signing. See [Ownership boundaries](./docs/ownership-boundaries.md).

## Project Structure

```text
app/
  api/                  Next.js APIs: agent, sessions, models, files, update checks
components/             Pages, chat, sidebar, settings, and version notices
hooks/                  Client state: session streams, audio, drag and drop, theme
lib/                    AgentSession, HTTP proxy, session reading, file security, upgrade logic
scripts/                Desktop packaging, component version sync, release verification
src-tauri/
  capabilities/         Tauri permission configuration
  resources/            Desktop resources and the component version manifest
  src/                  Desktop window, local server, and updater registration
.github/workflows/      Component sync and desktop release automation
instrumentation.ts     Next.js server-side HTTP proxy initialization
lib/pi-rsi/          vendored RSI engine (extension, extract/credit/score/consolidate/merge, improve/*)
lib/rsi-*.ts         fork glue: config, API, jobs, UI, guardrail, genealogy, sealed-lock, recursion, …
lib/orchestrator*.ts mission pipeline: decomposition, stages/gates, control, grill, persistence
lib/group-*.ts       group chat, group memory and role resolution
lib/session-quote.ts conversation quoting
lib/external-agent*.ts external CLI agent presets, config and runner
lib/mcp-*.ts         MCP host/config/import and trust gating
lib/terminal-*.ts    PTY terminal, shell/theme settings
lib/scheduled-tasks/ scheduled tasks incl. headless rsi-runner.ts
app/api/rsi/**       RSI HTTP APIs: status, config, evals, improvements, observe, export/import, lineage
app/api/orchestrate/** mission control, grill, control, commit
app/api/group-chat/** group plan, action and history
components/Rsi*.tsx            Settings › RSI panel and its sub-sections
components/agent-console/      Agent console (board + group chat tabs)
components/mission-control/    mission board and orchestration panel
components/group-chat/         group chat, dispatch plan card, activity bubbles
```

## Related Documents

- [RSI design & as-built record](./docs/agents/rsi.md) · [RSI roadmap (R1–R13)](./docs/agents/rsi-roadmap.md)
- [Native theme and visual layer](./docs/native-theme.md) · [Ownership boundaries](./docs/ownership-boundaries.md)
- [Desktop updates](./docs/desktop-updates.md) · [Git worktrees](./docs/worktrees.md) · [Web profile](./docs/web-profile.md)
- [Pi session and project architecture](./AGENTS.md)

## Credits And License

RSI/RRSI, the Agent console (orchestration, group chat, external agents) and the native desktop/theme layer are fork additions to `pi-agent-desktop`. The core agent and web interface come from [earendil-works/pi](https://github.com/earendil-works/pi) and [agegr/pi-web](https://github.com/agegr/pi-web); the desktop integration from `pi-agent-desktop`. The recursive-harness mechanisms are inspired by the *Harness2* paper. Thanks to all these projects and their contributors.

Code in the repository root is under the MIT License ([`LICENSE`](./LICENSE)); bundled component code and dependencies keep the licenses of their own repositories.
