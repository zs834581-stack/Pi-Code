import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const gen = await jiti.import("./rsi-skill-gen.ts");
const surface = await jiti.import("./rsi-harness-surface.ts");
const store = await jiti.import("./pi-rsi/store.ts");

async function workspace() {
	const root = await mkdtemp(join(tmpdir(), "rsi-seg-"));
	const cwd = join(root, "proj");
	const rsi = join(root, "rsi");
	await mkdir(cwd, { recursive: true });
	await mkdir(rsi, { recursive: true });
	await writeFile(
		join(cwd, "package.json"),
		JSON.stringify({ name: "proj", scripts: { test: "vitest run", build: "next build" } }, null, 2),
		"utf8",
	);
	return { root, cwd, rsi };
}

async function seed(rsi) {
	const experience = store.createExperience(
		{
			kind: "procedure",
			tags: ["build"],
			trigger: "Build fails after a cache reuse.",
			action: "Clear the cache before rebuilding.",
			evidence: "run 12",
			bounds: "",
		},
		new Date(),
	);
	// A generated skill only admits lessons the store has evidence for; these
	// tests are about which region the digest lands in.
	experience.stats = { injected: 3, adopted: 1, succeeded: 1, failed: 0 };
	await store.appendExperience(store.experienceFilePath(rsi), experience);
}

function region(text, begin, end) {
	const start = text.indexOf(begin);
	const stop = text.indexOf(end, start + begin.length);
	return start === -1 || stop === -1 ? "" : text.slice(start, stop + end.length);
}

test("a digest-only skill is still the skill the harness measures", async () => {
	const { root, cwd, rsi } = await workspace();
	try {
		await seed(rsi);
		const created = await gen.generateSkill({ cwd, dir: rsi, name: "demo" });
		assert.match(await readFile(created.path, "utf8"), /<!-- rsi:digest:begin -->/);

		const resolved = await surface.resolveHarnessSurface({ cwd, rsiDir: rsi, config: undefined });
		const skill = resolved.specs.find((spec) => spec.kind === "skill");
		assert.ok(skill, `the skill arm must survive a digest-only skill (skipped: ${resolved.skipped.join(", ")})`);
		assert.match(skill.path, /demo[\\/]SKILL\.md$/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("contract seeding and the digest write into different regions", async () => {
	const { root, cwd, rsi } = await workspace();
	try {
		await seed(rsi);
		const digest = await gen.generateSkill({ cwd, dir: rsi, name: "demo" });
		const before = await readFile(digest.path, "utf8");

		// `generated` is false because the block is added to an existing skill;
		// what matters is that both regions now exist and neither was rewritten.
		const seeded = await gen.ensureProjectSkill({ cwd, dir: rsi });
		assert.equal(seeded.source, "contract", JSON.stringify(seeded));
		const both = await readFile(digest.path, "utf8");
		assert.match(both, /## Project contract/);
		assert.equal(
			region(both, "<!-- rsi:digest:begin -->", "<!-- rsi:digest:end -->"),
			region(before, "<!-- rsi:digest:begin -->", "<!-- rsi:digest:end -->"),
			"seeding the measured block must not rewrite the digest",
		);

		const promoted = region(both, "<!-- rsi:begin -->", "<!-- rsi:end -->");
		assert.ok(promoted.includes("## Project contract"));
		const again = await gen.autoGenerateProjectSkill({ cwd, dir: rsi, name: "demo" });
		assert.equal(again.ok, true, JSON.stringify(again));
		const after = await readFile(digest.path, "utf8");
		assert.equal(
			region(after, "<!-- rsi:begin -->", "<!-- rsi:end -->"),
			promoted,
			"the digest refresh leaves the measured block byte-identical",
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
