import "./orchestrator-test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { startMission, getMission, listMissions } = await jiti.import("./orchestrator-service.ts");

const PASS = JSON.stringify({ passed: true, summary: "ok", issues: [] });

function makeDeps({ llmTasks, failIndex = -1, testVerdict = PASS, runStatus = "completed" } = {}) {
  const dispatched = [];
  const pending = new Map();
  let seq = 0;
  return {
    dispatched,
    pollIntervalMs: 1,
    listProfiles: () => ["general-purpose", "explore", "plan", "code-reviewer"],
    decompose: async () => llmTasks,
    listExternalAgents: () => [],
    commit: async () => ({ sha: "abc123" }),
    createRootSession: async () => ({ sessionId: "root-1", parentContext: {} }),
    dispatch: async ({ task, index }) => {
      const isTest = /测试与验收/.test(task.description);
      if (!isTest && index === failIndex) throw new Error("dispatch failed");
      const sessionId = `child-${seq++}`;
      dispatched.push({ task, index, sessionId, isTest });
      pending.set(sessionId, {
        profile: task.profile,
        result: isTest ? testVerdict : `result-${sessionId}`,
        ticks: 0,
      });
      return { sessionId };
    },
    collect: async () => [...pending.entries()].map(([sessionId, item]) => {
      item.ticks += 1;
      const status = runStatus === "running" ? "running" : (item.ticks >= 2 ? "completed" : "running");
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

async function settle(id, deps) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const mission = await getMission(id, deps);
    if (mission && (mission.stage === "done" || mission.stage === "failed")) return mission;
    await new Promise((r) => setTimeout(r, 5));
  }
  return getMission(id, deps);
}

test("startMission: explicit tasks skip LLM and dispatch in parallel", async () => {
  const deps = makeDeps();
  let decomposeCalled = false;
  deps.decompose = async () => { decomposeCalled = true; return undefined; };
  const mission = await startMission({
    goal: "do the thing", cwd: "/proj",
    tasks: [
      { task: "task one", profile: "explore" },
      { task: "task two", profile: "plan" },
    ],
  }, deps);
  assert.equal(decomposeCalled, false);
  assert.equal(mission.decomposition, "explicit");
  assert.equal(mission.tasks.length, 2);
  assert.equal(mission.tasks[0].profile, "explore");

  const final = await settle(mission.id, deps);
  assert.equal(final.status, "complete");
  assert.equal(final.stage, "done");
  assert.equal(final.tasks.filter((task) => (task.kind ?? "develop") === "develop").length, 2);
  // 2 个开发 + 1 个测试
  assert.equal(deps.dispatched.filter((item) => !item.isTest).length, 2);
  assert.equal(deps.dispatched.filter((item) => item.isTest).length, 1);
  assert.match(final.summary, /\[completed\]/);
});

test("startMission: LLM decomposition used when no explicit tasks", async () => {
  const deps = makeDeps({ llmTasks: [
    { description: "a", task: "LLM task A", profile: "code-reviewer" },
    { description: "b", task: "LLM task B", profile: "explore" },
  ] });
  const mission = await startMission({ goal: "g", cwd: "/proj" }, deps);
  assert.equal(mission.decomposition, "llm");
  assert.equal(mission.tasks.length, 2);
  const final = await settle(mission.id, deps);
  assert.equal(final.status, "complete");
});

test("startMission: fallback when LLM unavailable", async () => {
  const deps = makeDeps({ llmTasks: undefined });
  const mission = await startMission({ goal: "line one\nline two", cwd: "/proj" }, deps);
  assert.equal(mission.decomposition, "fallback");
  assert.equal(mission.tasks.length, 2);
  const final = await settle(mission.id, deps);
  assert.equal(final.status, "complete");
});

test("startMission: dispatch failure is not reported as complete", async () => {
  const deps = makeDeps({ failIndex: 1 });
  const mission = await startMission({
    goal: "g", cwd: "/proj",
    tasks: [{ task: "a" }, { task: "b" }],
  }, deps);
  const final = await settle(mission.id, deps);
  assert.equal(final.status, "partial");
  assert.equal(final.stage, "failed");
  assert.ok(!final.commit || final.commit.status !== "committed");
});

test("startMission: validation rejects empty goal/cwd", async () => {
  const deps = makeDeps();
  await assert.rejects(() => startMission({ goal: "", cwd: "/proj" }, deps), /goal is required/);
  await assert.rejects(() => startMission({ goal: "g", cwd: "" }, deps), /cwd is required/);
});

test("getMission returns null for unknown id", async () => {
  assert.equal(await getMission("does-not-exist", makeDeps()), null);
});

test("listMissions returns recorded missions", async () => {
  const before = listMissions().length;
  const deps = makeDeps();
  await startMission({ goal: "g", cwd: "/proj", tasks: [{ task: "a" }] }, deps);
  assert.ok(listMissions().length >= before + 1);
});
