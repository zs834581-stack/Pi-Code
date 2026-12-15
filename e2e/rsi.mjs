// RSI flywheel end-to-end: the settings panel, the HTTP API and the files on
// disk, proven to be wired to each other. Every layer already has unit tests;
// what no unit test can see is a wire coming loose between them.
//
// Zero model calls and zero `pi` CLI: the improvement run takes the
// proposal-only path, which stops before replay and grading. That keeps the
// check fast, free and deterministic.
//
// Run with `node e2e/rsi.mjs` (add `--keep` to inspect the temp agent dir).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createE2EServerEnv } from "../scripts/e2e-server-env.mjs";
import { openSettingsSection } from "./settings-navigation.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.env.E2E_SERVER_MODE || "dev";
assert.ok(mode === "dev" || mode === "start", "E2E_SERVER_MODE must be dev or start");
assert.ok(mode !== "dev" || !existsSync(join(root, ".next/dev/lock")), "Use a checkout without an active dev server");
const keep = process.argv.includes("--keep");
const artifacts = join(root, "test-results/e2e");
mkdirSync(artifacts, { recursive: true });

const agentDir = mkdtempSync(join(tmpdir(), "pi-rsi-e2e-"));
const rsiDir = join(agentDir, "rsi");
const project = join(agentDir, "project");
const skillDir = join(project, ".pi", "skills", "build-recovery");
const skillPath = join(skillDir, "SKILL.md");
const sessionsDir = join(agentDir, "sessions", "rsi-e2e");

const SESSION_ID = "rsi-e2e-completed";
const USER_PROMPT = "The flaky build fails on CI; rerun pnpm install before the test suite";
// Solidify dedupes by (prompt, split). The seeded manual case must not share the
// session's prompt, or the session row silently produces no solidified.jsonl.
const MANUAL_PROMPT = "Why does the CI build fail? Check pnpm install before rerunning the suite";
const SESSION_TITLE_FRAGMENT = "flaky build";
const MANUAL_TASK_ID = "manual-flaky-build";
/** Matches `validateImprovementId`: imp_<14 digits>_<8 hex>. */
const FIXTURE_ID = "imp_20260101000000_deadbeef";
const DAY_MS = 86_400_000;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const ago = (days) => new Date(Date.now() - days * DAY_MS).toISOString();

/** Content hash of every file under a store directory. */
function hashTree(base) {
	const out = {};
	const walk = (dir, rel) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			const key = rel.length === 0 ? entry.name : `${rel}/${entry.name}`;
			if (entry.isDirectory()) walk(path, key);
			else if (entry.isFile()) out[key] = sha256(readFileSync(path, "utf8"));
		}
	};
	walk(base, "");
	return out;
}

/**
 * Everything a proposal-only round is allowed to read but not write: these are
 * the inputs the next round is graded and recalls against. The round's own
 * evidence (`improvements/<new-id>/`, `ledger.jsonl`) is excluded on purpose —
 * that is supposed to be recorded. Comparing hashes catches any producer the
 * service or harness forgets to put behind the writing-round guard, including
 * watch-state cursors, meta gate history, archiving and sealed-store repairs.
 */
function observationStoreSnapshot() {
	const files = {};
	if (existsSync(rsiDir)) {
		for (const entry of readdirSync(rsiDir, { withFileTypes: true })) {
			if (!entry.isFile() || entry.name === "ledger.jsonl") continue;
			files[entry.name] = sha256(readFileSync(join(rsiDir, entry.name), "utf8"));
		}
	}
	const trees = {};
	for (const sub of ["evals", "contracts", "meta", "improvements-archive", "backups", "approvals", "fixtures"]) {
		trees[sub] = hashTree(join(rsiDir, sub));
	}
	const improvements = {};
	const improvementsRoot = join(rsiDir, "improvements");
	if (existsSync(improvementsRoot)) {
		for (const entry of readdirSync(improvementsRoot, { withFileTypes: true })) {
			if (entry.isDirectory()) improvements[entry.name] = hashTree(join(improvementsRoot, entry.name));
		}
	}
	return { files, trees, improvements };
}

