# CI and browser regression tests

Adapted from @Nuctori's CI/E2E proposal in #617 and #599. The performance
scanner, reverse reader, sidebar changes, and timing benchmarks are not included.

```sh
npm ci
npx playwright install chromium
npm run test:e2e
```

The script starts and stops its own Turbopack dev server on an available
loopback port. Run it in a checkout without an active dev server; Next.js
shares `.next/dev/lock` within a checkout. All fixtures are created before
startup in a temporary `PI_CODING_AGENT_DIR` and removed on completion.
No model credentials or existing Pi sessions are needed.

CI runs lint, type checking, and unit tests in one job. A separate job builds
the application in a clean checkout and runs the same browser tests with
`E2E_SERVER_MODE=start` against `next start`. Do not build in a checkout used
for development.

Coverage:

- A 5,000-message session opens with exactly the last 50 entries, bounded
  detail/context responses, and no browser errors.
- Desktop and mobile scrolling load two consecutive older pages. Each response
  has the expected IDs, no gaps or duplicates, and the messages appear once in
  the chat. A small session checks pagination through the root.
- Branch context follows the selected leaf and excludes the other branch.
- Conversation navigation hides in narrow chat columns and with the workspace
  open, restores on wide layouts, and still supports keyboard jumps. The full
  application test returns to its original viewport after these checks.
- Markdown, code blocks, and real tool-call/tool-result blocks render.
- Chat width and font size persist, existing drafts resize, and short settings
  panels keep every language option reachable on desktop and mobile.
- Unknown sessions and paths outside the fixture project are rejected.
- A local extension checks dialog keyboard navigation, Esc cancellation,
  collapse/expand draft preservation, countdown display, and server-side expiry.
- The MCP manager renders configured servers in a master-detail layout and
  never shows credential-bearing HTTP query strings.
- The RSI flywheel is wired end to end (`e2e/rsi.mjs`): a completed session is
  solidified from the session row menu into `evals/solidified.jsonl`, a
  proposal-only `/rsi-improve` run leaves `report.json` + `baseline.md` +
  `candidate.md` with the difference confined to the managed block, the
  observation panel renders the same numbers the API returns, rolling back an
  applied record restores the skill file byte-for-byte, and the panel's Export
  download re-imports through its own Import picker (duplicates recognised, then
  a new row merged in and visible in the list).

`e2e/rsi.mjs` runs standalone (`npm run test:e2e:rsi`) and makes no model calls
and no `pi` CLI calls — it uses the proposal-only path, so it is fast, free and
deterministic. It points `PI_RSI_DIR` at its own temp directory and seeds the
experiences, the eval case, the session and one already-applied improvement.
Pass `--keep` to keep that temp agent dir for inspection. When Playwright's own
Chromium is not downloaded, the script falls back to an installed Edge/Chrome.

Model prompts, live model streaming, and agent execution are outside this suite.
Failures save a screenshot, Playwright trace, and server log under
`test-results/e2e/`; CI uploads that directory. Open a trace with
`npx playwright show-trace test-results/e2e/trace.zip`.
