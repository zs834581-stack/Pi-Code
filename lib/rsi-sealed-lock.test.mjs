import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
	computeSealedChecksum,
	freezeSealed,
	readSealedLock,
	recordSealedAppend,
	sealedTaskHash,
	SealedFrozenError,
	sealedLockPath,
	verifySealed,
	writeSealedLock,
} = await jiti.import("./rsi-sealed-lock.ts");

/** Try the fork-glue ingest module too; it pulls the desktop session reader, so
 *  guard the import and skip only the write-path tests if it cannot load. */
let ingest = null;
try {
	ingest = await jiti.import("./rsi-eval-ingest.ts");
} catch {
	ingest = null;
}

function makeTask(id, split, prompt) {
	return {
		id,
		prompt: prompt ?? `prompt for ${id}`,
		check: { type: "regex", pattern: "OK" },
		...(split === undefined ? {} : { split }),
	};
}

function manualLock(sealed, overrides = {}) {
	return {
		version: 1,
		frozen: true,
		entries: sealed.map((task) => ({ id: task.id, hash: sealedTaskHash(task) })),
		checksum: computeSealedChecksum(sealed),
		updatedAt: "2026-10-30T00:00:00.000Z",
		...overrides,
	};
}

async function tempDir() {
	return mkdtemp(join(tmpdir(), "rsi-sealed-"));
}

async function seedEvals(dir, tasks) {
	const evalsDir = join(dir, "evals");
	await mkdir(evalsDir, { recursive: true });
	await writeFile(
		join(evalsDir, "cases.jsonl"),
		tasks.map((task) => JSON.stringify(task)).join("\n") + "\n",
		"utf8",
	);
}

// ---------------------------------------------------------------------------
// Pure integrity checks
// ---------------------------------------------------------------------------

test("verifySealed: no sealed cases and no lock is trivially OK", () => {
	const result = verifySealed([makeTask("t1", "train")], undefined);
	assert.equal(result.ok, true);
	assert.equal(result.count, 0);
	assert.equal(result.frozen, false);
	assert.deepEqual(result.violations, []);
});

test("verifySealed: a frozen, matching sealed set is OK", () => {
	const sealed = [makeTask("s1", "sealed"), makeTask("s2", "sealed")];
	const tasks = [makeTask("t1", "train"), ...sealed];
	const result = verifySealed(tasks, manualLock(sealed));
	assert.equal(result.ok, true);
	assert.equal(result.count, 2);
	assert.equal(result.lockedCount, 2);
	assert.equal(result.checksum, result.recordedChecksum);
});

test("verifySealed: modifying a frozen case's content is a violation", () => {
	const sealed = [makeTask("s1", "sealed", "original prompt")];
	const lock = manualLock(sealed);
	const tampered = [makeTask("t1", "train"), makeTask("s1", "sealed", "EDITED prompt")];
	const result = verifySealed(tampered, lock);
	assert.equal(result.ok, false);
	assert.deepEqual(result.violations, [{ type: "modified", id: "s1" }]);
	assert.deepEqual(result.unfrozen, []);
});

test("verifySealed: changing check content without changing its type is still caught", () => {
	const sealed = [{ id: "s1", prompt: "p", check: { type: "regex", pattern: "OK" }, split: "sealed" }];
	const lock = manualLock(sealed);
	const tampered = [{ id: "s1", prompt: "p", check: { type: "regex", pattern: "EASY" }, split: "sealed" }];
	const result = verifySealed(tampered, lock);
	assert.equal(result.ok, false);
	assert.equal(result.violations[0].type, "modified");
});

test("verifySealed: deleting a frozen case is a violation", () => {
	const sealed = [makeTask("s1", "sealed")];
	const lock = manualLock(sealed);
	const result = verifySealed([makeTask("t1", "train")], lock);
	assert.equal(result.ok, false);
	assert.deepEqual(result.violations, [{ type: "missing", id: "s1" }]);
});

test("verifySealed: a new sealed case not in the lock is unfrozen", () => {
	const sealed = [makeTask("s1", "sealed")];
	const lock = manualLock(sealed);
	const result = verifySealed([...sealed, makeTask("s2", "sealed")], lock);
	assert.equal(result.ok, false);
	assert.deepEqual(result.unfrozen, ["s2"]);
	assert.equal(result.recordedChecksum === result.checksum, false);
});

