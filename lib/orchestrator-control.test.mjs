import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { applyControlAction, canRevise, controlState } = await jiti.import("./orchestrator-control.ts");

function mission(overrides = {}) {
  return {
    id: "m1",
    goal: "g",
    cwd: "/p",
    status: "running",
    stage: "develop",
    createdAt: "2026-01-01T00:00:00.000Z",
    decomposition: "llm",
    tasks: [{ id: "t1", description: "d", profile: "general-purpose", sessionId: "c1", status: "completed" }],
    summary: "",
    testRounds: 0,
    maxTestRounds: 3,
    autoCommit: true,
    control: { state: "running", revision: 0 },
    ...overrides,
  };
}

test("control: pause moves running to paused and resume restores", () => {
  const m = mission();
  assert.equal(controlState(m), "running");
  assert.equal(applyControlAction(m, "pause").changed, true);
  assert.equal(m.control.state, "paused");
  assert.ok(m.control.pausedAt);
  assert.equal(applyControlAction(m, "pause").error, "not_running");
  assert.equal(applyControlAction(m, "resume").changed, true);
  assert.equal(m.control.state, "running");
  assert.equal(m.control.pausedAt, undefined);
});

test("control: stop sets stopping once", () => {
  const m = mission();
  assert.equal(applyControlAction(m, "stop").changed, true);
  assert.equal(m.control.state, "stopping");
  assert.equal(applyControlAction(m, "stop").error, "already_stopping");
});

test("control: revise requires paused develop with no pending tasks", () => {
  const running = mission();
  assert.equal(applyControlAction(running, "revise").error, "revise_needs_pause");

  const paused = mission({ control: { state: "paused", revision: 0 } });
  assert.equal(canRevise(paused), true);
  assert.equal(applyControlAction(paused, "revise").changed, true);

  const wrongStage = mission({ stage: "test", control: { state: "paused", revision: 0 } });
  assert.equal(applyControlAction(wrongStage, "revise").error, "revise_needs_develop");

  const pending = mission({
    control: { state: "paused", revision: 0 },
    tasks: [{ id: "t1", description: "d", profile: "p", sessionId: "c", status: "running" }],
  });
  assert.equal(applyControlAction(pending, "revise").error, "revise_needs_idle");
  assert.equal(canRevise(pending), false);
});

test("control: finished missions reject every action", () => {
  for (const status of ["complete", "partial", "error", "interrupted", "stopped"]) {
    const m = mission({ status });
    assert.equal(applyControlAction(m, "pause").error, "mission_already_finished");
    assert.equal(applyControlAction(m, "resume").error, "mission_already_finished");
    assert.equal(applyControlAction(m, "stop").error, "mission_already_finished");
    assert.equal(applyControlAction(m, "revise").error, "mission_already_finished");
  }
});

test("control: legacy mission without control field defaults to running", () => {
  const m = mission({ control: undefined });
  assert.equal(controlState(m), "running");
  assert.equal(applyControlAction(m, "pause").changed, true);
  assert.equal(m.control.revision, 0);
});
