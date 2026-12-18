import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  extractDecidableCheck, extractDecidableChecks, dedupeEvalTasks, appendEvalTask,
  listEvalTasksSafe, evalStoreAtCapacity, readSealedIntegrity, readEvalStore, deleteEvalTask, findDuplicateEvalTask,
} = await jiti.import("./rsi-eval-ingest.ts");
const { mergeChecks } = await jiti.import("./rsi-eval-partial.ts");
const { loadEvalTasks } = await jiti.import("./pi-rsi/improve/evalset.ts");
const { selectEvalTasks } = await jiti.import("./rsi-harness-improve.ts");

const task = (id, split = "train") => ({
  id,
  prompt: `prompt-${id}`,
  check: { type: "assert", contains: ["X"] },
  split,
});

test("extractDecidableCheck prefers a JSON shape over the wording", () => {
	const check = extractDecidableCheck('{"status":"ok","reason":"done"}');
	assert.equal(check.type, "regex");
	assert.match('{"status":"ok","reason":"done"}', new RegExp(check.pattern, check.flags));
	assert.doesNotMatch('{"status":"ok"}', new RegExp(check.pattern, check.flags));
});

test("extractDecidableCheck recognises the ANSWER/WHY format", () => {
	const check = extractDecidableCheck("ANSWER: 42\nWHY: because");
	assert.equal(check.type, "regex");
	assert.match("ANSWER: 42\nWHY: because", new RegExp(check.pattern, check.flags));
});

test("extractDecidableCheck pins a filename, URL or error code", () => {
	assert.deepEqual(
		extractDecidableCheck("Install Tampermonkey, then open v1.1.3.user.js and confirm."),
		{ type: "assert", contains: ["v1.1.3.user.js"] },
	);
	assert.deepEqual(
		extractDecidableCheck("Fetch https://example.com/install and follow the steps."),
		{ type: "assert", contains: ["https://example.com/install"] },
	);
	assert.deepEqual(
		extractDecidableCheck("The command fails with EACCES; chmod the file first."),
		{ type: "assert", contains: ["EACCES"] },
	);
});

test("extractDecidableCheck ignores prose words that look like error codes", () => {
	// `E[A-Z]{3,}` also matches ERROR / EXIT / EXEC. Asserting on one of those
	// passes for both arms, so it measures nothing and hides a real signal.
	assert.equal(extractDecidableCheck("The build printed ERROR and stopped."), undefined);
	assert.equal(extractDecidableCheck("Then EXIT the shell cleanly."), undefined);
	assert.deepEqual(
		extractDecidableCheck("The build printed ERROR, then failed with ENOENT."),
		{ type: "assert", contains: ["ENOENT"] },
		"a real errno later in the text is still found",
	);
});

test("extractDecidableCheck returns nothing for a purely prose answer", () => {
	assert.equal(extractDecidableCheck("It depends on the context and your setup."), undefined);
});

