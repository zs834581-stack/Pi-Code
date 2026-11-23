import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { formatSessionQuote, QUOTE_MAX_LINES, QUOTE_TOTAL_CHARS } = await jiti.import("./session-quote.ts");

test("quote: formats recent lines with a label and separator", () => {
  const text = formatSessionQuote("支付模块", [
    { author: "me", text: "先看鉴权" },
    { author: "pi", text: "好的，先定位到 auth.ts" },
  ]);
  assert.match(text, /引用对话：支付模块/);
  assert.match(text, /- me：先看鉴权/);
  assert.match(text, /- pi：好的/);
  assert.ok(text.endsWith("---\n\n"));
});

test("quote: keeps only the most recent lines", () => {
  const lines = Array.from({ length: 10 }, (_, i) => ({ author: "pi", text: `第${i}条` }));
  const text = formatSessionQuote("g", lines);
  assert.ok(!text.includes("第0条"));
  assert.ok(text.includes("第9条"));
  assert.equal(text.split("\n").filter((line) => line.startsWith("- ")).length, QUOTE_MAX_LINES);
});

test("quote: empty input returns empty string", () => {
  assert.equal(formatSessionQuote("g", []), "");
  assert.equal(formatSessionQuote("g", [{ author: "pi", text: "   " }]), "");
});

test("quote: total length is capped", () => {
  const lines = [{ author: "pi", text: "长".repeat(500) }];
  const text = formatSessionQuote("g", lines, 100);
  assert.ok(text.length < 160);
  assert.ok(text.endsWith("---\n\n"));
});

test("quote: whitespace is collapsed", () => {
  const text = formatSessionQuote("g", [{ author: "pi", text: "a\n\n b\tc" }]);
  assert.match(text, /- pi：a b c/);
});
