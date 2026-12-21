import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const usage = await jiti.import("./rsi-experience-usage.ts");
const evidence = await jiti.import("./rsi-evidence.ts");
const provenance = await jiti.import("./rsi-eval-provenance.ts");

const lesson = {
	id: "exp_cache",
	trigger: "the build fails after a cache reuse",
	action: "Clear the cache before rebuilding the bundle",
};

test("adoption matches a normalized action clause regardless of case or spacing", () => {
	assert.equal(usage.textAdoptsExperience("Run it: clear  the CACHE before\nrebuilding the bundle.", lesson), true);
	assert.equal(usage.textAdoptsExperience("A warning: THE BUILD fails after a cache REUSE.", lesson), true);
	assert.equal(usage.textAdoptsExperience("Always run the test suite with --watch.", lesson), false);
	assert.equal(usage.textAdoptsExperience("", lesson), false);
});

test("short fragments never trigger adoption", () => {
	const short = { id: "exp_short", trigger: "fail", action: "do it" };
	assert.equal(usage.textAdoptsExperience("do it now, but also fail later", short), false);
	assert.deepEqual(usage.experienceUsageFragments(short), []);
});

test("transcript detection returns only matching lessons, sorted by id", () => {
	const entries = [
		{ type: "message", content: [{ type: "text", text: "the build fails after a cache reuse" }] },
		{ type: "message", content: [{ type: "text", text: "hello" }] },
	];
	const other = { id: "exp_other", trigger: "unrelated", action: "unrelated action text" };
	assert.deepEqual(usage.detectExperienceUse(entries, [lesson, other]), ["exp_cache"]);
	assert.deepEqual(usage.detectExperienceUse([], [lesson]), []);
	assert.deepEqual(usage.detectExperienceUse("not-an-array", [lesson]), []);
});

test("experience usage regex is equivalent to adoption and escapes literal screening", () => {
	const pattern = usage.experienceUsageRegex(lesson);
	assert.equal(typeof pattern, "string");
	const patternRe = new RegExp(pattern, "i");
	const samples = [
		"Run it: clear  the CACHE before\nrebuilding the bundle.",
		"A warning: THE BUILD fails after a cache REUSE.",
		"Always run the test suite with --watch.",
		"",
	];
	for (const sample of samples) {
		assert.equal(patternRe.test(sample), usage.textAdoptsExperience(sample, lesson), sample);
	}
	const caseTask = [{ id: "x", prompt: "p", check: { type: "regex", pattern, flags: "i" } }];
	assert.deepEqual(evidence.sensitiveFragments(caseTask, 8), [], "the semantic pattern adds no literal anchors");
	assert.equal(provenance.checkCarriesNecessity({ type: "regex", pattern, flags: "i" }), true);
});