test("appending keeps a file whose last line has no newline loadable", async () => {
	// A crash mid-write leaves a partial last line. Appending glued two JSON
	// objects together and every later round failed with "invalid JSON", so the
	// set had to be repaired by hand.
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-append-"));
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		await writeFile(
			join(dir, "evals", "solidified.jsonl"),
			JSON.stringify({ id: "a", prompt: "p1", check: { type: "assert", contains: ["X"] }, split: "train" }),
			"utf8",
		);
		await appendEvalTask(dir, { id: "b", prompt: "p2", check: { type: "assert", contains: ["Y"] }, split: "train" });
		const tasks = await loadEvalTasks(join(dir, "evals"), 100);
		assert.deepEqual(tasks.map((task) => task.id), ["a", "b"]);
		assert.match(await readFile(join(dir, "evals", "solidified.jsonl"), "utf8"), /^\{.*\}\n\{.*\}\n$/s);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a fresh install with no evals directory is an empty store, not an unreadable one", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-fresh-"));
	try {
		const store = await readEvalStore(dir);
		assert.deepEqual(store.tasks, []);
		assert.equal(store.error, undefined, "a missing directory must not block the improve preflight");
		const integrity = await readSealedIntegrity(dir);
		assert.equal(integrity.ok, true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("appending does not treat an unreadable eval file as empty", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-eisdir-"));
	try {
		// A directory in place of the file makes readFile fail with EISDIR. The old
		// code swallowed it as "no file yet" and rewrote the store with one line.
		await mkdir(join(dir, "evals", "solidified.jsonl"), { recursive: true });
		await assert.rejects(
			appendEvalTask(dir, task("a")),
			/EISDIR|EACCES|EPERM|illegal operation/i,
		);
		assert.equal(existsSync(join(dir, "evals", "solidified.jsonl")), true, "the path is untouched");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("readEvalStore keeps the parse error instead of reporting an empty set", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-store-"));
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		await writeFile(join(dir, "evals", "broken.jsonl"), "{not json}\n", "utf8");
		const store = await readEvalStore(dir);
		assert.deepEqual(store.tasks, []);
		assert.match(store.error, /invalid JSON/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("sealed cases do not consume the auto-solidify store budget", () => {
	const sealed = Array.from({ length: 30 }, (_, i) => task(`s-${i}`, "sealed"));
	const train = Array.from({ length: 19 }, (_, i) => task(`t-${i}`));
	assert.equal(evalStoreAtCapacity([...train, ...sealed], task("new"), 20), false,
		"frozen anchor cases are bounded by curation, not by the producer");
	assert.equal(evalStoreAtCapacity([...train, task("t-19"), ...sealed], task("new"), 20), true);
});

test("an unreadable eval set is reported as a sealed-integrity violation", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-sealed-"));
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		await writeFile(join(dir, "evals", "broken.jsonl"), '{"id":"a","pro', "utf8");
		const integrity = await readSealedIntegrity(dir);
		assert.equal(integrity.ok, false, "a broken store must not pass the improve preflight");
		assert.match(integrity.violations[0].id, /eval-set-unreadable/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("appending discards a half-written JSON line left by a crash", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-half-"));
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		const file = join(dir, "evals", "solidified.jsonl");
		await writeFile(file, `${JSON.stringify(task("a"))}\n{"id":"broken","pro`, "utf8");
		await appendEvalTask(dir, task("b"));
		const tasks = await loadEvalTasks(join(dir, "evals"), 100);
		assert.deepEqual(tasks.map((entry) => entry.id), ["a", "b"], "the store loads again");
		const text = await readFile(file, "utf8");
		assert.doesNotMatch(text, /broken/, "the incomplete line was dropped, not glued onto");
		assert.equal(text.trim().split("\n").length, 2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("concurrent appends of the same id keep the store loadable", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-concurrent-"));
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		const settled = await Promise.allSettled([
			appendEvalTask(dir, task("same")),
			appendEvalTask(dir, { ...task("same"), prompt: "different prompt" }),
		]);
		assert.equal(settled.filter((entry) => entry.status === "fulfilled").length, 1);
		assert.equal(settled.filter((entry) => entry.status === "rejected").length, 1);
		const tasks = await loadEvalTasks(join(dir, "evals"), 100);
		assert.equal(tasks.length, 1, "no duplicate id was written into the JSONL");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("concurrent appends of distinct ids all survive", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-concurrent-"));
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		const ids = Array.from({ length: 6 }, (_, i) => `c-${i}`);
		await Promise.all(ids.map((id) => appendEvalTask(dir, task(id))));
		const tasks = await loadEvalTasks(join(dir, "evals"), 100);
		assert.deepEqual(tasks.map((entry) => entry.id).sort(), ids.sort());
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("dedupeEvalTasks replaces a rubric with a decidable case for the same prompt", () => {
	const rubric = {
		id: "r",
		prompt: "same question",
		check: { type: "model_rubric", rubric: "x".repeat(300) },
		split: "train",
	};
	const decidable = {
		id: "a",
		prompt: "same question",
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	};
	const kept = dedupeEvalTasks([rubric, decidable]);
	assert.equal(kept.length, 1);
	assert.equal(kept[0].id, "a");
	assert.equal(dedupeEvalTasks([decidable, rubric])[0].id, "a", "order must not matter");
});

test("dedupeEvalTasks keeps a protected experience-bound case over a same-prompt decidable one", () => {
	const rubric = {
		id: "bound",
		prompt: "same question",
		check: { type: "model_rubric", rubric: "x".repeat(300) },
		split: "train",
	};
	const decidable = {
		id: "a",
		prompt: "same question",
		check: { type: "assert", contains: ["PASS"] },
		split: "train",
	};
	const protectedIds = new Set(["bound"]);
	assert.deepEqual(dedupeEvalTasks([decidable, rubric], protectedIds).map((task) => task.id), ["bound"]);
	assert.deepEqual(dedupeEvalTasks([rubric, decidable], protectedIds).map((task) => task.id), ["bound"]);
});

test("listEvalTasksSafe no longer silently returns nothing past 1000 lines", async () => {
	// The vendored loader counts physical lines against its cap. A store that
	// grew past the old 1000-line default used to make every read return [],
	// which disabled the sealed guard and zeroed all status statistics.
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-cap-"));
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		const lines = Array.from({ length: 1001 }, (_, i) => JSON.stringify(task(`t-${i}`))).join("\n");
		await writeFile(join(dir, "evals", "solidified.jsonl"), `${lines}\n`, "utf8");
		assert.equal((await listEvalTasksSafe(dir)).length, 1001);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a 22-line / 12-unique eval set loads and is trimmed, not rejected", async () => {
	// Reproduces the install self-check: 22 stored lines, 12 distinct prompts,
	// improve.maxTasks = 20. The old loader threw at line 21 forever.
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-22-"));
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		const stored = [
			...Array.from({ length: 12 }, (_, i) => task(`unique-${i}`)),
			...Array.from({ length: 10 }, (_, i) => ({ ...task(`duplicate-${i}`), prompt: "prompt-unique-0" })),
		];
		await writeFile(
			join(dir, "evals", "solidified.jsonl"),
			`${stored.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
			"utf8",
		);
		const loaded = await listEvalTasksSafe(dir);
		assert.equal(loaded.length, 22, "all stored lines are readable");
		const selected = selectEvalTasks(loaded, 20);
		assert.equal(selected.tasks.length, 12, "duplicate prompts score once");
		assert.equal(selected.truncated, true);
		assert.equal(new Set(selected.tasks.map((entry) => entry.prompt)).size, 12, "one case per prompt survives");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("auto-solidification stops at the de-duplicated store bound", () => {
	const full = Array.from({ length: 20 }, (_, i) => task(`t-${i}`));
	assert.equal(evalStoreAtCapacity(full, task("new"), 20), true);
	assert.equal(evalStoreAtCapacity(full.slice(0, 19), task("new"), 20), false);
	assert.equal(evalStoreAtCapacity(full, task("sealed-new", "sealed"), 20), false, "sealed stays writable");
	const repeated = [...full, { ...task("dup"), prompt: "prompt-t-0" }];
	assert.equal(evalStoreAtCapacity(repeated, task("new"), 20), true, "repeated prompts do not consume the bound");
});

test("extractDecidableChecks splits two anchors into two graded assertions", () => {
	const answer = "Open v1.1.3.user.js; it fails with EACCES.";
	const checks = extractDecidableChecks(answer);
	assert.deepEqual(checks, [
		{ type: "assert", contains: ["v1.1.3.user.js"] },
		{ type: "assert", contains: ["EACCES"] },
	]);
	// The legacy single check must stay exactly the conjunction.
	assert.deepEqual(mergeChecks(checks), extractDecidableCheck(answer));

	// Anything that cannot be split stays binary.
	assert.equal(extractDecidableChecks("Fetch https://example.com/install"), undefined);
	assert.equal(extractDecidableChecks('{"status":"ok","reason":"done"}'), undefined);
	assert.equal(extractDecidableChecks("It depends on the context."), undefined);
});

test("an append waits for the eval write lock another process holds", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-lock-"));
	try {
		const evals = join(dir, "evals");
		await mkdir(evals, { recursive: true });
		// The lock another process would hold: `withStoreLock` creates exactly this.
		await mkdir(join(evals, ".lock"));

		let settled = false;
		const pending = appendEvalTask(dir, task("blocked")).then(() => {
			settled = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 600));
		assert.equal(settled, false, "the append must not publish while another process rewrites the store");
		assert.equal(existsSync(join(evals, "solidified.jsonl")), false);

		await rm(join(evals, ".lock"), { recursive: true, force: true });
		await pending;
		assert.equal(settled, true);
		assert.equal((await loadEvalTasks(evals, 10)).length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the eval write lock is released as soon as the append returns", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-lock-"));
	try {
		await appendEvalTask(dir, task("a1"));
		// A lock left behind would turn one slow append into a project-wide stall.
		assert.equal(existsSync(join(dir, "evals", ".lock")), false);
		await appendEvalTask(dir, task("a2"));
		assert.deepEqual((await loadEvalTasks(join(dir, "evals"), 10)).map((entry) => entry.id).sort(), ["a1", "a2"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a delete takes the same lock, so it cannot swallow a concurrent append", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-eval-lock-"));
	try {
		const evals = join(dir, "evals");
		await appendEvalTask(dir, task("keep"));
		await appendEvalTask(dir, task("drop"));
		await mkdir(join(evals, ".lock"));

		let settled = false;
		const pending = deleteEvalTask(dir, "drop").then((removed) => {
			settled = true;
			return removed;
		});
		await new Promise((resolve) => setTimeout(resolve, 600));
		assert.equal(settled, false, "a rewrite must wait for whoever is rewriting the store");
		assert.equal((await loadEvalTasks(evals, 10)).length, 2);

		await rm(join(evals, ".lock"), { recursive: true, force: true });
		assert.equal(await pending, true);
		assert.deepEqual((await loadEvalTasks(evals, 10)).map((entry) => entry.id), ["keep"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a duplicate prompt prefers the decidable row over an earlier rubric row", () => {
  const rubric = { id: "r", prompt: "same", check: { type: "model_rubric", rubric: "x".repeat(300) }, split: "train" };
  const decidable = { id: "a", prompt: "same", check: { type: "assert", contains: ["PASS"] }, split: "train" };
  assert.equal(findDuplicateEvalTask([rubric, decidable], "same", "train")?.id, "a");
  assert.equal(findDuplicateEvalTask([rubric, decidable], "  same ", "train")?.id, "a");
  assert.equal(findDuplicateEvalTask([rubric, decidable], "same", "sealed"), undefined);
  assert.equal(findDuplicateEvalTask([rubric, decidable], "   ", "train"), undefined);
  assert.equal(findDuplicateEvalTask([rubric], "same", "train")?.id, "r");
});
