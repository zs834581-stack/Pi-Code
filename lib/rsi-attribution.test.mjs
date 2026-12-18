import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const attribution = await jiti.import("./rsi-attribution.ts");

test("citations survive markdown, punctuation and repetition", () => {
	const text = [
		"- cite `evidence: experience:exp_a` here",
		"and (experience:exp_b).",
		"experience:exp_a again",
		"a sentence that mentions experience without an id",
	].join("\n");
	assert.deepEqual(attribution.parseExperienceCitations(text).sort(), ["exp_a", "exp_b"]);
});

test("a component path resolves to the folder reuse records", () => {
	assert.equal(attribution.skillFolderName("/repo/.pi/skills/demo/SKILL.md"), "demo");
	assert.equal(attribution.skillFolderName("/repo/.pi/skills/demo.md"), "demo");
	assert.equal(attribution.skillFolderName(""), undefined);
});

test("triples round-trip and answer what one lesson is credited with", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-attr-"));
	try {
		await attribution.recordAttribution(dir, [
			{ at: "2026-04-01T00:00:00.000Z", experienceId: "exp_a", improvementId: "imp_1", skillVersion: 3, taskId: "probe-flow", component: "skill", skill: "demo", adoptionSignal: true },
			{ at: "2026-04-02T00:00:00.000Z", experienceId: "exp_a", improvementId: "imp_2", skillVersion: 4, component: "recall-prompt", misrouted: true },
		]);
		const triples = await attribution.readAttribution(dir);
		assert.equal(triples.length, 2);
		assert.equal(triples[0].skill, "demo", "the skill folder survives a round-trip");
		assert.equal(triples[0].taskId, "probe-flow", "the flipped case survives a round-trip");
		assert.equal(triples[0].adoptionSignal, true, "the advisory adoption signal survives a round-trip");
		assert.equal(triples[1].adoptionSignal, undefined, "an absent signal stays absent");
		assert.equal(triples[1].skill, undefined, "a prompt component has no skill folder");
		assert.deepEqual(attribution.attributionFor(triples, "exp_a"), {
			improvements: ["imp_1", "imp_2"],
			versions: [3, 4],
			tasks: ["probe-flow"],
			misrouted: 1,
		});
		assert.deepEqual(attribution.attributionFor(triples, "exp_missing"), {
			improvements: [],
			versions: [],
			tasks: [],
			misrouted: 0,
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
