import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const route = await jiti.import("./rsi-route.ts");

const COMPONENTS = [
	{ id: "skill", kind: "skill" },
	{ id: "recall-prompt", kind: "recall-prompt" },
];

function lesson(overrides = {}) {
	return {
		id: "exp_1",
		kind: "procedure",
		tags: [],
		trigger: "when the build fails",
		action: "run npm run typecheck first",
		weight: 0.8,
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

test("a procedural lesson routes to the skill, a register lesson to the prompt", () => {
	assert.equal(route.routeExperience(lesson({ tags: ["build"] }), COMPONENTS), "skill");
	assert.equal(route.routeExperience(lesson({ tags: ["tone"], kind: "fact" }), COMPONENTS), "recall-prompt");
	// A procedure tag wins over a register tag: it is still something to execute.
	assert.equal(route.routeExperience(lesson({ tags: ["format", "verify"] }), COMPONENTS), "skill");
});

test("no matching component means no route, not a default write", () => {
	assert.equal(route.routeExperience(lesson({ tags: ["tone"] }), [{ id: "skill", kind: "skill" }]), "skill");
	assert.equal(route.routeExperience(lesson({ tags: ["build"] }), [{ id: "recall-prompt", kind: "recall-prompt" }]), "recall-prompt");
	assert.equal(route.routeExperience(lesson(), []), undefined);
});

test("the proposer only sees lessons routed to the component it is editing", () => {
	const lessons = [
		lesson({ id: "exp_build", tags: ["build"], weight: 0.9 }),
		lesson({ id: "exp_tone", tags: ["tone"], weight: 0.95 }),
	];
	const skill = route.experienceContext(lessons, COMPONENTS, "skill", { limit: 4 });
	assert.match(skill, /exp_build/);
	assert.doesNotMatch(skill, /exp_tone/);
	assert.match(skill, /unmeasured/);
	assert.match(skill, /evidence: experience:<id>/);
	const prompt = route.experienceContext(lessons, COMPONENTS, "recall-prompt", { limit: 4 });
	assert.match(prompt, /exp_tone/);
	assert.doesNotMatch(prompt, /exp_build/);
	assert.equal(route.experienceContext(lessons, COMPONENTS, "skill", { limit: 0 }), "");
});

test("a graduated lesson is offered last and labelled with its version", () => {
	const lessons = [
		lesson({ id: "exp_landed", tags: ["build"], weight: 0.99 }),
		lesson({ id: "exp_new", tags: ["verify"], weight: 0.5 }),
	];
	const settled = new Map([["exp_landed", 3]]);
	// limit 1: weight alone would pick exp_landed; graduation must not.
	const first = route.experienceContext(lessons, COMPONENTS, "skill", { limit: 1, settled });
	assert.match(first, /exp_new/);
	assert.doesNotMatch(first, /exp_landed/);
	const both = route.experienceContext(lessons, COMPONENTS, "skill", { limit: 2, settled });
	assert.ok(both.indexOf("exp_new") < both.indexOf("exp_landed"), "unapplied lessons come first");
	assert.match(both, /already in this component at v3/);
});

test("the same lesson is framed for the component that will hold it", () => {
	const components = [
		{ id: "skill", kind: "skill" },
		{ id: "AGENTS.md", kind: "project-rules" },
		{ id: "recall-prompt", kind: "recall-prompt" },
	];
	const lessons = [
		lesson({ id: "exp_proc", tags: ["build"], trigger: "The build fails after a cache reuse.", action: "Clear .next before rebuilding." }),
		lesson({ id: "exp_rule", tags: ["convention"], trigger: "Generated files are recreated by the build.", action: "Never edit files under .next." }),
		lesson({ id: "exp_tone", tags: ["tone"], trigger: "The user writes short messages.", action: "Answer in one sentence." }),
	];

	// A convention is not a procedure: it routes to the rules file, not the skill.
	assert.equal(route.routeExperience(lessons[1], components), "AGENTS.md");

	const skill = route.experienceContext(lessons, components, "skill");
	assert.match(skill, /Recalled practices/);
	assert.match(skill, /Do: Clear \.next before rebuilding\. \| When: The build fails/);
	assert.doesNotMatch(skill, /exp_rule/);

	const rules = route.experienceContext(lessons, components, "AGENTS.md");
	assert.match(rules, /Recalled rules/);
	assert.match(rules, /Rule: Never edit files under \.next\./);
	assert.doesNotMatch(rules, /When:/, "a rule is not an episode");

	const prompt = route.experienceContext(lessons, components, "recall-prompt");
	assert.match(prompt, /Recalled recall hints/);
	assert.match(prompt, /exp_tone: The user writes short messages\. → Answer in one sentence\./);
	assert.doesNotMatch(prompt, /Do:|\| When:/, "a hint is not a procedure");

	// Every frame keeps the citation contract, because attribution joins on the id.
	for (const text of [skill, rules, prompt]) {
		assert.match(text, /evidence: experience:<id>/);
	}
});
