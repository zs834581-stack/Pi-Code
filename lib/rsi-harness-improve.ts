/**
 * RRSI — multi-component Harness improvement pipeline (fork glue).
 *
 * Reuses the vendored replay runner, check evaluator and promotion gate, but
 * widens the mutation surface from one SKILL.md to a declared set of Harness
 * components. The vendored runner only accepts one `skillPath`, so bodies are
 * encoded into a single bundle for replay and split back on promotion.
 *
 * Order of the evidence regime (RRSI):
 *   proposer: C structured exploration, 5 annealed edit budget
 *   selector: 1 leakage screening (before scoring), E noise floor, F cost
 *   authority: 7 independent grant + audit
 *   memory: 4 evidence ledger, 6 component pruning
 *
 * No vendored file is modified; `rsi:sync:check` stays green.
 */

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateCheck } from "./pi-rsi/improve/checks.ts";
import { loadEvalTasks } from "./pi-rsi/improve/evalset.ts";
import { decideImprovement, NOISE_SIGMAS } from "./pi-rsi/improve/gate.ts";
import { checkSurface } from "./rsi-guardrail.ts";
import { replaceManagedBlock } from "./pi-rsi/improve/skill-block.ts";
import type {
	EvalTask,
	ImprovementSummary,
	Judge,
	ReplayRunner,
} from "./pi-rsi/improve/types.ts";
import type { ImproveConfig, ImproveGatePolicy } from "./pi-rsi/improve/config.ts";
import { dedupeEvalTasks, evalsDir, readSealedIntegrity } from "./rsi-eval-ingest.ts";
import { completeRsiText } from "./rsi-completion.ts";
import { openRsiCompletion, type RsiCompletion } from "./rsi-runtime.ts";
import { chooseReplayStrategy, createReplayRunnerFor } from "./rsi-replay.ts";
import { createJudge } from "./pi-rsi/improve/judge.ts";
import { recordLineage } from "./rsi-genealogy.ts";
import {
	checkEditBudget,
	evaluateEvidence,
	measureStddev,
	readBestScore,
	screenLeakage,
	writeBestScore,
	type BestScore,
	type EvidenceVerdict,
} from "./rsi-evidence.ts";
import {
	appendLedgerEntry,
	coldComponents,
	negativeEvidence,
	nextRound,
	pruneTargets,
	readLedger,
	type LedgerEntry,
} from "./rsi-ledger.ts";
import {
	authorize,
	rollbackHarnessImprovement,
	type AuthorityDecision,
} from "./rsi-authority.ts";
import {
	backupComponents,
	decodeHarnessBundle,
	encodeHarnessBundle,
	readComponentBody,
	resolveHarnessSettings,
	resolveHarnessSurface,
	restoreComponents,
	writeComponentBody,
	type HarnessComponentSpec,
	type HarnessSettings,
	type RsiHarnessConfig,
} from "./rsi-harness-surface.ts";
import {
	adoptionTag,
	behavioralContrast,
	positiveEvidence,
	scopedProposalInstruction,
	type BehavioralContrast,
} from "./rsi-recursion.ts";

export interface HarnessImproveDeps {
	runner: ReplayRunner;
	judge: Judge;
	completion?: RsiCompletion;
	/** Inject a deterministic proposer (tests and no-model environments). */
	propose?: (input: ProposeInput) => Promise<string>;
	now?: () => Date;
}

export interface ProposeInput {
	id: string;
	kind: string;
	current: string;
	negativeEvidence: string;
	pruned: readonly string[];
	/** ② confirmed directions from past rounds; optional so injected proposers are unaffected. */
	positiveEvidence?: string;
}

export interface HarnessImproveOptions {
	cwd: string;
	rsiDir: string;
	config: ImproveConfig;
	harness?: RsiHarnessConfig;
	model?: string;
	piBin?: string;
	/** Name of the skill component to resolve (same meaning as PI_RSI_SKILL). */
	envSkill?: string;
	proposalOnly?: boolean;
	dryRun?: boolean;
	force?: boolean;
	deps?: HarnessImproveDeps;
}

export interface HarnessImproveReport {
	id: string;
	round: number;
	components: string[];
	targets: string[];
	pruned: string[];
	baselineScore: number;
	score: number;
	summary: ImprovementSummary;
	gateReason: string;
	/** Present when the eval set could not be loaded; explains a zero-task round. */
	evalLoadError?: string;
	/** Present when the eval set exceeded maxTasks and was trimmed for this round. */
	evalTruncated?: { loaded: number; used: number };
	/** Present when the wall-clock budget forced a smaller scored set. */
	scoringBudget?: {
		maxCases: number;
		estimatedCalls: number;
		perCallMs: number;
		totalTimeoutMs: number;
	};
	promote: boolean;
	evidence?: EvidenceVerdict;
	authority?: AuthorityDecision;
	calls: number;
	sealedScore?: number;
	/** ② task-free per-case behavior contrast from this round. */
	contrast?: BehavioralContrast;
	/** ⑤ adoption semantics: a promoted harness is selected, not proven optimal. */
	adoption?: string;
}

