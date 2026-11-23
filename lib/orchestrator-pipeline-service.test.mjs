import "./orchestrator-test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { startMission, getMission, confirmMissionCommit } = await jiti.import("./orchestrator-service.ts");

function makeDeps({ testVerdicts, autoCommit = true } = {}) {
  let seq = 0;
  let testIndex = 0;
  const pending = new Map();
  const dispatched = [];
  const commits = [];

  const deps = {
    pollIntervalMs: 1,
    listProfiles: () => ["general-purpose", "code-reviewer", "tester"],
    decompose: async () => [
      { description: "实现后端", task: "实现支付后端", profile: "general-purpose" },
      { description: "实现前端", task: "实现支付前端", profile: "general-purpose" },
    ],
    listExternalAgents: () => [],
    createRootSession: async () => ({ sessionId: "root-1", parentContext: {} }),
    dispatch: async ({ task }) => {
      const sessionId = `s-${seq++}`;
      dispatched.push({ sessionId, profile: task.profile, task: task.task });
      let result;
      if (task.profile === "tester" || /测试与验收/.test(task.description)) {
        result = testVerdicts[Math.min(testIndex++, testVerdicts.length - 1)];
      } else {
        result = `done: ${task.description}`;
      }
      pending.set(sessionId, { result, ticks: 0, profile: task.profile });
      return { sessionId };
    },
    collect: async () => [...pending.entries()].map(([sessionId, item]) => {
      item.ticks += 1;
      const status = item.ticks >= 2 ? "completed" : "running";
      return {
        sessionId,
        parentSessionId: "root-1",
        parentToolCallId: "c",
        profile: item.profile,
        description: "d",
        task: "t",
        runInBackground: true,
        createdAt: new Date().toISOString(),
        status,
        ...(status === "completed" ? { result: item.result } : {}),
      };
    }),
    commit: async (cwd, message) => {
      commits.push({ cwd, message });
      return autoCommit ? { sha: "abc123" } : { skipped: true };
    },
  };
  return { deps, dispatched, commits };
}

async function waitSettled(id) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const mission = await getMission(id);
    if (mission && (mission.stage === "done" || mission.stage === "failed")) return mission;
    await new Promise((r) => setTimeout(r, 5));
  }
  return getMission(id);
}

const FAIL_ROUND = JSON.stringify({ passed: false, summary: "有缺陷", issues: [{ taskIndex: 1, description: "后端缺少签名校验" }] });
const PASS_ROUND = JSON.stringify({ passed: true, summary: "全部通过", issues: [] });

test("pipeline: develop → test fail → fix → retest pass → commit", async () => {
  const { deps, dispatched, commits } = makeDeps({ testVerdicts: [FAIL_ROUND, PASS_ROUND] });
  const started = await startMission({ goal: "实现支付模块", cwd: "D:/demo", autoCommit: true }, deps);
  const mission = await waitSettled(started.id);

  assert.equal(mission.stage, "done");
  assert.equal(mission.status, "complete");
  assert.equal(mission.testRounds, 2);
  assert.equal(mission.testReport.passed, true);
  assert.equal(commits.length, 1);
  assert.equal(mission.commit.status, "committed");
  assert.equal(mission.commit.sha, "abc123");

  // 2 个开发 + 1 个修复 + 2 次测试
  assert.equal(mission.tasks.filter((t) => (t.kind ?? "develop") === "develop").length, 2);
  const fixes = mission.tasks.filter((t) => t.kind === "fix");
  assert.equal(fixes.length, 1);
  assert.match(fixes[0].task, /后端缺少签名校验/);
  assert.equal(dispatched.filter((d) => d.profile === "tester").length, 2);
});

test("pipeline: autoCommit=false leaves commit pending until confirmed", async () => {
  const { deps, commits } = makeDeps({ testVerdicts: [PASS_ROUND] });
  const started = await startMission({ goal: "实现支付模块", cwd: "D:/demo", autoCommit: false }, deps);
  const mission = await waitSettled(started.id);
  assert.equal(mission.commit.status, "pending");
  assert.equal(commits.length, 0);

  const confirmed = await confirmMissionCommit(mission.id, deps);
  assert.equal(confirmed.commit.status, "committed");
  assert.equal(commits.length, 1);
});

test("pipeline: exhausted test rounds ends failed without commit", async () => {
  const { deps, commits } = makeDeps({ testVerdicts: [FAIL_ROUND] });
  const started = await startMission({ goal: "实现支付模块", cwd: "D:/demo", maxTestRounds: 2 }, deps);
  const mission = await waitSettled(started.id);
  assert.equal(mission.stage, "failed");
  assert.equal(mission.status, "partial");
  assert.equal(mission.testRounds, 2);
  assert.equal(commits.length, 0);
  // 只在"后面还有一轮可测"时才修复：第 2 轮失败已无下一轮，故只有 1 条修复任务。
  assert.equal(mission.tasks.filter((t) => t.kind === "fix").length, 1);
});

test("pipeline: skipped commit is reported skipped, not failed", async () => {
  const { deps } = makeDeps({ testVerdicts: [PASS_ROUND] });
  deps.commit = async () => ({ skipped: true, error: "没有可提交的改动" });
  const started = await startMission({ goal: "实现支付模块", cwd: "D:/demo" }, deps);
  const mission = await waitSettled(started.id);
  assert.equal(mission.stage, "done");
  assert.equal(mission.commit.status, "skipped");
});

test("pipeline: test role prefers an executor profile over plan", async () => {
  const { deps, dispatched } = makeDeps({ testVerdicts: [PASS_ROUND] });
  deps.listProfiles = () => ["plan", "explore", "general-purpose"];
  const started = await startMission({ goal: "实现支付模块", cwd: "D:/demo" }, deps);
  await waitSettled(started.id);
  const tester = dispatched.find((item) => /测试 Agent/.test(item.task));
  assert.equal(tester.profile, "general-purpose");
});

test("pipeline: explicit tasks and test profile respected", async () => {
  const { deps, dispatched } = makeDeps({ testVerdicts: [PASS_ROUND] });
  const started = await startMission({
    goal: "实现支付模块",
    cwd: "D:/demo",
    tasks: [{ description: "只做后端", task: "实现后端", profile: "code-reviewer" }],
    testProfile: "tester",
  }, deps);
  await waitSettled(started.id);
  assert.equal(dispatched[0].profile, "code-reviewer");
  assert.equal(dispatched[1].profile, "tester");
});