function assertObservationStoreUnchanged(before, after, message) {
	assert.deepEqual(after.files, before.files, `${message}: a top-level store file changed`);
	assert.deepEqual(after.trees, before.trees, `${message}: evals/contracts/meta/archive/backups/approvals/fixtures changed`);
	for (const [name, tree] of Object.entries(before.improvements)) {
		assert.deepEqual(after.improvements[name], tree, `${message}: existing improvements/${name} changed`);
	}
}

// ── Fixtures ────────────────────────────────────────────────────────────────
// The skill on disk is in its post-apply state: the fixture improvement claims
// to have produced it, so rolling that record back must restore `baselineText`.
const SKILL_HUMAN = "# Build recovery\n\nHand-written notes that RSI must never touch.\n";
const skillText = (block) => `${SKILL_HUMAN}\n<!-- rsi:begin -->\n${block}\n<!-- rsi:end -->\n`;
const baselineText = skillText(
  "## Learned guidance\n\n- **Ask for the failing test name first** | trigger: `vague failure` | confidence: 0.40",
);
const appliedText = skillText(
  "## Learned guidance\n\n- **Rerun pnpm install before the suite** | trigger: `flaky build` | confidence: 0.70",
);
/** Text with the managed block cut out, to prove RSI only touches its own block. */
function outsideBlock(text) {
  const begin = text.indexOf("<!-- rsi:begin -->");
  const end = text.indexOf("<!-- rsi:end -->");
  if (begin < 0 || end < 0) return text;
  return text.slice(0, begin) + text.slice(end + "<!-- rsi:end -->".length);
}
/** Harness rounds store a bundle, not the raw skill, in baseline/candidate.md. */
function bundleBody(text, id) {
  const begin = text.indexOf(`<!-- rsi-harness:begin id="${id}" -->`);
  const end = text.indexOf("<!-- rsi-harness:end -->", begin);
  if (begin < 0 || end < 0) return "";
  return text.slice(begin + `<!-- rsi-harness:begin id="${id}" -->`.length, end).trim();
}

// Three experiences, all relevant to the eval prompt, one of them a zombie.
const EXPERIENCES = [
  {
    id: "exp-flaky-build", kind: "procedure", tags: ["build"],
    trigger: "flaky build fails on CI", action: "rerun pnpm install before the test suite",
    evidence: "hit twice this week", bounds: "", aliases: [],
    createdAt: ago(9), updatedAt: ago(1),
    stats: { injected: 6, adopted: 5, succeeded: 4, failed: 1 }, maxWeight: 1, weight: 0.8,
  },
  {
    id: "exp-build-timeout", kind: "failure", tags: ["build"],
    trigger: "flaky build times out", action: "raise the test timeout before rerunning",
    evidence: "", bounds: "", aliases: [],
    createdAt: ago(20), updatedAt: ago(3),
    stats: { injected: 4, adopted: 2, succeeded: 2, failed: 0 }, maxWeight: 1, weight: 0.6,
  },
  {
    // Recalled nine times, never adopted: the observation panel must call this out.
    id: "exp-build-cache", kind: "fact", tags: ["build"],
    trigger: "flaky build cache is stale", action: "clear the pnpm store when install hangs",
    evidence: "", bounds: "", aliases: [],
    createdAt: ago(40), updatedAt: ago(2),
    stats: { injected: 9, adopted: 0, succeeded: 0, failed: 0 }, maxWeight: 1, weight: 0.3,
  },
];
const ZOMBIE_TRIGGER = "flaky build cache is stale";

