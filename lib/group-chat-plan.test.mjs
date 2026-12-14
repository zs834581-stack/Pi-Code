import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { planMission } = await jiti.import("./orchestrator-service.ts");

function deps({ llmTasks } = {}) {
  let decomposeCalls = 0;
  return {
    calls: () => decomposeCalls,
    listProfiles: () => ["general-purpose", "explore", "code-reviewer"],
    decompose: async () => { decomposeCalls += 1; return llmTasks; },
    createRootSession: async () => { throw new Error("must NOT create session during planning"); },
    dispatch: async () => { throw new Error("must NOT dispatch during planning"); },
    collect: async () => [],
  };
}

test("planMission: only decomposes, never creates sessions or dispatches", async () => {
  const d = deps({ llmTasks: [
    { description: "review", task: "review payment module", profile: "code-reviewer" },
    { description: "tests", task: "write unit tests", profile: "general-purpose" },
  ] });
  const plan = await planMission({ goal: "审查支付模块并补测试", cwd: "D:/demo" }, d);
  assert.equal(plan.goal, "审查支付模块并补测试");
  assert.equal(plan.decomposition, "llm");
  assert.deepEqual(plan.availableProfiles, ["general-purpose", "explore", "code-reviewer"]);
  assert.equal(plan.tasks.length, 2);
  assert.equal(plan.tasks[0].profile, "code-reviewer");
  assert.equal(d.calls(), 1);
});

test("planMission: explicit tasks skip LLM and preserve roles", async () => {
  const d = deps({ llmTasks: [{ description: "should not be used", task: "x", profile: "explore" }] });
  const plan = await planMission({
    goal: "goal",
    cwd: "D:/demo",
    tasks: [
      { task: "do A", profile: "code-reviewer" },
      { task: "do B", profile: "explore" },
    ],
  }, d);
  assert.equal(plan.decomposition, "explicit");
  assert.deepEqual(plan.tasks.map((t) => t.profile), ["code-reviewer", "explore"]);
  assert.equal(d.calls(), 0); // explicit tasks never touch LLM
});

test("planMission: falls back to mechanical split when no LLM tasks", async () => {
  const d = deps({ llmTasks: undefined });
  const plan = await planMission({ goal: "审查代码\n补测试\n写文档", cwd: "D:/demo" }, d);
  assert.equal(plan.decomposition, "fallback");
  assert.equal(plan.tasks.length, 3);
});

test("planMission: rejects empty goal", async () => {
  await assert.rejects(() => planMission({ goal: "  ", cwd: "D:/demo" }, deps()), /goal is required/);
});
