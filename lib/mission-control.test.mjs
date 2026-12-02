import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildMissionControlData, productionMissionControlDeps } = await jiti.import("./mission-control.ts");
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

test("external CLI runs are merged into the family and counted", async () => {
  const sessions = [root("r", "Main"), child("a", "r", "completed")];
  const runs = { a: run("a", "r", "completed", { result: "internal ok", completedAt: "2026-01-01T00:02:00Z" }) };
  const external = [
    {
      id: "ext-1", agent: "opencode", displayName: "OpenCode", profile: "ext:opencode",
      task: "write file", status: "completed", createdAt: "2026-01-01T00:00:30Z",
      finishedAt: "2026-01-01T00:01:30Z", output: "external ok",
    },
    {
      id: "ext-2", agent: "codex", profile: "ext:codex",
      task: "run tests", status: "failed", createdAt: "2026-01-01T00:01:00Z",
      finishedAt: "2026-01-01T00:01:45Z", error: "boom",
    },
  ];
  const base = deps(sessions, runs);
  const withExternal = { ...base, listExternalRuns: (rootId) => (rootId === "r" ? external : []) };
  const data = await buildMissionControlData(withExternal, listSessionFamilies(sessions));

  assert.equal(data.families.length, 1);
  const subs = data.families[0].subagents;
  assert.equal(subs.length, 3);
  const ext = subs.filter((s) => s.external);
  assert.equal(ext.length, 2);
  assert.equal(ext[0].sessionId, "ext-1");
  assert.equal(ext[0].displayStatus, "completed");
  assert.equal(ext[0].description, "OpenCode");
  assert.equal(ext[0].result, "external ok");
  assert.equal(ext[1].displayStatus, "failed");
  assert.equal(ext[1].error, "boom");
  assert.equal(data.totals.subagents, 3);
  assert.equal(data.totals.completed, 2);
  assert.equal(data.totals.failed, 1);
  assert.equal(data.families[0].summary.status, "partial");
});

test("a family with only external runs is still shown", async () => {
  const sessions = [root("r", "Main")];
  const external = [{
    id: "ext-only", agent: "opencode", profile: "ext:opencode",
    task: "solo", status: "running", createdAt: "2026-01-01T00:00:00Z",
  }];
  const withExternal = { ...deps(sessions, {}), listExternalRuns: () => external };
  const data = await buildMissionControlData(withExternal, listSessionFamilies(sessions));
  assert.equal(data.families.length, 1);
  assert.equal(data.families[0].summary.status, "in-progress");
  assert.equal(data.totals.running, 1);
});

test("production deps read only the head/tail windows of a subagent session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mc-"));
  const path = join(dir, "sub.jsonl");
  const header = JSON.stringify({ type: "session", id: "sub", cwd: "/p", timestamp: "2026-01-01T00:00:00Z" });
  const meta = JSON.stringify({
    type: "custom", customType: "pi-web:subagent", id: "m",
    data: {
      version: 1, parentSessionId: "root", parentSessionPath: "/tmp/root.jsonl",
      profile: "general-purpose", description: "Bounded", task: "",
      runInBackground: false, createdAt: "2026-01-01T00:00:00Z",
    },
  });
  const result = JSON.stringify({
    type: "custom", customType: "pi-web:subagent-result", id: "r",
    data: { status: "completed", result: "ok", completedAt: "2026-01-01T00:02:00Z" },
  });
  await writeFile(path, [header, meta, "x".repeat(600 * 1024), result].join("\n"), "utf8");

  try {
    const { readEntries } = productionMissionControlDeps();
    const entries = readEntries(path);
    assert.equal(entries.length, 2, "巨大中间段不应被解析进看板");
    assert.deepEqual(entries.map((entry) => entry.customType), ["pi-web:subagent", "pi-web:subagent-result"]);
    // 第二次读取命中 fingerprint 缓存，仍返回同样的最小条目集合。
    assert.equal(readEntries(path).length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
