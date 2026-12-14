#!/usr/bin/env node
/**
 * Derive eval cases from stored experiences.
 *
 * Dry run by default. `--apply` writes each derived case as `train` and records
 * the binding in `<rsiDir>/contracts/experience-cases.jsonl`. The binding is
 * what lets a later scored round tell "this case came from that lesson" — and
 * what makes self-verification impossible: the case derived from an experience
 * may never be the case that verifies it.
 *
 * A lesson with no matching session is skipped, not faked. That is the honest
 * outcome: the store knows the lesson, the transcript does not exist, so there
 * is nothing measurable to derive.
 *
 * Usage:
 *   node scripts/rsi-experience-cases.mjs --cwd <project> [--dir <rsiDir>] [--limit 8] [--apply] [--json]
 */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { deriveExperienceCases, readExperienceBindings } = await jiti.import("../lib/rsi-experience-case.ts");
const { loadExperiences, experienceFilePath } = await jiti.import("../lib/pi-rsi/store.ts");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const asJson = args.includes("--json");
const valueOf = (flag) => {
	const index = args.indexOf(flag);
	return index >= 0 ? args[index + 1] : undefined;
};

const cwd = resolve(valueOf("--cwd") ?? process.cwd());
const rsiDir = resolve(valueOf("--dir") ?? process.env.PI_RSI_DIR ?? resolve(homedir(), ".pi", "agent", "rsi"));
const limit = Number(valueOf("--limit") ?? 8);
const minShared = Number(valueOf("--min-shared") ?? 2);
const minDistinctive = Number(valueOf("--min-distinctive") ?? 2);

const experiences = await loadExperiences(experienceFilePath(rsiDir));
const result = await deriveExperienceCases({
	dir: rsiDir,
	cwd,
	experiences,
	limit: Number.isFinite(limit) ? limit : 8,
	minShared: Number.isFinite(minShared) ? minShared : 2,
	minDistinctive: Number.isFinite(minDistinctive) ? minDistinctive : 2,
	dryRun: !apply,
});
const bindings = await readExperienceBindings(rsiDir);

if (asJson) {
	console.log(JSON.stringify({ cwd, dir: rsiDir, applied: apply, experiences: experiences.length, bindings: bindings.length, ...result }, null, 2));
} else {
	console.log(`cwd: ${cwd}`);
	console.log(`dir: ${rsiDir}`);
	console.log(`experiences: ${experiences.length}; already bound: ${bindings.length}`);
	console.log(`${apply ? "created" : "would create"}: ${result.created.length}`);
	for (const entry of result.created) {
		console.log(`  + ${entry.taskId}  <- ${entry.experienceId}  (session ${entry.sessionId})`);
	}
	const reasons = new Map();
	for (const skip of result.skipped) reasons.set(skip.reason, (reasons.get(skip.reason) ?? 0) + 1);
	for (const [reason, count] of [...reasons].sort((left, right) => right[1] - left[1])) {
		console.log(`  skipped ${count}: ${reason}`);
	}
	if (!apply && result.created.length > 0) console.log("\nRe-run with --apply to write the cases.");
}
