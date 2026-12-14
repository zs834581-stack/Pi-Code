#!/usr/bin/env node
/**
 * Seed skill-addressable eval probes.
 *
 * The solidified corpus replays whole sessions, so a skill rewrite cannot move
 * its assertions. A probe instead states a situation and grades one behavior
 * the skill is supposed to install. Probes land in `<rsiDir>/evals/probes.jsonl`
 * with split `gate`, and the automatic round ranks them ahead of
 * replay-consistency cases.
 *
 * Dry run by default — pass `--apply` to write the file (idempotent: an
 * existing probes.jsonl is never overwritten).
 *
 * Usage:
 *   node scripts/rsi-eval-probes.mjs [--dir <rsiDir>] [--apply] [--limit 12] [--json]
 */
import { resolve } from "node:path";
import { homedir } from "node:os";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { ensureProbeEvals } = await jiti.import("../lib/rsi-eval-probes.ts");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const asJson = args.includes("--json");
const dirFlag = args.indexOf("--dir");
const dir = resolve(
	dirFlag >= 0 && args[dirFlag + 1] !== undefined
		? args[dirFlag + 1]
		: process.env.PI_RSI_DIR ?? resolve(homedir(), ".pi", "agent", "rsi"),
);
const limitFlag = args.indexOf("--limit");
const limit = limitFlag >= 0 && args[limitFlag + 1] !== undefined ? Number(args[limitFlag + 1]) : undefined;

const report = await ensureProbeEvals(dir, {
	...(Number.isFinite(limit) ? { limit } : {}),
	dryRun: !apply,
});

if (asJson) {
	console.log(JSON.stringify({ dir: report.dir, written: report.written, skipped: report.skipped, families: report.families, probes: report.tasks.map((task) => task.id) }, null, 2));
} else {
	console.log(`${apply ? "applied" : "dry run"}  ${dir}`);
	if (report.skipped === "exists") {
		console.log("probes.jsonl already exists — delete it first to regenerate");
	} else if (report.skipped === "no-candidates") {
		console.log("every probe id already exists elsewhere in the store");
	} else {
		console.log(`${apply ? "wrote" : "would write"} ${report.written} probe(s) to evals/probes.jsonl`);
		console.log(`families: ${report.families.join(", ")}`);
		for (const task of report.tasks) console.log(`  + ${task.id}`);
		if (!apply) console.log("\nre-run with --apply to write the probes");
	}
}
