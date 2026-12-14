import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const gate = await jiti.import("./rsi-gate-auto.ts");

const POLICY = { minCases: 10, minAbsoluteGain: 0.05, maxRegressions: 0, minWinFraction: 0.3, minRuns: 3 };

test("a pool that already satisfies minCases is left untouched", () => {
  const result = gate.calibrateGate({ policy: POLICY, gateTasks: 12 });
  assert.equal(result.adjusted, false);
  assert.deepEqual(result.policy, POLICY);
});

test("a smaller pool lowers only minCases, never the quality lines", () => {
  const result = gate.calibrateGate({ policy: POLICY, gateTasks: 7 });
  assert.equal(result.adjusted, true);
  assert.equal(result.policy.minCases, 7);
  assert.equal(result.policy.minAbsoluteGain, 0.05);
  assert.equal(result.policy.maxRegressions, 0);
  assert.equal(result.policy.minRuns, 3);
  assert.equal(result.policy.minWinFraction, 0.3);
  assert.match(result.reason ?? "", /minCases 10/);
});

test("a pool below the hard floor keeps the configured bar instead of lowering it", () => {
  const result = gate.calibrateGate({ policy: POLICY, gateTasks: 4 });
  assert.equal(result.adjusted, false);
  assert.equal(result.policy.minCases, 10);
  assert.match(result.reason ?? "", /floor/);
});

test("an empty pool and the opt-out leave the policy unchanged", () => {
  assert.equal(gate.calibrateGate({ policy: POLICY, gateTasks: 0 }).adjusted, false);
  assert.equal(gate.calibrateGate({ policy: POLICY, gateTasks: 8, enabled: false }).adjusted, false);
});

test("the input policy is never mutated", () => {
  const original = { ...POLICY };
  gate.calibrateGate({ policy: original, gateTasks: 6 });
  assert.deepEqual(original, POLICY);
});

test("calibrations append to a bounded audit trail", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-gate-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  for (let index = 0; index < gate.GATE_AUDIT_MAX_LINES + 5; index += 1) {
    await gate.appendGateCalibration(dir, {
      policy: { ...POLICY, minCases: 7 },
      adjusted: true,
      gateTasks: 7,
      at: new Date(2026, 0, 1, 0, 0, index).toISOString(),
    });
  }
  const records = await gate.readGateCalibrations(dir);
  assert.equal(records.length, gate.GATE_AUDIT_MAX_LINES);
  assert.equal(records[records.length - 1].policy.minCases, 7);
});

test("re-basing never demands more wins than the round can score", () => {
  // The addressable pool used to be counted from the workspace contract while
  // `gateTasks` counted eval cases: an over-counted pool set a requirement above
  // what any round could ever win.
  const capped = gate.rebaseWinFraction({ policy: POLICY, gateTasks: 5, addressable: 40 });
  assert.equal(capped.required, 2, "30% of 5 scored cases, not 30% of 40 contract items");
  assert.deepEqual(capped.policy, POLICY, "a pool at or above the scored set changes nothing");

  const rebased = gate.rebaseWinFraction({ policy: POLICY, gateTasks: 20, addressable: 4 });
  assert.equal(rebased.required, 2);
  assert.equal(rebased.adjusted, true);
  assert.equal(rebased.policy.minWinFraction, 0.1, "2 wins out of 20 scored cases");
  assert.equal(rebased.policy.minAbsoluteGain, POLICY.minAbsoluteGain, "the gain line is untouched");
  assert.equal(rebased.policy.maxRegressions, POLICY.maxRegressions);
});
