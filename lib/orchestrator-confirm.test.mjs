import "./orchestrator-test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const svc = await jiti.import("./orchestrator-service.ts");
const { commitAll } = await jiti.import("./git-commit.ts");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function hasGit() {
  try {
    execFileSync("git", ["--version"], { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

/** 派发即完成：开发任务写一个文件，测试任务回一个通过的 JSON 结论。 */
function instantDeps(dir, collected) {
  let counter = 0;
  return {
    createRootSession: async () => ({
      sessionId: "root-1",
      parentContext: { sessionManager: { getSessionId: () => "root-1" } },
    }),
    dispatch: async ({ task }) => {
      const sessionId = `s-${++counter}`;
      if (!/测试与验收/.test(task.description)) writeFileSync(join(dir, "out.txt"), "done\n");
      collected.set(sessionId, task);
      return { sessionId };
    },
    collect: async () => [...collected.entries()].map(([sessionId, task]) => ({
      sessionId,
      sessionPath: "",
      parentSessionId: "root-1",
      parentToolCallId: "x",
      profile: task.profile,
      description: task.description,
      task: task.task,
      runInBackground: true,
      status: "completed",
      createdAt: new Date().toISOString(),
      result: /测试与验收/.test(task.description)
        ? '{"passed":true,"summary":"ok","issues":[]}'
        : "done",
    })),
    listProfiles: () => ["general-purpose"],
    commit: (cwd, message) => commitAll(cwd, message),
    pollIntervalMs: 10,
    missionDeadlineMs: 20000,
  };
}

async function waitSettled(id, deps) {
  for (let i = 0; i < 300; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const current = await svc.getMission(id, deps);
    if (current && (current.stage === "failed" || current.stage === "done")) return current;
  }
  return null;
}

test("manual commit: mission stops at pending, then confirm creates the commit", { skip: !hasGit() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-confirm-"));
  try {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "t@example.com"]);
    git(dir, ["config", "user.name", "T"]);

    const collected = new Map();
    const deps = instantDeps(dir, collected);
    const mission = await svc.startMission({
      goal: "写一个文件",
      cwd: dir,
      tasks: [{ task: "写 out.txt", profile: "general-purpose" }],
      autoCommit: false,
      maxTestRounds: 1,
    }, deps);

    const settled = await waitSettled(mission.id, deps);
    assert.ok(settled, "mission should settle");
    assert.equal(settled.stage, "done");
    assert.equal(settled.status, "complete", "pending confirm is not a failure");
    assert.equal(settled.commit?.status, "pending");
    // 还没提交：仓库里没有 commit
    let log = "";
    try { log = git(dir, ["log", "--oneline"]); } catch { log = ""; }
    assert.equal(log.trim(), "", "nothing should be committed before confirmation");

    const confirmed = await svc.confirmMissionCommit(mission.id, deps);
    assert.ok(confirmed);
    assert.equal(confirmed.commit?.status, "committed");
    assert.match(confirmed.commit?.sha ?? "", /^[0-9a-f]{7,40}$/);
    assert.equal(confirmed.status, "complete");
    const after = git(dir, ["log", "--oneline"]).trim();
    assert.equal(after.split("\n").length, 1, "exactly one commit");
    // 文件确实被提交了
    assert.match(git(dir, ["show", "--stat", "--oneline", "HEAD"]), /out\.txt/);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 Windows 文件锁 */ }
  }
});

test("confirm is a no-op when there is nothing pending", { skip: !hasGit() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orch-confirm2-"));
  try {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "t@example.com"]);
    git(dir, ["config", "user.name", "T"]);
    const collected = new Map();
    const deps = instantDeps(dir, collected);
    const mission = await svc.startMission({
      goal: "写一个文件",
      cwd: dir,
      tasks: [{ task: "写 out.txt", profile: "general-purpose" }],
      autoCommit: true,
      maxTestRounds: 1,
    }, deps);
    const settled = await waitSettled(mission.id, deps);
    assert.equal(settled?.commit?.status, "committed");
    const again = await svc.confirmMissionCommit(mission.id, deps);
    assert.equal(again?.commit?.status, "committed", "second confirm does not re-commit");
    assert.equal(git(dir, ["log", "--oneline"]).trim().split("\n").length, 1);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 Windows 文件锁 */ }
  }
});
