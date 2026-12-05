#!/usr/bin/env node
/**
 * Read-only diagnostic: which stored eval cases are worth migrating to graded
 * `checks`?
 *
 * P2a scores a case by "checks passed / checks total", but existing cases stay
 * binary on purpose (no bulk migration). A case with a single anchor cannot be
 * split; one whose `assert` already lists two anchors can, and would then score
 * 0.5 instead of 0 when a candidate reproduces one of them.
 *
 * This script never writes. It reports, per case: whether it is graded already,
 * how many anchor assertions a binary `assert` carries, and the last measured
 * baseline/candidate counts from the ledger when available.
 *
 * Usage:
 *   node scripts/rsi-partial-preview.mjs [--dir <rsiDir>] [--json]
 *
 * Defaults to `PI_RSI_DIR` or `~/.pi/agent/rsi`.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const args = process.argv.slice(2);
const dirFlag = args.indexOf("--dir");
const json = args.includes("--json");
const dir = dirFlag >= 0
	? args[dirFlag + 1]
	: process.env.PI_RSI_DIR?.trim() || join(homedir(), ".pi", "agent", "rsi");
if (dir === undefined) {
	console.error("missing --dir <rsiDir>");
	process.exit(2);
}

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { readEvalStore } = await jiti.import("../lib/rsi-eval-ingest.ts");
const { checksOf, isPartial } = await jiti.import("../lib/rsi-eval-partial.ts");
const { readLedger } = await jiti.import("../lib/rsi-ledger.ts");
const { latestCaseOutcomes } = await jiti.import("../lib/rsi-regret.ts");

const store = await readEvalStore(dir);
if (store.error !== undefined) {
	console.error(`eval store unreadable: ${store.error}`);
	process.exit(1);
}

const ledger = await readLedger(dir).catch(() => []);
const latest = new Map(latestCaseOutcomes(ledger).map((item) => [item.id, item]));

const rows = store.tasks.map((task) => {
	const record = latest.get(task.id);
	const anchors = task.check.type === "assert" ? (task.check.contains ?? []).length : 0;
	return {
		id: task.id,
		split: task.split ?? "train",
		checkType: task.check.type,
		checkCount: checksOf(task).length,
		graded: isPartial(task),
		/** A binary assert with >= 2 anchors is the only shape P2b can split. */
		splittable: !isPartial(task) && task.check.type === "assert" && anchors >= 2,
		anchors,
		lastBaseline: record === undefined
			? undefined
			: record.baseScore === undefined
				? record.base
				: record.baseScore,
		lastCandidate: record === undefined
			? undefined
			: record.candScore === undefined
				? record.cand
				: record.candScore,
	};
});

if (json) {
	console.log(JSON.stringify({ dir, cases: rows }, null, 2));
} else {
	const graded = rows.filter((row) => row.graded);
	const splittable = rows.filter((row) => row.splittable);
	console.log(`RSI dir: ${dir}`);
	console.log(`cases: ${rows.length} (graded ${graded.length}, splittable ${splittable.length})`);
	for (const row of rows) {
		const measured = row.lastBaseline === undefined
			? "unmeasured"
			: `last ${row.lastBaseline} -> ${row.lastCandidate}`;
		console.log(
			`  ${row.graded ? "graded " : row.splittable ? "split  " : "binary "} ${row.id} [${row.split}] ${row.checkType}×${row.checkCount} ${measured}`,
		);
	}
	console.log("");
	console.log("A split only helps a case whose baseline is below the full score; a");
	console.log("saturated case stays at 1.0 either way. Nothing was modified.");
}