function seed() {
  assert.notEqual(MANUAL_PROMPT, USER_PROMPT, "manual and solidified cases need distinct prompts");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(skillPath, appliedText);
  mkdirSync(join(rsiDir, "evals"), { recursive: true });
  writeFileSync(join(rsiDir, "experience.jsonl"), `${EXPERIENCES.map((e) => JSON.stringify(e)).join("\n")}\n`);
  writeFileSync(join(rsiDir, "evals", "manual.jsonl"), `${JSON.stringify({
    id: MANUAL_TASK_ID,
    prompt: MANUAL_PROMPT,
    check: { type: "regex", pattern: "pnpm install" },
    cwd: project,
    timeoutMs: 60_000,
  })}\n`);

  // A completed session, solidify-able from the session row menu.
  mkdirSync(sessionsDir, { recursive: true });
  const timestamp = "2026-10-01T00:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id: SESSION_ID, timestamp, cwd: project },
    {
      type: "message", id: "u1", parentId: null, timestamp,
      message: { role: "user", content: USER_PROMPT },
    },
    {
      type: "message", id: "a1", parentId: "u1", timestamp,
      message: { role: "assistant", content: "Reran `pnpm install`, the suite passed." },
    },
  ];
  writeFileSync(
    join(sessionsDir, `2026-10-01T00-00-00-000Z_${SESSION_ID}.jsonl`),
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );

  // An already-applied improvement, so rollback has something real to undo.
  const appliedDir = join(rsiDir, "improvements", FIXTURE_ID);
  mkdirSync(join(rsiDir, "backups"), { recursive: true });
  mkdirSync(appliedDir, { recursive: true });
  const realSkillPath = realpathSync(skillPath);
  writeFileSync(join(appliedDir, "baseline.md"), baselineText);
  writeFileSync(join(appliedDir, "candidate.md"), appliedText);
  writeFileSync(join(appliedDir, "report.json"), `${JSON.stringify({
    id: FIXTURE_ID,
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "applied",
    skill: "build-recovery",
    skillPath: realSkillPath,
    baseHash: sha256(baselineText),
    candidateHash: sha256(appliedText),
    appliedHash: sha256(appliedText),
    runs: 1,
    tasks: 1,
    forced: false,
    estimatedCalls: 4,
    actualCalls: 4,
    durationMs: 1_234,
    tasksDetail: [{
      id: MANUAL_TASK_ID, check: "regex",
      baselinePasses: 0, candidatePasses: 1, win: true, regression: false, failureReasons: [],
    }],
    summary: {
      tasks: 1, runs: 1, baselinePassRate: 0, candidatePassRate: 1,
      wins: 1, regressions: 0, complete: true, missingRuns: 0,
    },
    gate: { promote: true, reason: "1 wins, 0 regressions" },
    errors: [],
  }, null, 2)}\n`);
  writeFileSync(join(rsiDir, "backups", `${FIXTURE_ID}.md`), baselineText);
  writeFileSync(join(appliedDir, "applied.json"), `${JSON.stringify({
    id: FIXTURE_ID,
    skillPath: realSkillPath,
    baseHash: sha256(baselineText),
    appliedHash: sha256(appliedText),
    candidateHash: sha256(appliedText),
    appliedAt: "2026-01-01T00:00:05.000Z",
  }, null, 2)}\n`);
}

// ── Harness ─────────────────────────────────────────────────────────────────
/**
 * CI installs Playwright's own Chromium. A workstation may not have run
 * `npx playwright install`, so fall back to an already-installed Edge/Chrome
 * instead of failing the whole check on a missing download.
 */
async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (error) {
    if (!String(error?.message ?? error).includes("Executable doesn't exist")) throw error;
    for (const channel of ["msedge", "chrome"]) {
      try {
        return await chromium.launch({ channel });
      } catch {
        // try the next installed browser
      }
    }
    throw error;
  }
}

let server;
let serverExited;
let browser;
let page;
let context;
const serverLog = createWriteStream(join(artifacts, "rsi-server.log"));
const interrupt = () => {
  process.exitCode = 1;
  server?.kill("SIGTERM");
  void browser?.close().catch(() => {});
};
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

