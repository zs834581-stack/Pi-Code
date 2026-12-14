import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { parseGrillQuestions, buildGrillPrompt, mergeGrillAnswers, MAX_GRILL_QUESTIONS } = await jiti.import("./orchestrator-grill.ts");

test("grill: parses the JSON contract", () => {
  assert.deepEqual(
    parseGrillQuestions('{"questions":["target platform?","breaking changes ok?"]}'),
    ["target platform?", "breaking changes ok?"],
  );
  assert.deepEqual(parseGrillQuestions('{"questions":[]}'), []);
});

test("grill: parses bullet and numbered lists", () => {
  assert.deepEqual(
    parseGrillQuestions("- which platform?\n- is a migration needed?\n3. acceptance bar?"),
    ["which platform?", "is a migration needed?", "acceptance bar?"],
  );
});

test("grill: dedupes and caps the question count", () => {
  const text = JSON.stringify({ questions: ["a?", "A?", "b?", "c?", "d?"] });
  const questions = parseGrillQuestions(text);
  assert.equal(questions.length, MAX_GRILL_QUESTIONS);
  assert.deepEqual(questions, ["a?", "b?", "c?"]);
});

test("grill: tolerant of empty and non-question replies", () => {
  assert.deepEqual(parseGrillQuestions(""), []);
  assert.deepEqual(parseGrillQuestions("   "), []);
  assert.deepEqual(parseGrillQuestions("none"), []);
});

test("grill: prompt carries goal and profiles, answers merge into the goal", () => {
  const prompt = buildGrillPrompt("ship billing", ["general-purpose", "ext:codex"]);
  assert.match(prompt, /ship billing/);
  assert.match(prompt, /ext:codex/);

  assert.equal(mergeGrillAnswers("goal", "   "), "goal");
  const merged = mergeGrillAnswers("goal", "use stripe");
  assert.match(merged, /^goal/);
  assert.match(merged, /use stripe/);
});
