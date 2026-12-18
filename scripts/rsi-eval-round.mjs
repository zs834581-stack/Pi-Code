#!/usr/bin/env node
/**
 * Run one *real* scored round and report what the evidence chain recorded.
 *
 * This is the script the loop was missing: every other test proves the chain by
 * injecting a fake runner, so `provenance.jsonl` never received a
 * `measured-failure` line on a real workspace. This driver uses the production
 * replay strategy (in-process when available, the pi CLI otherwise) and a real
 * model for proposals, so a round that fails every baseline run finally leaves
 * the evidence the next round consumes.
 *
 * It is deliberately small and boring: prepare cases → score → print the
 * admission/provenance delta. It is not a daemon and it does not recurse; run it
 * twice to see promotion happen.
 *
 * Cost: ~2 arms × cases × runs replays. Defaults (3 cases, 3 runs, 40 calls)
 * are the smallest configuration that can satisfy the gate's `runs >= 3`.
 *
 * Usage:
 *   node scripts/rsi-eval-round.mjs --cwd <project> [--dir <rsiDir>] \
 *     [--tasks 3] [--runs 3] [--calls 40] [--minutes 30] [--model <id>] \
 *     [--dry] [--force]
 */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { runHarnessImprovement, planScoringBudget } = await jiti.import("../lib/rsi-harness-improve.ts");
const { readTraceRules } = await jiti.import("../lib/rsi-trace.ts");
const { effectiveRsiSettings } = await jiti.import("../lib/rsi-config.ts");
const { resolveGuardrailConfig } = await jiti.import("../lib/rsi-guardrail.ts");
const { ensureContractEvals, contractEpoch } = await jiti.import("../lib/rsi-eval-contract.ts");
const { ensureProbeEvals } = await jiti.import("../lib/rsi-eval-probes.ts");
const { readEvalStore, dedupeEvalTasks, readSealedIntegrity } = await jiti.import("../lib/rsi-eval-ingest.ts");
const { readProvenance, summarizeProvenance } = await jiti.import("../lib/rsi-eval-provenance.ts");
const { deriveExperienceCases, readExperienceBindings } = await jiti.import("../lib/rsi-experience-case.ts");const { loadExperiences, experienceFilePath } = await jiti.import("../lib/pi-rsi/store.ts");

const args = process.argv.slice(2);
const dry = args.includes("--dry");
const force = args.includes("--force");
const valueOf = (flag) => {
	const index = args.indexOf(flag);
	return index >= 0 ? args[index + 1] : undefined;
};
const number = (flag, fallback) => {
	const value = Number(valueOf(flag));
	return Number.isFinite(value) ? value : fallback;
};

const cwd = resolve(valueOf("--cwd") ?? process.cwd());
const rsiDir = resolve(valueOf("--dir") ?? process.env.PI_RSI_DIR ?? resolve(homedir(), ".pi", "agent", "rsi"));
const tasks = number("--tasks", 3);
const runs = Math.max(3, number("--runs", 3));
const calls = number("--calls", 40);
const minutes = number("--minutes", 30);
// The round planner reserves `min(timeoutMs, totalTimeoutMs) / 4` per replay and
// keeps 20% of the clock in reserve, so the configured per-replay timeout is
// what decides how many calls fit. Left at the 8-minute default, a 20-minute
// round can only afford 8 calls — fewer than 2 arms × 3 runs plus the sealed
// cases, i.e. "budget infeasible" on a perfectly reasonable configuration.
const replayTimeout = number("--replay-timeout", 180_000);
const model = valueOf("--model");

const settings = effectiveRsiSettings(rsiDir);
const guardrailConfig = resolveGuardrailConfig(settings.guardrail);

// 1 — make sure the round has something decidable to score. All three are
// idempotent: contract probes, practice probes, and (new) experience cases.
// A dry run writes nothing at all, including these.
let derived = { created: [], skipped: [] };
if (!dry) {
	await ensureContractEvals(rsiDir, { cwd, epoch: await contractEpoch(rsiDir) }).catch((error) => {
		console.warn(`contract probes skipped: ${error instanceof Error ? error.message : error}`);
	});
	const probes = await ensureProbeEvals(rsiDir).catch((error) => {
		console.warn(`practice probes skipped: ${error instanceof Error ? error.message : error}`);
		return undefined;
	});
	// A gate case written into probes.jsonl is demoted to train in place, which
	// silently removes it from the win count. Say so instead of letting the round
	// look like it scored the probes it never scored.
	if (probes?.demoted !== undefined && probes.demoted.length > 0) {
		console.warn(`practice probes demoted out of gate: ${probes.demoted.join(", ")} (gate cases belong in evals/trace-probes.jsonl)`);
	}
	derived = await deriveExperienceCases({
		dir: rsiDir,
		cwd,
		experiences: await loadExperiences(experienceFilePath(rsiDir)),
		limit: 4,
	}).catch((error) => {
		console.warn(`experience cases skipped: ${error instanceof Error ? error.message : error}`);
		return { created: [], skipped: [] };
	});
}

const store = await readEvalStore(rsiDir);
const bindings = await readExperienceBindings(rsiDir);
const boundIds = new Set(bindings.map((binding) => binding.taskId));
const unique = dedupeEvalTasks(store.tasks, boundIds);
const gate = unique.filter((task) => task.split === "gate");
const train = unique.filter((task) => task.split !== "gate" && task.split !== "sealed");