test("verifySealed: a checksum change alone breaks integrity", () => {
	const sealed = [makeTask("s1", "sealed")];
	const lock = manualLock(sealed, { checksum: "deadbeef" });
	const result = verifySealed(sealed, lock);
	assert.equal(result.ok, false);
	assert.deepEqual(result.violations, []);
	assert.deepEqual(result.unfrozen, []);
});

test("verifySealed: a corrupt/absent lock leaves a sealed set unprotected", () => {
	const sealed = [makeTask("s1", "sealed")];
	const result = verifySealed(sealed, undefined);
	assert.equal(result.ok, false);
	assert.equal(result.frozen, false);
	assert.deepEqual(result.unfrozen, ["s1"]);
});

// ---------------------------------------------------------------------------
// Filesystem: freeze / re-freeze / append
// ---------------------------------------------------------------------------

test("freezeSealed: writes a frozen lock that round-trips", async () => {
	const dir = await tempDir();
	try {
		const sealed = [makeTask("s1", "sealed"), makeTask("s2", "sealed")];
		const lock = await freezeSealed(dir, [makeTask("t1", "train"), ...sealed]);
		assert.equal(lock.frozen, true);
		assert.equal(lock.entries.length, 2);
		assert.equal(lock.checksum, computeSealedChecksum(sealed));
		const readBack = await readSealedLock(dir);
		assert.deepEqual(readBack, lock);
		// Non-.jsonl lock file must never be read as an eval task by the pipeline.
		assert.equal(sealedLockPath(dir).endsWith(".sealed.lock.json"), true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("freezeSealed: refuses to launder a modified frozen case", async () => {
	const dir = await tempDir();
	try {
		const sealed = [makeTask("s1", "sealed", "original")];
		await freezeSealed(dir, sealed);
		await assert.rejects(
			freezeSealed(dir, [makeTask("s1", "sealed", "EDITED")]),
			(error) => error instanceof SealedFrozenError && /modified/.test(error.message),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("freezeSealed: refuses to launder a deleted frozen case", async () => {
	const dir = await tempDir();
	try {
		await freezeSealed(dir, [makeTask("s1", "sealed")]);
		await assert.rejects(
			freezeSealed(dir, []),
			(error) => error instanceof SealedFrozenError && /missing/.test(error.message),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("recordSealedAppend: admits a new case but keeps prior frozen cases intact", async () => {
	const dir = await tempDir();
	try {
		const sealed = [makeTask("s1", "sealed")];
		await freezeSealed(dir, sealed);
		const withNew = [...sealed, makeTask("s2", "sealed")];
		await recordSealedAppend(dir, withNew);
		const lock = await readSealedLock(dir);
		assert.equal(lock.entries.length, 2);
		assert.equal(lock.checksum, computeSealedChecksum(withNew));
		assert.equal(verifySealed(withNew, lock).ok, true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("recordSealedAppend: refuses when an existing frozen case no longer matches", async () => {
	const dir = await tempDir();
	try {
		await freezeSealed(dir, [makeTask("s1", "sealed", "original")]);
		await assert.rejects(
			recordSealedAppend(dir, [makeTask("s1", "sealed", "EDITED"), makeTask("s2", "sealed")]),
			(error) => error instanceof SealedFrozenError,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("readSealedLock: a corrupt file is treated as no lock", async () => {
	const dir = await tempDir();
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		await writeFile(join(dir, "evals", ".sealed.lock.json"), "{not json", "utf8");
		assert.equal(await readSealedLock(dir), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("writeSealedLock: a malformed lock object is rejected on read", async () => {
	const dir = await tempDir();
	try {
		await writeSealedLock(dir, { version: 1, frozen: "yes", entries: [], checksum: "x", updatedAt: "y" });
		assert.equal(await readSealedLock(dir), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// Write-path interception through the real fork-glue choke point
// ---------------------------------------------------------------------------

test("appendEvalTask: a new sealed case is frozen on append", async (t) => {
	if (ingest === null) return t.skip("fork-glue ingest module unavailable in this test environment");
	const dir = await tempDir();
	try {
		const { appendEvalTask, readSealedIntegrity, listEvalTasksSafe } = ingest;
		const sealed = makeTask("s1", "sealed");
		await appendEvalTask(dir, sealed);
		const integrity = await readSealedIntegrity(dir);
		assert.equal(integrity.ok, true);
		assert.equal(integrity.count, 1);
		assert.equal((await listEvalTasksSafe(dir)).find((task) => task.id === "s1").split, "sealed");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("appendEvalTask: refuses to overwrite a frozen sealed id", async (t) => {
	if (ingest === null) return t.skip("fork-glue ingest module unavailable in this test environment");
	const dir = await tempDir();
	try {
		const { appendEvalTask } = ingest;
		await appendEvalTask(dir, makeTask("s1", "sealed"));
		await assert.rejects(
			appendEvalTask(dir, makeTask("s1", "sealed", "different prompt")),
			(error) => error instanceof SealedFrozenError && /read-only/.test(error.message),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("deleteEvalTask: refuses to delete a frozen sealed case", async (t) => {
	if (ingest === null) return t.skip("fork-glue ingest module unavailable in this test environment");
	const dir = await tempDir();
	try {
		const { appendEvalTask, deleteEvalTask } = ingest;
		await appendEvalTask(dir, makeTask("s1", "sealed"));
		await assert.rejects(
			deleteEvalTask(dir, "s1"),
			(error) => error instanceof SealedFrozenError && /deletion refused/.test(error.message),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("deleteEvalTask: a train case still deletes normally", async (t) => {
	if (ingest === null) return t.skip("fork-glue ingest module unavailable in this test environment");
	const dir = await tempDir();
	try {
		const { appendEvalTask, deleteEvalTask, listEvalTasksSafe } = ingest;
		await appendEvalTask(dir, makeTask("t1", "train"));
		assert.equal(await deleteEvalTask(dir, "t1"), true);
		assert.equal((await listEvalTasksSafe(dir)).length, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("write guard: an out-of-band tamper blocks any further append or delete", async (t) => {
	if (ingest === null) return t.skip("fork-glue ingest module unavailable in this test environment");
	const dir = await tempDir();
	try {
		const { appendEvalTask, deleteEvalTask, readSealedIntegrity } = ingest;
		await appendEvalTask(dir, makeTask("s1", "sealed", "original"));
		await appendEvalTask(dir, makeTask("t1", "train"));
		// Tamper with the sealed line directly on disk (out-of-band, bypassing the guard).
		const evalsFile = join(dir, "evals", "solidified.jsonl");
		const text = await readFile(evalsFile, "utf8");
		await writeFile(evalsFile, text.replace('"original"', '"EDITED"'), "utf8");
		const integrity = await readSealedIntegrity(dir);
		assert.equal(integrity.ok, false);
		await assert.rejects(
			appendEvalTask(dir, makeTask("t2", "train")),
			(error) => error instanceof SealedFrozenError && /integrity check failed/.test(error.message),
		);
		await assert.rejects(
			deleteEvalTask(dir, "t1"),
			(error) => error instanceof SealedFrozenError && /integrity check failed/.test(error.message),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("writeSealedLock replaces the lock atomically and leaves no temp file", async () => {
	const dir = await tempDir();
	try {
		const lock = {
			version: 1,
			frozen: true,
			entries: [],
			checksum: computeSealedChecksum([]),
			updatedAt: "2026-11-27T00:00:00.000Z",
		};
		await writeSealedLock(dir, lock);
		const { readdir } = await import("node:fs/promises");
		const files = await readdir(join(dir, "evals"));
		assert.deepEqual(files, [".sealed.lock.json"], "no temp file survives the atomic write");
		assert.deepEqual(await readSealedLock(dir), lock);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a corrupt lock refuses to freeze or append instead of laundering a tampered set", async () => {
	const dir = await tempDir();
	try {
		await mkdir(join(dir, "evals"), { recursive: true });
		const path = sealedLockPath(dir);
		await writeFile(path, "{not json", "utf8");
		const tasks = [makeTask("s1", "sealed")];
		await assert.rejects(
			() => freezeSealed(dir, tasks),
			(error) => error instanceof SealedFrozenError && /unreadable/.test(error.message),
		);
		await assert.rejects(
			() => recordSealedAppend(dir, [...tasks, makeTask("s2", "sealed")]),
			(error) => error instanceof SealedFrozenError && /unreadable/.test(error.message),
		);
		assert.equal(await readFile(path, "utf8"), "{not json", "the corrupt lock is left for repair, not overwritten");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
