import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-status-route-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("./route.ts");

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
