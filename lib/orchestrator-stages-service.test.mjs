import "./orchestrator-test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { startMission, getMission, setMissionControl } = await jiti.import("./orchestrator-service.ts");

const PASS = JSON.stringify({ passed: true, summary: "ok", issues: [] });

/** 子任务与测试都在两轮轮询后完成，便于快速走完阶段。 */
function makeDeps({ testVerdict = PASS } = {}) {
  const pending = new Map();
  let seq = 0;
  return {
    pollIntervalMs: 5,
    missionDeadlineMs: 30_000,
    listProfiles: () => ["general-purpose"],
    decompose: async () => [{ description: "d1", task: "t1", profile: "general-purpose" }],
    listExternalAgents: () => [],
    commit: async () => ({ sha: "abc123" }),
    createRootSession: async () => ({ sessionId: "root-1", parentContext: {} }),
    dispatch: async ({ task }) => {
      const sessionId = `c-${seq++}`;
      const isTest = /测试与验收|验收：/.test(task.description);
      pending.set(sessionId, { profile: task.profile, result: isTest ? testVerdict : "result", ticks: 0 });
      return { sessionId };
    },
    collect: async () => [...pending.entries()].map(([sessionId, item]) => {
      item.ticks += 1;
      const status = item.ticks >= 2 ? "completed" : "running";
      return {
        sessionId,
        status,
        ...(status === "completed" ? { result: item.result } : {}),
        parentSessionId: "root-1",
        parentToolCallId: "c",
        profile: item.profile,
        description: "d",
        task: "t",
        runInBackground: true,
        createdAt: new Date().toISOString(),
      };
    }),
  };
}

async function waitFor(predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("waitFor timeout");
}

test("stages service: custom two-stage mission completes and commits", async () => {
  const deps = makeDeps();
  const mission = await startMission({
    goal: "g",
    cwd: "/p",
    stages: [
      { id: "s1", name: "实现", kind: "develop" },
      { id: "s2", name: "测试", kind: "test" },
    ],
  }, deps);

  assert.equal(mission.stages.length, 2);
  await waitFor(async () => ["complete", "partial", "error"].includes((await getMission(mission.id, deps))?.status));
  const final = await getMission(mission.id, deps);
  assert.equal(final.status, "complete");
  assert.equal(final.commit.status, "committed");
  assert.equal(final.stageIndex, 1);
});

test("stages service: manual gate pauses and resumes as confirmation", async () => {
  const deps = makeDeps();
  const mission = await startMission({
    goal: "g",
    cwd: "/p",
    stages: [
      { id: "s1", name: "实现", kind: "develop" },
      { id: "s2", name: "人工验收", kind: "gate", gate: "manual" },
    ],
  }, deps);

  await waitFor(async () => {
    const current = await getMission(mission.id, deps);
    return current?.waitingGate === "人工验收" && current?.control?.state === "paused";
  });

  const waiting = await getMission(mission.id, deps);
  assert.equal(waiting.stage, "gate");
  assert.equal(waiting.status, "running");

  setMissionControl(mission.id, "resume");
  await waitFor(async () => ["complete", "partial", "error"].includes((await getMission(mission.id, deps))?.status));

  const final = await getMission(mission.id, deps);
  // 没有 test 阶段时不自动提交，但也不谎报失败。
  assert.equal(final.stage, "done");
  assert.equal(final.status, "partial");
  assert.equal(final.waitingGate, undefined);
});

test("stages service: auto gate dispatches an acceptance agent", async () => {
  const deps = makeDeps();
  const mission = await startMission({
    goal: "g",
    cwd: "/p",
    stages: [
      { id: "s1", name: "实现", kind: "develop" },
      { id: "s2", name: "验收", kind: "gate", doneWhen: "接口可用", gate: "auto" },
    ],
  }, deps);

  await waitFor(async () => ["complete", "partial", "error"].includes((await getMission(mission.id, deps))?.status));
  const final = await getMission(mission.id, deps);
  assert.equal(final.testReport?.passed, true);
  assert.equal(final.status, "partial"); // 无 test 阶段 → 不自动提交
  assert.equal(final.stage, "done");
});
