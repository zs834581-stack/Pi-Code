import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assignProfile,
  buildTaskPlan,
  deriveMissionStatus,
  fallbackDecompose,
  formatMissionSummary,
  mergeRunsIntoTasks,
  parseDecomposition,
} from "./orchestrator.ts";

const PROFILES = ["general-purpose", "explore", "plan", "code-reviewer"];

test("parseDecomposition: bare array with profiles", () => {
  const text = 'Here is the plan:\n[{"description":"review code","task":"Review the payment module","profile":"code-reviewer"},{"description":"write tests","task":"Write unit tests","profile":"test-writer"}]';
  const tasks = parseDecomposition(text, PROFILES);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].profile, "code-reviewer");
  // test-writer not available → assigned by round-robin
  assert.ok(PROFILES.includes(tasks[1].profile));
  assert.equal(tasks[0].task, "Review the payment module");
});

test("parseDecomposition: {tasks:[...]} wrapper and subtasks key", () => {
  assert.equal(parseDecomposition('{"tasks":[{"task":"a"},{"task":"b"}]}', PROFILES).length, 2);
  assert.equal(parseDecomposition('{"subtasks":[{"task":"x"}]}', PROFILES).length, 1);
});

test("parseDecomposition: invalid / empty returns [] (never throws)", () => {
  assert.deepEqual(parseDecomposition("", PROFILES), []);
  assert.deepEqual(parseDecomposition("no json here", PROFILES), []);
  assert.deepEqual(parseDecomposition("{broken", PROFILES), []);
  assert.deepEqual(parseDecomposition('{"foo":1}', PROFILES), []);
  assert.deepEqual(parseDecomposition("null", PROFILES), []);
});

test("parseDecomposition: respects maxTasks", () => {
  const text = JSON.stringify([1, 2, 3, 4, 5].map((i) => ({ task: `task ${i}` })));
  assert.equal(parseDecomposition(text, PROFILES, 3).length, 3);
});

test("assignProfile round-robins across profiles", () => {
  assert.equal(assignProfile(0, PROFILES), "general-purpose");
  assert.equal(assignProfile(1, PROFILES), "explore");
  assert.equal(assignProfile(4, PROFILES), "general-purpose");
  assert.equal(assignProfile(0, []), "general-purpose");
});

test("fallbackDecompose: splits bullet/numbered lines", () => {
  const goal = "1. Review the auth flow\n2. Add rate limiting\n3. Write docs";
  const tasks = fallbackDecompose(goal, PROFILES);
  assert.equal(tasks.length, 3);
  // 实现类子任务不再轮转到只读角色（explore/plan），统一落到可写角色。
  assert.equal(tasks[0].profile, "general-purpose");
  assert.equal(tasks[1].profile, "general-purpose");
  assert.equal(tasks[2].profile, "general-purpose");
});

test("fallbackDecompose: single atomic goal returns one overall task", () => {
  const tasks = fallbackDecompose("Fix the login bug", PROFILES);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].description, "整体执行");
});

test("buildTaskPlan: explicit wins over llm and fallback", () => {
  const plan = buildTaskPlan({
    goal: "some goal",
    explicitTasks: [{ task: "explicit one", profile: "plan" }],
    availableProfiles: PROFILES,
  }, [{ description: "llm", task: "llm task", profile: "explore" }]);
  assert.equal(plan.source, "explicit");
  assert.equal(plan.tasks[0].task, "explicit one");
  assert.equal(plan.tasks[0].profile, "plan");
});

test("buildTaskPlan: llm when no explicit", () => {
  const plan = buildTaskPlan({ goal: "g", availableProfiles: PROFILES }, [
    { description: "llm", task: "llm task", profile: "explore" },
  ]);
  assert.equal(plan.source, "llm");
  assert.equal(plan.tasks.length, 1);
});

test("buildTaskPlan: fallback when neither", () => {
  const plan = buildTaskPlan({ goal: "a\nb", availableProfiles: PROFILES });
  assert.equal(plan.source, "fallback");
  assert.equal(plan.tasks.length, 2);
});

function state(status) {
  return { id: "x", description: "d", profile: "p", sessionId: "s", status };
}

test("deriveMissionStatus: honest states", () => {
  assert.equal(deriveMissionStatus([]), "error");
  assert.equal(deriveMissionStatus([state("running"), state("completed")]), "running");
  assert.equal(deriveMissionStatus([state("not-started")]), "running");
  assert.equal(deriveMissionStatus([state("completed"), state("completed")]), "complete");
  assert.equal(deriveMissionStatus([state("completed"), state("failed")]), "partial");
  assert.equal(deriveMissionStatus([state("completed"), state("aborted")]), "partial");
});

test("mergeRunsIntoTasks: updates by sessionId, ignores unknown", () => {
  const tasks = [state("queued")];
  const merged = mergeRunsIntoTasks(tasks, [{
    sessionId: "s", status: "completed", result: "done",
    parentSessionId: "p", parentToolCallId: "c", profile: "p", description: "d",
    task: "t", runInBackground: true, createdAt: "now",
  }]);
  assert.equal(merged[0].status, "completed");
  assert.equal(merged[0].result, "done");
});

test("formatMissionSummary: keeps failure honest", () => {
  const mission = {
    id: "m", goal: "g", cwd: "c", status: "partial", createdAt: "now",
    decomposition: "llm", summary: "",
    tasks: [
      { id: "1", description: "ok task", profile: "p", sessionId: "s1", status: "completed", result: "all good" },
      { id: "2", description: "bad task", profile: "p", sessionId: "s2", status: "failed", error: "boom" },
    ],
  };
  const text = formatMissionSummary(mission);
  assert.match(text, /\[completed\]/);
  assert.match(text, /\[failed\]/);
  assert.match(text, /boom/);
  assert.match(text, /拆解来源：llm/);
});
