import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  GROUP_ROOT_META_TYPE,
  isGroupRootEntry,
  hasGroupRootMeta,
  isGroupRootSession,
} = await jiti.import("./group-root-meta.ts");
const { resetSessionScanIndexForTests, scanSessionFileInfo } = await jiti.import("./session-list-scanner.ts");

test("helpers recognize the group root marker", () => {
  const marker = { type: "custom", customType: GROUP_ROOT_META_TYPE, data: { version: 1 } };
  assert.equal(isGroupRootEntry(marker), true);
  assert.equal(isGroupRootEntry({ type: "custom", customType: "other" }), false);
  assert.equal(isGroupRootEntry({ type: "message" }), false);
  assert.equal(hasGroupRootMeta([{ type: "session" }, marker]), true);
  assert.equal(hasGroupRootMeta([{ type: "session" }]), false);
  assert.equal(isGroupRootSession({ groupRoot: true }), true);
  assert.equal(isGroupRootSession({}), false);
});

test("scanner flags a group root even without subagents", async (t) => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const root = fs.mkdtempSync(join(tmpdir(), "pi-web-group-root-"));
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
  const file = join(dir, "group_abc.jsonl");
  fs.writeFileSync(file, [
    { type: "session", id: "group-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/proj" },
    { type: "custom", customType: GROUP_ROOT_META_TYPE, data: { version: 1 }, id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z" },
    { type: "message", id: "msg1", parentId: "m1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "user", content: "hello group" } },
  ].map(line).join(""));

  const scanned = await scanSessionFileInfo(file);
  assert.equal(scanned.groupRoot, true);

  const plain = join(dir, "plain_xyz.jsonl");
  fs.writeFileSync(plain, [
    { type: "session", id: "plain-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/proj" },
    { type: "message", id: "msg2", parentId: null, timestamp: "2026-01-01T00:00:02.000Z", message: { role: "user", content: "hi" } },
  ].map(line).join(""));
  const scannedPlain = await scanSessionFileInfo(plain);
  assert.equal(scannedPlain.groupRoot, undefined);
});
