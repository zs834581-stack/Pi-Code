import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { formatRsiUsageLine, parseRsiUsage } = await jiti.import("./rsi-ui.ts");

test("parses the rsi-usage custom entry", () => {
  assert.deepEqual(
    parseRsiUsage({
      ids: ["exp_1", "exp_2"],
      outcome: "completed",
      penalized: ["exp_2"],
      at: "2026-01-01T00:00:00.000Z",
    }),
    {
      injected: 2,
      penalized: 1,
      outcome: "completed",
      ids: ["exp_1", "exp_2"],
      at: "2026-01-01T00:00:00.000Z",
    },
  );
});

test("ignores empty or malformed usage entries instead of rendering blank rows", () => {
  assert.equal(parseRsiUsage(undefined), undefined);
  assert.equal(parseRsiUsage({ ids: [] }), undefined);
  assert.equal(parseRsiUsage({ ids: "exp_1" }), undefined);
  assert.equal(parseRsiUsage({ ids: ["exp_1", 7] })?.injected, 1);
  assert.equal(parseRsiUsage({ ids: ["exp_1"], outcome: "exploded" })?.outcome, "unknown");
});

test("formats a one-line fallback for the session reader", () => {
  assert.equal(
    formatRsiUsageLine({ injected: 2, penalized: 1, outcome: "error", ids: ["a", "b"] }),
    "RSI used 2 experience(s) · 1 penalized · run error",
  );
  assert.equal(
    formatRsiUsageLine({ injected: 1, penalized: 0, outcome: "unknown", ids: ["a"] }),
    "RSI used 1 experience(s)",
  );
});
