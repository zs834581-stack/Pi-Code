import "./orchestrator-test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { startMission, getMission } = await jiti.import("./orchestrator-service.ts");

const FAIL = JSON.stringify({ passed: false, summary: "bug", issues: [{ taskIndex: 1, description: "fix it" }] });
const PASS = JSON.stringify({ passed: true, summary: "ok", issues: [] });

function makeDeps({
  failFirst = true,
  tasks = [{ description: "d1", task: "t1", profile: "general-purpose" }],
} = {}) {
  const calls = { dispatch: [], resume: [] };
  const pending = new Map();
  const testVerdicts = new Map();
  let seq = 0;
  const base = (sessionId, profile) => ({
    sessionId,
    parentSessionId: "root-1",
    parentToolCallId: "c",
    profile,
    description: "d",
    task: "t",
    runInBackground: true,
    createdAt: new Date().toISOString(),
  });

  return {
    calls,
    pollIntervalMs: 2,
    missionDeadlineMs: 20_000,
    listProfiles: () => ["general-purpose"],
    decompose: async () => tasks,
    listExternalAgents: () => [],
    commit: async () => ({ sha: "abc" }),
    createRootSession: async () => ({ sessionId: "root-1", parentContext: {} }),
    dispatch: async ({ task }) => {
      const sessionId = `c-${seq++}`;
      calls.dispatch.push({ sessionId, profile: task.profile, task: task.task });
      pending.set(sessionId, { isTest: /测试与验收/.test(task.description), ticks: 0, profile: task.profile });
      return { sessionId };
    },
    resumeSession: async (sessionId, task) => {
      calls.resume.push({ sessionId, task });
      pending.set(sessionId, { isTest: false, ticks: 0, profile: "general-purpose" });
      return { sessionId };
    },
    collect: async () => [...pending.entries()].map(([sessionId, item]) => {
      item.ticks += 1;
      if (item.isTest && item.ticks >= 2) {
        // 每个测试会话只判定一次：第一个会话失败、后续复测通过。
        if (!testVerdicts.has(sessionId)) {
          testVerdicts.set(sessionId, failFirst && testVerdicts.size === 0 ? FAIL : PASS);
        }
        return { ...base(sessionId, item.profile), status: "completed", result: testVerdicts.get(sessionId) };
      }
      const status = item.ticks >= 2 ? "completed" : "running";
      return { ...base(sessionId, item.profile), status, ...(status === "completed" ? { result: "done" } : {}) };
    }),
  };
}

async function settle(id, deps, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const mission = await getMission(id, deps);
    if (mission && ["complete", "partial", "error", "interrupted", "stopped"].includes(mission.status)) return mission;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("settle timeout");
}

test("reuse: same-profile follow-up work resumes the member session", async () => {
  const deps = makeDeps();
  const mission = await startMission({ goal: "g", cwd: "/p" }, deps);
  await settle(mission.id, deps);

  assert.ok(deps.calls.dispatch.length >= 1, "develop task dispatched");
  assert.ok(deps.calls.resume.length >= 1, "follow-up resumed instead of creating a new session");
  assert.equal(deps.calls.resume[0].sessionId, deps.calls.dispatch[0].sessionId);

  const final = await getMission(mission.id, deps);
  assert.equal(final.memberSessions?.["general-purpose"], deps.calls.dispatch[0].sessionId);
});

test("reuse: parallel same-profile tasks each create their own session", async () => {
  const deps = makeDeps({
    failFirst: false,
    tasks: [
      { description: "a", task: "ta", profile: "general-purpose" },
      { description: "b", task: "tb", profile: "general-purpose" },
    ],
  });
  const mission = await startMission({ goal: "g", cwd: "/p" }, deps);
  await settle(mission.id, deps);

  assert.ok(deps.calls.dispatch.length >= 2, "both tasks dispatched");
  assert.equal(deps.calls.resume.length, 0, "parallel tasks are not merged into one session");
});
