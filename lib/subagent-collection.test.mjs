import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectSubagentRuns,
  isChildSubagent,
  preferLiveRun,
} from "./subagent-collection.ts";

const session = (id, parentId, kind = "subagent") => ({
  id,
  path: `/tmp/${id}.jsonl`,
  parentSessionId: parentId,
  relation: kind ? { kind, parentSessionId: parentId } : undefined,
});

function mkRun(id, status, overrides = {}) {
  return {
    sessionId: id,
    sessionPath: `/tmp/${id}.jsonl`,
    parentSessionId: "root",
    parentToolCallId: "tc",
    profile: "general-purpose",
    description: id,
    task: "",
    runInBackground: false,
    status,
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

test("isChildSubagent matches only direct subagent children", () => {
  assert.equal(isChildSubagent(session("a", "root"), "root"), true);
  assert.equal(isChildSubagent(session("a", "other"), "root"), false);
  assert.equal(isChildSubagent(session("a", "root", "side"), "root"), false);
  assert.equal(isChildSubagent(session("a", "root", "fork"), "root"), false);
});

test("collectSubagentRuns returns only readable child runs, sorted by creation", async () => {
  const sessions = [
    session("a", "root"),
    session("b", "root"),
    session("c", "other"),
    session("d", "root", undefined),
  ];
  const runs = {
    a: mkRun("a", "completed", { createdAt: "2026-01-01T00:02:00Z", result: "A" }),
    b: mkRun("b", "completed", { createdAt: "2026-01-01T00:01:00Z", result: "B" }),
  };
  const deps = {
    listSessions: async () => sessions,
    readEntries: () => [],
    readRun: (id) => runs[id] ?? null,
  };
  const collected = await collectSubagentRuns("root", deps);
  assert.deepEqual(collected.map((r) => r.sessionId), ["b", "a"]);
});

test("live status overlays a persisted queued run", async () => {
  const persisted = mkRun("a", "queued");
  const deps = {
    listSessions: async () => [session("a", "root")],
    readEntries: () => [],
    readRun: () => persisted,
    getLive: async () => mkRun("a", "running"),
  };
  const [run] = await collectSubagentRuns("root", deps);
  assert.equal(run.status, "running");
});

test("a finished live result is authoritative over persisted status", () => {
  const persisted = mkRun("a", "running");
  const live = mkRun("a", "completed", { result: "final", completedAt: "2026-01-01T00:05:00Z" });
  assert.equal(preferLiveRun(persisted, live).result, "final");
  assert.equal(preferLiveRun(persisted, live).status, "completed");
});

test("no live data keeps persisted run unchanged", async () => {
  const persisted = mkRun("a", "interrupted");
  const deps = {
    listSessions: async () => [session("a", "root")],
    readEntries: () => [],
    readRun: () => persisted,
  };
  const [run] = await collectSubagentRuns("root", deps);
  assert.equal(run.status, "interrupted");
});
