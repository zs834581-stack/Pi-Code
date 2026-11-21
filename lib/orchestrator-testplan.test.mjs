import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildTestPlanTask,
  ensureDeveloperProfile,
  fallbackDecompose,
  mapIssuesToTasks,
  parseDecomposition,
} from "./orchestrator.ts";

/** 第二轮 mission：两个开发任务 + 上一轮留下的修复任务。 */
const mission = {
  id: "m1",
  goal: "创建 math.js 与 README",
  cwd: "D:/demo",
  status: "running",
  stage: "test",
  createdAt: new Date().toISOString(),
  decomposition: "explicit",
  tasks: [
    { id: "t1", description: "创建 math.js", profile: "dev", sessionId: "s1", status: "completed", kind: "develop" },
    { id: "t2", description: "创建 README", profile: "dev", sessionId: "s2", status: "completed", kind: "develop" },
    { id: "m1-fix-r1-1", description: "修复：math 缺少校验", profile: "dev", sessionId: "s3", status: "completed", kind: "fix" },
  ],
  summary: "",
  testRounds: 1,
  maxTestRounds: 3,
};

test("buildTestPlanTask: numbers only develop tasks, never the previous fixes", () => {
  const plan = buildTestPlanTask(mission, 2, "tester");
  assert.equal(plan.profile, "tester");
  // 两条开发产出都出现
  assert.ok(plan.task.includes("创建 math.js"));
  assert.ok(plan.task.includes("创建 README"));
  // 修复任务不参与测试编号（否则索引会与修复映射池错位）
  assert.ok(!plan.task.includes("修复：math 缺少校验"), "fix task must not be listed for the test agent");
  const numbered = plan.task.match(/^\d+\. \[/gm) ?? [];
  assert.equal(numbered.length, 2, "exactly two numbered develop entries");
});

test("buildTestPlanTask + mapIssuesToTasks: same pool, so taskIndex 2 hits the second develop task", () => {
  const mapped = mapIssuesToTasks([{ description: "README 内容缺失", taskIndex: 2 }], mission.tasks);
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].task.id, "t2");
});

test("buildTestPlanTask: falls back to all tasks when there is no develop task", () => {
  const onlyFix = { ...mission, tasks: [mission.tasks[2]] };
  const plan = buildTestPlanTask(onlyFix, 1, "tester");
  assert.ok(plan.task.includes("修复：math 缺少校验"));
});

test("ensureDeveloperProfile: read-only roles move to a writable one", () => {
  assert.equal(ensureDeveloperProfile("plan", ["plan", "explore", "general-purpose"]), "general-purpose");
  assert.equal(ensureDeveloperProfile("code-reviewer", ["code-reviewer", "dev-flash"]), "dev-flash");
  // 本来就是可写角色：原样返回
  assert.equal(ensureDeveloperProfile("dev-flash", ["plan", "dev-flash"]), "dev-flash");
  // 没有可写候选时保持原值，不阻断派发
  assert.equal(ensureDeveloperProfile("plan", ["plan", "explore"]), "plan");
});

test("parseDecomposition: implementation task assigned to a read-only profile is reassigned", () => {
  const raw = JSON.stringify({
    tasks: [{ description: "写测试", task: "创建 x.test.js 并运行", profile: "plan" }],
  });
  const tasks = parseDecomposition(raw, ["plan", "general-purpose"], 3);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].profile, "general-purpose");
});

test("fallbackDecompose: never assigns a read-only role to an implementation task", () => {
  const tasks = fallbackDecompose("创建 a;创建 b;创建 c", ["plan", "dev", "reviewer"], 3);
  assert.equal(tasks.length, 3);
  assert.ok(tasks.every((task) => task.profile === "dev"), "all fallback tasks go to the writable profile");
});

test("fallbackDecompose: keeps read-only roles for pure review tasks", () => {
  const tasks = fallbackDecompose("审查 a;审查 b", ["general-purpose", "explore"], 2);
  assert.equal(tasks[0].profile, "general-purpose");
  // "审查" 不是写意图：保留轮转到的只读角色
  assert.equal(tasks[1].profile, "explore");
});
