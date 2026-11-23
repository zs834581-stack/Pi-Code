import "./orchestrator-test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { startMission, getMission, setMissionControl } = await jiti.import("./orchestrator-service.ts");

/** 子任务永远停在 running：用来观察"长时间无进展"的标记。 */
function makeDeps(nudgeAfterMs) {
  const pending = new Map();
  let seq = 0;
  return {
    pollIntervalMs: 5,
    missionDeadlineMs: 30_000,
    nudgeAfterMs,
    listProfiles: () => ["general-purpose"],
    decompose: async () => [{ description: "d1", task: "t1", profile: "general-purpose" }],
    listExternalAgents: () => [],
    commit: async () => ({ sha: "abc" }),
    createRootSession: async () => ({ sessionId: "root-1", parentContext: {} }),
    dispatch: async ({ task }) => {
      const sessionId = `c-${seq++}`;
      pending.set(sessionId, { profile: task.profile });
      return { sessionId };
    },
    collect: async () => [...pending.entries()].map(([sessionId, item]) => ({
      sessionId,
      status: "running",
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

async function stopAndSettle(id, deps) {
  setMissionControl(id, "stop");
  await waitFor(async () => {
    const mission = await getMission(id, deps);
    return mission?.status === "stopped" || mission?.status === "error";
  });
}

test("nudge: marks stalled when a running task makes no progress", async () => {
  const deps = makeDeps(20);
  const mission = await startMission({ goal: "g", cwd: "/p" }, deps);

  await waitFor(async () => Boolean((await getMission(mission.id, deps))?.stalledAt));
  const stalled = await getMission(mission.id, deps);
  assert.match(stalled.stalledAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(stalled.status, "running");

  await stopAndSettle(mission.id, deps);
});