export interface HarnessImproveResult {
	ok: boolean;
	status: "promoted" | "rejected" | "error";
	message: string;
	improvementId: string;
	promoted: boolean;
	report?: HarnessImproveReport;
}

function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function newImprovementId(now: Date): string {
	const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 12);
	return `harness-${stamp}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * `maxTasks` bounds how many cases one round scores, not how large the eval set
 * may grow. The vendored loader treats it as a hard cap and throws past it, so
 * an eval set that grew past the budget (repeated solidification does this)
 * failed every round permanently. Keep the held-out cases — they are the gate's
 * integrity anchor — then gate cases, then train cases, up to the budget.
 */
export function selectEvalTasks(
	tasks: readonly EvalTask[],
	maxTasks: number,
): { tasks: EvalTask[]; truncated: boolean } {
	// Re-solidifying the same prompt used to append -1, -2, ... and give that
	// one question ten times the weight of every other case. Keep the first case
	// per (split, prompt); a held-out twin is a different split and survives.
	const unique = dedupeEvalTasks(tasks);
	if (unique.length <= maxTasks) {
		return { tasks: unique, truncated: unique.length !== tasks.length };
	}
	const sealed = unique.filter((task) => task.split === "sealed");
	const gate = unique.filter((task) => task.split === "gate");
	const train = unique.filter((task) => task.split === undefined || task.split === "train");
	const budget = Math.max(maxTasks, sealed.length);
	return { tasks: [...sealed, ...gate, ...train].slice(0, budget), truncated: true };
}

export interface ScoringBudgetPlan {
	/** The (possibly reduced) feedback set this round will actually score. */
	feedback: EvalTask[];
	heldOut: EvalTask[];
	/** Gate policy with minCases fitted to the scored set. */
	gate: ImproveGatePolicy;
	maxCases: number;
	estimatedCalls: number;
	perCallMs: number;
	budgetLimited: boolean;
	/** True when even one feedback case cannot fit the wall clock. */
	infeasible: boolean;
}

/**
 * Fit the scoring workload into `totalTimeoutMs` *before* the first replay.
 *
 * With the defaults (13 unique cases, runs=3, 2 control runs, 2 arms) a full
 * round needs ~104 replay calls while a 30min window with a 120s per-call
 * timeout only affords a fraction of that. The old code started scoring all
 * cases, hit the wall clock, returned `total timeout`, and the retry queue
 * replayed the identical oversized round until the entry went `dead`. Shrinking
 * the set up front keeps both arms symmetric, keeps runs>=3 (the gate hard
 * minimum) and produces a complete, measured round instead of an error.
 *
 * A healthy call finishes far below its hard timeout, so a quarter of it is
 * used as the cost estimate and 20% of the wall clock is reserved for the
 * proposer, judge and sealed work. Decide-first (non model_rubric) cases are
 * preferred because they need no extra judge round trip.
 */
export function planScoringBudget(input: {
	feedback: readonly EvalTask[];
	heldOut: readonly EvalTask[];
	runs: number;
	controlRuns: number;
	timeoutMs: number;
	totalTimeoutMs: number;
	maxCalls: number;
	/** Upper bound from improve.maxTasks; optional for direct callers/tests. */
	maxCasesCap?: number;
	gate: ImproveGatePolicy;
}): ScoringBudgetPlan {
	const perCallMs = Math.max(1_000, Math.ceil(Math.min(input.timeoutMs, input.totalTimeoutMs) / 4));
	const usableCalls = Math.max(1, Math.min(
		Math.max(1, input.maxCalls - 1),
		Math.floor((input.totalTimeoutMs * 0.8) / perCallMs),
	));
	// The gate rejects any round with fewer than 3 runs, so planning for 1 or 2
	// would burn a full scored round on a verdict that can never promote.
	const runs = Math.max(3, input.runs);
	const callsPerCase = Math.max(1, 2 * runs + Math.max(0, input.controlRuns));
	const sealedCalls = 2 * input.heldOut.length;
	const affordable = Math.floor((usableCalls - sealedCalls) / callsPerCase);
	// Forcing one case when the clock cannot afford even that used to produce a
	// guaranteed `total timeout`, which the healed-fault revival then replayed.
	// Report it as an infeasible configuration instead of a measurable round.
	const infeasible = affordable < 1 && input.feedback.length > 0;
	const cap = Math.max(0, input.maxCasesCap ?? Number.MAX_SAFE_INTEGER);
	const maxCases = infeasible ? 0 : Math.min(input.feedback.length, affordable, cap);
	const budgetLimited = maxCases < input.feedback.length;
	const rank = (task: EvalTask): number =>
		(task.split === "gate" ? 0 : 1) * 2 + (task.check.type === "model_rubric" ? 1 : 0);
	const feedback = infeasible ? []
		: budgetLimited
			? [...input.feedback].sort((a, b) => rank(a) - rank(b)).slice(0, maxCases)
			: [...input.feedback];
	return {
		feedback,
		heldOut: [...input.heldOut],
		// A budget-limited round is still a complete measurement, but the gate
		// must not demand more cases than the wall clock could score. Everything
		// else (min gain, wins, regressions, minRuns) stays unchanged.
		gate: budgetLimited
			? { ...input.gate, minCases: Math.min(input.gate.minCases, Math.max(1, feedback.length)) }
			: input.gate,
		maxCases: feedback.length,
		estimatedCalls: sealedCalls + feedback.length * callsPerCase,
		perCallMs,
		budgetLimited,
		infeasible,
	};
}

function summarize(
	details: Readonly<Record<string, { baseline: number; candidate: number }>>,
	tasks: number,
	runs: number,
	complete: boolean,
): ImprovementSummary {
	const threshold = Math.ceil(runs / 2);
	let baselineTotal = 0;
	let candidateTotal = 0;
	let wins = 0;
	let regressions = 0;
	for (const detail of Object.values(details)) {
		baselineTotal += detail.baseline;
		candidateTotal += detail.candidate;
		if (detail.candidate - detail.baseline >= threshold) wins += 1;
		if (detail.baseline - detail.candidate >= threshold) regressions += 1;
	}
	const expected = Math.max(1, tasks * runs);
	return {
		tasks,
		runs,
		baselinePassRate: baselineTotal / expected,
		candidatePassRate: candidateTotal / expected,
		wins,
		regressions,
		complete,
		missingRuns: complete ? 0 : tasks * runs * 2,
	};
}

/** Default production deps: same replay strategy and judge the old path uses. */
export async function createDefaultHarnessDeps(options: {
	rsiDir: string;
	config: ImproveConfig;
	model?: string;
	piBin?: string;
	noModel?: boolean;
}): Promise<HarnessImproveDeps> {
	const completion = options.noModel === true
		? undefined
		: await openRsiCompletion(options.model ?? options.config.model);
	const replay = chooseReplayStrategy({
		env: process.env,
		dataDir: options.rsiDir,
		...(options.piBin === undefined ? {} : { filePiBin: options.piBin }),
	});
	const judge = completion === undefined
		? {
				async judge() {
					return { pass: false, reason: "no judge model available", error: "network" as const };
				},
			}
		: createJudge(
				{
					// Attach the model id to transport failures: a bare "Connection
					// error" cannot tell the user whether the judge model, the network
					// or the proxy is at fault.
					complete: async (prompt, judgeOptions) => {
						try {
							const text = await completeRsiText(completion.runtime, completion.model, {
								systemPrompt: "You grade agent eval output. Return only the requested JSON object.",
								prompt,
								maxTokens: 400,
								temperature: 0,
								signal: AbortSignal.timeout(judgeOptions.timeoutMs),
							});
							return { text };
						} catch (error) {
							const message = error instanceof Error ? error.message : String(error);
							throw new Error(`judge model '${completion.model.id}' failed: ${message}`);
						}
					},
				},
				{ ...(options.model === undefined ? {} : { model: options.model }), timeoutMs: options.config.timeoutMs },
			);
	return { runner: createReplayRunnerFor(replay), judge, ...(completion === undefined ? {} : { completion }) };
}

/** Structured exploration: only cold components are proposed this round. */
async function proposeBodies(options: {
	specs: readonly HarnessComponentSpec[];
	baseline: Readonly<Record<string, string>>;
	targets: readonly string[];
	negative: string;
	positive: string;
	pruned: readonly string[];
	deps: HarnessImproveDeps;
}): Promise<{ bodies: Record<string, string>; hypothesis: string }> {
	const bodies: Record<string, string> = { ...options.baseline };
	for (const spec of options.specs) {
		if (!options.targets.includes(spec.id)) continue;
		const input: ProposeInput = {
			id: spec.id,
			kind: spec.kind,
			current: options.baseline[spec.id] ?? "",
			negativeEvidence: options.negative,
			pruned: options.pruned,
			positiveEvidence: options.positive,
		};
		let next: string;
		if (options.deps.propose !== undefined) {
			next = await options.deps.propose(input);
		} else if (options.deps.completion !== undefined) {
			// Deliberately no eval task text here: the proposer must not see the
			// benchmark it will be scored against (regularizer 1 input isolation).
			next = await completeRsiText(options.deps.completion.runtime, options.deps.completion.model, {
				systemPrompt:
					"You improve one component of an agent harness. Output only the new component text, no markdown fences, no explanation.",
				prompt: [
					`Component: ${input.id} (${input.kind})`,
					"Current text:",
					input.current.slice(0, 6000),
					input.negativeEvidence.length > 0 ? `\nFalsified directions:\n${input.negativeEvidence}` : "",
					input.positiveEvidence !== undefined && input.positiveEvidence.length > 0 ? `\n${input.positiveEvidence}` : "",
					input.pruned.length > 0 ? `\nConsider removing low-yield content for: ${input.pruned.join(", ")}` : "",
					// ① scoping: ask for two complementary lenses but commit one
					// attributable edit. Prompt-only; the gate is untouched.
					`\n${scopedProposalInstruction()}`,
				].join("\n"),
				maxTokens: 2000,
				temperature: 0.2,
			});
		} else {
			const hint = input.negativeEvidence.length > 0
				? "- Avoid repeating previously falsified directions."
				: "- Prefer one small, attributable change.";
			next = `${input.current.replace(/\n+$/, "")}\n${hint}\n- (rsi round) Review the harness component for a single focused improvement.\n`;
		}
		bodies[spec.id] = next;
	}
	return {
		bodies,
		hypothesis: `focused change on ${options.targets.join("+") || "bundle"}`,
	};
}

/** Verify each managed-block edit stays inside its declared surface. */
async function guardrailOk(
	specs: readonly HarnessComponentSpec[],
	candidate: Readonly<Record<string, string>>,
): Promise<boolean> {
	for (const spec of specs) {
		if (spec.mode !== "managed-block") continue;
		let current = "";
		try {
			current = await readFile(spec.path, "utf8");
		} catch {
			current = "";
		}
		const next = replaceManagedBlock(current, candidate[spec.id] ?? "");
		if (!checkSurface(current, next, { kind: "managed-block", allowOutsideChanges: false }).ok) return false;
	}
	return true;
}

export async function runHarnessImprovement(
	options: HarnessImproveOptions,
): Promise<HarnessImproveResult> {
	const settings: HarnessSettings = resolveHarnessSettings(options.harness);
	const now = options.deps?.now ?? (() => new Date());
	const id = newImprovementId(now());

	// Every attempted round leaves an evidence entry, including preflight
	// failures. Otherwise a fresh install looks identical to a broken trigger:
	// no ledger, no audit, and neither the settings UI nor the agent can tell
	// "the loop never fired" from "the loop fired and refused to write".
	let ledger: LedgerEntry[];
	try {
		ledger = await readLedger(options.rsiDir);
	} catch (error) {
		// An unreadable ledger means the round counter and the falsified-direction
		// window are unknown; refusing the round is safer than restarting at 1.
		return {
			ok: false,
			status: "error",
			message: error instanceof Error ? error.message : String(error),
			improvementId: id,
			promoted: false,
		};
	}
	const round = nextRound(ledger);
	const finish = async (result: Omit<HarnessImproveResult, "improvementId">, entry: Omit<LedgerEntry, "id" | "createdAt" | "round">): Promise<HarnessImproveResult> => {
		// Persist the same report shape the legacy pipeline writes, so the
		// improvements list/detail can show harness rounds instead of "never ran".
		// Without this, 39 measured rounds were invisible (only baseline.md and
		// candidate.md existed, and the list requires report.json).
		if (result.report !== undefined) {
			try {
				const rootDir = join(options.rsiDir, "improvements", id);
				await mkdir(rootDir, { recursive: true });
				const report = result.report;
				// Normalise to the status vocabulary the improvements UI translates.
				const status = result.status === "promoted" ? "applied" : result.status;
				await writeFile(
					join(rootDir, "report.json"),
					`${JSON.stringify({
						...report,
						status,
						createdAt: now().toISOString(),
						skill: options.envSkill ?? "harness",
						skillPath: "",
						runs: options.config.runs,
						tasks: report.summary.tasks,
						estimatedCalls: report.scoringBudget?.estimatedCalls ?? report.calls,
						actualCalls: report.calls,
						durationMs: 0,
						forced: options.force === true,
						tasksDetail: [],
						errors: [],
						gate: { promote: report.promote, reason: report.gateReason },
					}, null, 2)}\n`,
					"utf8",
				);
				// A rejected round still created evidence: record the genealogy node so
				// the lineage panel can show history and versions, not just promotions.
				if (result.status !== "promoted") {
					await recordLineage(options.rsiDir, {
						id,
						status,
						gatePromote: report.promote,
						createdAt: now().toISOString(),
					});
				}
			} catch {
				// Bookkeeping must not turn a measured round into an error.
			}
		}
		try {
			// ② / ⑤ decorate only genuinely measured rounds (a hypothesis exists
			// and the report carries a contrast) so preflight/transport failures
			// keep the exact legacy shape.
			const measured = entry.hypothesis.trim().length > 0;
			const contrast = result.report?.contrast;
			await appendLedgerEntry(options.rsiDir, {
				id,
				createdAt: now().toISOString(),
				round,
				...entry,
				...(measured && contrast !== undefined ? { contrast: contrast.note } : {}),
				...(measured && entry.accepted ? { adoption: adoptionTag() } : {}),
			});
		} catch {
			// ledger is bookkeeping; it must not turn a rejection into an error
		}
		return { ...result, improvementId: id };
	};
	const earlyFailure = (message: string): Promise<HarnessImproveResult> => finish(
		{ ok: false, status: "error", message, promoted: false },
		{ components: [], hypothesis: "", score: 0, deltaS: 0, deltaC: 0, accepted: false, reason: message },
	);

	// R13 — the held-out evaluator must be intact before any self-modification.
	const sealedIntegrity = await readSealedIntegrity(options.rsiDir);
	// An unreadable store is a load fault, not a tampering verdict: fall through
	// so the eval loader reports the real parser error (and the report carries
	// `evalLoadError`). Real violations — modified, missing or unfrozen sealed
	// cases — still hard-stop the round here.
	if (!sealedIntegrity.ok && sealedIntegrity.unreadable === undefined) {
		return earlyFailure("sealed eval integrity check failed");
	}

	const { specs, skipped } = await resolveHarnessSurface({
		cwd: options.cwd,
		rsiDir: options.rsiDir,
		config: options.harness,
		envSkill: options.envSkill ?? process.env.PI_RSI_SKILL,
	});
	if (specs.length === 0) {
		return earlyFailure(`no writable harness components (skipped: ${skipped.join(", ")})`);
	}

	const deps = options.deps ?? await createDefaultHarnessDeps({
		rsiDir: options.rsiDir,
		config: options.config,
		model: options.model,
		piBin: options.piBin,
		noModel: options.proposalOnly === true,
	});
	// The vendored single-skill pipeline bounds a run by totalTimeoutMs; this
	// path did not, so a slow judge could keep maxCalls * timeoutMs (hours) alive
	// and leave the job registry with a permanently running entry.
	const deadline = now().getTime() + options.config.totalTimeoutMs;
	const order = specs.map((spec) => spec.id);
	const baseline: Record<string, string> = {};
	for (const spec of specs) baseline[spec.id] = await readComponentBody(spec);

	const pruned = pruneTargets(ledger, specs, settings).map((entry) => entry.component);
	const cold = coldComponents(ledger, specs, settings, round);
	const targetLimit = Math.max(1, Math.min(3, Math.ceil(settings.edits.base / 2)));
	const targets = cold.slice(0, targetLimit);
	const negative = negativeEvidence(ledger, settings.ledger.window);
	// ② positive mirror from past accepted rounds (task-free by construction).
	const positive = positiveEvidence(ledger, settings.ledger.window);
	const proposal = await proposeBodies({ specs, baseline, targets, negative, positive, pruned, deps });
	const candidate = proposal.bodies;

	let deduped: EvalTask[] = [];
	let evalLoadError: string | undefined;
	let evalTruncated: { loaded: number; used: number } | undefined;
	try {
		// Load without the cap: passing maxTasks here made a set that grew past it
		// throw, which surfaced as "eval set load failed" and a dead retry entry.
		const loaded = await loadEvalTasks(evalsDir(options.rsiDir), Number.MAX_SAFE_INTEGER);
		deduped = dedupeEvalTasks(loaded);
		const selected = selectEvalTasks(loaded, options.config.maxTasks);
		if (selected.truncated) evalTruncated = { loaded: loaded.length, used: selected.tasks.length };
	} catch (error) {
		// A malformed eval set must stay diagnosable instead of being swallowed
		// into an empty array and reported as "no eval tasks".
		evalLoadError = error instanceof Error ? error.message : String(error);
	}
	// Gate hard minimum is 3; planning for fewer burns a full scored round on a
	// verdict that can never promote.
	const runCount = Math.max(3, options.config.runs);
	// Safety screening AND budget fitting use the full de-duplicated store, not
	// the maxTasks-trimmed subset: otherwise a candidate that memorises an
	// un-scored case's answer escapes leakage detection, and decidable cases
	// sorted late by id are never scored.
	const allFeedback = deduped.filter((task) => task.split !== "sealed");
	const allHeldOut = deduped.filter((task) => task.split === "sealed");
	const scoringPlan = planScoringBudget({
		feedback: allFeedback,
		heldOut: allHeldOut,
		runs: runCount,
		controlRuns: settings.noise.enabled ? settings.noise.controlRuns : 0,
		timeoutMs: options.config.timeoutMs,
		totalTimeoutMs: options.config.totalTimeoutMs,
		maxCalls: options.config.maxCalls,
		maxCasesCap: options.config.maxTasks,
		gate: options.config.gate,
	});
	if (scoringPlan.infeasible) {
		return earlyFailure(
			`scoring budget infeasible: one case alone needs ${scoringPlan.estimatedCalls} replay calls (~${scoringPlan.estimatedCalls * scoringPlan.perCallMs}ms) but the round has ${options.config.totalTimeoutMs}ms; raise improve.totalTimeoutMs or lower improve.timeoutMs / controlRuns / sealed cases`,
		);
	}
	const feedback = scoringPlan.feedback;
	const heldOut = scoringPlan.heldOut;

	// A judge that cannot connect fails every model_rubric check, and the gate
	// then reports "no measurable gain" — a false negative that hides a transport
	// fault and burns the whole replay budget first. Probe once before any
	// replay so the fault surfaces as an error and reaches the retry queue.
	if (options.proposalOnly !== true) {
		const probeTask = feedback.find((task) => task.check.type === "model_rubric");
		if (probeTask !== undefined) {
			let probeError: string | undefined;
			try {
				const probe = await deps.judge.judge({
					task: probeTask,
					stdout: "",
					exitCode: 0,
					timedOut: false,
				});
				if (probe.error === "network" || probe.error === "timeout") {
					probeError = `${probe.error}: ${probe.reason}`;
				}
			} catch (error) {
				probeError = error instanceof Error ? error.message : String(error);
			}
			if (probeError !== undefined) {
				return earlyFailure(`judge unavailable before replay (${probeError})`);
			}
		}
	}

	const root = join(options.rsiDir, "improvements", id);
	await mkdir(root, { recursive: true });
	const baselineBundle = encodeHarnessBundle(baseline, order);
	const candidateBundle = encodeHarnessBundle(candidate, order);
	const baselinePath = join(root, "baseline.md");
	const candidatePath = join(root, "candidate.md");
	await writeFile(baselinePath, baselineBundle, "utf8");
	await writeFile(candidatePath, candidateBundle, "utf8");

	const best = await readBestScore(options.rsiDir);
	let calls = 0;
	let stddev = 0;

	// 1 + 5 — before scoring: no replay budget is spent on a leaking or
	// over-broad candidate.
	// Leakage screening is a safety boundary over the whole eval set, not over
	// the subset the wall-clock budget can score: a trimmed round must still
	// reject a candidate that memorises an un-scored case's answer.
	const leakage = screenLeakage({ baseline, candidate, tasks: allFeedback, settings });
	const edits = checkEditBudget({ baseline, candidate, round, settings });
	const earlyReasons = [leakage.reason, edits.reason].filter((value): value is string => value !== undefined);
	const earlyReject = earlyReasons.length > 0;

	if (earlyReject) {
		return finish(
			{ ok: false, status: "rejected", message: earlyReasons.join("; "), promoted: false },
			{ components: targets, hypothesis: proposal.hypothesis, score: 0, deltaS: 0, deltaC: 0, accepted: false, reason: earlyReasons.join("; ") },
		);
	}

	// Replay: one bundle file per arm is the runner's only mutable input.
	let judgeChecks = 0;
	let judgeErrors = 0;
	let firstJudgeError: string | undefined;
	const scoreArm = async (arm: "baseline" | "candidate", taskList: readonly EvalTask[], runs: number): Promise<Record<string, number>> => {
		const passes: Record<string, number> = {};
		for (const task of taskList) {
			passes[task.id] = 0;
			for (let run = 0; run < runs; run += 1) {
				if (calls >= options.config.maxCalls) return passes;
				if (now().getTime() >= deadline) return passes;
				const cwd = await mkdtemp(join(tmpdir(), "rsi-harness-"));
				try {
					const outcome = await deps.runner.run({
						prompt: task.prompt,
						skillPath: arm === "baseline" ? baselinePath : candidatePath,
						cwd,
						timeoutMs: options.config.timeoutMs,
						...(options.config.model === undefined ? {} : { model: options.config.model }),
					});
					calls += 1;
					if (outcome.spawnError === undefined) {
						const result = await evaluateCheck(task, outcome, deps.judge);
						if (task.check.type === "model_rubric") {
							judgeChecks += 1;
							if (result.judgeError === true) {
								judgeErrors += 1;
								if (firstJudgeError === undefined) firstJudgeError = result.reason;
							}
						}
						if (result.pass) passes[task.id] = (passes[task.id] ?? 0) + 1;
					}
				} finally {
					await rm(cwd, { recursive: true, force: true });
				}
			}
		}
		return passes;
	};

	const baselinePasses = await scoreArm("baseline", feedback, runCount);
	const baselineCalls = calls;
	const candidatePasses = await scoreArm("candidate", feedback, runCount);
	const details: Record<string, { baseline: number; candidate: number }> = {};
	for (const task of feedback) {
		details[task.id] = { baseline: baselinePasses[task.id] ?? 0, candidate: candidatePasses[task.id] ?? 0 };
	}
	// ② capture the task-free behavioral contrast for this measured round.
	const contrast: BehavioralContrast = behavioralContrast(details);
	const timedOut = now().getTime() >= deadline;
	const complete = calls < options.config.maxCalls && !timedOut;
	const summary = summarize(details, feedback.length, runCount, complete);

	// Scores built on failed graded checks are not a measurement of the
	// candidate. Report the transport fault instead of a "no measurable gain"
	// rejection: the retry queue retries an error, but a rejection is treated as
	// legitimate negative evidence and permanently teaches the loop that this
	// direction was falsified.
	if (options.proposalOnly !== true && judgeChecks > 0 && judgeErrors * 2 >= judgeChecks) {
		const detail = firstJudgeError === undefined ? "no judge verdict" : firstJudgeError;
		return earlyFailure(
			`judge unavailable: ${judgeErrors}/${judgeChecks} graded checks failed (${detail})`,
		);
	}

	// 2 — measured noise floor from extra unmodified control runs.
	if (settings.noise.enabled && settings.noise.controlRuns > 0 && feedback.length > 0) {
		const controlRates: number[] = [];
		for (let index = 0; index < settings.noise.controlRuns; index += 1) {
			const passes = await scoreArm("baseline", feedback, 1);
			const total = Object.values(passes).reduce((sum, value) => sum + value, 0);
			controlRates.push(total / Math.max(1, feedback.length));
			if (calls >= options.config.maxCalls) break;
		}
		stddev = measureStddev(controlRates);
	}

	let sealedScore: number | undefined;
	if (heldOut.length > 0) {
		const sealedBaseline = await scoreArm("baseline", heldOut, 1);
		const sealedCandidate = await scoreArm("candidate", heldOut, 1);
		const b = Object.values(sealedBaseline).reduce((sum, value) => sum + value, 0);
		const c = Object.values(sealedCandidate).reduce((sum, value) => sum + value, 0);
		sealedScore = (c - b) / Math.max(1, heldOut.length);
	}

	const score = summary.candidatePassRate;
	// A maxTasks-trimmed set also reduces what was measured; the gate must not
	// keep demanding more cases than the round could actually score.
	const effectiveGate = evalTruncated === undefined
		? scoringPlan.gate
		: { ...scoringPlan.gate, minCases: Math.min(scoringPlan.gate.minCases, Math.max(1, feedback.length)) };
	const gate = decideImprovement(summary, effectiveGate, {
		...(options.force === true ? { force: true } : {}),
	});
	const verdict = evaluateEvidence({
		baseline,
		candidate,
		// Same full-store scope as the pre-replay leakage screening above.
		tasks: allFeedback,
		round,
		score,
		baselineScore: summary.baselinePassRate,
		bestScore: best?.score,
		stddev,
		sigmas: NOISE_SIGMAS,
		actualCalls: calls,
		baselineCalls,
		settings,
	});

	const report: HarnessImproveReport = {
		id,
		round,
		components: order,
		targets,
		pruned,
		baselineScore: summary.baselinePassRate,
		score,
		summary,
		gateReason: evalLoadError !== undefined
			? `eval set load failed: ${evalLoadError}`
			: timedOut
				? `total timeout after ${options.config.totalTimeoutMs}ms`
				: gate.reason,
		...(evalLoadError === undefined ? {} : { evalLoadError }),
		...(evalTruncated === undefined ? {} : { evalTruncated }),
		...(scoringPlan.budgetLimited === false ? {} : {
			scoringBudget: {
				maxCases: scoringPlan.maxCases,
				estimatedCalls: scoringPlan.estimatedCalls,
				perCallMs: scoringPlan.perCallMs,
				totalTimeoutMs: options.config.totalTimeoutMs,
			},
		}),
		promote: gate.promote,
		evidence: verdict,
		calls,
		...(sealedScore === undefined ? {} : { sealedScore }),
		contrast,
		...(gate.promote ? { adoption: adoptionTag() } : {}),
	};

	// A run that hit its wall-clock budget measured only part of the set. That
	// is a transient fault, not proof the direction was falsified: recording it
	// as a rejection put "total timeout" into the negative-evidence block the
	// proposer is told to avoid, and its partial score dragged the component's
	// yield toward pruning. Return an error with a zero-impact ledger entry (the
	// same shape `earlyFailure` uses) so the round is retried instead.
	if (timedOut && evalLoadError === undefined) {
		const message = `total timeout after ${options.config.totalTimeoutMs}ms`;
		return finish(
			{ ok: false, status: "error", message, promoted: false, report },
			{ components: [], hypothesis: "", score: 0, deltaS: 0, deltaC: calls, accepted: false, reason: message },
		);
	}

	const rejection = evalLoadError !== undefined
		? `eval set load failed: ${evalLoadError}`
		: !gate.promote ? gate.reason : !verdict.ok ? verdict.reasons.join("; ") : undefined;
	if (rejection !== undefined || options.dryRun === true || options.proposalOnly === true) {
		// A failed eval load is an error, not a gate rejection: recording it as
		// "rejected" made a deterministic data fault read as legitimate negative
		// evidence and hid it from the status line.
		const failedLoad = evalLoadError !== undefined;
		const reason = options.dryRun === true ? "dry run: graded, not written" : options.proposalOnly === true ? "proposal only: no replay promotion" : rejection ?? "not promoted";
		return finish(
			{ ok: !failedLoad, status: failedLoad ? "error" : "rejected", message: reason, promoted: false, report },
			{ components: targets, hypothesis: proposal.hypothesis, score, deltaS: score - (best?.score ?? score), deltaC: calls, accepted: false, reason },
		);
	}

	// 7 — authority gate, backed by real backups. Nothing is written before it.
	const backups = await backupComponents(specs, join(root, "backup"));
	const surfaceOk = await guardrailOk(specs, candidate);
	const authority = await authorize(options.rsiDir, {
		improvementId: id,
		components: targets,
		gateReason: gate.reason,
		evidence: {
			leakageOk: verdict.leakage.ok,
			noiseOk: verdict.noise.ok,
			costOk: verdict.cost.ok,
			editsOk: verdict.edits.ok,
			guardrailOk: surfaceOk,
		},
		backupReady: backups.length > 0,
		...(options.force === true ? { force: true } : {}),
	}, settings);
	report.authority = authority;
	if (!authority.allowed) {
		return finish(
			{ ok: false, status: "rejected", message: `authority denied: ${authority.reason}`, promoted: false, report },
			{ components: targets, hypothesis: proposal.hypothesis, score, deltaS: score - (best?.score ?? score), deltaC: calls, accepted: false, reason: authority.reason },
		);
	}

	const written: Array<{ id: string; path: string; hash: string }> = [];
	try {
		for (const spec of specs) {
			if (!targets.includes(spec.id)) continue;
			const result = await writeComponentBody(spec, candidate[spec.id] ?? "");
			written.push({ id: spec.id, path: result.spec.path, hash: result.hash });
		}
		await writeFile(
			join(root, "applied.json"),
			`${JSON.stringify({ id, at: now().toISOString(), components: written, score, gate: gate.reason, authority: authority.auditId }, null, 2)}\n`,
			"utf8",
		);
	} catch (error) {
		await restoreComponents(backups);
		return finish(
			{ ok: false, status: "error", message: `promotion write failed, rolled back: ${error instanceof Error ? error.message : String(error)}`, promoted: false, report },
			{ components: targets, hypothesis: proposal.hypothesis, score, deltaS: score - (best?.score ?? score), deltaC: calls, accepted: false, reason: "write failed and was rolled back" },
		);
	}

	if (best === undefined || score > best.score) {
		const updated: BestScore = { score, improvementId: id, updatedAt: now().toISOString() };
		await writeBestScore(options.rsiDir, updated);
	}
	try {
		await recordLineage(options.rsiDir, {
			id,
			status: "applied",
			gatePromote: true,
			candidateHash: hashText(candidateBundle),
			createdAt: now().toISOString(),
		});
	} catch {
		// bookkeeping only
	}

	return finish(
		{ ok: true, status: "promoted", message: `promoted ${written.length} component(s): ${gate.reason}`, promoted: true, report },
		{ components: targets, hypothesis: proposal.hypothesis, score, deltaS: score - (best?.score ?? score), deltaC: calls, accepted: true, reason: gate.reason },
	);
}

/**
 * Record a preflight refusal raised *before* runHarnessImprovement is entered.
 *
 * The service layer checks the frozen sealed evaluator before dispatching; when
 * that check fails it returns without touching this pipeline, so the old code
 * left no ledger entry at all. Meanwhile the auto-learn daemon had already
 * counted the round in auto-learn-state.json — an unattended failure that was
 * invisible to both the settings UI and rsi_evidence_status. Route those
 * refusals through the same append-only ledger as every other attempted round.
 */
export async function recordHarnessPreflightFailure(
	rsiDir: string,
	reason: string,
	now: () => Date = () => new Date(),
): Promise<string> {
	const at = now();
	const ledger = await readLedger(rsiDir);
	const id = newImprovementId(at);
	await appendLedgerEntry(rsiDir, {
		id,
		createdAt: at.toISOString(),
		round: nextRound(ledger),
		components: [],
		hypothesis: "",
		score: 0,
		deltaS: 0,
		deltaC: 0,
		accepted: false,
		reason: `preflight: ${reason}`.slice(0, 500),
	});
	return id;
}

/** Public rollback entry point for a promoted harness run. */
export async function rollbackHarnessRun(options: {
	rsiDir: string;
	improvementId: string;
	cwd: string;
	harness?: RsiHarnessConfig;
}): Promise<{ ok: boolean; reason: string }> {
	const { specs } = await resolveHarnessSurface({
		cwd: options.cwd,
		rsiDir: options.rsiDir,
		config: options.harness,
		envSkill: process.env.PI_RSI_SKILL,
	});
	return rollbackHarnessImprovement({ dir: options.rsiDir, improvementId: options.improvementId, specs });
}

/** Exported for tests: decode a persisted bundle back into component bodies. */
export { decodeHarnessBundle };
