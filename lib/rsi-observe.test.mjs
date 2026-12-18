import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { summarizeExperiences } = await jiti.import("./rsi-observe.ts");

const NOW = new Date("2026-10-28T12:00:00.000Z");

function experience(overrides = {}) {
  return {
    id: "exp-1",
    kind: "procedure",
    trigger: "when tests fail",
    weight: 1,
    updatedAt: "2026-10-27T12:00:00.000Z",
    stats: { injected: 10, adopted: 4, succeeded: 3, failed: 1 },
    ...overrides,
  };
}

test("an empty store reports zeroes and never NaN", () => {
  const report = summarizeExperiences([], { now: NOW });
  assert.equal(report.totals.active, 0);
  assert.equal(report.totals.conversion, 0);
  assert.equal(report.totals.successRate, null);
  assert.deepEqual(report.decay, []);
  assert.deepEqual(report.zombies, []);
  assert.deepEqual(report.best, []);
  assert.deepEqual(report.worst, []);
  for (const value of Object.values(report.totals)) {
    if (typeof value === "number") assert.ok(Number.isFinite(value));
  }
});

test("an experience that was never injected divides by a floor, not zero", () => {
  const report = summarizeExperiences(
    [experience({ stats: { injected: 0, adopted: 0, succeeded: 0, failed: 0 } })],
    { now: NOW },
  );
  assert.equal(report.rows[0].conversion, 0);
  assert.equal(report.rows[0].successRate, null);
  assert.equal(report.totals.conversion, 0);
});

test("conversion and success rate are computed from the counters", () => {
  const [row] = summarizeExperiences([experience()], { now: NOW }).rows;
  assert.equal(row.conversion, 0.4);
  assert.equal(row.successRate, 0.75);
});

test("a zombie needs the threshold number of injections and no adoption", () => {
  const below = experience({ id: "below", stats: { injected: 2, adopted: 0, succeeded: 0, failed: 0 } });
  const at = experience({ id: "at", stats: { injected: 3, adopted: 0, succeeded: 0, failed: 0 } });
  const used = experience({ id: "used", stats: { injected: 9, adopted: 1, succeeded: 1, failed: 0 } });

  const report = summarizeExperiences([below, at, used], { now: NOW, zombieAfter: 3 });
  assert.deepEqual(report.zombies.map((row) => row.id), ["at"]);

  const strict = summarizeExperiences([below, at], { now: NOW, zombieAfter: 2 });
  assert.deepEqual(strict.zombies.map((row) => row.id).sort(), ["at", "below"]);
});

test("ranking ignores rows below the injection floor", () => {
  const lucky = experience({ id: "lucky", stats: { injected: 1, adopted: 1, succeeded: 1, failed: 0 } });
  const solid = experience({ id: "solid", stats: { injected: 8, adopted: 4, succeeded: 4, failed: 0 } });

  const report = summarizeExperiences([lucky, solid], { now: NOW, minInjected: 3 });
  assert.deepEqual(report.best.map((row) => row.id), ["solid"]);
  assert.deepEqual(report.worst.map((row) => row.id), ["solid"]);

  const relaxed = summarizeExperiences([lucky, solid], { now: NOW, minInjected: 1 });
  assert.deepEqual(relaxed.best.map((row) => row.id), ["lucky", "solid"]);
});

test("decay buckets ascend by age and drop empties", () => {
  const report = summarizeExperiences(
    [
      experience({ id: "fresh", updatedAt: "2026-10-27T12:00:00.000Z", weight: 1 }),
      experience({ id: "stale", updatedAt: "2026-10-10T12:00:00.000Z", weight: 0.5 }),
      experience({ id: "ancient", updatedAt: "2026-08-01T12:00:00.000Z", weight: 0 }),
    ],
    { now: NOW },
  );
  assert.deepEqual(report.decay, [
    { bucket: "week", count: 1, avgWeight: 1 },
    { bucket: "month", count: 1, avgWeight: 0.5 },
    { bucket: "older", count: 1, avgWeight: 0 },
  ]);
});

test("an unreadable timestamp is unknown age and lands in the oldest bucket", () => {
  const report = summarizeExperiences([experience({ updatedAt: "not a date" })], { now: NOW });
  const [row] = report.rows;
  assert.equal(row.ageDays, null, "never reports a corrupt timestamp as brand new");
  assert.deepEqual(report.decay.map((bucket) => bucket.bucket), ["older"]);
});
