import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCommitMessage,
  buildFixTasks,
  buildTestPlanTask,
  canRetryTest,
  formatMissionSummary,
  mapIssuesToTasks,
  parseTestVerdict,
} from "./orchestrator.ts";

const task = (id, description, profile = "general-purpose", extra = {}) => ({
  id, description, profile, sessionId: `s-${id}`, status: "completed", result: `result-${id}`, ...extra,
});

const mission = (overrides = {}) => ({
  id: "orch-1",
  goal: "实现支付模块前后端并联调",
  cwd: "D:/demo",
  status: "running",
  stage: "test",
  createdAt: "2026-11-21T00:00:00.000Z",
  decomposition: "llm",
  tasks: [
    task("t1", "实现支付后端"),
    task("t2", "实现支付前端"),
    task("t3", "写迁移说明", "explore"),
  ],
  summary: "",
  testRounds: 1,
  maxTestRounds: 3,
  autoCommit: true,
  ...overrides,
});

test("parseTestVerdict: JSON pass with no issues", () => {
  const r = parseTestVerdict('{"passed":true,"summary":"all green","issues":[]}', 2);
  assert.equal(r.passed, true);
  assert.equal(r.round, 2);
  assert.equal(r.issues.length, 0);
  assert.equal(r.summary, "all green");
});

test("parseTestVerdict: JSON fail keeps issues and task indexes", () => {
  const r = parseTestVerdict('{"passed":false,"summary":"broken","issues":[{"taskIndex":1,"description":"后端缺少签名校验"},{"taskIndex":2,"description":"前端未处理失败态"}]}', 1);
  assert.equal(r.passed, false);
  assert.equal(r.issues.length, 2);
  assert.equal(r.issues[0].taskIndex, 1);
  assert.match(r.issues[0].description, /签名/);
});

test("parseTestVerdict: passed true but issues present is treated as fail", () => {
  const r = parseTestVerdict('{"passed":true,"issues":[{"description":"still broken"}]}', 1);
  assert.equal(r.passed, false);
  assert.equal(r.issues.length, 1);
});

test("parseTestVerdict: JSON wrapped in prose", () => {
  const r = parseTestVerdict('Here is the result:\n{"passed":false,"issues":["x"]}\nDone.', 1);
  assert.equal(r.passed, false);
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0].description, "x");
});

test("parseTestVerdict: keyword fallback pass", () => {
  assert.equal(parseTestVerdict("所有测试通过，构建成功", 1).passed, true);
});

test("parseTestVerdict: keyword fallback fail", () => {
  assert.equal(parseTestVerdict("tests failed: 3 errors", 1).passed, false);
});

test("parseTestVerdict: rate limit is unavailable, not a product failure", () => {
  const r = parseTestVerdict('429: {"code":"","message":"You have reached the API rate limit for free users."}', 1);
  assert.equal(r.unavailable, true);
  assert.equal(r.passed, false);
  assert.equal(r.issues.length, 0);
});

test("parseTestVerdict: a JSON verdict is honored even if text mentions 503", () => {
  const r = parseTestVerdict('{"passed":true,"summary":"handled the 503 path","issues":[]}', 1);
  assert.equal(r.passed, true);
  assert.notEqual(r.unavailable, true);
});

test("parseTestVerdict: unparsable defaults to fail (never lie about success)", () => {
  const r = parseTestVerdict("嗯……我觉得还行吧", 1);
  assert.equal(r.passed, false);
  assert.ok(r.issues.length > 0);
});

test("mapIssuesToTasks: by index, by id, by description, fallback", () => {
  const tasks = [task("t1", "实现支付后端"), task("t2", "实现支付前端"), task("t3", "写迁移说明")];
  const mapped = mapIssuesToTasks([
    { description: "a", taskIndex: 2 },
    { description: "b", taskId: "t3" },
    { description: "实现支付后端有问题" },
    { description: "完全无关的问题" },
  ], tasks);
  assert.equal(mapped[0].task.id, "t2");
  assert.equal(mapped[1].task.id, "t3");
  assert.equal(mapped[2].task.id, "t1");
  assert.equal(mapped[3].task.id, "t1"); // fallback to first develop task
});

test("mapIssuesToTasks: prefers develop tasks over fix tasks", () => {
  const tasks = [
    task("t1", "实现后端"),
    task("f1", "修复：后端", "general-purpose", { kind: "fix", fixFor: "t1" }),
  ];
  const mapped = mapIssuesToTasks([{ description: "实现后端问题" }], tasks);
  assert.equal(mapped[0].task.id, "t1");
});

test("buildFixTasks: one task per issue, keeps original profile", () => {
  const m = mission({ testReport: { passed: false, summary: "", round: 1, issues: [
    { description: "后端缺签名", taskIndex: 1 },
    { description: "前端无失败态", taskIndex: 2 },
  ] } });
  const fixes = buildFixTasks(m, 1);
  assert.equal(fixes.length, 2);
  assert.equal(fixes[0].profile, "general-purpose");
  assert.equal(fixes[0].kind, "fix");
  assert.equal(fixes[0].fixFor, "t1");
  assert.match(fixes[0].task, /后端缺签名/);
  assert.match(fixes[0].task, /原任务：实现支付后端/);
  assert.ok(fixes[0].id.startsWith("orch-1-fix-r1-"));
});

test("buildTestPlanTask: includes goal, outputs and JSON contract", () => {
  const plan = buildTestPlanTask(mission(), 2, "code-reviewer");
  assert.equal(plan.profile, "code-reviewer");
  assert.match(plan.task, /实现支付模块前后端并联调/);
  assert.match(plan.task, /实现支付后端/);
  assert.match(plan.task, /"passed"/);
  assert.match(plan.task, /第 2 轮/);
});

test("canRetryTest: bounded by maxTestRounds", () => {
  assert.equal(canRetryTest({ testRounds: 1, maxTestRounds: 3 }), true);
  assert.equal(canRetryTest({ testRounds: 3, maxTestRounds: 3 }), false);
});

test("buildCommitMessage: single-line subject + metadata", () => {
  const msg = buildCommitMessage(mission());
  const [subject] = msg.split("\n");
  assert.ok(subject.startsWith("feat: "));
  assert.ok(subject.length <= 80);
  assert.match(msg, /test rounds: 1/);
});

test("formatMissionSummary: includes stage, test and commit", () => {
  const m = mission({
    stage: "done",
    status: "complete",
    testReport: { passed: true, summary: "ok", issues: [], round: 2 },
    commit: { status: "committed", message: "m", sha: "abcdef123456" },
  });
  const text = formatMissionSummary(m);
  assert.match(text, /阶段：done/);
  assert.match(text, /测试（第 2 轮）：通过/);
  assert.match(text, /提交：committed/);
});