console.log(`cwd: ${cwd}`);
console.log(`dir: ${rsiDir}`);
console.log(`cases: ${unique.length} (gate ${gate.length}, train ${train.length}, sealed ${unique.length - gate.length - train.length})`);
console.log(`experience-bound cases: ${bindings.length}; derived this run: ${derived.created.length}`);
if (store.error !== undefined) console.log(`eval store error: ${store.error}`);
console.log(`plan: ${tasks} case(s) × ${runs} run(s) × 2 arms ≈ ${tasks * runs * 2} replays, budget ${calls} calls / ${minutes} min, ${replayTimeout / 1000}s per replay`);

if (dry) {
	// Ask the real planner, do not fake it: `[...gate, ...train].slice(0, tasks)`
	// previewed a plan the round would never run (it ignored rank, the breadth
	// quota and the call budget), so a wider gate set looked like it would score
	// train cases when in fact it scored only gate cases.
	const traced = new Set((await readTraceRules(rsiDir).catch(() => new Map())).keys());
	const plan = planScoringBudget({
		feedback: unique.filter((task) => task.split !== "sealed"),
		heldOut: unique.filter((task) => task.split === "sealed"),
		runs,
		controlRuns: settings.harness.noise?.enabled === false ? 0 : (settings.harness.noise?.controlRuns ?? 2),
		timeoutMs: replayTimeout,
		totalTimeoutMs: minutes * 60_000,
		maxCalls: calls,
		maxCasesCap: tasks,
		traced,
		priority: boundIds,
		gate: settings.improve.gate,
	});
	for (const task of plan.feedback) console.log(`  would score ${task.id} [${task.split ?? "train"}] ${task.check.type}`);
	const bySplit = plan.feedback.reduce((acc, task) => ({ ...acc, [task.split ?? "train"]: (acc[task.split ?? "train"] ?? 0) + 1 }), {});
	console.log(`plan detail: ${plan.feedback.length} scored ${JSON.stringify(bySplit)}, ${plan.estimatedCalls} calls, ${plan.perCallMs}ms/call${plan.infeasible ? " — INFEASIBLE" : ""}`);
	console.log("\nDry run: nothing was scored and no provenance was written.");
	process.exit(0);
}

// 2 — the actual round.
const before = summarizeProvenance(unique, await readProvenance(rsiDir));
const started = Date.now();
const result = await runHarnessImprovement({
	cwd,
	rsiDir,
	config: {
		...settings.improve,
		runs,
		maxTasks: tasks,
		maxCalls: calls,
		timeoutMs: replayTimeout,
		totalTimeoutMs: minutes * 60_000,
	},
	...(model === undefined
		? (settings.config.model ?? settings.improve.model) === undefined
			? {}
			: { model: settings.config.model ?? settings.improve.model }
		: { model }),
	guardrail: guardrailConfig,
	force,
});

// 3 — evidence becomes weight: the store learns which lessons were load-bearing.
const { settleFeedback } = await jiti.import("../lib/rsi-feedback.ts");
const learned = await settleFeedback(rsiDir).catch(() => ({ applied: [], skipped: 0 }));

const after = summarizeProvenance(unique, await readProvenance(rsiDir));
const report = result.report;
console.log(`\nstatus: ${result.status} — ${result.message}`);
if (report?.model !== undefined) console.log(`model: ${report.model}${model === undefined ? " (from settings)" : " (--model)"}`);
console.log(`elapsed: ${Math.round((Date.now() - started) / 1000)}s; calls: ${report?.calls ?? 0}`);
if (report !== undefined) {
	console.log(`score: ${(report.baselineScore * 100).toFixed(1)}% → ${(report.score * 100).toFixed(1)}%`);
	console.log(`wins ${report.summary.wins}, regressions ${report.summary.regressions}, complete ${report.summary.complete}`);
	if (report.admission !== undefined) {
		console.log(`admission: admitted ${report.admission.admitted}, demoted ${report.admission.demoted}, promoted ${report.admission.promoted}`);
	}
	console.log(`gate: ${report.gateReason}`);
}
console.log(
	`provenance: measured-failure ${before.byKind["measured-failure"]}→${after.byKind["measured-failure"]}, ` +
		`experience ${before.byKind.experience}→${after.byKind.experience}, ` +
		`adversarial ${before.byKind.adversarial}→${after.byKind.adversarial}`,
);
// Read after the round: the split line at the top is a pre-round snapshot, and
// the holdout is grown *inside* the run (see `rsi-holdout`).
const holdout = await readSealedIntegrity(rsiDir).catch(() => undefined);
if (holdout !== undefined) {
	console.log(`holdout: ${holdout.count} sealed (frozen ${holdout.frozen ? "yes" : "no"}, integrity ${holdout.ok ? "ok" : "broken"})`);
}
if (learned.applied.length > 0) {
	console.log(
		`weight moves: ${learned.applied.length} (${learned.applied.map((move) => `${move.experienceId} ${move.delta > 0 ? "+" : ""}${move.delta.toFixed(2)}`).join(", ")})`,
	);
}
if (after.byKind["measured-failure"] === before.byKind["measured-failure"] && after.byKind.experience === before.byKind.experience) {
	console.log(
		"\nNo new evidence. That is a real result, not a failure: either every baseline run passed " +
			"(nothing failed to measure), or the round never reached both arms (check calls/budget above).",
	);
} else {
	console.log("\nEvidence landed. Run this script again to see the promoted cases decide the next round.");
}

process.exit(result.ok ? 0 : 1);
