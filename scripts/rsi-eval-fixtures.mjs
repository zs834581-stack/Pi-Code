#!/usr/bin/env node
/**
 * Snapshot the workspaces that solidified eval cases were recorded against.
 *
 * A case that asserts on `catalog.ts` cannot be measured in an empty temp dir:
 * both arms score zero and the round learns nothing. This command copies every
 * file such an assertion names into `<rsiDir>/fixtures/<taskId>/` and rewrites
 * the case's `cwd` to that snapshot, so the loop replays against a reproducible
 * workspace instead of an empty one.
 *
 * Dry run by default — pass `--apply` to rewrite the store (a timestamped
 * `.bak-*` copy is written first).
 *
 * Usage:
 *   node scripts/rsi-eval-fixtures.mjs [--dir <rsiDir>] [--apply] [--json]
 */
import { resolve } from "node:path";
import { homedir } from "node:os";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { backfillEvalFixtures, describeFixture } = await jiti.import("../lib/rsi-eval-fixtures.ts");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const asJson = args.includes("--json");
const dirFlag = args.indexOf("--dir");
const dir = resolve(
	dirFlag >= 0 && args[dirFlag + 1] !== undefined
		? args[dirFlag + 1]
		: process.env.PI_RSI_DIR ?? resolve(homedir(), ".pi", "agent", "rsi"),
);

const report = await backfillEvalFixtures(dir, { dryRun: !apply, maxSourceFiles: 20_000 });

if (asJson) {
	console.log(JSON.stringify(report, null, 2));
} else {
	const snapshotted = report.tasks.filter((task) => task.copied.length > 0);
	const failed = report.tasks.filter((task) => task.copied.length === 0);
	console.log(`${apply ? "applied" : "dry run"}  ${report.dir}`);
	console.log(`${apply ? "snapshots" : "would snapshot"}: ${snapshotted.length}   not snapshotted: ${failed.length}   prose-only: ${report.notFileShaped.length}`);
	for (const task of snapshotted) console.log(`  + ${task.taskId}: ${describeFixture(task)}`);
	for (const task of failed) console.log(`  - ${task.taskId}: ${task.skippedReason ?? "no files found"}`);
	if (report.notFileShaped.length > 0) {
		console.log(`  (no file in assertion: ${report.notFileShaped.slice(0, 8).join(", ")}${report.notFileShaped.length > 8 ? ", …" : ""})`);
	}
	if (report.backup !== undefined) console.log(`backup: ${report.backup}`);
	if (!apply && snapshotted.length > 0) console.log("\nre-run with --apply to rewrite the store");
}
