import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  ORCHESTRATION_ROOT_META_TYPE,
  isOrchestrationRootEntry,
  hasOrchestrationRootMeta,
  isOrchestrationRootSession,
} = await jiti.import("./orchestration-root-meta.ts");
const { resetSessionScanIndexForTests, scanSessionFileInfo } = await jiti.import("./session-list-scanner.ts");

test("helpers recognize the orchestration root marker", () => {
  const marker = { type: "custom", customType: ORCHESTRATION_ROOT_META_TYPE, data: { version: 1 } };
  assert.equal(isOrchestrationRootEntry(marker), true);
  assert.equal(isOrchestrationRootEntry({ type: "custom", customType: "other" }), false);
  assert.equal(isOrchestrationRootEntry({ type: "message" }), false);
  assert.equal(hasOrchestrationRootMeta([{ type: "session" }, marker]), true);
  assert.equal(hasOrchestrationRootMeta([{ type: "session" }]), false);
  assert.equal(isOrchestrationRootSession({ orchestrationRoot: true }), true);
  assert.equal(isOrchestrationRootSession({}), false);
});

test("scanner flags a persisted orchestration root session", async (t) => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const root = fs.mkdtempSync(join(tmpdir(), "pi-web-orch-root-"));
  const dir = join(root, "sessions", "project");
  fs.mkdirSync(dir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = root;
  resetSessionScanIndexForTests();
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    resetSessionScanIndexForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const line = (entry) => JSON.stringify(entry) + "\n";
  const file = join(dir, "orch_abc.jsonl");
  fs.writeFileSync(file, [
    { type: "session", id: "orch-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/proj" },
    { type: "custom", customType: ORCHESTRATION_ROOT_META_TYPE, data: { version: 1 }, id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z" },
    { type: "message", id: "msg1", parentId: "m1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "user", content: "build something" } },
  ].map(line).join(""));

  const scanned = await scanSessionFileInfo(file);
  assert.equal(scanned.orchestrationRoot, true);

  // 没有标记的普通会话不应被打标。
  const plain = join(dir, "plain_xyz.jsonl");
  fs.writeFileSync(plain, [
    { type: "session", id: "plain-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/proj" },
    { type: "message", id: "msg2", parentId: null, timestamp: "2026-01-01T00:00:02.000Z", message: { role: "user", content: "hi" } },
  ].map(line).join(""));
  const scannedPlain = await scanSessionFileInfo(plain);
  assert.equal(scannedPlain.orchestrationRoot, undefined);
});
