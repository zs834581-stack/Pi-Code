import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { appendLedgerEntry, readLedger, LEDGER_FILE } = await jiti.import("./rsi-ledger.ts");

const entry = (id, round) => ({
	id,
	createdAt: "2026-11-13T00:00:00.000Z",
	round,
	components: [],
	hypothesis: "try it",
	score: 0,
	deltaS: 0,
	deltaC: 0,
	accepted: false,
	reason: "no measurable gain",
});

test("a missing ledger is empty; an unreadable one is an error", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-ledger-"));
	try {
		assert.deepEqual(await readLedger(dir), [], "a fresh install has no ledger");
		// A directory in place of the file makes readFile fail with EISDIR.
		await mkdir(join(dir, LEDGER_FILE), { recursive: true });
		await assert.rejects(readLedger(dir), /ledger unreadable/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("appending terminates a torn previous line instead of gluing onto it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-ledger-torn-"));
	try {
		// A crash mid-write leaves valid JSON without its newline. Appending the
		// next entry used to glue both into one invalid line, losing two rounds.
		await writeFile(join(dir, LEDGER_FILE), JSON.stringify(entry("a", 0)), "utf8");
		await appendLedgerEntry(dir, entry("b", 1));
		const entries = await readLedger(dir);
		assert.deepEqual(entries.map((item) => item.id), ["a", "b"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
