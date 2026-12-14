import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-status-route-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("./route.ts");
const { formatRsiStatus } = await jiti.import("@/lib/rsi-status.ts");

after(async () => {
  if (originalDir === undefined) delete process.env.PI_RSI_DIR;
  else process.env.PI_RSI_DIR = originalDir;
  await rm(dir, { recursive: true, force: true });
});

test("GET exposes capacities, agent tools and the not-yet-run state", async () => {
  const response = await GET(new Request("http://localhost/api/rsi/status"));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.harness.enabled, true);
  assert.equal(body.harness.authority.mode, "allow");
  assert.equal(body.capabilities.length, 8);
  assert.ok(body.capabilities.every((cap) => cap.enabled));
  assert.ok(body.agentTools.includes("rsi_evidence_status"));
  assert.ok(body.agentTools.includes("rsi_retry_now"), "dead-entry recovery is exposed as an agent tool");
  assert.equal(body.harnessRanEver, false);
  assert.equal(body.evidence.ledgerEntries, 0);
  assert.equal(body.evidence.approvals, 0);
  assert.equal(body.evidence.decidableEvals, 0);
  assert.equal(body.evidence.opaqueEvals, 0);
  assert.deepEqual(body.pendingApprovals, []);
  assert.deepEqual(body.retryQueue, { total: 0, pending: 0, due: 0, running: 0, dead: 0 });
  assert.deepEqual(body.capabilities.map((cap) => cap.id), [
    "1-leakage", "2-noise", "3-cost", "4-ledger", "5-edits", "6-prune",
    "7-exploration", "gate-authority",
  ], "capability ids stay aligned with the settings UI numbering");
});

test("the agent-readable report no longer tells the operator a fixed fault can never retry", async () => {
  const response = await GET(new Request("http://localhost/api/rsi/status"));
  const text = formatRsiStatus(await response.json());
  assert.match(text, /up to 3 times per entry with a 30min cooldown/i);
  assert.match(text, /total timeout/i);
  assert.match(text, /rsi_retry_now/);
  assert.doesNotMatch(text, /permanently failed/i);
  assert.match(text, /eval set quality/i);
});

test("status names how many automatic revivals a dead rule has left", async () => {
  const queueFile = join(dir, "auto-learn-retry-queue.json");
  const revivalsFile = join(dir, "auto-learn-retry-revivals.json");
  await writeFile(queueFile, JSON.stringify({
    version: 1,
    jobs: [{
      key: "improve-on-session",
      rule: {
        id: "improve-on-session", enabled: true, on: "session_end",
        action: "improve", requireEvals: true, cooldownMin: 60,
      },
      cwd: "/proj",
      createdAt: "2026-11-13T00:00:00.000Z",
      updatedAt: "2026-11-13T00:00:00.000Z",
      nextRunAt: "2026-11-13T00:00:00.000Z",
      attempts: 5,
      lastError: "total timeout after 60000ms",
      status: "dead",
    }],
  }), "utf8");
  await writeFile(revivalsFile, JSON.stringify({ "improve-on-session": 2 }), "utf8");
  try {
    const response = await GET(new Request("http://localhost/api/rsi/status"));
    const body = await response.json();
    assert.equal(body.retryQueue.deadDetails[0].remainingRevivals, 1);
    assert.equal(body.retryQueue.deadDetails[0].healable, true);
    assert.match(formatRsiStatus(body), /1 of 3 automatic revivals left/);
  } finally {
    await rm(queueFile, { force: true });
    await rm(revivalsFile, { force: true });
  }
});

test("an unreadable ledger is reported instead of looking like a fresh install", async () => {
  const ledgerPath = join(dir, "ledger.jsonl");
  await mkdir(ledgerPath, { recursive: true });
  try {
    const response = await GET(new Request("http://localhost/api/rsi/status"));
    const body = await response.json();
    assert.match(body.evidence.ledgerError, /ledger unreadable/);
    const text = formatRsiStatus(body);
    assert.match(text, /Ledger unreadable/);
  } finally {
    await rm(ledgerPath, { recursive: true, force: true });
  }
});

test("an unreadable eval store is reported instead of looking empty", async () => {
  const evals = join(dir, "evals");
  await mkdir(evals, { recursive: true });
  const broken = join(evals, "broken.jsonl");
  await writeFile(broken, "{not json}\n", "utf8");
  try {
    const response = await GET(new Request("http://localhost/api/rsi/status"));
    const body = await response.json();
    assert.match(body.evidence.evalStoreError, /invalid JSON/);
    assert.equal(body.evidence.evalTasks, 1, "stored lines are still counted");
    assert.equal(body.evidence.uniqueEvalTasks, 0);
    const text = formatRsiStatus(body);
    assert.match(text, /Eval store unreadable/);
    assert.match(text, /invalid JSON/);
  } finally {
    await rm(broken, { force: true });
  }
});