async function waitFor(predicate, { timeout = 20_000, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(150);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function readLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split(/\r?\n/).filter((line) => line.trim().length > 0);
}

try {
  seed();
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${port}`;

  const serverEnv = { ...createE2EServerEnv(process.env, agentDir, mode), PI_RSI_DIR: rsiDir };
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_DOWNLOAD_DIR", "APPDATA", "LOCALAPPDATA"]) {
    mkdirSync(serverEnv[key], { recursive: true });
  }

  server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), mode, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root,
    env: serverEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverExited = once(server, "exit");
  server.stdout.pipe(serverLog, { end: false });
  server.stderr.pipe(serverLog, { end: false });

  async function api(path, status = 200) {
    const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(60_000) });
    const body = await response.json().catch(() => ({}));
    assert.equal(response.status, status, `${path} -> ${response.status}: ${JSON.stringify(body)}`);
    return body;
  }

  async function post(path, body) {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const payload = await response.json().catch(() => ({}));
    assert.ok(response.ok, `POST ${path} -> ${response.status}: ${JSON.stringify(payload)}`);
    return payload;
  }

  await waitFor(async () => {
    const response = await fetch(`${base}/api/rsi`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
    return response?.ok === true;
  }, { timeout: 120_000, label: "server readiness" });

  // ── 1. The panel's data sources ───────────────────────────────────────────
  const status = await api("/api/rsi");
  assert.equal(status.status.active, 3);
  assert.equal(status.status.total, 3);
  assert.equal(status.experiences.length, 3);

  const observation = await api("/api/rsi/observe");
  assert.equal(observation.totals.active, 3);
  assert.equal(observation.totals.injected, 19);
  assert.equal(observation.totals.adopted, 7);
  assert.equal(observation.zombies.length, 1, "exactly one experience was recalled and never adopted");
  assert.equal(observation.zombies[0].id, "exp-build-cache");
  assert.deepEqual(observation.decay.map((bucket) => bucket.bucket), ["week"]);
  assert.equal(observation.decay[0].count, 3);

  const evalsBefore = await api("/api/rsi/evals");
  assert.deepEqual(evalsBefore.tasks.map((task) => task.id), [MANUAL_TASK_ID]);
  const baselineSkillText = readFileSync(skillPath, "utf8");
  assert.equal(baselineSkillText, appliedText, "the proposal must start from the skill on disk");

  // ── 2. Session row menu → solidify → eval file ───────────────────────────
  browser = await launchBrowser();
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${base}/?cwd=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded" });

  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();

  const row = page.locator("[data-sidebar-tree-row]").filter({ hasText: SESSION_TITLE_FRAGMENT }).first();
  await row.waitFor({ state: "visible" });
  await row.hover();
  const moreButton = row.locator(".session-item-more");
  await moreButton.waitFor({ state: "visible" });
  await moreButton.click();
  const solidifyItem = page.getByRole("menuitem", { name: "Solidify as RSI regression case", exact: true });
  await solidifyItem.waitFor({ state: "visible" });
  await solidifyItem.click();

  const solidifiedFile = join(rsiDir, "evals", "solidified.jsonl");
  await waitFor(() => existsSync(solidifiedFile), { label: "evals/solidified.jsonl" });
  const solidified = await waitFor(() => {
    const line = readLines(solidifiedFile)[0];
    if (!line) return null;
    const task = JSON.parse(line);
    return task.prompt === USER_PROMPT ? task : null;
  }, { label: "solidified case to be written" });
  assert.equal(solidified.prompt, USER_PROMPT, "the prompt is the session's first user message");
  assert.equal(solidified.check.type, "model_rubric", "autoRubric drafts a rubric from the final answer");
  assert.match(solidified.check.rubric, /pnpm install/);
  await page.getByText(`Solidified as regression case ${solidified.id}.`).first().waitFor();

  const evalsAfter = await api("/api/rsi/evals");
  assert.deepEqual(evalsAfter.tasks.map((task) => task.id).sort(), [MANUAL_TASK_ID, solidified.id].sort());
  const storeBeforeObservation = observationStoreSnapshot();

  // ── 3. Proposal-only improvement run ─────────────────────────────────────
  const improved = await post("/api/rsi", {
    action: "improve",
    cwd: project,
    skill: "build-recovery",
    proposalOnly: true,
  });
  assert.equal(improved.ok, true, JSON.stringify(improved));
  assert.equal(improved.status, "proposal-only");
  assert.ok(typeof improved.harnessReport.gateReason === "string", JSON.stringify(improved));
  const improvementId = improved.improvementId;
  assert.match(improvementId, /^(?:imp_[0-9]{14}_[0-9a-f]{8}|harness-[0-9TZ:-]+-[a-z0-9]+)$/);

  const improvementDir = join(rsiDir, "improvements", improvementId);
  for (const name of ["report.json", "baseline.md", "candidate.md"]) {
    assert.ok(existsSync(join(improvementDir, name)), `missing ${name}`);
  }
  const runBaseline = readFileSync(join(improvementDir, "baseline.md"), "utf8");
  const runCandidate = readFileSync(join(improvementDir, "candidate.md"), "utf8");
  const baseSkillBody = bundleBody(runBaseline, "skill");
  const candidateSkillBody = bundleBody(runCandidate, "skill");
  assert.match(baseSkillBody, /Rerun pnpm install/, "baseline is the skill as it stood before the run");
  assert.notEqual(candidateSkillBody, baseSkillBody, "the proposal changed the skill body");
  assert.equal(readFileSync(skillPath, "utf8"), appliedText, "a proposal never writes to the skill");
  assert.equal(
    outsideBlock(readFileSync(skillPath, "utf8")), outsideBlock(baselineSkillText),
    "the only difference may be inside the managed block",
  );

  const report = JSON.parse(readFileSync(join(improvementDir, "report.json"), "utf8"));
  assert.equal(report.status, "proposal-only");
  assert.equal(report.gate.promote, false);
  assert.ok(report.tasks >= 2, "the run graded both the manual and the solidified case");

  // The report viewer turns this payload into the diff; check the source too so a
  // broken serializer cannot hide behind a green UI.
  const proposalDetail = await api(`/api/rsi/improvements?id=${improvementId}`);
  assert.equal(proposalDetail.applied, null, "a proposal was never applied");
  assert.ok(proposalDetail.diff.some((line) => line.op === "+"), "diff records additions");
  // A harness proposal may only append guidance, so removals are not required.

  // ── 4. Improvement history → report → rollback ───────────────────────────
  const dialog = await openSettingsSection(page, "RSI");

  // Observation panel renders the numbers the API just returned.
  await dialog.getByRole("heading", { name: "Experience health", exact: true }).waitFor();
  const zombieStat = dialog.locator(".settings-rsi-stat").filter({ hasText: "zombies" });
  assert.equal((await zombieStat.locator(".settings-rsi-stat-value").innerText()).trim(), "1");
  const zombieRow = dialog
    .locator(".settings-rsi-block")
    .filter({ has: page.getByRole("heading", { name: "Recalled but never used", exact: true }) })
    .locator(".settings-rsi-improve-skill");
  await zombieRow.filter({ hasText: ZOMBIE_TRIGGER }).first().waitFor();

  // An observation round must not change the exam it was graded on, nor any
  // store that feeds the next round's scoring, recall or genealogy.
  const evalIdsNow = (await api("/api/rsi/evals")).tasks.map((task) => task.id);
  assert.deepEqual(evalIdsNow.sort(), [MANUAL_TASK_ID, solidified.id].sort());
  assert.ok(existsSync(improvementDir), "the observed round still writes its own evidence");
  assertObservationStoreUnchanged(
    storeBeforeObservation,
    observationStoreSnapshot(),
    "proposal-only must leave eval/feedback/gate/epoch/lineage/meta store byte-identical",
  );
  // Eval list shows both cases.
  await dialog.locator(".settings-rsi-eval-list").waitFor();
  for (const id of [MANUAL_TASK_ID, solidified.id]) {
    await dialog.locator(".settings-rsi-eval-list .settings-rsi-id").filter({ hasText: id }).first().waitFor();
  }

  // A bare switch carries its name in aria-label/title only, so two in a row read as
  // one control duplicated. Every switch in the panel has to name itself in text.
  const switchGroups = dialog.locator(".settings-rsi-inline-switch");
  await waitFor(async () => (await switchGroups.count()) >= 3, { label: "the panel's switch groups" });
  for (let index = 0; index < await switchGroups.count(); index += 1) {
    const group = switchGroups.nth(index);
    const switchCount = await group.locator(".config-switch").count();
    const labels = (await group.locator(".settings-rsi-switch-label").allInnerTexts())
      .map((text) => text.trim())
      .filter((text) => text.length > 0);
    assert.equal(labels.length, switchCount, "every switch names itself in visible text");
  }
  const improveLabels = (await dialog
    .locator(".settings-rsi-inline-switch")
    .filter({ hasText: "Proposal only (no model)" })
    .locator(".settings-rsi-switch-label")
    .allInnerTexts()).map((text) => text.trim());
  assert.deepEqual(
    improveLabels.sort(),
    ["Dry run: grade, do not write the skill", "Proposal only (no model)"].sort(),
    "the two improve switches are distinguishable without hovering",
  );

  // History lists both runs, newest first, with their gate reasons. Scope to the
  // history section: the zombie list reuses `.settings-rsi-improve-item`, and
  // the observation section loads asynchronously, so a page-wide count races.
  await dialog.getByRole("heading", { name: "Improvement history", exact: true }).waitFor();
  const history = dialog
    .locator(".settings-general-section")
    .filter({ has: page.getByRole("heading", { name: "Improvement history", exact: true }) });
  const items = history.locator(".settings-rsi-improve-item");
  await waitFor(async () => (await items.count()) === 2, { label: "two improvement rows" });
  const proposalRow = items.filter({ hasText: improvementId });
  await proposalRow.getByText("Proposal only", { exact: true }).waitFor();
  await proposalRow.getByText(`Reject: ${proposalDetail.gate.reason}`, { exact: true }).waitFor();

  const fixtureRow = items.filter({ hasText: FIXTURE_ID });
  await fixtureRow.getByText("Applied", { exact: true }).waitFor();
  await fixtureRow.getByRole("button", { name: "View report", exact: true }).click();
  await fixtureRow.locator(".settings-rsi-diff .settings-rsi-diff-add").first().waitFor();
  assert.ok(await fixtureRow.locator(".settings-rsi-diff .settings-rsi-diff-del").count() > 0, "diff shows removals too");

  await fixtureRow.getByRole("button", { name: "Roll back this change", exact: true }).click();
  await dialog.getByText(`Rolled back ${FIXTURE_ID}.`, { exact: true }).waitFor();

  // Rollback is real: the skill file is byte-for-byte the pre-apply baseline,
  // and the record keeps the fact that it happened.
  assert.equal(readFileSync(skillPath, "utf8"), baselineText, "skill restored byte-for-byte");
  const record = JSON.parse(readFileSync(join(rsiDir, "improvements", FIXTURE_ID, "applied.json"), "utf8"));
  assert.equal(typeof record.rolledBackAt, "string");
  assert.equal(record.appliedHash, sha256(appliedText));

  const afterRollback = await api("/api/rsi/improvements");
  assert.equal(afterRollback.items.find((item) => item.id === FIXTURE_ID)?.applied.rolledBackAt !== undefined, true);

  // ── 5. Export → import, through the panel's own buttons ──────────────────
  // R6's promise is "carry the store to another machine and reconcile it". The unit
  // tests cover the rules; what they cannot see is whether the button downloads a
  // file the import side actually accepts, so the round trip runs through both.
  const transfer = dialog
    .locator(".settings-general-section")
    .filter({ has: page.getByRole("heading", { name: "Experiences", exact: true }) });
  const exportedFile = join(agentDir, "exported.jsonl");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    transfer.getByRole("button", { name: "Export", exact: true }).click(),
  ]);
  assert.match(download.suggestedFilename(), /^pi-rsi-experiences-\d{8}-\d{6}\.jsonl$/);
  await download.saveAs(exportedFile);
  const exportedRows = readLines(exportedFile).map((line) => JSON.parse(line));
  assert.deepEqual(exportedRows.map((row) => row.id).sort(), EXPERIENCES.map((row) => row.id).sort());
  await dialog.getByText("Exported 3 experiences.", { exact: true }).waitFor();

  // Re-importing the machine's own export must change nothing: everything is a
  // duplicate, so the merge button stays disabled and the file is left alone.
  const beforeImport = readFileSync(join(rsiDir, "experience.jsonl"), "utf8");
  const picker = transfer.locator('input[type="file"]');
  await picker.setInputFiles(exportedFile);
  await transfer.getByText(/Would add 0, already present 3, unrecognised 0, renamed 0\./).waitFor();
  assert.equal(
    await transfer.getByRole("button", { name: "Merge into store", exact: true }).isDisabled(),
    true,
    "a preview with nothing to add cannot be merged",
  );

  // A file with one lesson this machine has never seen: merge, then the panel
  // refreshes itself and the row is on disk.
  const importedFile = join(agentDir, "incoming.jsonl");
  const importedTrigger = "vendored tree drift shows up as a dirty checkout";
  writeFileSync(importedFile, `${JSON.stringify({
    id: "exp_e2e_imported",
    kind: "failure",
    tags: ["fork"],
    trigger: importedTrigger,
    action: "run npm run rsi:sync:check before editing lib/pi-rsi",
    evidence: "saved a rebase twice",
    bounds: "",
    aliases: [],
    createdAt: "2026-10-20T00:00:00.000Z",
    updatedAt: "2026-10-20T00:00:00.000Z",
    stats: { injected: 2, adopted: 1, succeeded: 1, failed: 0 },
    maxWeight: 1,
    weight: 0.6,
  })}\n`);
  await picker.setInputFiles(importedFile);
  await transfer.getByText(/Would add 1, already present 0, unrecognised 0, renamed 0\./).waitFor();
  await transfer.getByRole("button", { name: "Merge into store", exact: true }).click();
  await dialog.getByText(/Imported: 1 added, 0 duplicates, 0 unrecognised\. The store now holds 4\./).waitFor();
  assert.notEqual(readFileSync(join(rsiDir, "experience.jsonl"), "utf8"), beforeImport);
  await dialog.getByText(importedTrigger).first().waitFor();

  const afterImport = await api("/api/rsi");
  assert.equal(afterImport.status.active, 4, "the new experience is live, not just on disk");

  assert.deepEqual(errors, [], "no browser errors");
  console.log("PASS: RSI flywheel (solidify → eval file, proposal-only improve → report/diff, rollback → restored skill, export → import round trip)");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  if (page) await page.screenshot({ path: join(artifacts, "rsi-failure.png") }).catch(() => {});
  if (context) await context.tracing.stop({ path: join(artifacts, "rsi-trace.zip") }).catch(() => {});
} finally {
  await browser?.close().catch(() => {});
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");
    const forceKill = setTimeout(() => server.kill("SIGKILL"), 10_000);
    await serverExited;
    clearTimeout(forceKill);
  }
  serverLog.end();
  if (keep) console.log(`kept ${agentDir}`);
  else rmSync(agentDir, { recursive: true, force: true });
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
