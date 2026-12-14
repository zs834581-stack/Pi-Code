import "./orchestrator-test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { startMission, getMission, setMissionControl, reviseMission } = await jiti.import("./orchestrator-service.ts");

/** 子任务永远停在 running，用来观察暂停/停止对推进的影响。 */
function makeDeps() {
  const dispatched = [];
  const pending = new Map();
  let seq = 0;
  return {
    dispatched,
    pollIntervalMs: 5,
    missionDeadlineMs: 30_000,
    listProfiles: () => ["general-purpose"],
    decompose: async () => [
      { description: "d1", task: "t1", profile: "general-purpose" },
      { description: "d2", task: "t2", profile: "general-purpose" },
    ],
    listExternalAgents: () => [],
    commit: async () => ({ sha: "abc" }),
    createRootSession: async () => ({ sessionId: "root-1", parentContext: {} }),
    dispatch: async ({ task }) => {
      const sessionId = `c-${seq++}`;
      dispatched.push(sessionId);
      pending.set(sessionId, { profile: task.profile, status: "running" });
      return { sessionId };
    },
    collect: async () => [...pending.entries()].map(([sessionId, item]) => ({
      sessionId,
      status: item.status,
      parentSessionId: "root-1",
      parentToolCallId: "c",
      profile: item.profile,
      description: "d",
      task: "t",
      runInBackground: true,
      createdAt: new Date().toISOString(),
    })),
  };
}

async function waitFor(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("waitFor timeout");
}

/** 收尾：让挂起的 checkpoint 抛错退出，避免定时器把测试进程吊住。 */
async function stopAndSettle(id, deps) {
  setMissionControl(id, "stop");
  await waitFor(async () => {
    const mission = await getMission(id, deps);
    return mission?.status === "stopped" || mission?.status === "error";
  });
}

test("control service: pause then resume keeps the mission running", async () => {
  const deps = makeDeps();
  const mission = await startMission({ goal: "g", cwd: "/p" }, deps);
  await waitFor(() => deps.dispatched.length > 0);

  const paused = setMissionControl(mission.id, "pause");
  assert.ok("mission" in paused);
  assert.equal(paused.mission.control.state, "paused");
  assert.equal((await getMission(mission.id, deps)).status, "running");

  const resumed = setMissionControl(mission.id, "resume");
  assert.ok("mission" in resumed);
  assert.equal(resumed.mission.control.state, "running");

  await stopAndSettle(mission.id, deps);
});

test("control service: stop ends the mission as stopped", async () => {
  const deps = makeDeps();
  const mission = await startMission({ goal: "g", cwd: "/p" }, deps);
  await waitFor(() => deps.dispatched.length > 0);

  setMissionControl(mission.id, "stop");
  await waitFor(async () => (await getMission(mission.id, deps))?.status === "stopped");

  const final = await getMission(mission.id, deps);
  assert.equal(final.status, "stopped");
  assert.match(final.error ?? "", /停止/);
});

test("control service: revise rejects before pause and while tasks are pending", async () => {
  const deps = makeDeps();
  const mission = await startMission({ goal: "g", cwd: "/p" }, deps);
  await waitFor(() => deps.dispatched.length > 0);

  const beforePause = await reviseMission(mission.id, "new goal", deps);
  assert.equal(beforePause.error, "revise_needs_pause");

  setMissionControl(mission.id, "pause");
  const whilePending = await reviseMission(mission.id, "new goal", deps);
  assert.equal(whilePending.error, "revise_needs_idle");

  await stopAndSettle(mission.id, deps);
});

test("control service: unknown mission and empty goal are rejected", async () => {
  const deps = makeDeps();
  assert.equal(setMissionControl("nope", "pause").error, "mission_not_found");
  assert.equal((await reviseMission("nope", "x", deps)).error, "mission_not_found");
});
