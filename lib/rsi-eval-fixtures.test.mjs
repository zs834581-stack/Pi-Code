import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const fixtures = await jiti.import("./rsi-eval-fixtures.ts");

async function withDir(fn) {
	const root = await mkdtemp(join(tmpdir(), "rsi-fixture-test-"));
	try {
		return await fn(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("fixtureTargets keeps file-shaped tokens and drops prose, URLs and rubrics", () => {
	const task = {
		id: "sess-a",
		prompt: "p",
		check: {
			type: "assert",
			contains: [
				"catalog.ts",
				"git.exe",
				"src/loginBrowser.ts",
				"retry_now: 1 dead entry re-queued",
				"https://github.com/zs834581-stack/pi-doubao",
			],
		},
	};
	assert.deepEqual(fixtures.fixtureTargets(task).sort(), ["catalog.ts", "git.exe", "src/loginBrowser.ts"]);
	assert.deepEqual(
		fixtures.fixtureTargets({ id: "r", prompt: "p", check: { type: "model_rubric", rubric: "mentions a.ts" } }),
		[],
	);
});

test("buildEvalFixture snapshots the asserted files and reports what it cannot find", async () => {
	await withDir(async (root) => {
		const source = join(root, "project");
		const dir = join(root, "rsi");
		await mkdir(join(source, "src", "deep"), { recursive: true });
		await writeFile(join(source, "catalog.ts"), "export const catalog = [];\n");
		await writeFile(join(source, "src", "deep", "config.json"), "{}\n");
		const task = {
			id: "sess-01a1c8ea-2",
			prompt: "p",
			cwd: source,
			check: { type: "assert", contains: ["catalog.ts", "src/deep/config.json", "nope.ts"] },
		};

		const result = await fixtures.buildEvalFixture({ dir, task, sourceCwd: source });
		assert.equal(result.copied.length, 2);
		assert.deepEqual(result.missing, ["nope.ts"]);
		assert.equal(result.fixtureCwd, join(dir, "fixtures", "sess-01a1c8ea-2"));
		assert.equal((await readFile(join(result.fixtureCwd, "catalog.ts"), "utf8")).includes("catalog"), true);
		assert.equal((await stat(join(result.fixtureCwd, "src", "deep", "config.json"))).isFile(), true);
	});
});

test("buildEvalFixture refuses an id that could escape the fixtures directory", async () => {
	await withDir(async (root) => {
		const source = join(root, "project");
		await mkdir(source, { recursive: true });
		const result = await fixtures.buildEvalFixture({
			dir: join(root, "rsi"),
			sourceCwd: source,
			task: { id: "../escape", prompt: "p", cwd: source, check: { type: "assert", contains: ["a.ts"] } },
		});
		assert.equal(result.skippedReason, "task id is not fixture-safe");
		assert.equal(result.copied.length, 0);
	});
});

test("prepareReplayWorkspace replays from a disposable copy of the snapshot", async () => {
	await withDir(async (root) => {
		const source = join(root, "project");
		const dir = join(root, "rsi");
		await mkdir(source, { recursive: true });
		await writeFile(join(source, "catalog.ts"), "catalog\n");
		const task = { id: "sess-a", prompt: "p", cwd: source, check: { type: "assert", contains: ["catalog.ts"] } };
		await fixtures.buildEvalFixture({ dir, task, sourceCwd: source });

		const workspace = await fixtures.prepareReplayWorkspace({ dir, task });
		assert.equal(workspace.source, "fixture");
		assert.equal((await readFile(join(workspace.cwd, "catalog.ts"), "utf8")).trim(), "catalog");
		// The replay writes into the copy, never into the snapshot itself.
		await writeFile(join(workspace.cwd, "catalog.ts"), "mutated by replay\n");
		assert.equal(
			(await readFile(join(dir, "fixtures", "sess-a", "catalog.ts"), "utf8")).trim(),
			"catalog",
		);
		await workspace.cleanup();
		await assert.rejects(stat(workspace.cwd));
	});
});

test("prepareReplayWorkspace falls back to the recorded cwd, then to an empty dir", async () => {
	await withDir(async (root) => {
		const source = join(root, "project");
		await mkdir(source, { recursive: true });
		await writeFile(join(source, "notes.md"), "hello\n");
		const dir = join(root, "rsi");

		const fromCwd = await fixtures.prepareReplayWorkspace({
			dir,
			task: { id: "sess-b", prompt: "p", cwd: source, check: { type: "assert", contains: ["notes.md"] } },
		});
		assert.equal(fromCwd.source, "cwd");
		assert.equal(fromCwd.files, 1);
		await fromCwd.cleanup();

		const empty = await fixtures.prepareReplayWorkspace({
			dir,
			task: { id: "sess-c", prompt: "p", check: { type: "model_rubric", rubric: "r" } },
		});
		assert.equal(empty.source, "empty");
		await empty.cleanup();
	});
});

test("backfillEvalFixtures is dry-run safe, rewrites cwd once, and keeps a backup", async () => {
	await withDir(async (root) => {
		const source = join(root, "project");
		const dir = join(root, "rsi");
		await mkdir(join(dir, "evals"), { recursive: true });
		await mkdir(source, { recursive: true });
		await writeFile(join(source, "catalog.ts"), "catalog\n");
		const store = join(dir, "evals", "solidified.jsonl");
		const line = JSON.stringify({
			id: "sess-a",
			prompt: "p",
			cwd: source,
			check: { type: "assert", contains: ["catalog.ts"] },
			split: "train",
		});
		await writeFile(store, `${line}\n`);

		const dry = await fixtures.backfillEvalFixtures(dir, { dryRun: true });
		assert.equal(dry.written, 1);
		assert.equal(await readFile(store, "utf8"), `${line}\n`, "dry run leaves the store untouched");

		const first = await fixtures.backfillEvalFixtures(dir);
		assert.equal(first.written, 1);
		const rewritten = JSON.parse((await readFile(store, "utf8")).trim());
		assert.equal(rewritten.cwd, join(dir, "fixtures", "sess-a"));
		assert.ok(first.backup !== undefined);
		assert.equal(await readFile(first.backup, "utf8"), `${line}\n`);

		const second = await fixtures.backfillEvalFixtures(dir);
		assert.equal(second.written, 0, "an already snapshotted case is left alone");
	});
});

test("a case whose assertion is prose is reported, not snapshotted", async () => {
	await withDir(async (root) => {
		const dir = join(root, "rsi");
		await mkdir(join(dir, "evals"), { recursive: true });
		await writeFile(
			join(dir, "evals", "solidified.jsonl"),
			`${JSON.stringify({ id: "sess-x", prompt: "p", check: { type: "assert", contains: ["improve skipped: 429"] } })}\n`,
		);
		const report = await fixtures.backfillEvalFixtures(dir);
		assert.deepEqual(report.notFileShaped, ["sess-x"]);
		assert.equal(report.written, 0);
	});
});

test("an arm's bundle reaches the agent through AGENTS.md, not only the skill body", async () => {
	const bundle = [
		"---",
		"name: rsi-harness-replay",
		"description: fixed for both arms",
		"---",
		'<!-- rsi-harness:begin id="recall-prompt" -->',
		"## Rules",
		"1. read the project skill first",
		'<!-- rsi-harness:end -->',
		'<!-- rsi-harness:begin id="skill" -->',
		"body text",
		'<!-- rsi-harness:end -->',
		"",
	].join("\n");
	assert.equal(
		fixtures.replayRulesText(bundle),
		["## Rules", "1. read the project skill first", "body text"].join("\n"),
		"frontmatter and the bundle markers are dropped, the rule text is kept",
	);

	await withDir(async (root) => {
		const project = join(root, "project");
		await mkdir(project, { recursive: true });
		// A project file that already carries a block from an earlier round.
		await writeFile(join(project, "AGENTS.md"), "project rule\n\n<!-- rsi-harness:begin id=\"skill\" -->\nstale\n<!-- rsi-harness:end -->\n");
		const task = { id: "t-1", prompt: "p", check: { type: "assert", contains: ["x"] }, cwd: project };
		const workspace = await fixtures.prepareReplayWorkspace({ dir: join(root, "rsi"), task, rules: bundle });
		const text = await readFile(join(workspace.cwd, "AGENTS.md"), "utf8");
		await workspace.cleanup();
		assert.match(text, /project rule/);
		assert.match(text, /read the project skill first/);
		assert.doesNotMatch(text, /stale/, "an earlier round's block must not accumulate");
		assert.doesNotMatch(text, /^---/m, "frontmatter never goes into the context file");
	});
});

test("backfill never moves a frozen sealed case: its cwd is part of the holdout hash", async () => {
	await withDir(async (root) => {
		const source = join(root, "project");
		const dir = join(root, "rsi");
		await mkdir(join(dir, "evals"), { recursive: true });
		await mkdir(source, { recursive: true });
		await writeFile(join(source, "catalog.ts"), "catalog\n");
		const store = join(dir, "evals", "solidified.jsonl");
		const sealedLine = JSON.stringify({
			id: "exam-a",
			prompt: "p",
			cwd: source,
			check: { type: "assert", contains: ["catalog.ts"] },
			split: "sealed",
		});
		const trainLine = JSON.stringify({
			id: "sess-a",
			prompt: "q",
			cwd: source,
			check: { type: "assert", contains: ["catalog.ts"] },
			split: "train",
		});
		await writeFile(store, `${sealedLine}\n${trainLine}\n`);

		const report = await fixtures.backfillEvalFixtures(dir);
		assert.equal(report.written, 1, "only the train case is snapshotted");
		assert.deepEqual(report.frozen, ["exam-a"]);
		const lines = (await readFile(store, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(lines[0].cwd, source, "the sealed case keeps the cwd its lock was frozen with");
		assert.equal(lines[1].cwd, join(dir, "fixtures", "sess-a"));
	});
});

test("a cwd moved by an older backfill is repaired; a content edit is not", async () => {
	await withDir(async (root) => {
		const source = join(root, "project");
		const dir = join(root, "rsi");
		await mkdir(join(dir, "evals"), { recursive: true });
		await mkdir(source, { recursive: true });
		await writeFile(join(source, "catalog.ts"), "catalog\n");
		const store = join(dir, "evals", "solidified.jsonl");
		const original = JSON.stringify({
			id: "exam-a",
			prompt: "p",
			cwd: source,
			check: { type: "assert", contains: ["catalog.ts"] },
			split: "sealed",
		});
		await writeFile(store, `${original}\n`);

		const { listEvalTasksSafe, readSealedIntegrity } = await jiti.import("./rsi-eval-ingest.ts");
		const keepLine = JSON.stringify({ id: "keep", prompt: "k", check: { type: "model_rubric", rubric: "r" } });
		await writeFile(store, `${original}\n${keepLine}\n`);
		const { freezeSealed } = await jiti.import("./rsi-sealed-lock.ts");
		// Freeze the loader's own view, exactly like `recordSealedAppend` does: the
		// hash is computed over what every later read will produce.
		await freezeSealed(dir, await listEvalTasksSafe(dir));

		// What the old backfill did: move the sealed case to its snapshot, keeping
		// the pre-rewrite line in the backup file it always writes.
		const fixtureCwd = join(dir, "fixtures", "exam-a");
		const moved = JSON.stringify({
			id: "exam-a",
			prompt: "p",
			cwd: fixtureCwd,
			check: { type: "assert", contains: ["catalog.ts"] },
			split: "sealed",
		});
		await writeFile(store, `${moved}\n${keepLine}\n`);
		await writeFile(`${store}.bak-1700000000000`, `${original}\n`);

		assert.equal((await readSealedIntegrity(dir)).ok, false, "the moved cwd reads as tampering");

		const repaired = await fixtures.repairSealedCwdDrift(dir);
		assert.deepEqual(repaired, { repaired: ["exam-a"], unresolved: [] });
		assert.equal((await readSealedIntegrity(dir)).ok, true, "the exam is usable again");

		// A real content edit is not repairable by the same route.
		const tampered = JSON.stringify({
			id: "exam-a",
			prompt: "p",
			cwd: fixtureCwd,
			check: { type: "assert", contains: ["catalog.ts", "ANSWER"] },
			split: "sealed",
		});
		await writeFile(store, `${tampered}\n${keepLine}\n`);
		assert.equal((await readSealedIntegrity(dir)).ok, false);
		const refused = await fixtures.repairSealedCwdDrift(dir);
		assert.deepEqual(refused.repaired, [], "a changed check is never re-frozen");
		assert.deepEqual(refused.unresolved, ["exam-a"]);
	});
});

test("a concurrent append and backfill do not lose each other's line", async () => {
	await withDir(async (root) => {
		const source = join(root, "project");
		const dir = join(root, "rsi");
		await mkdir(join(dir, "evals"), { recursive: true });
		await mkdir(source, { recursive: true });
		await writeFile(join(source, "catalog.ts"), "catalog\n");
		const store = join(dir, "evals", "solidified.jsonl");
		await writeFile(store, `${JSON.stringify({
			id: "sess-a",
			prompt: "p",
			cwd: source,
			check: { type: "assert", contains: ["catalog.ts"] },
			split: "train",
		})}\n`);
		const { appendEvalTask, listEvalTasksSafe } = await jiti.import("./rsi-eval-ingest.ts");

		await Promise.all([
			fixtures.backfillEvalFixtures(dir),
			appendEvalTask(dir, { id: "sess-b", prompt: "q", check: { type: "model_rubric", rubric: "r" } }),
		]);
		const ids = (await listEvalTasksSafe(dir)).map((task) => task.id).sort();
		assert.deepEqual(ids, ["sess-a", "sess-b"]);
	});
});
