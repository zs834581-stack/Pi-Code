import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildMissionControlData } = await jiti.import("./mission-control.ts");
const { listSessionFamilies } = await jiti.import("./session-family.ts");

const root = (id, name = "") => ({
  id, path: `/tmp/${id}.jsonl`, cwd: "/proj", name,
  created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:05:00Z",
  messageCount: 1, firstMessage: name || id,
});
const child = (id, parentId, status) => ({
  id, path: `/tmp/${id}.jsonl`, cwd: "/proj",
  created: "2026-01-01T00:01:00Z", modified: "2026-01-01T00:02:00Z",
  messageCount: 0, firstMessage: "",
  relation: { kind: "subagent", parentSessionId: parentId, status },
});
const run = (id, parentId, status, overrides = {}) => ({
  sessionId: id, sessionPath: `/tmp/${id}.jsonl`, parentSessionId: parentId,
  parentToolCallId: "tc", profile: "general-purpose", description: `Task ${id}`, task: "",
  runInBackground: false, status, createdAt: "2026-01-01T00:01:00Z", ...overrides,
});

function deps(sessions, runs, live = {}) {
  return {
    listSessions: async () => sessions,
    readEntries: () => [],
    readRun: (_entries, id) => runs[id] ?? null,
    getLiveStatus: (id) => live[id],
  };
}

test("builds one family with aggregated completed + failed runs", async () => {
  const sessions = [root("r", "Main"), child("a", "r", "completed"), child("b", "r", "failed")];
  const runs = {
    a: run("a", "r", "completed", { result: "done", completedAt: "2026-01-01T00:02:00Z" }),
    b: run("b", "r", "failed", { error: "boom", completedAt: "2026-01-01T00:03:00Z" }),
  };
  const data = await buildMissionControlData(deps(sessions, runs), listSessionFamilies(sessions));

  assert.equal(data.families.length, 1);
  assert.equal(data.families[0].rootName, "Main");
  assert.equal(data.families[0].subagents.length, 2);
  assert.equal(data.families[0].summary.status, "partial");
  assert.equal(data.totals.subagents, 2);
  assert.equal(data.totals.completed, 1);
  assert.equal(data.totals.failed, 1);
});

test("families with no readable subagent runs are excluded", async () => {
  const sessions = [root("r", "Main"), child("a", "r", "completed")];
  const data = await buildMissionControlData(deps(sessions, {}), listSessionFamilies(sessions));
  assert.equal(data.families.length, 0);
  assert.equal(data.totals.subagents, 0);
});

test("live status overrides persisted queued, and orphaned settles to interrupted", async () => {
  const sessions = [root("r"), child("a", "r", "queued"), child("b", "r", "running")];
  const runs = { a: run("a", "r", "queued"), b: run("b", "r", "running") };
  const data = await buildMissionControlData(deps(sessions, runs, { a: "running" }), listSessionFamilies(sessions));
  const subs = data.families[0].subagents;
  assert.equal(subs.find((s) => s.sessionId === "a").displayStatus, "running");
  assert.equal(subs.find((s) => s.sessionId === "b").displayStatus, "interrupted");
  assert.equal(data.totals.running, 1);
});

test("side-chat members are ignored, only subagents count", async () => {
  const side = { ...child("s", "r", "completed"), relation: { kind: "side", parentSessionId: "r" } };
  const sessions = [root("r"), child("a", "r", "completed"), side];
  const runs = { a: run("a", "r", "completed", { result: "ok", completedAt: "x" }) };
  const data = await buildMissionControlData(deps(sessions, runs), listSessionFamilies(sessions));
  assert.equal(data.families[0].subagents.length, 1);
});
