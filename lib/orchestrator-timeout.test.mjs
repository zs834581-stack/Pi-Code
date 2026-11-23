import "./orchestrator-test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const svc = await jiti.import("./orchestrator-service.ts");

/** 最小依赖：派发成功、但回收永远拿不到完成状态。 */
function stallingDeps() {
  return {
    createRootSession: async () => ({
      sessionId: "root-1",
      parentContext: { sessionManager: { getSessionId: () => "root-1" } },
    }),
    dispatch: async ({ index }) => ({ sessionId: `s-${index}` }),
    collect: async () => [],
    listProfiles: () => ["general-purpose"],
    pollIntervalMs: 10,
    missionDeadlineMs: 120,
  };
}

test("mission deadline marks still-pending tasks as failed", async () => {
  const deps = stallingDeps();
  const mission = await svc.startMission({
    goal: "写一个永远不返回结果的任务",
    cwd: "D:/tmp-timeout",
    tasks: [{ task: "写文件", profile: "general-purpose" }],
    maxTestRounds: 1,
  }, deps);

  let final = null;
  for (let i = 0; i < 200; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const current = await svc.getMission(mission.id, deps);
    if (current && (current.stage === "failed" || current.stage === "done")) {
      final = current;
      break;
    }
  }

  assert.ok(final, "mission should settle instead of hanging");
  assert.equal(final.stage, "failed");
  const dev = final.tasks.find((task) => (task.kind ?? "develop") === "develop");
  assert.ok(dev, "develop task exists");
  assert.equal(dev.status, "failed", "pending task must not stay running");
  assert.match(dev.error ?? "", /超时/);
  // 未完成就不能当成功：不该产生提交
  assert.notEqual(final.commit?.status, "committed");
});
