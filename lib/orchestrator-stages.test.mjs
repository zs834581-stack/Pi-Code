import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { DEFAULT_STAGE_SPECS, resolveStages, parseStageSpecs, buildGateTask } = await jiti.import("./orchestrator-stages.ts");

test("stages: default is develop then test", () => {
  assert.deepEqual(resolveStages().map((stage) => stage.kind), ["develop", "test"]);
  assert.deepEqual(resolveStages([]).map((stage) => stage.kind), ["develop", "test"]);
  assert.equal(DEFAULT_STAGE_SPECS.length, 2);
});

test("stages: parse text with types, done-when and manual gate", () => {
  const specs = parseStageSpecs("设计评审 | gate | 文档含数据模型 | manual\n实现 | develop\n验收 | test | 所有用例通过");
  assert.equal(specs.length, 3);
  assert.deepEqual(specs[0], {
    id: "stage-1",
    name: "设计评审",
    kind: "gate",
    doneWhen: "文档含数据模型",
    gate: "manual",
  });
  assert.equal(specs[1].kind, "develop");
  assert.equal(specs[1].doneWhen, undefined);
  assert.equal(specs[2].kind, "test");
  assert.equal(specs[2].doneWhen, "所有用例通过");
});

test("stages: empty text returns undefined and unknown type falls back to develop", () => {
  assert.equal(parseStageSpecs("   "), undefined);
  assert.equal(parseStageSpecs("\n\n"), undefined);
  const specs = parseStageSpecs("x | weird");
  assert.equal(specs[0].kind, "develop");
  assert.equal(specs[0].gate, undefined);
});

test("stages: gate task carries criteria and the output contract", () => {
  const mission = {
    id: "m1",
    tasks: [
      { id: "t1", description: "build api", profile: "general-purpose", sessionId: "c", status: "completed", result: "done" },
    ],
  };
  const task = buildGateTask(mission, { id: "g", name: "评审", kind: "gate", doneWhen: "文档齐全", gate: "auto" }, "general-purpose");
  assert.match(task.task, /文档齐全/);
  assert.match(task.task, /passed/);
  assert.match(task.task, /build api/);
  assert.equal(task.profile, "general-purpose");
  assert.equal(task.description, "验收：评审");
});
