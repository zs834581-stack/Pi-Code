import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const holdout = await jiti.import("./rsi-holdout.ts");
const provenance = await jiti.import("./rsi-eval-provenance.ts");
const ingest = await jiti.import("./rsi-eval-ingest.ts");

function task(id, split = "train") {
	return {
		id,
		prompt: `prompt for ${id}`,
		// Long enough to be a real pattern (`checkIsSpecific`), though the holdout
		// only requires a decidable type.
		check: { type: "regex", pattern: `^${id}-[0-9a-f]{8}$` },
		split,
	};
}

async function store(tasks) {
	const dir = await mkdtemp(join(tmpdir(), "rsi-holdout-"));
	await mkdir(join(dir, "evals"), { recursive: true });
	await writeFile(
		join(dir, "evals", "seeds.jsonl"),
		`${tasks.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		"utf8",
	);
	return dir;
}

test("the holdout grows to the floor from train cases and freezes what it promotes", async () => {
	// Twenty cases: eight sealed leaves twelve for the gate, well above its floor.
	const tasks = Array.from({ length: 20 }, (_, index) => task(`case-${index}`));
	const dir = await store(tasks);
	try {
		await provenance.recordContractProvenance(dir, { tasks, cwd: "D:/repo" });
		const result = await holdout.ensureSealedFloor(dir);
		assert.equal(result.promoted.length, 8);
		assert.equal(result.sealed, 8);
		assert.equal(result.shortfall, undefined);

		// Frozen, or the next round refuses on an unfrozen sealed case.
		const integrity = await ingest.readSealedIntegrity(dir);
		assert.equal(integrity.ok, true, JSON.stringify(integrity));
		assert.equal(integrity.frozen, true);

		// Deterministic: a second call has nothing to do.
		const again = await holdout.ensureSealedFloor(dir);
		assert.deepEqual(again.promoted, []);
		assert.equal(again.sealed, 8);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a prompt the proposer has already seen is not holdout material", async () => {
	// Ten failures (shown to the proposer as "where you failed") and two ordinary
	// contract probes: only the last two may become the exam.
	const failed = Array.from({ length: 10 }, (_, index) => task(`seen-${index}`));
	const fresh = [task("fresh-a"), task("fresh-b")];
	const tasks = [...failed, ...fresh];
	const dir = await store(tasks);
	try {
		await provenance.recordContractProvenance(dir, { tasks: fresh, cwd: "D:/repo" });
		await provenance.recordMeasuredFailures(dir, {
			tasks: failed,
			baselinePasses: Object.fromEntries(failed.map((entry) => [entry.id, 0])),
			runs: 3,
			improvementId: "harness-1",
		});
		const result = await holdout.ensureSealedFloor(dir, { floor: 5 });
		assert.deepEqual(result.promoted.sort(), ["fresh-a", "fresh-b"]);
		assert.equal(result.sealed, 2);
		assert.match(result.shortfall, /only 2 eligible/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a trace rule derived from the project is exam material too", async () => {
	// `trace-policy` evidence names the project trajectory, exactly like a
	// contract policy — it is not the loop's own output. Excluding it kept a
	// store with ten derivation rules at a two-case exam, and two cases cannot
	// guard a policy change.
	const tasks = Array.from({ length: 20 }, (_, index) => task(`rule-${index}`));
	const dir = await store(tasks);
	try {
		await provenance.recordProvenance(
			dir,
			tasks.map((entry) => ({
				taskId: entry.id,
				kind: "trace-policy",
				at: new Date().toISOString(),
				artifactHash: provenance.artifactHash(entry),
				evidence: "D:/repo: trajectory rule",
				cwd: "D:/repo",
			})),
		);
		const result = await holdout.ensureSealedFloor(dir, { floor: 8 });
		assert.equal(result.sealed, 8);
		assert.equal(result.decisive, true);
		assert.equal(result.shortfall, undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a shortfall holdout says it cannot decide anything", async () => {
	const tasks = [
		task("only-a"),
		task("only-b"),
		...Array.from({ length: 10 }, (_, index) => task(`other-${index}`)),
	];
	const dir = await store(tasks);
	try {
		await provenance.recordContractProvenance(dir, { tasks: [task("only-a"), task("only-b")], cwd: "D:/repo" });
		const result = await holdout.ensureSealedFloor(dir, { floor: 8 });
		assert.equal(result.sealed, 2);
		assert.equal(result.decisive, false, "two cases are a coin flip, not an exam");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a tampered sealed case blocks growth before the split is rewritten", async () => {
	const tasks = Array.from({ length: 20 }, (_, index) => task(`case-${index}`));
	const dir = await store(tasks);
	try {
		await provenance.recordContractProvenance(dir, { tasks, cwd: "D:/repo" });
		const first = await holdout.ensureSealedFloor(dir, { floor: 2 });
		assert.equal(first.sealed, 2);

		// Out-of-band edit of one frozen sealed case: the lock still records the
		// original content, so growing the exam must refuse instead of writing a
		// new split that the lock can never match.
		const path = join(dir, "evals", "seeds.jsonl");
		const lines = (await readFile(path, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
		const sealedLine = lines.find((line) => line.split === "sealed");
		sealedLine.prompt = `${sealedLine.prompt} tampered`;
		await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");

		const grown = await holdout.ensureSealedFloor(dir, { floor: 8 });
		assert.deepEqual(grown.promoted, []);
		assert.equal(grown.decisive, false);
		assert.match(grown.shortfall, /integrity check/);
		const sealedAfter = (await ingest.listEvalTasksSafe(dir)).filter((entry) => entry.split === "sealed");
		assert.equal(sealedAfter.length, 2, "no train case was moved into a tampered exam");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a holdout blocked by the gate reserve still reports how many cases were eligible", async () => {
	const tasks = [task("frozen", "sealed"), task("candidate", "train")];
	const dir = await store(tasks);
	try {
		await provenance.recordContractProvenance(dir, { tasks: [tasks[1]], cwd: "D:/repo" });
		const result = await holdout.ensureSealedFloor(dir, { floor: 2 });
		assert.deepEqual(result.promoted, []);
		assert.equal(result.eligible, 1, "eligible is the pool size, not zero when the cap blocks promotion");
		assert.match(result.shortfall, /no room/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the loop's own lesson cases never become exam material", async () => {
	const tasks = [task("withdrawn"), task("kept")];
	const dir = await store(tasks);
	try {
		await provenance.recordExperienceProvenance(dir, {
			tasks,
			claims: [{
				taskId: "withdrawn",
				experienceId: "exp_a",
				verifiedOn: [],
				passes: 3,
				runs: 3,
				necessary: true,
				baselinePasses: 0,
				improvementId: "harness-1",
			}],
		});
		await provenance.recordContractProvenance(dir, { tasks: [task("kept")], cwd: "D:/repo" });
		await provenance.retractEvidenceForImprovement(dir, { improvementId: "harness-1", reason: "rolled back" });

		const after = await holdout.ensureSealedFloor(dir, { floor: 1 });
		assert.deepEqual(after.promoted, ["kept"], "an experience case stays a regression guard, not an exam case");
		const ids = (await ingest.listEvalTasksSafe(dir)).filter((entry) => entry.split === "sealed").map((entry) => entry.id);
		assert.deepEqual(ids, ["kept"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a refuted adversarial record is never exam material even with a matching hash", async () => {
	const tasks = [task("refuted"), task("kept")];
	const dir = await store(tasks);
	try {
		await provenance.recordProvenance(dir, [{
			taskId: "refuted",
			kind: "adversarial",
			at: new Date().toISOString(),
			artifactHash: provenance.artifactHash(tasks[0]),
			evidence: "counterexample",
			refuter: "independent refuter",
			refuted: true,
		}]);
		await provenance.recordContractProvenance(dir, { tasks: [tasks[1]], cwd: "D:/repo" });
		const result = await holdout.ensureSealedFloor(dir, { floor: 1 });
		assert.deepEqual(result.promoted, ["kept"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a corrupt sealed lock fails closed before the split is written", async () => {
	const tasks = Array.from({ length: 10 }, (_, index) => task(`case-${index}`));
	const dir = await store(tasks);
	try {
		await provenance.recordContractProvenance(dir, { tasks, cwd: "D:/repo" });
		await writeFile(join(dir, "evals", ".sealed.lock.json"), "{not json", "utf8");
		const result = await holdout.ensureSealedFloor(dir, { floor: 2 });
		assert.deepEqual(result.promoted, []);
		assert.equal(result.decisive, false);
		assert.match(result.shortfall, /sealed lock is unreadable/);
		const sealed = (await ingest.listEvalTasksSafe(dir)).filter((entry) => entry.split === "sealed");
		assert.equal(sealed.length, 0, "the split was not touched before the lock check");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
