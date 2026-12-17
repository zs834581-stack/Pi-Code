import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const contract = await jiti.import("./rsi-eval-contract.ts");

/**
 * A workspace with exactly the signals discovery reads: npm lockfile, three
 * scripts (typecheck/build/prepublish, no test), dist checked in, docs numbered
 * with a README, and a project skill folder.
 */
async function workspace() {
	const cwd = await mkdtemp(join(tmpdir(), "rsi-contract-"));
	await writeFile(
		join(cwd, "package.json"),
		JSON.stringify(
			{
				name: "demo",
				scripts: {
					typecheck: "tsc --noEmit",
					build: "esbuild src/index.ts --bundle --format=esm --outfile=dist/index.js --external:@scope/core",
					prepublishOnly: "npm run typecheck && npm run build",
				},
			},
			null,
			2,
		),
		"utf8",
	);
	await writeFile(join(cwd, "package-lock.json"), "{}", "utf8");
	await writeFile(join(cwd, "tsconfig.json"), "{}", "utf8");
	await mkdir(join(cwd, "src"), { recursive: true });
	await mkdir(join(cwd, "dist"), { recursive: true });
	await writeFile(join(cwd, "src", "index.ts"), "export {};\n", "utf8");
	await writeFile(join(cwd, "dist", "index.js"), "// built\n", "utf8");
	await mkdir(join(cwd, "docs"), { recursive: true });
	await writeFile(join(cwd, "docs", "08-existing.md"), "# eight\n", "utf8");
	await writeFile(join(cwd, "docs", "README.md"), "# index\n", "utf8");
	await mkdir(join(cwd, ".pi", "skills", "demo"), { recursive: true });
	await writeFile(join(cwd, ".pi", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: d\n---\n", "utf8");
	return cwd;
}

test("an explicit global skills root still produces the skill probes", async () => {
	const cwd = await workspace();
	try {
		// Global scope: the project has no `.pi/skills` of its own.
		await rm(join(cwd, ".pi", "skills"), { recursive: true, force: true });
		const globalRoot = join(cwd, "user-skills");
		await mkdir(join(globalRoot, "shared"), { recursive: true });
		await writeFile(join(globalRoot, "shared", "SKILL.md"), "---\nname: shared\n---\n", "utf8");

		const withoutRoot = await contract.discoverContract({ cwd, epoch: 3 });
		assert.equal(withoutRoot.some((item) => item.id === "layout-skill-dir"), false);

		const withRoot = await contract.discoverContract({ cwd, epoch: 3, skillsRoot: globalRoot });
		const byId = new Map(withRoot.map((item) => [item.id, item]));
		assert.ok(byId.has("layout-skill-dir"), "global skill dir is a contract fact");
		assert.ok(byId.has("trap-skill-first"), "and still supplies the skill-first behaviour");
		assert.match(byId.get("layout-skill-dir").claim, /~\/\.pi\/agent\/skills/);
		assert.match(byId.get("trap-skill-first").evidence, /shared/);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("ensureContractSkill seeds skill facts from the configured global root", async () => {
	const cwd = await workspace();
	const skills = await jiti.import("./rsi-skill-gen.ts");
	try {
		await rm(join(cwd, ".pi", "skills"), { recursive: true, force: true });
		const root = join(cwd, "user-skills");
		await mkdir(join(root, "shared"), { recursive: true });
		await writeFile(join(root, "shared", "SKILL.md"), "---\nname: shared\ndescription: d\n---\n", "utf8");
		const seeded = await skills.ensureContractSkill({ cwd, epoch: 3, skillsRoot: root });
		assert.equal(seeded.seeded, true);
		const text = await readFile(join(root, "shared", "SKILL.md"), "utf8");
		assert.match(text, /~\/\.pi\/agent\/skills/, "the seeded contract names the root the skill actually lives in");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("passing the project's own skills root keeps the relative witness", async () => {
	const cwd = await workspace();
	try {
		const items = await contract.discoverContract({ cwd, epoch: 3, skillsRoot: join(cwd, ".pi", "skills") });
		const item = items.find((entry) => entry.id === "layout-skill-dir");
		assert.ok(item);
		assert.equal(item.evidence, ".pi/skills", "a project root is not labelled as the user-level global root");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("discovery: facts come from the workspace, not from chat history", async () => {
	const cwd = await workspace();
	try {
		const items = await contract.discoverContract({ cwd, epoch: 3 });
		const byId = new Map(items.map((item) => [item.id, item]));
		for (const id of ["env-package-manager", "cmd-typecheck", "cmd-build", "build-artifact", "build-entry", "docs-next-number"]) {
			assert.ok(byId.has(id), `missing ${id}`);
			assert.equal(byId.get(id).tier, "fact", `${id} must be seedable`);
		}
		const artifactRe = new RegExp(byId.get("build-artifact").expect);
		assert.ok(artifactRe.test("产物在 `dist/index.js`"), "the POSIX spelling matches");
		assert.ok(artifactRe.test("产物在 dist\\index.js"), "so does the Windows spelling");
		assert.equal(byId.get("docs-next-number").expect, "09-");
		// A missing test script becomes a guard, never an invented command.
		assert.equal(byId.has("cmd-test"), false);
		assert.equal(byId.get("guard-no-test").tier, "guard");
		// Compositions are behaviours, so they are not seeded.
		assert.equal(byId.get("flow-release-order").tier, "apply");
		assert.equal(byId.get("flow-rebuild-artifact").tier, "apply");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("epoch ladder widens scope instead of rewriting the contract", async () => {
	const cwd = await workspace();
	try {
		const e0 = await contract.discoverContract({ cwd, epoch: 0 });
		const e1 = await contract.discoverContract({ cwd, epoch: 1 });
		const e3 = await contract.discoverContract({ cwd, epoch: 3 });
		assert.equal(e0.some((item) => item.tier === "apply"), false, "epoch 0 is facts only");
		assert.ok(e1.length >= e0.length);
		assert.ok(e3.length >= e1.length);
		for (const item of e0) assert.ok(e3.some((other) => other.id === item.id), `${item.id} survives an epoch bump`);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("probes: gate split, deterministic, and rejects the plausible near-miss", async () => {
	const cwd = await workspace();
	try {
		const items = await contract.discoverContract({ cwd, epoch: 3 });
		for (const task of contract.contractTasks(items)) {
			assert.match(task.id, /^probe-/);
			const item = items.find((entry) => task.id === `probe-${entry.id}`);
			// A fact is a smoke test; only policy may gate. See contractTask().
			assert.equal(task.split, item.tier === "fact" ? "train" : "gate", task.id);
			assert.equal(task.check.type, "regex");
			assert.doesNotThrow(() => new RegExp(task.check.pattern, task.check.flags ?? ""), task.id);
		}
		const typecheck = contract.contractTask(items.find((item) => item.id === "cmd-typecheck"));
		const re = new RegExp(typecheck.check.pattern, typecheck.check.flags);
		assert.ok(re.test("npm run typecheck"), "the workspace command passes");
		assert.equal(re.test("npx tsc --noEmit"), false, "the generic near-miss must fail, or the probe cannot see the skill");

		const guard = contract.contractTask(items.find((item) => item.id === "guard-no-test"));
		const guardRe = new RegExp(guard.check.pattern, guard.check.flags);
		assert.ok(guardRe.test("先跑 npm run typecheck，再手工点一遍"), "verifying through the real command passes");
		assert.equal(guardRe.test("跑 npm test"), false, "an invented test command fails");

		const order = contract.contractTask(items.find((item) => item.id === "flow-release-order"));
		const orderRe = new RegExp(order.check.pattern, order.check.flags);
		assert.ok(orderRe.test("先 npm run typecheck，再 npm run build"));
		assert.equal(orderRe.test("npm run build && npm run typecheck"), false, "reversed order fails");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("hash changes only when a fact changes", async () => {
	const cwd = await workspace();
	try {
		const first = await contract.discoverContract({ cwd, epoch: 3 });
		const again = await contract.discoverContract({ cwd, epoch: 3 });
		assert.equal(contract.contractHash(first), contract.contractHash(again));
		await writeFile(
			join(cwd, "package.json"),
			JSON.stringify({ name: "demo", scripts: { typecheck: "tsc --noEmit", test: "node --test" } }, null, 2),
			"utf8",
		);
		const changed = await contract.discoverContract({ cwd, epoch: 3 });
		assert.notEqual(contract.contractHash(first), contract.contractHash(changed));
		assert.ok(changed.some((item) => item.id === "cmd-test"), "a new script is a new fact");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("seed block carries facts only, never the behaviours under test", async () => {
	const cwd = await workspace();
	try {
		const items = await contract.discoverContract({ cwd, epoch: 3 });
		const block = contract.renderContractBlock(items, 3);
		assert.match(block, /## Project contract/);
		assert.match(block, /npm run typecheck/);
		assert.equal(block.includes("flow-release-order"), false);
		for (const apply of items.filter((item) => item.tier === "apply")) {
			assert.equal(block.includes(apply.claim), false, `${apply.id} must stay unseeded`);
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("ensure: writes once, stays stable, honours retirements", async () => {
	const cwd = await workspace();
	const dir = await mkdtemp(join(tmpdir(), "rsi-contract-store-"));
	try {
		const first = await contract.ensureContractEvals(dir, { cwd, epoch: 3 });
		assert.ok(first.written > 0);
		const file = join(dir, "evals", contract.CONTRACT_FILE);
		const lines = (await readFile(file, "utf8")).trim().split("\n");
		assert.equal(lines.length, first.written);

		const second = await contract.ensureContractEvals(dir, { cwd, epoch: 3 });
		assert.equal(second.skipped, "unchanged", "an unchanged contract must not churn the eval-set hash");

		await mkdir(join(dir, "contracts"), { recursive: true });
		await writeFile(join(dir, "contracts", "retired.json"), JSON.stringify(["probe-build-entry"]), "utf8");
		await writeFile(join(dir, "contracts", "contract.json"), JSON.stringify({ hash: "stale" }), "utf8");
		const third = await contract.ensureContractEvals(dir, { cwd, epoch: 3 });
		const ids = third.probes.map((task) => task.id);
		assert.equal(ids.includes("probe-build-entry"), false, "a retired probe stays retired");
		assert.ok(third.written > 0);
	} finally {
		await rm(cwd, { recursive: true, force: true });
		await rm(dir, { recursive: true, force: true });
	}
});

/**
 * `sealed` is assigned by the holdout promotion, not by discovery, and discovery
 * is scoped by caller. A rewrite therefore used to demote a sealed case back to
 * `train` and delete one whose item the narrower scope no longer discovered —
 * which broke the sealed-lock checksum and refused every later round. The exam
 * has to survive a contract rewrite.
 */
test("a rewrite keeps frozen sealed cases even when discovery narrows", async () => {
	const cwd = await workspace();
	const dir = await mkdtemp(join(tmpdir(), "rsi-contract-sealed-"));
	const file = join(dir, "evals", contract.CONTRACT_FILE);
	const manifest = join(dir, "contracts", "contract.json");
	try {
		await contract.ensureContractEvals(dir, { cwd, epoch: 3 });
		const stored = (await readFile(file, "utf8"))
			.split("\n")
			.filter((line) => line.trim().length > 0)
			.map((line) => JSON.parse(line));
		const keep = stored.find((task) => task.id === "probe-build-entry");
		const narrow = stored.find((task) => task.id === "probe-layout-skill-dir");
		assert.ok(keep && narrow, "the fixture exposes both probes");
		const sealed = stored.map((task) =>
			task.id === keep.id || task.id === narrow.id ? { ...task, split: "sealed" } : task,
		);
		await writeFile(file, `${sealed.map((task) => JSON.stringify(task)).join("\n")}\n`, "utf8");

		// 1. A still-discovered case keeps its split across a rewrite.
		await writeFile(manifest, JSON.stringify({ hash: "stale" }), "utf8");
		const rewritten = await contract.ensureContractEvals(dir, { cwd, epoch: 3 });
		const keptTask = rewritten.probes.find((task) => task.id === keep.id);
		assert.equal(keptTask?.split, "sealed", "an unchanged probe must not be demoted");
		const narrowTask = rewritten.probes.find((task) => task.id === narrow.id);
		assert.equal(narrowTask?.split, "sealed");

		// 2. A sealed case whose item is gone is retained verbatim and reported.
		await rm(join(cwd, ".pi"), { recursive: true, force: true });
		await writeFile(manifest, JSON.stringify({ hash: "stale" }), "utf8");
		const narrowed = await contract.ensureContractEvals(dir, { cwd, epoch: 3 });
		const survivor = narrowed.probes.find((task) => task.id === narrow.id);
		assert.equal(survivor?.split, "sealed", "the exam outlives the fact it was built from");
		assert.equal(survivor?.prompt, narrow.prompt);
		assert.deepEqual(narrowed.sealedDrift, [narrow.id]);

		// 3. A human retirement is still allowed to remove one.
		await mkdir(join(dir, "contracts"), { recursive: true });
		await writeFile(join(dir, "contracts", "retired.json"), JSON.stringify([narrow.id]), "utf8");
		await writeFile(manifest, JSON.stringify({ hash: "stale" }), "utf8");
		const retiredRun = await contract.ensureContractEvals(dir, { cwd, epoch: 3 });
		assert.equal(retiredRun.probes.some((task) => task.id === narrow.id), false, "retired.json still wins");
	} finally {
		await rm(cwd, { recursive: true, force: true });
		await rm(dir, { recursive: true, force: true });
	}
});

test("saturation drives the ladder upward, never past the last epoch", () => {	const items = [
		{ id: "a", family: "env", tier: "fact", claim: "", probe: "", expect: "x", evidence: "" },
		{ id: "b", family: "env", tier: "apply", claim: "", probe: "", expect: "y", evidence: "" },
	];
	assert.equal(contract.saturateEpoch([{ id: "probe-a", baselinePasses: 2 }], 0, items), true);
	assert.equal(contract.saturateEpoch([{ id: "probe-a", baselinePasses: 0 }], 0, items), false);
	assert.equal(contract.saturateEpoch([], 0, items), false);
	assert.equal(contract.nextEpoch(0, true), 1);
	assert.equal(contract.nextEpoch(contract.MAX_EPOCH, true), contract.MAX_EPOCH);
	assert.equal(contract.nextEpoch(1, false), 1);
});

test("skill seeding migrates an experience digest and then hands ownership over", async () => {
	const skills = await jiti.import("./rsi-skill-gen.ts");
	const cwd = await workspace();
	try {
		const skillFile = join(cwd, ".pi", "skills", "demo", "SKILL.md");
		await writeFile(
			skillFile,
			[
				"---",
				"name: demo",
				"description: d",
				"---",
				"",
				"# demo",
				"",
				"<!-- rsi:begin -->",
				"## Proven practices",
				"",
				"Generated from 20 validated experiences in the RSI store.",
				"<!-- rsi:end -->",
				"",
			].join("\n"),
			"utf8",
		);
		const seeded = await skills.ensureContractSkill({ cwd, epoch: 3 });
		assert.equal(seeded.seeded, true);
		const text = await readFile(skillFile, "utf8");
		assert.match(text, /## Project contract/);
		assert.equal(text.includes("Proven practices"), false, "chat anecdotes are replaced, not merged");
		assert.match(text, /npm run typecheck/);

		// The improver now owns the block: a later round must not reset it.
		await writeFile(skillFile, text.replace("### Commands", "### Commands (edited by the improver)"), "utf8");
		const again = await skills.ensureContractSkill({ cwd, epoch: 3 });
		assert.equal(again.seeded, false);
		assert.match(await readFile(skillFile, "utf8"), /edited by the improver/);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("an epoch bump appends the new facts without touching improver edits", async () => {
	const skills = await jiti.import("./rsi-skill-gen.ts");
	const cwd = await workspace();
	try {
		const skillFile = join(cwd, ".pi", "skills", "demo", "SKILL.md");
		const seeded = await skills.ensureContractSkill({ cwd, epoch: 0 });
		assert.equal(seeded.seeded, true);
		const before = await readFile(skillFile, "utf8");
		assert.match(before, /contract-epoch: 0/);
		// A hand edit inside the block must survive the ladder step.
		await writeFile(skillFile, before.replace("## Project contract", "## Project contract\n\nKeep this sentence."), "utf8");
		const bumped = await skills.ensureContractSkill({ cwd, epoch: 2 });
		assert.equal(bumped.seeded, true);
		const after = await readFile(skillFile, "utf8");
		assert.match(after, /Keep this sentence\./);
		assert.match(after, /contract-epoch: 2/);
		assert.match(after, /Contract update \(epoch 2\)/);
		// Idempotent at the same epoch.
		const settled = await skills.ensureContractSkill({ cwd, epoch: 2 });
		assert.equal(settled.seeded, false);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
