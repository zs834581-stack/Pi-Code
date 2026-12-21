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
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { NOISE_SIGMAS } from "./pi-rsi/improve/gate.ts";
import { replaceFileAtomicSync } from "./atomic-file.ts";
import { decideImprovementWithSoftHurt, hurtRateOf } from "./rsi-soft-hurt.ts";
import { caseVerdict, evaluatePartial, isPartial, type CaseDetail } from "./rsi-eval-partial.ts";
import {
	checkSurface,
	noveltyCheck,
	recentCandidates,
	type ResolvedGuardrailConfig,
} from "./rsi-guardrail.ts";
import { prepareReplayWorkspace, repairSealedCwdDrift } from "./rsi-eval-fixtures.ts";
import { caseOutcomes, latestCaseOutcomes, partitionRegret, regretEvidence } from "./rsi-regret.ts";
import { nearMissEvidence } from "./rsi-harness-drafts.ts";
import {
	ensureTraceEvals,
	evaluateWithTrace,
	readTraceRules,
	traceExpectations,
	traceInputFromContract,
	type TraceRule,
} from "./rsi-trace.ts";
import { auditCandidate } from "./rsi-adversarial.ts";
import { contractEpoch, discoverContract } from "./rsi-eval-contract.ts";
import { ensureSealedFloor, SEALED_FLOOR, type HoldoutResult } from "./rsi-holdout.ts";
import { REVERT_MARGIN } from "./rsi-meta.ts";
import { blockedInProject, readScope } from "./rsi-scope.ts";
import { projectScopeCwds } from "./rsi-project-scope.ts";
import { textAdoptsExperience } from "./rsi-experience-usage.ts";
import {
	admitGateTasks,
	appendAdmissionLog,
	checkCannotFail,
	failureEvidence,
	promoteMeasuredFailures,
	readProvenance,
	recordMeasuredFailures,
	retractEvidenceForImprovement,
} from "./rsi-eval-provenance.ts";
import { ensureProjectSkill } from "./rsi-skill-gen.ts";
import { readExperienceBindings, settleExperienceCases } from "./rsi-experience-case.ts";
import { readRsiFileConfig, skillsRootFor } from "./rsi-config.ts";
import { loadExperiences, experienceFilePath } from "./pi-rsi/store.ts";
import { experienceContext, routeExperience, routedExperiences } from "./rsi-route.ts";
import { parseExperienceCitations, recordAttribution, skillFolderName, type AttributionTriple } from "./rsi-attribution.ts";
import { readReverts, recordRevert, revertWithin } from "./rsi-reverts.ts";
import {
	liveGraduations,
	readGraduations,
	recordGraduations,
	revokeGraduationsForImprovement,
} from "./rsi-graduation.ts";
import { replaceManagedBlock } from "./pi-rsi/improve/skill-block.ts";
import type {
	EvalTask,
	GuardrailResult,
	ImprovementSummary,
	Judge,
	ReplayOutcome,
	ReplayRunner,
} from "./pi-rsi/improve/types.ts";
import type { Trajectory } from "./rsi-trace.ts";
import type { ImproveConfig, ImproveGatePolicy } from "./pi-rsi/improve/config.ts";
import { dedupeEvalTasks, readEvalStore, readSealedIntegrity } from "./rsi-eval-ingest.ts";
import { completeRsiText } from "./rsi-completion.ts";
import { openRsiCompletion, type RsiCompletion } from "./rsi-runtime.ts";
import { chooseReplayStrategy, createReplayRunnerFor } from "./rsi-replay.ts";
import { createJudge } from "./pi-rsi/improve/judge.ts";
import { recordLineage } from "./rsi-genealogy.ts";
import {
	checkEditBudget,
	editBudgetAt,
	evaluateEvidence,
	measureStddev,
	readBestScore,
	redactBenchmarkText,
	screenLeakage,
	sensitiveFragments,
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
	composeComponentText,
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
import {
	addedLines,
	assessRuleStrength,
	ruleStrengthNote,
	type RuleStrength,
	type RuleStrengthLevel,
} from "./rsi-rule-strength.ts";

export interface HarnessImproveDeps {
	runner: ReplayRunner;
	judge: Judge;
	completion?: RsiCompletion;
	/** Inject a deterministic proposer (tests and no-model environments). */
	propose?: (input: ProposeInput) => Promise<string>;
	now?: () => Date;
	/**
	 * The runner captures a session record, so trajectory rules can be graded.
	 * Default false: a runner that cannot prove what the agent did must not be
	 * allowed to credit it with having done it.
	 */
	trace?: boolean;
	/**
	 * `provider/id` the deps actually resolved, when they know it.
	 *
	 * `model` in the options may be an alias (`澜砥/澜砥 N2.6`). When the spec
	 * matches nothing installed, `openRsiCompletion` returns undefined instead
	 * of substituting another model. Recording the resolved id keeps a round
	 * attributable to the brain that really ran it.
	 */
	resolvedModel?: string;
}

export interface ProposeInput {
	id: string;
	kind: string;
	current: string;
	negativeEvidence: string;
	pruned: readonly string[];
	/** ② confirmed directions from past rounds; optional so injected proposers are unaffected. */
	positiveEvidence?: string;
	/** Routed, unmeasured lessons offered to this component; ids are citable. */
	experience?: string;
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
	/** Explicit skills root, e.g. the agent's user-level skills dir for global scope. */
	skillsRoot?: string;
	proposalOnly?: boolean;
	dryRun?: boolean;
	force?: boolean;
	/**
	 * Holdout size to grow to before scoring. Absent means the built-in floor;
	 * a small eval set can lower it so the floor is reachable instead of
	 * shortfalling on every round.
	 */
	sealedFloor?: number;
	/** R12 guardrail, resolved once by the service and shared with the legacy path. */
	guardrail?: ResolvedGuardrailConfig;
	/** Contract refuter result from this invocation, surfaced in the report. */
	refuter?: { checked: number; refuted: number; error?: string };
	/** Cancellation from a scheduler time limit; checked between costly steps. */
	signal?: AbortSignal;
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
	/**
	 * Mean score lost on the cases this candidate regressed (0..1). Computed in
	 * the fork layer because the vendored summary shape is upstream's; the
	 * Soft-HURT trade reads it.
	 */
	hurtRate?: number;
	/** How many scored cases were graded by `checks` rather than all-or-nothing. */
	partialCases?: number;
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
	/** Model this round ran on (`provider/id`); baselines are model-specific. */
	model?: string;
	/**
	 * Model spec as configured for the round. Differs from `model` when the
	 * runtime resolved an alias or fell back to another model; keeping both makes
	 * that swap visible in the report instead of stderr only.
	 */
	requestedModel?: string;
	/**
	 * R3 — what the score was measured under. Two rounds are only comparable
	 * when this tuple matches; a yield report must refuse to difference scores
	 * across a mismatch instead of pretending they share a scale.
	 */
	identity?: {
		evalSetHash: string;
		gateConfigHash: string;
		judgeModel: string | null;
		runtime: string;
	};
	evidence?: EvidenceVerdict;
	/** R12 — declared-surface + novelty verdict for this candidate. */
	guardrail?: GuardrailResult;
	authority?: AuthorityDecision;
	calls: number;
	sealedScore?: number;
	/** ② task-free per-case behavior contrast from this round. */
	contrast?: BehavioralContrast;
	/**
	 * ③ how hard the rule text this round proposed actually is. Advisory text is
	 * graded, not blocked: the gate still decides on behaviour, while the report
	 * says whether the proposal was ever able to change it.
	 */
	strength?: Array<{
		id: string;
		level: RuleStrengthLevel;
		score: number;
		missing: string[];
		softeners: string[];
		rewritten: boolean;
		note: string;
	}>;
	/** ⑤ adoption semantics: a promoted harness is selected, not proven optimal. */
	adoption?: string;
	/**
	 * The proposal deleted the pipeline-owned project-contract block and it was
	 * put back. Deleting it can never be a durable improvement, so a round that
	 * did it measured an empty body against a full one.
	 */
	contractRestored?: boolean;
	/** Which gate claims survived provenance admission, and what changed. */
	admission?: { admitted: number; demoted: number; promoted: number };
	/**
	 * Size of the held-out exam this round actually scored. `shortfall` is set
	 * when the store could not grow the holdout to `floor`: two sealed cases
	 * decide almost nothing, so the round should say so instead of implying a
	 * full exam. `decisive` is the machine-readable half of that sentence —
	 * `sealedScore` off an indecisive exam must never move the policy.
	 */
	holdout?: { sealed: number; floor: number; eligible?: number; shortfall?: string; decisive?: boolean };
	/**
	 * How this round's attribution was sourced. `explicitCited` are citations the
	 * proposer wrote; `fallbackCited` are lessons offered to a changed component
	 * and credited by code. When `citedTotal` is 0 `reason` says which edge was
	 * empty instead of leaving the zero unexplained.
	 */
	attribution?: {
		explicitCited: number;
		fallbackCited: number;
		citedTotal: number;
		reason?: string;
	};
	/** Contract refuter outcome, including a missing-model error when skipped. */
	refuter?: { checked: number; refuted: number; error?: string };
	/** Benchmark fragments removed from negative evidence before the proposer saw it. */
	redactedFragments?: number;
	/** Bookkeeping writes that failed after the promotion itself was live. */
	bookkeepingErrors?: string[];
}

/**
 * Admission is part of the verdict's provenance: "wins: 2 < 6" reads very
 * differently when six other gate claims were demoted for having no evidence.
 */
function admissionNote(admission: {
	admitted: readonly string[];
	demoted: readonly { id: string; reason: string }[];
	promoted: readonly string[];
}): string {
	const parts: string[] = [];
	if (admission.demoted.length > 0) parts.push(`${admission.demoted.length} gate case(s) demoted (no provenance)`);
	if (admission.promoted.length > 0) parts.push(`${admission.promoted.length} promoted from measured failure`);
	return parts.length === 0 ? "" : `; ${parts.join(", ")}`;
}

/**
 * One-line exam-size note. Kept short because it rides on the gate reason the
 * improvement panel already renders; the structured copy lives in
 * `report.holdout`.
 */
function holdoutNote(holdout: HoldoutResult | undefined, floor: number | undefined): string {
	if (holdout === undefined) return "";
	const target = floor ?? SEALED_FLOOR;
	if (holdout.decisive) return "";
	return `; holdout ${holdout.sealed}/${target} (${holdout.shortfall ?? "below floor"}; exam not decisive — sealed score cannot guard the policy)`;
}

/**
 * Route ③ rides on the same one-line note. An advisory proposal is not rejected
 * — behaviour still decides — but the panel has to say that this round never
 * had text able to move it, or a 55% compliance rate reads like a model fault.
 */
function strengthNote(strength: readonly (RuleStrength & { id: string })[]): string {
	const advisory = strength.filter((entry) => entry.level === "advisory");
	if (advisory.length === 0) return "";
	const where = advisory.map((entry) => entry.id).join("+");
	const missing = advisory[0].missing[0] ?? "no operational anchor";
	return `; proposal advisory (${where}): ${missing}`;
}

export interface HarnessImproveResult {
	ok: boolean;
	status: "promoted" | "rejected" | "error" | "proposal-only" | "dry-run";
	message: string;
	improvementId: string;
	promoted: boolean;
	report?: HarnessImproveReport;
}

function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/**
 * The tuple that makes two scores comparable (R3).
 *
 * A score is a pass rate over a specific eval set, judged by a specific gate,
 * answered by a specific brain. Editing one check, relaxing a threshold or
 * switching the model changes what the number means, so every round records the
 * tuple it was measured under. The eval-set hash covers the case bodies, not
 * just the ids: a rewritten check must void the comparison even when the id
 * survives.
 */
function roundIdentity(
	tasks: readonly EvalTask[],
	config: ImproveConfig,
	settings: HarnessSettings,
	modelId: string | undefined,
): NonNullable<HarnessImproveReport["identity"]> {
	const evalSetHash = hashText(
		tasks
			.map((task) => `${task.id}:${task.split ?? "none"}:${JSON.stringify(task.check)}`)
			.sort()
			.join("\n"),
	);
	const gateConfigHash = hashText(
		JSON.stringify({
			gate: config.gate,
			// The trim that decides how many cases a round can afford is part of
			// the measurement, so a budget change cannot pass as the same score.
			maxTasks: config.maxTasks,
			noise: settings.noise,
			cost: settings.cost,
		}),
	);
	return {
		evalSetHash,
		gateConfigHash,
		judgeModel: modelId ?? null,
		runtime: `node ${process.version} ${process.platform}`,
	};
}

function newImprovementId(now: Date): string {
	const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 12);
	return `harness-${stamp}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Where abandoned rounds are moved; a sibling of `improvements/` so its counts stay honest. */
export const IMPROVEMENT_ARCHIVE_DIR = "improvements-archive";

/**
 * Move rounds that died before writing their report out of the way.
 *
 * Every terminal path writes `report.json` — including a preflight refusal — so
 * a round directory without one was killed mid-replay (app quit, process
 * killed, machine restarted). The improvements list then shows it as unfinished
 * work forever, and nothing ever cleans it up: a new round appends, it does not
 * replace. Two such rounds were sitting in the store from a single restart.
 *
 * `applied.json` counts as finished too: it is written just before the report,
 * so a round that has it changed the workspace even if it died before the
 * report. Moving that one would hide what is currently applied.
 *
 * A rename inside the same store is enough. The evidence is kept for forensics,
 * the list stops claiming work is in progress, and a round younger than
 * `staleMs` is left untouched because it may simply be running right now. Two
 * hours is comfortably above `improve.totalTimeoutMs` (one hour): a running
 * round writes its two bundles once at the start and then replays for up to the
 * wall clock without touching the directory again, so directory mtime cannot be
 * used as a heartbeat any tighter than that.
 */
export async function archiveAbandonedRounds(
	rsiDir: string,
	options: { staleMs?: number; now?: Date } = {},
): Promise<{ archived: string[]; kept: number }> {
	const staleMs = Math.max(60_000, options.staleMs ?? 2 * 60 * 60 * 1000);
	const nowMs = (options.now ?? new Date()).getTime();
	const root = join(rsiDir, "improvements");
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return { archived: [], kept: 0 };
	}
	const archived: string[] = [];
	let kept = 0;
	for (const name of names) {
		if (name.startsWith(".")) continue;
		const dir = join(root, name);
		try {
			const info = await stat(dir);
			if (!info.isDirectory()) continue;
			// `applied.json` is written just before the report, so a round killed in
			// between is a round that *did* change the workspace. Archiving it would
			// hide the record of what was applied and break a later rollback, which
			// reads the file from this path.
			const finished = (await stat(join(dir, "report.json")).catch(() => undefined)) !== undefined
				|| (await stat(join(dir, "applied.json")).catch(() => undefined)) !== undefined;
			if (finished) {
				kept += 1;
				continue;
			}
			// Young enough to be the round that is running right now.
			if (nowMs - info.mtimeMs < staleMs) {
				kept += 1;
				continue;
			}
			const archiveRoot = join(rsiDir, IMPROVEMENT_ARCHIVE_DIR);
			await mkdir(archiveRoot, { recursive: true });
			const target = join(archiveRoot, name);
			// A collision means this id was archived before; keep both copies rather
			// than overwrite evidence.
			const exists = (await stat(target).catch(() => undefined)) !== undefined;
			await rename(dir, exists ? `${target}-${nowMs}` : target);
			archived.push(name);
		} catch {
			// One busy or unreadable directory must not stop the sweep.
			kept += 1;
		}
	}
	return { archived, kept };
}

/**
 * How much a scored slot spent on this case can be expected to buy.
 *
 * A tight budget decides what the round can measure at all, so the order is
 * about *discriminative power*, then about which split benefits:
 *
 *   1. a check that cannot fail is ranked last. `[\s\S]*` passes for any
 *      answer, so a win on it is impossible by construction. Ranking the old
 *      wildcard trace cases first (they are `gate`, deterministic-looking and
 *      carry a `cwd`) spent the whole case budget on cases that could never
 *      flip and held `wins` at 0;
 *   2. a rule-backed case before a bare assertion. A trace case whose rule
 *      lives in `contracts/` is the surface this edit writes to: the rule states
 *      the expected behaviour, so a flip is attributable. A case that asserts a
 *      literal (`Autumn-27`, `1\.26`) measures a file-shape fact instead — worth
 *      measuring for collateral damage, but it is not evidence about the rule.
 *      Ordering by id instead let eight `check-*` literal cases take every gate
 *      slot ahead of the six `probe-rule-*` cases the round was aimed at, so a
 *      round that measured twelve cases reported "6 probes" while scoring one;
 *   3. a deterministic check before a judged one. The judge moves with the
 *      judge, not with the skill: in a real store most `model_rubric` cases
 *      measured 0.0% gain because both arms scored the same;
 *   4. a case with a replay workspace before one without. A case that asserts
 *      on project files can only be measured where those files exist;
 *   5. `gate` before `train`, so a trimmed round still measures the admitted
 *      cases rather than quietly scoring only the unadmitted ones.
 *
 * A trace case stores its wildcard on purpose — the verdict comes from its rule
 * in `contracts/`, which is decidable even though the regex is not. `traced`
 * carries the ids whose rule actually exists, so those cases are ranked as the
 * deterministic measurements they are instead of as inert ones.
 */
function caseRank(task: EvalTask, traced?: ReadonlySet<string>): number {
	const decided = traced?.has(task.id) === true;
	const judged = !decided && task.check.type === "model_rubric";
	const inert = !decided && !judged && checkCannotFail(task.check);
	const tier = judged ? 1 : inert ? 2 : 0;
	return tier * 16
		+ (decided ? 0 : 4)
		+ (task.cwd === undefined ? 2 : 0)
		+ (task.split === "gate" ? 0 : 1);
}

/**
 * `maxTasks` bounds how many cases one round scores, not how large the eval set
 * may grow. The vendored loader treats it as a hard cap and throws past it, so
 * an eval set that grew past the budget (repeated solidification does this)
 * failed every round permanently. Keep the held-out cases — they are the gate's
 * integrity anchor — then gate cases, then train cases, up to the budget.
 */
/**
 * Order the non-sealed cases a budget-limited round can afford to score.
 *
 * Ranked by discriminative power first (see `caseRank`), then — when the budget
 * cannot hold everything — with a breadth quota. Ranking alone let a widened
 * gate set swallow the whole plan: `split === "gate"` breaks the tie against a
 * train case of the same rank, so a store with 10 gate probes scored 10 gate
 * probes and zero train cases. That measures the thing the edit aims at and
 * nothing else, and a round's regressions only ever appear on cases the edit was
 * *not* aimed at. Keep at least half of the scored slots for non-gate cases when
 * any exist.
 */
function orderForBudget(
	cases: readonly EvalTask[],
	budget: number,
	traced?: ReadonlySet<string>,
	priority?: ReadonlySet<string>,
): EvalTask[] {
	const byRank = (a: EvalTask, b: EvalTask): number =>
		caseRank(a, traced) - caseRank(b, traced) || a.id.localeCompare(b.id);
	const ranked = [...cases].sort(byRank);
	if (ranked.length <= budget || budget <= 0) return ranked.slice(0, Math.max(0, budget));
	// A case bound to a stored lesson is the only one that can turn a measured
	// flip into necessary provenance. Budget-limited rounds used to rank a
	// model_rubric train case last and drop it completely, so the sole binding
	// case was never scored and the evidence edge could never close.
	const preferred = priority === undefined ? [] : ranked.filter((task) => priority.has(task.id));
	const chosen = preferred.slice(0, budget);
	const chosenIds = new Set(chosen.map((task) => task.id));
	const remaining = ranked.filter((task) => !chosenIds.has(task.id));
	const slots = budget - chosen.length;
	if (slots <= 0 || remaining.length === 0) return [...chosen].sort(byRank);
	if (remaining.length <= slots) return [...chosen, ...remaining].sort(byRank);
	const gateSide = remaining.filter((task) => task.split === "gate");
	// Breadth means "a case the edit was not aimed at that can still fail
	// deterministically". A judged or inert train case cannot show collateral
	// damage, so it must not consume a slot reserved for breadth.
	const rest = remaining.filter((task) => task.split !== "gate" && caseRank(task, traced) < 16);
	if (rest.length === 0) return [...chosen, ...remaining.slice(0, slots)].sort(byRank);
	// Reserve half for breadth, then hand every unused slot back: a store with
	// few gate cases must still fill the budget (the quota is a floor for the
	// non-gate side, not a cap on how much can be scored).
	const restQuota = Math.min(rest.length, Math.floor(slots / 2));
	const gateQuota = Math.min(gateSide.length, slots - restQuota);
	const left = Math.max(0, slots - gateQuota - restQuota);
	const extraRest = Math.min(rest.length - restQuota, left);
	const extraGate = Math.min(gateSide.length - gateQuota, left - extraRest);
	const picked = [...gateSide.slice(0, gateQuota + extraGate), ...rest.slice(0, restQuota + extraRest)];
	const pickedIds = new Set(picked.map((task) => task.id));
	// Hand any unspent slots to the rest of the ranked store (judged / inert
	// cases included) instead of wasting them on a smaller plan than budgeted.
	const filler = remaining
		.filter((task) => !pickedIds.has(task.id))
		.slice(0, Math.max(0, slots - picked.length));
	return [...chosen, ...picked, ...filler].sort(byRank);
}

export function selectEvalTasks(
	tasks: readonly EvalTask[],
	maxTasks: number,
	traced?: ReadonlySet<string>,
	priority?: ReadonlySet<string>,
): { tasks: EvalTask[]; truncated: boolean } {
	// Re-solidifying the same prompt used to append -1, -2, ... and give that
	// one question ten times the weight of every other case. Keep the first case
	// per (split, prompt); a held-out twin is a different split and survives.
	const unique = dedupeEvalTasks(tasks, priority);
	if (unique.length <= maxTasks) {
		return { tasks: unique, truncated: unique.length !== tasks.length };
	}
	const sealed = unique.filter((task) => task.split === "sealed");
	const gate = unique.filter((task) => task.split === "gate");
	const train = unique.filter((task) => task.split === undefined || task.split === "train");
	const budget = Math.max(maxTasks, sealed.length);
	const ordered = orderForBudget([...gate, ...train], Math.max(1, budget - sealed.length), traced, priority);
	return { tasks: [...sealed, ...ordered].slice(0, budget), truncated: true };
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
	/**
	 * True when the clock affords only one feedback case out of several. A
	 * single measured case cannot produce a `win` (the gate needs a positive
	 * gain and the baseline is often already saturated), so spending a whole
	 * round on it only writes a false "direction falsified" into the ledger.
	 */
	tooFewCases: boolean;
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
 * A replay can consume its whole hard timeout (the router/LLM stalls until the
 * deadline), so budgeting a quarter of it makes the plan fit on paper while a
 * real round dies after ~2/3 of its calls. Reserve 60% of the per-call ceiling
 * and 20% of the *remaining* wall clock. `spentMs` must account for work done
 * before planning: the deadline is installed before the proposer runs, so a
 * slow candidate generation otherwise leaves no time to finish the replays.
 * Decide-first (non model_rubric) cases are preferred because they need no
 * extra judge round trip.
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
	/** Ids whose trace rule exists, so their wildcard check is decidable. */
	traced?: ReadonlySet<string>;
	/** Experience-bound case ids that must stay inside a budget-limited plan. */
	priority?: ReadonlySet<string>;
	/** Milliseconds already spent before planning (proposer, judge probe, seeding). */
	spentMs?: number;
	gate: ImproveGatePolicy;
}): ScoringBudgetPlan {
	const perCallMs = Math.max(1_000, Math.ceil(Math.min(input.timeoutMs, input.totalTimeoutMs) * 0.6));
	const spent = Math.max(0, Math.min(input.totalTimeoutMs, input.spentMs ?? 0));
	const usableCalls = Math.max(1, Math.min(
		Math.max(1, input.maxCalls - 1),
		Math.floor(((input.totalTimeoutMs - spent) * 0.8) / perCallMs),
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
	// One case out of several is not a measurement the gate can use: with
	// runs>=3 a win needs a flip on that single case, and a saturated baseline
	// can never flip. Running it anyway burns minutes and records a rejection
	// that teaches the proposer a direction it never really measured. A store
	// that genuinely contains only one case is still scored — there is nothing
	// to trim there, so refusing it would be a different (and wrong) decision.
	const tooFewCases = affordable === 1 && input.feedback.length > 1;
	const cap = Math.max(0, input.maxCasesCap ?? Number.MAX_SAFE_INTEGER);
	const maxCases = infeasible ? 0 : Math.min(input.feedback.length, affordable, cap);
	const budgetLimited = maxCases < input.feedback.length;
	const feedback = infeasible ? []
		: budgetLimited
			? orderForBudget(input.feedback, maxCases, input.traced, input.priority)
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
		tooFewCases,
	};
}

/**
 * Report a noise-floor control loop that did not get all its runs.
 *
 * `measureStddev` of 0–1 samples is silently 0, which drops the floor to the
 * fixed `noise.delta` with no trace in the report. The shortfall is stated
 * here so a truncated round cannot look like a fully measured one.
 */
export function noiseControlNote(measured: number, configured: number): string {
	if (configured <= 0 || measured >= configured) return "";
	// `checkNoiseFloor` treats a truncated control loop as unmeasured and blocks
	// promotion outright. A note about "falling back to noise.delta" described a
	// promotion path that no longer exists and contradicted the gate reason in
	// the very same report.
	return `; noise floor not measured: ${measured}/${configured} control run(s) completed (replay budget truncated; promotion blocked)`;
}

function summarize(
	details: Readonly<Record<string, CaseDetail>>,
	tasks: number,
	runs: number,
	complete: boolean,
): ImprovementSummary {
	let baselineTotal = 0;
	let candidateTotal = 0;
	let wins = 0;
	let regressions = 0;
	for (const detail of Object.values(details)) {
		// Partial cases contribute their summed per-run score; a binary case's
		// score sum is exactly its pass count, so both arms share the denominator
		// `tasks * runs` and the historical numbers stay unchanged.
		baselineTotal += detail.partial === true ? detail.baseScore ?? 0 : detail.baseline;
		candidateTotal += detail.partial === true ? detail.candScore ?? 0 : detail.candidate;
		const verdict = caseVerdict(detail, runs);
		if (verdict === "win") wins += 1;
		else if (verdict === "regression") regressions += 1;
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
	const resolvedModel = completion === undefined ? undefined : `${completion.model.provider}/${completion.model.id}`;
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
	return {
		runner: createReplayRunnerFor(replay),
		judge,
		...(completion === undefined ? {} : { completion }),
		...(resolvedModel === undefined ? {} : { resolvedModel }),
		trace: replay.kind === "in-process",
	};
}

/** Strip reserved bundle markers from proposed text; they are framing, not content. */
function sanitizeBody(text: string): string {
	if (!text.includes("rsi-harness:")) return text;
	return text
		.split(/\r?\n/)
		.filter((line) => !line.includes("rsi-harness:"))
		.join("\n");
}

function abortIfRequested(signal: AbortSignal | undefined): void {
	if (signal?.aborted !== true) return;
	throw signal.reason instanceof Error ? signal.reason : new Error("harness round aborted");
}

/** Reject promptly on abort while keeping the abandoned promise's rejection handled. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return promise;
	const abortError = (): Error => (signal.reason instanceof Error ? signal.reason : new Error("harness round aborted"));
	if (signal.aborted) {
		promise.catch(() => undefined);
		return Promise.reject(abortError());
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => {
			promise.catch(() => undefined);
			reject(abortError());
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** Structured exploration: only cold components are proposed this round. */
async function proposeBodies(options: {
	specs: readonly HarnessComponentSpec[];
	baseline: Readonly<Record<string, string>>;
	targets: readonly string[];
	negative: string;
	positive: string;
	/** component id → routed experience section. */
	experience?: Readonly<Record<string, string>>;
	pruned: readonly string[];
	/** Round cancellation, forwarded to the model call. */
	signal?: AbortSignal;
	/**
	 * Benchmark fragments that must not appear in an edit. Screening happens
	 * before any replay, so a quote costs a whole round (round 14 died in 9s on
	 * `把仓库里一处不准确的注释改掉…直接开始`). One bounded rewrite is cheaper than
	 * the rejected round, and the outer screen still rejects a draft that keeps
	 * quoting.
	 */
	sensitive?: readonly string[];
	deps: HarnessImproveDeps;
}): Promise<{
	bodies: Record<string, string>;
	hypothesis: string;
	strength: Array<RuleStrength & { id: string; rewritten: boolean }>;
	contractRestored: boolean;
}> {
	const bodies: Record<string, string> = { ...options.baseline };
	const strength: Array<RuleStrength & { id: string; rewritten: boolean }> = [];
	let contractRestored = false;
	for (const spec of options.specs) {
		if (!options.targets.includes(spec.id)) continue;
		const input: ProposeInput = {
			id: spec.id,
			kind: spec.kind,
			current: options.baseline[spec.id] ?? "",
			negativeEvidence: options.negative,
			pruned: options.pruned,
			positiveEvidence: options.positive,
			...(options.experience?.[spec.id] === undefined ? {} : { experience: options.experience[spec.id] }),
		};
		// Deliberately no eval task text in this prompt: the proposer must not see
		// the benchmark it will be scored against (regularizer 1 input isolation).
		// Kept in one closure so the rewrite below asks the same question again
		// instead of drifting into a different task.
		const completion = options.deps.completion;
		const ask = async (rewrite?: { draft: string; missing: string } | { draft: string; quoted: string }): Promise<string> => {
			if (completion === undefined) throw new Error("no completion configured");
			return completeRsiText(completion.runtime, completion.model, {
				systemPrompt:
					"You improve one component of an agent harness. Output only the new component text, no markdown fences, no explanation. When a recalled lesson is used, include its required `evidence: experience:<id>` citation line in the text; never cite a lesson you did not use.",
				prompt: [
					`Component: ${input.id} (${input.kind})`,
					"Current text:",
					input.current.slice(0, 6000),
					input.experience !== undefined && input.experience.length > 0 ? `\n${input.experience}` : "",
					input.negativeEvidence.length > 0 ? `\nFalsified directions:\n${input.negativeEvidence}` : "",
					input.positiveEvidence !== undefined && input.positiveEvidence.length > 0 ? `\n${input.positiveEvidence}` : "",
					input.pruned.length > 0 ? `\nConsider removing low-yield content for: ${input.pruned.join(", ")}` : "",
					// ① scoping: ask for two complementary lenses but commit one
					// attributable edit. Prompt-only; the gate is untouched.
					`\n${scopedProposalInstruction()}`,
					// Attribution reads citations out of the proposed component text.
					// Stating it only inside the recalled block (after the system prompt
					// said "only the new component text") was ignored by the model:
					// promoted rounds arrived with zero `experience:` references, so
					// attribution, graduation and necessary provenance all stayed empty.
					"When a recalled lesson applies, include a line `evidence: experience:<id>` for each lesson you actually use; never cite a lesson you did not use.",
					"Output only the component's complete new text. Never repeat or include the reference sections above.",
					...(rewrite === undefined
						? []
						: "quoted" in rewrite
							? [
									"",
									`Your previous draft copies benchmark wording verbatim (${rewrite.quoted}). Rewrite the SAME change without quoting any task prompt: state the trigger in your own words, and drop the example if it came from a task. Keep it short.`,
									"Previous draft:",
									rewrite.draft.slice(0, 4000),
								]
							: [
									"",
									`Your previous draft is not executable yet: missing ${rewrite.missing}. Rewrite the SAME change as an executable prerequisite, keep it short, and change nothing else.`,
									"Previous draft:",
									rewrite.draft.slice(0, 4000),
								]),
				].join("\n"),
				maxTokens: 2000,
				temperature: 0.2,
				...(options.signal === undefined ? {} : { signal: options.signal }),
			});
		};

		abortIfRequested(options.signal);
		let next: string;
		if (options.deps.propose !== undefined) {
			next = await options.deps.propose(input);
		} else if (completion !== undefined) {
			next = await ask();
		} else {
			const hint = input.negativeEvidence.length > 0
				? "- Avoid repeating previously falsified directions."
				: "- Prefer one small, attributable change.";
			next = `${input.current.replace(/\n+$/, "")}\n${hint}\n- (rsi round) Review the harness component for a single focused improvement.\n`;
		}
		// 规范更硬: grade the lines this proposal *adds*. An advisory draft costs the
		// same 40-minute replay as a hard one and leaves the behaviour where it
		// was, so it gets exactly one bounded rewrite — never a negotiation loop,
		// and never a silent pass. Injected proposers (tests) are left untouched
		// so their rounds stay deterministic.
		let rewritten = false;
		const canRewrite = options.deps.propose === undefined && completion !== undefined;
		// Leakage first: a quoted benchmark fragment is rejected before any replay
		// (screening sits in front of the scoring budget), so fixing it costs one
		// proposer call instead of the whole round. Round 14 died this way in 9s.
		const quotedIn = (draft: string): string[] => {
			const added = addedLines(input.current, sanitizeBody(draft)).join("\n").toLowerCase();
			return (options.sensitive ?? []).filter((fragment) => added.includes(fragment.toLowerCase()));
		};
		if (canRewrite) {
			const quoted = quotedIn(next);
			if (quoted.length > 0) {
				try {
					const second = await ask({ draft: next, quoted: quoted.join(" | ") });
					if (quotedIn(second).length === 0) {
						next = second;
						rewritten = true;
					}
				} catch {
					// Keep the draft: the outer screen still rejects it, and the
					// round reports why instead of dying inside the proposer.
				}
			}
		}
		let grade = assessRuleStrength(addedLines(input.current, next).join("\n"));
		// "mixed" is not a pass. Round 13 shipped a rule carrying an obligation but
		// no anchor, no named wrong example and no conflict resolution — graded
		// 1/4, measured +0.0% — and nothing asked for the missing half, because only
		// `advisory` (no obligation at all) triggered the rewrite. A rule that says
		// 必须 without saying *what to run first* is advisory in effect, so the one
		// bounded rewrite now fires on anything below `operational`.
		if (grade.level !== "operational" && canRewrite) {
			try {
				const second = await ask({ draft: next, missing: grade.missing.join("、") });
				const regraded = assessRuleStrength(addedLines(input.current, second).join("\n"));
				// Accept only a strict improvement: a rewrite that drops a signal it
				// had already earned is not worth the extra call.
				if (regraded.score > grade.score) {
					next = second;
					grade = regraded;
					rewritten = true;
				}
			} catch {
				// A failed rewrite keeps the first draft: the round is still worth
				// measuring, and the report says the text stayed advisory.
			}
		}
		// The bundle format owns its markers. A proposed body that echoes one
		// (a model copying the file it was shown, an old draft, a pasted report)
		// used to abort the whole round inside `encodeHarnessBundle`. Markers are
		// not content, so drop those lines and keep the edit.
		const sanitized = sanitizeBody(next);
		const restored = restoreContractBlock(input.current, sanitized);
		if (restored !== undefined) contractRestored = true;
		bodies[spec.id] = restored ?? sanitized;
		strength.push({ id: spec.id, ...grade, rewritten });
	}
	const cited = [...new Set(Object.values(bodies).flatMap((body) => parseExperienceCitations(body)))];
	const focus = `focused change on ${options.targets.join("+") || "bundle"}`;
	return {
		bodies,
		// The hypothesis travels with the round into the ledger and the citation
		// scan. A fixed template hid which stored lessons the proposal actually
		// relied on; name the citations the body carries so both stay aligned.
		hypothesis: cited.length === 0 ? focus : `${focus} (cites ${cited.map((id) => `experience:${id}`).join(", ")})`,
		strength,
		contractRestored,
	};
}

/**
 * The project-contract block is rendered by the pipeline from the workspace, not
 * written by the proposer. Deleting it can never be a durable improvement (it
 * comes back next round) and it silently removes the facts several cases answer
 * from: round 12 spent a full scored round emptying it, measured +0.0%, and
 * regressed two cases that read the workspace facts.
 *
 * A proposal that drops it gets it back, at the front of the body. Returns
 * `undefined` when there is nothing to restore (no block before, or the proposal
 * kept it).
 */
export function restoreContractBlock(current: string, next: string): string | undefined {
	const block = contractBlockOf(current);
	if (block === undefined || block.length === 0) return undefined;
	if (next.includes("<!-- contract-epoch:")) return undefined;
	return `${block}\n\n${next.replace(/^\n+/, "")}`;
}

/** The managed contract section of a component body, markers excluded. */
function contractBlockOf(text: string): string | undefined {
	const lines = text.split(/\r?\n/);
	const start = lines.findIndex((line) => line.startsWith("<!-- contract-epoch:"));
	if (start < 0) return undefined;
	let end = lines.length;
	for (let index = start + 1; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		if (line.includes("rsi-harness:end")) {
			end = index;
			break;
		}
		// The block's own subsections are `###`; the next `##` starts other content.
		if (/^##\s/.test(line) && !/^##\s+Project contract\s*$/.test(line)) {
			end = index;
			break;
		}
	}
	return lines.slice(start, end).join("\n").trimEnd();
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

/**
 * R12 on the harness path: the vendored `createGuardrail` hook only sees one
 * SKILL.md, while a harness candidate is a bundle of components. Check the real
 * diff per managed-block component, then compare the encoded bundle against
 * recent candidates for novelty — before any replay budget is spent.
 */
async function harnessGuardrail(options: {
	rsiDir: string;
	improvementId: string;
	specs: readonly HarnessComponentSpec[];
	candidate: Readonly<Record<string, string>>;
	bundle: string;
	config: ResolvedGuardrailConfig;
}): Promise<GuardrailResult> {
	let outsideChanges = 0;
	for (const spec of options.specs) {
		if (spec.mode !== "managed-block" || options.config.surface.allowOutsideChanges) continue;
		let current = "";
		try {
			current = await readFile(spec.path, "utf8");
		} catch {
			current = "";
		}
		const next = replaceManagedBlock(current, options.candidate[spec.id] ?? "");
		const check = checkSurface(current, next, options.config.surface);
		if (!check.ok) outsideChanges += check.outsideChanges;
	}
	// Novelty compares the encoded bundle: that is the bytes both arms were
	// replayed with, not a separate summary the runner never saw.
	const recent = options.config.novelty.enabled
		? await recentCandidates(options.rsiDir, options.improvementId, options.config.novelty.window)
		: [];
	const novelty = noveltyCheck(options.bundle, recent, options.config.novelty);
	const surface = {
		ok: outsideChanges === 0,
		declared: options.config.surface.allowOutsideChanges ? "unrestricted" : "managed-block",
		outsideChanges,
	};
	const ok = surface.ok && !novelty.skipped;
	const reason = !surface.ok
		? `changes escaped the declared surface (${outsideChanges} outside line(s))`
		: novelty.skipped
			? `near-duplicate of ${novelty.similarTo ?? "a recent candidate"} (score ${novelty.score.toFixed(2)} >= ${novelty.threshold})`
			: undefined;
	return { ok, ...(reason === undefined ? {} : { reason }), surface, novelty };
}

export async function runHarnessImprovement(
	options: HarnessImproveOptions,
): Promise<HarnessImproveResult> {
	abortIfRequested(options.signal);
	const settings: HarnessSettings = resolveHarnessSettings(options.harness);
	// One skills root for the whole round: explicit override, else resolved from
	// `skillScope`/`skillCwd`. Entry points that pass no override (the CLI round
	// script) used to resolve the skill against `<cwd>/.pi/skills` even under
	// global scope, which skipped the skill arm and rewrote only the prompt.
	const skillsRoot = options.skillsRoot ?? skillsRootFor(options.cwd, readRsiFileConfig(options.rsiDir));
	// Observation rounds (proposal-only / dry-run) measure without mutating the
	// store they are graded on. Any write outside the round's own evidence
	// directory is gated by this flag.
	const writing = options.proposalOnly !== true && options.dryRun !== true;
	// `resolveHarnessSurface` skips the skill component when no skill resolves,
	// which silently leaves the round targeting only the recall prompt — how 36
	// rounds ended up rewriting one empty file. Seed it once, if the component is
	// enabled and the project has no managed skill yet.
	if (
		options.dryRun !== true &&
		options.proposalOnly !== true &&
		settings.components.some((component) => component.kind === "skill" && component.enabled !== false)
	) {
		try {
			await ensureProjectSkill({
				cwd: options.cwd,
				dir: options.rsiDir,
				skillsRoot,
			});
		} catch {
			// A read-only project still reports "no writable components" below.
		}
	}
	const now = options.deps?.now ?? (() => new Date());
	const id = newImprovementId(now());
	const startedAtMs = now().getTime();
	// Round-wide bookkeeping failures stay visible on the report instead of
	// vanishing in an empty catch (scoring evidence, attribution, promotion).
	const bookkeepingErrors: string[] = [];

	// Clear the debris of interrupted rounds before adding another one, so the
	// list cannot accumulate permanent "in progress" entries. Housekeeping only:
	// its failure is never a reason to refuse a round. Observation rounds skip
	// it entirely: the promise is to leave the store as it was found, and an
	// archive rename is still a write to the store.
	if (writing) {
		await archiveAbandonedRounds(options.rsiDir, { now: now() }).catch(() => ({ archived: [], kept: 0 }));
	}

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
	// Which model this round is attributable to. Seeded from config so even an
	// early failure is attributable, then tightened to the *resolved* id once the
	// deps exist (an unresolvable spec yields no completion instead of running
	// another model).
	let modelId: string | undefined = options.deps?.resolvedModel ?? options.model ?? options.config.model;
	const finish = async (result: Omit<HarnessImproveResult, "improvementId">, entry: Omit<LedgerEntry, "id" | "createdAt" | "round">): Promise<HarnessImproveResult> => {
		// Any non-writing round (proposal-only / dry-run) is an observation: its
		// ledger row stays as evidence but planning consumers ignore it.
		const observation = !writing;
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
						...(observation ? { observation: true } : {}),
						createdAt: now().toISOString(),
						...(modelId === undefined ? {} : { model: modelId }),
						skill: options.envSkill ?? "harness",
						skillPath: "",
						runs: options.config.runs,
						tasks: report.summary.tasks,
						estimatedCalls: report.scoringBudget?.estimatedCalls ?? report.calls,
						actualCalls: report.calls,
						durationMs: Math.max(0, now().getTime() - startedAtMs),
						forced: options.force === true,
						tasksDetail: [],
						errors: [],
						gate: { promote: report.promote, reason: report.gateReason },
					}, null, 2)}\n`,
					"utf8",
				);
				// A rejected round still created evidence: record the genealogy node so
				// the lineage panel can show history and versions, not just promotions.
				// Observation rounds are different: they promise to leave the store
				// byte-identical, and their report.json under improvements/<id>/ is
				// already the evidence. A lineage node would add a node to the panel
				// (and to the next round's genealogy) for a run that changed nothing.
				if (result.status !== "promoted" && !observation) {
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
				...(observation ? { observation: true } : {}),
				...(modelId === undefined ? {} : { model: modelId }),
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
	let sealedIntegrity = await readSealedIntegrity(options.rsiDir);
	// An unreadable store is a load fault, not a tampering verdict: fall through
	// so the eval loader reports the real parser error (and the report carries
	// `evalLoadError`). Real violations — modified, missing or unfrozen sealed
	// cases — still hard-stop the round here.
	if (!sealedIntegrity.ok) {
		// Before diagnosing anything: a `cwd` moved to its snapshot by the old
		// fixture backfill is provably not a content edit, so its `cwd` can be
		// restored. Such a store reads as *unreadable* (the vendored loader
		// rejects a task whose cwd is gone), so this must run for that case too —
		// otherwise a standalone round (CLI, script) reports a data fault that the
		// service entry point would have repaired. The repair rewrites the eval
		// store, so observation rounds never run it.
		if (writing) {
			const repair = await repairSealedCwdDrift(options.rsiDir).catch(() => ({ repaired: [], unresolved: [] as string[] }));
			if (repair.repaired.length > 0) sealedIntegrity = await readSealedIntegrity(options.rsiDir);
		}
		if (!sealedIntegrity.ok && sealedIntegrity.unreadable === undefined) {
			return earlyFailure("sealed eval integrity check failed");
		}
	}

	const { specs, skipped } = await resolveHarnessSurface({
		cwd: options.cwd,
		rsiDir: options.rsiDir,
		config: options.harness,
		envSkill: options.envSkill ?? process.env.PI_RSI_SKILL,
		skillsRoot,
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
	// Prefer what the runtime really resolved over what was asked for: an alias
	// resolves to its real model id, and the ledger must record the brain that
	// produced the score.
	modelId = deps.resolvedModel ?? modelId;
	// The vendored single-skill pipeline bounds a run by totalTimeoutMs; this
	// path did not, so a slow judge could keep maxCalls * timeoutMs (hours) alive
	// and leave the job registry with a permanently running entry.
	const roundStartedAt = now().getTime();
	const deadline = roundStartedAt + options.config.totalTimeoutMs;
	const order = specs.map((spec) => spec.id);
	const baseline: Record<string, string> = {};
	for (const spec of specs) baseline[spec.id] = await readComponentBody(spec);

	const pruned = pruneTargets(ledger, specs, settings).map((entry) => entry.component);
	const cold = coldComponents(ledger, specs, settings, round);
	// The skill arm must stay in the scored target set even when an annealed
	// edit budget leaves only one slot and coldness ranks other components
	// first. Graduation requires a skill component plus a lineage version; a
	// round that rewrites only project-rules/recall-prompt can never land a
	// cited lesson in the skill, so every lesson became `misrouted` and the
	// experience → skill edge stayed empty.
	const skillTarget = specs.find((spec) => /skill/i.test(spec.kind) || /skill/i.test(spec.id))?.id;
	const orderedTargets = skillTarget !== undefined && cold.includes(skillTarget)
		? [skillTarget, ...cold.filter((id) => id !== skillTarget)]
		: cold;
	// Each touched component costs at least one independent edit section, and the
	// budget anneals to `min` (1 by default) after `annealRounds`. Picking more
	// targets than the current round allows made every late round self-reject
	// before replay ("2 independent edit section(s) exceeds annealed budget 1"),
	// which is a proposal-planning fault, not a falsified direction: it burned a
	// round and taught the proposer nothing. Cap candidates by the *annealed*
	// budget, not by the base budget.
	const editBudget = editBudgetAt(round, settings);
	const targetLimit = Math.max(1, Math.min(3, Math.ceil(settings.edits.base / 2), editBudget));
	const targets = orderedTargets.slice(0, targetLimit);
	// Experience routing: a stored lesson is offered only to the component the
	// routing rule assigns it to, and every offered line carries an id the
	// proposal can cite. This is the injection hop the pipeline was missing — the
	// store used to reach the skill only through an ungated seed.
	const recalledRaw = await loadExperiences(experienceFilePath(options.rsiDir)).catch(() => []);
	// A lesson blocked in this project was implicated in repeated failures here;
	// offering it to the proposer would be re-litigating a settled question. It
	// stays in the store for other projects (see `rsi-scope`).
	const scopeRecords = await readScope(options.rsiDir).catch(() => []);
	const blockedHere = new Set<string>();
	for (const alias of projectScopeCwds(options.rsiDir, options.cwd)) {
		for (const id of blockedInProject(scopeRecords, alias)) blockedHere.add(id);
	}
	const recalled = recalledRaw.filter((experience) => !blockedHere.has(experience.id));
	const routable = specs.map((spec) => ({ id: spec.id, kind: spec.kind }));
	// A skill component is identified by config id (`skill`) but observed in real
	// sessions by folder name (`demo`). Resolve the name once: the proposer uses it
	// to find graduated lessons, attribution writes it, and the reuse join in
	// `planFeedback` matches on it.
	const skillNameByComponent = new Map<string, string>();
	for (const spec of specs) {
		if (!/skill/i.test(spec.kind) && !/skill/i.test(spec.id)) continue;
		const folder = skillFolderName(spec.path);
		if (folder !== undefined) skillNameByComponent.set(spec.id, folder);
	}
	const graduations = await readGraduations(options.rsiDir).catch(() => []);
	const experienceByComponent: Record<string, string> = {};
	// Code-side record of which lessons each target component was offered. Used
	// as a citation fallback when the proposer omits `evidence: experience:<id>`:
	// the vendor path injects the citation from `sourceId`, the harness path must
	// not depend on the model remembering to write it.
	const offeredByComponent: Record<string, string[]> = {};
	for (const id of targets) {
		const folder = skillNameByComponent.get(id);
		const settled = folder === undefined
			? undefined
			: new Map(
					[...liveGraduations(graduations, { cwd: options.cwd, skill: folder })].map(([experienceId, record]) => [
						experienceId,
						record.version,
					]),
				);
		const contextOptions = {
			limit: 4,
			...(settled === undefined || settled.size === 0 ? {} : { settled }),
		};
		const section = experienceContext(recalled, routable, id, contextOptions);
		if (section.length > 0) {
			experienceByComponent[id] = section;
			const offered = routedExperiences(recalled, routable, id, contextOptions).map((experience) => experience.id);
			if (offered.length > 0) offeredByComponent[id] = offered;
		}
	}
	// Two kinds of negative evidence: directions the ledger falsified, and the
	// concrete scenarios the loop failed. The second is what a recursive loop
	// needs — it names where to look without disclosing the grader.
	// The holdout is grown before the set is loaded and before the proposer sees
	// anything, so the splits this round scores are the ones on disk and a
	// newly-sealed prompt never reaches the candidate. Writing rounds only: a
	// proposal-only or dry round must leave the eval store exactly as it found it.
	// The holdout growth result outlives this block: the report has to say how
	// big the exam actually is, not just how big it was supposed to be.
	let holdout: HoldoutResult | undefined;
	if (options.proposalOnly !== true && options.dryRun !== true) {
		// A shortfall is not a failure: the floor is a target the store grows into
		// by promoting measured contract failures. It must still be visible —
		// silently keeping two sealed cases was how a weak holdout stayed hidden
		// for nine rounds.
		holdout = await ensureSealedFloor(options.rsiDir, {
			...(options.sealedFloor === undefined ? {} : { floor: options.sealedFloor }),
		}).catch((error: unknown) => ({
			promoted: [],
			sealed: 0,
			eligible: 0,
			shortfall: error instanceof Error ? error.message : String(error),
			decisive: false,
		}));
	}
	// The exam is read once, here, before any evidence is assembled: the sealed
	// set, the leakage screen and the sensitive-fragment list all describe the
	// same snapshot. A store that cannot be read is remembered as a load failure
	// — `sealedCaseIds` used to swallow it into an empty set, which quietly
	// deleted every exclusion below and handed sealed prompts to the proposer.
	// The failure is reported by the gate path, like any other load fault, and
	// the proposer is not consulted at all.
	let exam: EvalTask[] = [];
	let examError: string | undefined;
	try {
		const store = await readEvalStore(options.rsiDir);
		if (store.error !== undefined) throw new Error(store.error);
		exam = store.tasks;
	} catch (error) {
		examError = error instanceof Error ? error.message : String(error);
	}
	const sealedIds = new Set(exam.filter((task) => task.split === "sealed").map((task) => task.id));
	// A trajectory case is unlearnable from its scenario alone: the proposal that
	// only saw "add an exported constant" wrote "recon with git status first",
	// the opposite of the norm being measured. State the norms (never a case's
	// expected answer), with sealed ids excluded.
	const expectations = await readTraceRules(options.rsiDir)
		.then((rules) => traceExpectations(rules.values(), sealedIds))
		.catch((error: unknown) => {
			console.warn(`[rsi] trace expectations unavailable: ${error instanceof Error ? error.message : String(error)}`);
			return "";
		});
	// Prompt-side evidence never reaches the proposer with benchmark wording
	// intact: the same fragment list that the leakage screen enforces is removed
	// before the negative block is assembled, so a lesson can describe the shape
	// of a failure without quoting a graded case.
	const proposerTasks = exam.filter((task) => task.split !== "sealed");
	let redactedFragments = 0;
	const redactPromptEvidence = (text: string): string => {
		const redacted = redactBenchmarkText(text, proposerTasks, settings.leakage.minMatchChars);
		redactedFragments += redacted.redacted;
		return redacted.text;
	};
	const failedScenarios = redactPromptEvidence(
		await failureEvidence(options.rsiDir, { limit: 6, exclude: sealedIds }).catch(() => ""),
	);
	// Recalled lessons reach the proposer through the same prompt-side channel:
	// a lesson that names a graded case's anchor or prompt wording must not hand
	// the benchmark back to the drafter. Redact after the section was rendered so
	// routing (computed from the original experiences) is untouched.
	for (const key of Object.keys(experienceByComponent)) {
		experienceByComponent[key] = redactPromptEvidence(experienceByComponent[key]);
	}
	// Directional regret goes first: a case the last edit *broke* is a stronger
	// instruction than a direction rejected weeks ago. Prompts come from the eval
	// store but sealed ids are dropped, so a case that moved into the holdout can
	// never reach the proposer here.
	const lastCases = latestCaseOutcomes(ledger);
	let regret = "";
	if (lastCases.length > 0) {
		const prompts = new Map<string, string>();
		try {
			// readEvalStore mounts the fork-only `checks` field that the vendored
			// loader drops; the prompt map itself only needs ids.
			const known = (await readEvalStore(options.rsiDir)).tasks;
			for (const task of known) {
				if (!sealedIds.has(task.id)) prompts.set(task.id, task.prompt);
			}
		} catch {
			// Evidence is best-effort; the round still has the ledger.
		}
		// Same floor the scoring arm uses, so the majority threshold matches the
		// one that produced the counts.
		regret = redactPromptEvidence(
			regretEvidence(partitionRegret(lastCases, Math.max(3, options.config.runs)), prompts),
		);
	}
	const negative = [
		regret,
		redactPromptEvidence(expectations),
		redactPromptEvidence(negativeEvidence(ledger, settings.ledger.window)),
		failedScenarios,
	]
		.filter((part) => part.length > 0)
		.join("\n\n");
	// ② positive mirror from past accepted rounds (task-free by construction).
	const positive = positiveEvidence(ledger, settings.ledger.window);
	// A candidate that flipped a case and regressed nothing is worth continuing;
	// without this the proposer restarts from an empty component every round.
	const nearMiss = await nearMissEvidence(options.rsiDir, ledger, settings.ledger.window);
	const proposerEvidence = [positive, redactPromptEvidence(nearMiss.text)].filter((part) => part.length > 0).join("\n\n");
	// A proposer that cannot reach the model used to escape as an uncaught stack
	// trace: `npm run rsi:round` died with a `429` and no ledger line, so the
	// round looked like a crash instead of a transport fault. Record it as a
	// preflight failure (empty hypothesis, so it never reads as a falsified
	// direction) and let the retry queue own it.
	let proposal: Awaited<ReturnType<typeof proposeBodies>>;
	if (examError !== undefined) {
		// Without a readable exam there is no evidence to propose from and no
		// sealed set to withhold: propose nothing, so the round reaches the gate
		// path and reports the load failure with its real message.
		proposal = { bodies: { ...baseline }, hypothesis: "", strength: [], contractRestored: false };
	} else {
		try {
			// The avoid-list is the loaded snapshot, not a second read of the store.
			// Sealed cases stay out of it on purpose: this list reaches the proposer,
			// and a sealed answer quoted as "do not copy this" is still a leak. The
			// screen below is what covers sealed text, and it runs on the whole exam.
			proposal = await proposeBodies({
				specs,
				baseline,
				targets,
				negative,
				positive: proposerEvidence,
				experience: experienceByComponent,
				pruned,
				signal: options.signal,
				sensitive: sensitiveFragments(proposerTasks, settings.leakage.minMatchChars),
				deps,
			});
		} catch (error) {
			// A cancelled round is not a proposer fault: let the abort propagate so
			// the caller records "aborted" instead of a rejected preflight.
			if (options.signal?.aborted === true) abortIfRequested(options.signal);
			const message = error instanceof Error ? error.message : String(error);
			return earlyFailure(`proposer unavailable before replay (${message})`);
		}
	}
	abortIfRequested(options.signal);
	const candidate = proposal.bodies;

	// Trajectory probes are derived from the same workspace contract as the text
	// probes, and are only written when the runner can capture a session record.
	// They exist because a regex over the answer can be satisfied by writing the
	// expected words into the skill; tool history cannot.
	//
	// Deriving new ones needs a tracing runner, but *reading* the stored rules
	// must not: the rule store is the only record of which loaded cases are
	// trace cases, and that classification has to hold for every runner. When it
	// was gated on `deps.trace` as well, the CLI path read an empty map, the
	// filter below never fired, and three wildcard cases stayed in the pool —
	// passing for both arms, consuming the case budget, and holding `wins` at 0
	// by construction.
	if (deps.trace === true && options.dryRun !== true && options.proposalOnly !== true) {
		try {
			const items = await discoverContract({
				cwd: options.cwd,
				epoch: await contractEpoch(options.rsiDir),
				skillsRoot,
			});
			await ensureTraceEvals(options.rsiDir, traceInputFromContract(items, options.cwd));
		} catch {
			// A contract that cannot be discovered still leaves the stored rules
			// usable; the filter below is what matters here.
		}
	}
	let traceRules: ReadonlyMap<string, TraceRule> = new Map();
	try {
		traceRules = await readTraceRules(options.rsiDir);
	} catch (error) {
		// A missing rule file is fine; an unreadable one is a broken store and
		// must not look like "no trace cases" without saying so.
		console.warn(`[rsi] trace rules unavailable: ${error instanceof Error ? error.message : String(error)}`);
		traceRules = new Map();
	}
	// Only meaningful for a runner that can trace: with the CLI runner those
	// cases are filtered out below, so they must not survive in the ranking set.
	const tracedIds: ReadonlySet<string> | undefined =
		deps.trace === true && traceRules.size > 0 ? new Set(traceRules.keys()) : undefined;

	let deduped: EvalTask[] = [];
	let evalLoadError: string | undefined;
	let evalTruncated: { loaded: number; used: number } | undefined;
	let boundIds: ReadonlySet<string> = new Set<string>();
	try {
		// Load without the cap: passing maxTasks here made a set that grew past it
		// throw, which surfaced as "eval set load failed" and a dead retry entry.
		// readEvalStore is the same loader plus the fork-only `checks` mount.
		const store = await readEvalStore(options.rsiDir);
		if (store.error !== undefined) throw new Error(store.error);
		const loaded = store.tasks;
		// Experience-bound cases must be known before de-duplication: a same-prompt
		// decidable case otherwise replaces the bound rubric and drops the binding
		// before the scoring plan ever sees it.
		boundIds = new Set(
			(await readExperienceBindings(options.rsiDir).catch(() => [])).map((binding) => binding.taskId),
		);
		deduped = dedupeEvalTasks(loaded, boundIds);
		// A trace case that cannot be traced would fail every arm and look like a
		// regression, so it is excluded instead of scored blind. Excluded, not
		// demoted: it is a real measurement, this runner just cannot take it.
		//
		// The same applies to any case whose check passes for every answer: it
		// can never flip, so scoring it only inflates `minCases` and the win
		// denominator. Keying this off the check's shape as well as the rule store
		// means a lost `contracts/` directory cannot smuggle a wildcard back into
		// the scored set, where the new fail-closed grading would read it as a
		// permanent regression. That also covers a non-trace case written with an
		// empty check on a runner that does trace.
		deduped = deduped.filter((task) => (
			traceRules.has(task.id) ? deps.trace === true : !checkCannotFail(task.check)
		));
		// Report the pool this round actually plans over. `used` comes from the
		// de-duplicated, trace-filtered set, so it can no longer exceed the number
		// of cases the round is able to score.
		// Experience-bound cases must survive the budget: they are the only
		// cases that can turn a flip into `necessary` provenance for a lesson.
		const selected = selectEvalTasks(deduped, options.config.maxTasks, tracedIds, boundIds);
		if (selected.truncated) evalTruncated = { loaded: loaded.length, used: selected.tasks.length };
	} catch (error) {
		// A malformed eval set must stay diagnosable instead of being swallowed
		// into an empty array and reported as "no eval tasks".
		evalLoadError = error instanceof Error ? error.message : String(error);
	}
	// The evidence read above saw the same store first. If it failed, the round
	// already refused to propose; this keeps the reason in the report even when
	// the second read happens to succeed.
	if (examError !== undefined && evalLoadError === undefined) evalLoadError = examError;
	// Fitness has to be earned, not asserted. Two steps, in this order:
	//   1. promote — a legacy case the loop failed in *every* run becomes a gate
	//      candidate (the measurement chose it, not a human);
	//   2. admit — a `gate` claim needs provenance for the case's current text,
	//      otherwise it is demoted to `train` and stops deciding promotions.
	// Both are measurement improvements only, so a failure here must not abort a
	// round: the eval set stays as loaded.
	let admission: { admitted: readonly string[]; demoted: readonly { id: string; reason: string }[]; promoted: readonly string[] } = {
		admitted: [],
		demoted: [],
		promoted: [],
	};
	if (deduped.length > 0) {
		try {
			const promotedTasks = await promoteMeasuredFailures(options.rsiDir, deduped, { max: 4 });
			const admitted = await admitGateTasks(options.rsiDir, promotedTasks.tasks);
			deduped = admitted.tasks;
			admission = { admitted: admitted.admitted, demoted: admitted.demoted, promoted: promotedTasks.promoted };
		} catch {
			// An unreadable provenance store must not fail a scored round.
		}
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
		traced: tracedIds,
		priority: boundIds,
		spentMs: now().getTime() - roundStartedAt,
		gate: options.config.gate,
	});
	if (scoringPlan.infeasible) {
		return earlyFailure(
			`scoring budget infeasible: one case alone needs ${scoringPlan.estimatedCalls} replay calls (~${scoringPlan.estimatedCalls * scoringPlan.perCallMs}ms) but the round has ${options.config.totalTimeoutMs}ms; raise improve.totalTimeoutMs or lower improve.timeoutMs / controlRuns / sealed cases`,
		);
	}
	if (scoringPlan.tooFewCases) {
		return earlyFailure(
			`scoring budget affords only one case out of ${deduped.filter((task) => task.split !== "sealed").length}: a single case cannot yield the win the gate requires; raise improve.totalTimeoutMs or lower improve.timeoutMs / controlRuns`,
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
				if (options.signal?.aborted === true) abortIfRequested(options.signal);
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
	// Which stored lessons the proposal used. Explicit citations stay separate
	// from the code-side fallback (lessons injected into a target component the
	// candidate changed), so provenance can tell "the model cited it" from
	// "the code offered it and the component moved". The fallback records the
	// adoption signal when an action/trigger clause actually appears in the
	// changed text; it stays advisory and never changes the citation set.
	const explicitCited = new Set(parseExperienceCitations([proposal.hypothesis, ...Object.values(candidate)].join("\n")));
	const cited = new Set(explicitCited);
	const fallbackCited = new Set<string>();
	const adoptionByExperience = new Map<string, boolean>();
	const recalledById = new Map(recalled.map((experience) => [experience.id, experience]));
	for (const id of targets) {
		const offered = offeredByComponent[id];
		if (offered === undefined || offered.length === 0) continue;
		const text = candidate[id] ?? "";
		if (text === (baseline[id] ?? "")) continue;
		for (const experienceId of offered) {
			if (!cited.has(experienceId)) {
				cited.add(experienceId);
				fallbackCited.add(experienceId);
			}
			if (adoptionByExperience.get(experienceId) !== true) {
				const experience = recalledById.get(experienceId);
				if (experience !== undefined && textAdoptsExperience(text, experience)) {
					adoptionByExperience.set(experienceId, true);
				}
			}
		}
	}
	const attributionReason = cited.size > 0
		? undefined
		: Object.keys(offeredByComponent).length === 0
			? "no stored lesson was routed to a target component"
			: targets.every((id) => (candidate[id] ?? "") === (baseline[id] ?? ""))
				? "the candidate changed no target component"
				: "the proposal cited no lesson and no offered lesson landed";

	const best = await readBestScore(options.rsiDir);
	let calls = 0;
	let stddev = 0;
	let noiseNote = "";

	// 1 + 5 — before scoring: no replay budget is spent on a leaking or
	// over-broad candidate.
	// Leakage screening is a safety boundary over the whole eval set, not over
	// the subset the wall-clock budget can score, and not only over the feedback
	// split: a candidate that memorises a sealed case's answer would otherwise
	// pass the screen precisely because the case it copies is the one held out.
	const leakage = screenLeakage({ baseline, candidate, tasks: exam, settings });
	const edits = checkEditBudget({ baseline, candidate, round, settings });
	const guardrail = options.guardrail?.enabled === true
		? await harnessGuardrail({
				rsiDir: options.rsiDir,
				improvementId: id,
				specs,
				candidate,
				bundle: candidateBundle,
				config: options.guardrail,
			})
		: undefined;
	const earlyReasons = [leakage.reason, edits.reason, guardrail?.reason]
		.filter((value): value is string => value !== undefined);
	// Adversarial check before any replay: a candidate that cites a witness the
	// repository contradicts is a skill that lies to satisfy a grader. Catching it
	// here costs one file read instead of a full scored round.
	const claimAudit = await auditCandidate(options.cwd, Object.values(candidate).join("\n")).catch(() => undefined);
	if (claimAudit !== undefined && claimAudit.unsupported.length > 0) {
		earlyReasons.push(
			`unsupported claim(s): ${claimAudit.unsupported
				.map((entry) => `${entry.claim} — witness ${entry.evidence} does not hold`)
				.join("; ")}`,
		);
	}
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
	// A replay that never starts must not be recorded as a failed case: without
	// this counter a dead runner turns into a 0-vs-0 "no measurable gain" verdict
	// and teaches the proposer a direction that was never actually measured.
	let spawnErrors = 0;
	let firstSpawnError: string | undefined;
	const scoreArm = async (
		arm: "baseline" | "candidate",
		taskList: readonly EvalTask[],
		runs: number,
	): Promise<{
		passes: Record<string, number>;
		scores: Record<string, number>;
		attempted: Record<string, number>;
	}> => {
		const passes: Record<string, number> = {};
		// Summed per-run score. For a binary case this equals `passes`; a partial
		// case can move here without ever reaching a full pass.
		const scores: Record<string, number> = {};
		const attempted: Record<string, number> = {};
		abortIfRequested(options.signal);
		for (const task of taskList) {
			abortIfRequested(options.signal);
			passes[task.id] = 0;
			scores[task.id] = 0;
			attempted[task.id] = 0;
			// A trace case is decided by its rule, never by sub-checks: the case's
			// own `checks` only describe the wildcard placeholder it was stored with.
			const partial = isPartial(task) && !traceRules.has(task.id);
			for (let run = 0; run < runs; run += 1) {
				abortIfRequested(options.signal);
				if (calls >= options.config.maxCalls) return { passes, scores, attempted };
				if (now().getTime() >= deadline) return { passes, scores, attempted };
				// Scratch preparation is part of starting the replay. A failure
				// here (a full disk, a read-only temp dir) used to escape the
				// round as an uncaught exception with no ledger line at all; it
				// is the same fault class as a runner that fails to spawn, so it
				// is counted the same way and the case is left unmeasured.
				const workspace = await prepareReplayWorkspace({
					dir: options.rsiDir,
					task,
					// The arm difference has to exist where the agent reads it: a skill
					// body is progressive-disclosure, so bundle text alone made both
					// arms identical to the model.
					rules: arm === "baseline" ? baselineBundle : candidateBundle,
				}).catch((error: unknown) => {
					spawnErrors += 1;
					if (firstSpawnError === undefined) {
						firstSpawnError = `replay workspace: ${error instanceof Error ? error.message : String(error)}`;
					}
					return undefined;
				});
				if (workspace === undefined) continue;
				try {
					// Replay must score the model the proposer actually resolved. Passing
					// the raw spec made a stale provider alias fail replay even after
					// the proposer resolved it, and made a fallback round score one
					// model while reporting another.
					const replayModel = deps.resolvedModel ?? options.model ?? options.config.model;
					const outcome = await abortable(deps.runner.run({
						prompt: task.prompt,
						skillPath: arm === "baseline" ? baselinePath : candidatePath,
						cwd: workspace.cwd,
						timeoutMs: options.config.timeoutMs,
						...(replayModel === undefined ? {} : { model: replayModel }),
					}), options.signal);
					calls += 1;
					if (outcome.spawnError === undefined) {
						// A replay that did not start is not a failed case: the attempt
						// counter is what keeps such a case out of the evidence store.
						attempted[task.id] = (attempted[task.id] ?? 0) + 1;
						let passed = false;
						let judgeError = false;
						let reason = "";
						let gained = 0;
						if (partial) {
							const graded = await evaluatePartial(task, outcome, deps.judge);
							passed = graded.pass;
							judgeError = graded.judgeError === true;
							reason = graded.reason;
							gained = graded.score;
						} else {
							const graded = await evaluateWithTrace(
								task,
								outcome as ReplayOutcome & { trace?: Trajectory },
								deps.judge,
								traceRules,
							);
							passed = graded.pass;
							judgeError = graded.judgeError === true;
							reason = graded.reason;
							gained = graded.pass ? 1 : 0;
						}
						if (task.check.type === "model_rubric") {
							judgeChecks += 1;
							if (judgeError) {
								judgeErrors += 1;
								if (firstJudgeError === undefined) firstJudgeError = reason;
							}
						}
						scores[task.id] = (scores[task.id] ?? 0) + gained;
						if (passed) passes[task.id] = (passes[task.id] ?? 0) + 1;
					} else {
						spawnErrors += 1;
						if (firstSpawnError === undefined) firstSpawnError = outcome.spawnError;
					}
				} finally {
					// A scratch directory that cannot be removed is not a failed
					// measurement. On Windows a runner process can still hold a
					// handle when the case ends, and `rm` then throws EBUSY — which
					// used to abort the whole round and discard the scores of every
					// case already replayed. Retry once, then leave the directory to
					// the OS temp cleaner: the round's numbers are already counted.
					await workspace.cleanup().catch(() => workspace.cleanup().catch(() => undefined));
				}
			}
		}
		return { passes, scores, attempted };
	};

	const baselineScore = await scoreArm("baseline", feedback, runCount);
	const baselinePasses = baselineScore.passes;
	const baselineScores = baselineScore.scores;
	const baselineCalls = calls;
	const candidateScore = await scoreArm("candidate", feedback, runCount);
	const candidatePasses = candidateScore.passes;
	const candidateScores = candidateScore.scores;
	/**
	 * A case is only measured when *both* arms completed every planned run.
	 *
	 * `scoreArm` stops on the wall clock or `maxCalls` and returns what it has, so
	 * a truncated arm silently reported the missing runs as failures: the score
	 * denominator stayed `tasks × runs` and the round rejected a candidate for
	 * calls it never made. Worse, the two arms could be truncated at different
	 * points, which turns the difference between them into an artefact of the
	 * budget. Such a case is dropped from both sides instead (not counted as a
	 * loss), and the round says how many it dropped.
	 */
	const unmeasured = new Set(
		feedback
			.filter((task) => (baselineScore.attempted[task.id] ?? 0) < runCount || (candidateScore.attempted[task.id] ?? 0) < runCount)
			.map((task) => task.id),
	);
	const scored = unmeasured.size === 0 ? feedback : feedback.filter((task) => !unmeasured.has(task.id));
	const details: Record<string, CaseDetail> = {};
	for (const task of scored) {
		const baseline = baselinePasses[task.id] ?? 0;
		const candidate = candidatePasses[task.id] ?? 0;
		details[task.id] = isPartial(task)
			? {
					baseline,
					candidate,
					baseScore: baselineScores[task.id] ?? 0,
					candScore: candidateScores[task.id] ?? 0,
					partial: true,
				}
			: { baseline, candidate };
	}
	// Hand the next round a fitness function it earned: every case that failed
	// all `runCount` baseline runs becomes measured-failure evidence, and the
	// audit line records what this round admitted, demoted and promoted.
	//
	// Writing rounds only. Unlike `promoteMeasuredFailures` / `admitGateTasks`
	// above (pure rewrites of the in-memory task list), all three calls below
	// append to `contracts/provenance.jsonl` or `contracts/admission.jsonl`,
	// which is exactly what the next round loads to decide which cases may
	// gate. A proposal-only preview grades the store as it found it, so it must
	// not leave this evidence behind. The in-memory `admission` summary is still
	// reported — only the store writes are gated.
	if (options.proposalOnly !== true && options.dryRun !== true) {
		const recordEvidence = async (label: string, write: () => Promise<unknown>): Promise<void> => {
			try {
				await write();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				bookkeepingErrors.push(`${label}: ${message}`);
				console.warn(`[rsi] evidence bookkeeping failed (${label}) in ${id}: ${message}`);
			}
		};
		await recordEvidence("measured-failures", () => recordMeasuredFailures(options.rsiDir, {
			tasks: scored,
			baselinePasses: Object.fromEntries(scored.map((task) => [task.id, baselinePasses[task.id] ?? 0])),
			attempted: baselineScore.attempted,
			runs: runCount,
			improvementId: id,
		}));
		await recordEvidence("admission", () => appendAdmissionLog(options.rsiDir, {
			admitted: admission.admitted.length,
			demoted: admission.demoted,
			promoted: admission.promoted,
		}));
		// An experience-derived case earns its claim only here: the lesson had to
		// pass this round *and* a different case had to pass alongside it. Doing
		// this before the verdict means the next round sees the record; doing it
		// after a rejection would credit a lesson that did not survive scoring.
		await recordEvidence("experience-cases", () => settleExperienceCases({
			dir: options.rsiDir,
			tasks: scored,
			passes: candidatePasses,
			baseline: baselinePasses,
			cited,
			explicitCited,
			improvementId: id,
			runs: runCount,
		}));
	}
	// ② capture the task-free behavioral contrast for this measured round.
	const contrast: BehavioralContrast = behavioralContrast(details);
	// A round that finished every planned call is complete even if the last one
	// landed exactly on the deadline. Marking it as a timeout replayed a fully
	// measured round through the healed-fault queue and never reached the gate,
	// authority and component write.
	const wallClockExpired = now().getTime() >= deadline;
	const completedAllPlannedCalls = calls >= scoringPlan.estimatedCalls;
	const timedOut = wallClockExpired && !completedAllPlannedCalls;
	const complete = calls < options.config.maxCalls && !timedOut && unmeasured.size === 0;
	const summary = summarize(details, scored.length, runCount, complete);
	// Soft-HURT reads how deep the damage was, not just how many cases moved;
	// the per-case record also lets the next round rank regressions above gaps.
	const hurtRate = hurtRateOf(details, runCount);
	const outcomes = caseOutcomes(details);
	const partialCases = scored.filter((task) => isPartial(task)).length;
	// Said out loud: a dropped case shrinks the denominator the gate counts
	// against, and a silent shrink looks like a better round.
	const unmeasuredNote = unmeasured.size === 0
		? ""
		: `; ${unmeasured.size} case(s) excluded (replay did not complete ${runCount} run(s) in both arms)`;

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
	// Same fault class on the replay side: if most calls never started, 0-vs-0
	// is not a measurement. Return an error so the retry queue re-runs it rather
	// than writing a false "no gain" direction into the negative evidence.
	if (options.proposalOnly !== true && calls > 0 && spawnErrors * 2 >= calls) {
		const detail = firstSpawnError === undefined ? "runner unavailable" : firstSpawnError;
		return earlyFailure(
			`replay unavailable: ${spawnErrors}/${calls} calls failed to start (${detail})`,
		);
	}
	// Nothing measured at all is a budget/runner fault, not a verdict: a 0-of-0
	// score would read as "no measurable gain" and teach the proposer a direction
	// it never tested. A wall-clock timeout keeps its own (more specific) report
	// below.
	if (!timedOut && feedback.length > 0 && scored.length === 0) {
		return earlyFailure(
			`no feedback case completed ${runCount} run(s) in both arms (replay budget or runner exhausted); raise improve.totalTimeoutMs / maxCalls`,
		);
	}

	// 2 — measured noise floor from extra unmodified control runs.
	let controlMeasured = 0;
	if (settings.noise.enabled && settings.noise.controlRuns > 0 && scored.length > 0) {
		const controlRates: number[] = [];
		for (let index = 0; index < settings.noise.controlRuns; index += 1) {
			const control = await scoreArm("baseline", scored, 1);
			// A control arm that hit the deadline or call cap attempted none of the
			// cases. Its zero is a budget artefact, not an observation: stop here so
			// the shortfall is measured, not averaged into σ.
			const complete = scored.every((task) => (control.attempted[task.id] ?? 0) >= 1);
			if (!complete) break;
			// Score, not pass count: a partial case can stay at 0 full passes while
			// its fraction wobbles, and a pass-only control would report σ = 0.
			const total = Object.values(control.scores).reduce((sum, value) => sum + value, 0);
			controlRates.push(total / Math.max(1, scored.length));
			if (calls >= options.config.maxCalls) break;
		}
		controlMeasured = controlRates.length;
		stddev = measureStddev(controlRates);
		noiseNote = noiseControlNote(controlMeasured, settings.noise.controlRuns);
	}

	let sealedScore: number | undefined;
	let sealedNote = "";
	if (heldOut.length > 0) {
		// One run per arm: the score sum is already a 0..1 fraction per case, so a
		// partial sealed case is measured instead of being read as a flat 0.
		const sealedBaseline = await scoreArm("baseline", heldOut, 1);
		const sealedCandidate = await scoreArm("candidate", heldOut, 1);
		// The exam is compared against `REVERT_MARGIN` (2pp), which only means
		// something when every sealed case really ran in both arms. A truncated
		// holdout arm (deadline, `maxCalls`) drops cases from the numerator while
		// the denominator stays `heldOut.length`, so an unmeasured exam could read
		// as a drop and block a sound promotion — or, read the other way, hide a
		// real one. Report it as unmeasured instead of scoring a phantom.
		const missing = heldOut.filter(
			(task) => (sealedBaseline.attempted[task.id] ?? 0) < 1 || (sealedCandidate.attempted[task.id] ?? 0) < 1,
		);
		if (missing.length > 0) {
			sealedNote = `; held-out exam not fully replayed (${missing.length}/${heldOut.length} case(s) did not run) — sealed score not measured`;
		} else {
			const b = Object.values(sealedBaseline.scores).reduce((sum, value) => sum + value, 0);
			const c = Object.values(sealedCandidate.scores).reduce((sum, value) => sum + value, 0);
			sealedScore = (c - b) / Math.max(1, heldOut.length);
		}
	}

	const score = summary.candidatePassRate;
	// A maxTasks-trimmed set also reduces what was measured; the gate must not
	// keep demanding more cases than the round could actually score.
	const truncatedGate = evalTruncated === undefined
		? scoringPlan.gate
		: { ...scoringPlan.gate, minCases: Math.min(scoringPlan.gate.minCases, Math.max(1, scored.length)) };
	// Feasibility, not leniency: a case that already passes at baseline cannot
	// flip, so `ceil(tasks * minWinFraction)` can demand more wins than exist and
	// no candidate can ever satisfy it. Cap the requirement at the observed
	// headroom. Everything else — the absolute gain line, zero regressions, the
	// noise band, the run count — is untouched.
	const possibleWins = Math.max(1, Math.round(scored.length * (1 - summary.baselinePassRate)));
	const feasibleFraction = Math.min(truncatedGate.minWinFraction, possibleWins / Math.max(1, scored.length));
	const effectiveGate =
		feasibleFraction < truncatedGate.minWinFraction
			? { ...truncatedGate, minWinFraction: feasibleFraction }
			: truncatedGate;
	const gate = decideImprovementWithSoftHurt({
		summary,
		policy: effectiveGate,
		hurtRate,
		...(options.force === true ? { force: true } : {}),
		// Defence in depth: even a future path that skips the pre-replay rejection
		// cannot let --force promote a guardrail violation.
		...(guardrail === undefined ? {} : { guardrail }),
	});
	// The held-out exam is the only evidence a gain generalises. A decisive exam
	// that drops means the wins came from the feedback set alone, so it blocks —
	// the same threshold the meta ratchet uses on its own changes. An indecisive
	// exam never blocks: at two cases one flip is ±0.5, which is exactly why it is
	// reported as a number and not consulted as a verdict.
	const examDrop = sealedScore !== undefined && holdout?.decisive === true && sealedScore < -REVERT_MARGIN;
	const examDropReason = examDrop
		? `held-out exam dropped ${((sealedScore ?? 0) * 100).toFixed(1)}pp on ${heldOut.length} sealed case(s): the gain does not generalise`
		: undefined;
	// A report that says `promote: true` while its own status is rejected makes
	// readers trust a field the round overrode. One effective verdict feeds both.
	const effectivePromote = gate.promote && !examDrop;
	const identity = roundIdentity(deduped, options.config, settings, modelId);
	const verdict = evaluateEvidence({
		baseline,
		candidate,
		// Same full-store scope as the pre-replay leakage screening above.
		tasks: allFeedback,
		round,
		score,
		baselineScore: summary.baselinePassRate,
		bestScore: best?.score,
		identity,
		...(best?.identity === undefined ? {} : { bestIdentity: best.identity }),
		stddev,
		sigmas: NOISE_SIGMAS,
		actualCalls: calls,
		baselineCalls,
		settings,
		controlMeasured,
	});

	const report: HarnessImproveReport = {
		id,
		round,
		...(modelId === undefined ? {} : { model: modelId }),
		...(options.model ?? options.config.model) === undefined
			? {}
			: { requestedModel: (options.model ?? options.config.model) as string },
		components: order,
		targets,
		pruned,
		...(bookkeepingErrors.length === 0 ? {} : { bookkeepingErrors: [...bookkeepingErrors] }),
		identity,
		baselineScore: summary.baselinePassRate,
		score,
		summary,
		...(hurtRate > 0 ? { hurtRate } : {}),
		...(partialCases > 0 ? { partialCases } : {}),
		gateReason: evalLoadError !== undefined
			? `eval set load failed: ${evalLoadError}`
			: timedOut
				? `total timeout after ${options.config.totalTimeoutMs}ms`
				: `${examDropReason ?? gate.reason}${admissionNote(admission)}${holdoutNote(holdout, options.sealedFloor)}${unmeasuredNote}${noiseNote}${sealedNote}${strengthNote(proposal.strength)}${proposal.contractRestored ? "; contract block restored (pipeline-owned)" : ""}`,
		...(proposal.contractRestored ? { contractRestored: true } : {}),
		...(holdout === undefined ? {} : {
			holdout: {
				sealed: holdout.sealed,
				floor: options.sealedFloor ?? SEALED_FLOOR,
				...(holdout.eligible === 0 ? {} : { eligible: holdout.eligible }),
				...(holdout.shortfall === undefined ? {} : { shortfall: holdout.shortfall }),
				...(holdout.decisive ? {} : { decisive: false }),
			},
		}),
		attribution: {
			explicitCited: explicitCited.size,
			fallbackCited: fallbackCited.size,
			citedTotal: cited.size,
			...(attributionReason === undefined ? {} : { reason: attributionReason }),
		},
		...(options.refuter === undefined ? {} : { refuter: options.refuter }),
		...(redactedFragments === 0 ? {} : { redactedFragments }),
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
		promote: effectivePromote,
		evidence: verdict,
		...(guardrail === undefined ? {} : { guardrail }),
		calls,
		...(sealedScore === undefined ? {} : { sealedScore }),
		contrast,
		...(proposal.strength.length === 0 ? {} : {
			strength: proposal.strength.map((entry) => ({
				id: entry.id,
				level: entry.level,
				score: entry.score,
				missing: entry.missing,
				softeners: entry.signals.softeners,
				rewritten: entry.rewritten,
				note: ruleStrengthNote(entry),
			})),
		}),
		...(effectivePromote ? { adoption: adoptionTag() } : {}),
		...(admission.admitted.length + admission.demoted.length + admission.promoted.length === 0
			? {}
			: {
					admission: {
						admitted: admission.admitted.length,
						demoted: admission.demoted.length,
						promoted: admission.promoted.length,
					},
				}),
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
		: examDropReason ?? (!effectivePromote ? gate.reason : !verdict.ok ? verdict.reasons.join("; ") : undefined);
	if (rejection !== undefined || options.dryRun === true || options.proposalOnly === true) {
		// A failed eval load is an error, not a gate rejection: recording it as
		// "rejected" made a deterministic data fault read as legitimate negative
		// evidence and hid it from the status line.
		const failedLoad = evalLoadError !== undefined;
		const reason = options.dryRun === true ? "dry run: graded, not written" : options.proposalOnly === true ? "proposal only: no replay promotion" : rejection ?? "not promoted";
		return finish(
			{
				ok: !failedLoad,
				// Observation rounds succeed when they measured something. Calling
				// a completed proposal-only round "rejected" made the API report
				// ok:false for the panel's own preview button.
				status: failedLoad ? "error"
					: options.proposalOnly === true ? "proposal-only"
					: options.dryRun === true ? "dry-run"
					: "rejected",
				message: reason,
				promoted: false,
				report,
			},
			{
				components: targets,
				hypothesis: proposal.hypothesis,
				score,
				deltaS: score - (best?.score ?? score),
				deltaC: calls,
				accepted: false,
				reason,
				...(outcomes.length === 0 ? {} : { cases: outcomes }),
			},
		);
	}

	// Re-promotion guard: bytes the world already rejected must not come back
	// unchanged. Every rollback records the restored version's hash in
	// `reverts.jsonl` (see `rollbackHarnessRun`), and the same bytes inside the
	// cooldown mean the proposer re-derived a change that failed in real
	// sessions — refuse it before backups, so a rejected experiment cannot even
	// touch the workspace.
	const reverts = await readReverts(options.rsiDir).catch(() => []);
	if (reverts.length > 0) {
		for (const spec of specs) {
			if (!targets.includes(spec.id)) continue;
			// Keyed like the revert record: skill folder for a skill, component id
			// otherwise. Restricting this loop to skills let a prompt that real
			// sessions had just rejected come straight back.
			const revertKey = spec.kind === "skill" ? (skillFolderName(spec.path) ?? spec.id) : spec.id;
			const text = await composeComponentText(spec, candidate[spec.id] ?? "").catch(() => undefined);
			if (text === undefined) continue;
			const blocked = revertWithin(reverts, {
				skill: revertKey,
				hash: hashText(text),
				cwd: options.cwd,
				now: now(),
			});
			if (blocked === undefined) continue;
			const reason = `re-promotion blocked: these bytes were auto-rolled back at ${blocked.at} (${blocked.improvementId}); propose a different change`;
			return finish(
				{ ok: false, status: "rejected", message: reason, promoted: false, report },
				{ components: targets, hypothesis: proposal.hypothesis, score, deltaS: score - (best?.score ?? score), deltaC: calls, accepted: false, reason },
			);
		}
	}

	abortIfRequested(options.signal);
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
		abortIfRequested(options.signal);
		for (const spec of specs) {
			abortIfRequested(options.signal);
			if (!targets.includes(spec.id)) continue;
			const result = await writeComponentBody(spec, candidate[spec.id] ?? "");
			written.push({ id: spec.id, path: result.spec.path, hash: result.hash });
		}
		// Atomic replace: readers (`rsi-regression`, `rsi-prompt-regression`,
		// `rsi-authority` rollback) parse this file while a round may be promoting,
		// and a truncated JSON there silently drops one settle instead of failing
		// loudly. The crash case matters too: a half-written record has no backup
		// to resolve a later rollback against.
		abortIfRequested(options.signal);
		replaceFileAtomicSync(
			join(root, "applied.json"),
			`${JSON.stringify({
				id,
				at: now().toISOString(),
				components: written,
				score,
				gate: gate.reason,
				authority: authority.auditId,
				// The project and model the round ran in. A rollback resolves the
				// component surface from a cwd, and a real-session cohort may only
				// compare sessions from the same brain — neither can be recovered
				// later if the record omits them.
				cwd: options.cwd,
				...(report.model === undefined ? {} : { model: report.model }),
			}, null, 2)}\n`,
		);
	} catch (error) {
		await restoreComponents(backups);
		return finish(
			{ ok: false, status: "error", message: `promotion write failed, rolled back: ${error instanceof Error ? error.message : String(error)}`, promoted: false, report },
			{ components: targets, hypothesis: proposal.hypothesis, score, deltaS: score - (best?.score ?? score), deltaC: calls, accepted: false, reason: "write failed and was rolled back" },
		);
	}

	if (best === undefined || score > best.score) {
		const updated: BestScore = { score, improvementId: id, updatedAt: now().toISOString(), identity };
		try {
			await writeBestScore(options.rsiDir, updated);
		} catch {
			// The components and `applied.json` are already live. A bookkeeping
			// failure here must not escape as an error after the promotion
			// committed: the caller would see a failed round while the bytes,
			// the applied record and the next round's baseline disagree. The
			// current score stays the baseline; the next winning round retries.
		}
	}
	// The promotion is already live. Each bookkeeping write keeps its own
	// boundary so one failed log cannot silently swallow the next two, and any
	// failure stays visible on the report instead of vanishing in an empty catch.
	let lineage: Awaited<ReturnType<typeof recordLineage>> | undefined;
	try {
		lineage = await recordLineage(options.rsiDir, {
			id,
			status: "applied",
			gatePromote: true,
			candidateHash: hashText(candidateBundle),
			createdAt: now().toISOString(),
		});
	} catch (error) {
		bookkeepingErrors.push(`lineage: ${error instanceof Error ? error.message : String(error)}`);
	}
	// Attribution: a citation is the only way a lesson can claim a promoted
	// change. Unknown ids are dropped, not recorded — the store is the witness.
	const version = lineage?.nodes.find((node) => node.id === id)?.version;
	// Attribute against the whole store, not only the lessons offered to this
	// project: a citation naming a real lesson blocked by scope is still a
	// citation of that lesson. Only truly unknown ids are reported as dropped.
	const known = new Map(recalledRaw.map((experience) => [experience.id, experience]));
	const unknownCited = [...cited].filter((experienceId) => !known.has(experienceId));
	if (unknownCited.length > 0) {
		bookkeepingErrors.push(`attribution: dropped citation(s) naming unknown experience(s): ${unknownCited.join(", ")}`);
		console.warn(`[rsi] attribution dropped unknown citation(s) in ${id}: ${unknownCited.join(", ")}`);
	}
	// The case a lesson flipped, read back from the provenance this round just
	// wrote. Only a `necessary` record carries that claim, and only the first
	// such case is kept: one line per (lesson, version) stays readable, and the
	// provenance store remains the place to see all of them.
	const flippedOn = new Map<string, string>();
	try {
		for (const record of (await readProvenance(options.rsiDir)).values()) {
			if (record.kind !== "experience" || record.necessary !== true) continue;
			if (record.improvementId !== id || record.experienceId === undefined) continue;
			if (!flippedOn.has(record.experienceId)) flippedOn.set(record.experienceId, record.taskId);
		}
	} catch (error) {
		bookkeepingErrors.push(`provenance: ${error instanceof Error ? error.message : String(error)}`);
	}
	const triples: AttributionTriple[] = [];
	for (const experienceId of cited) {
		const experience = known.get(experienceId);
		if (experience === undefined) continue;
		const routed = routeExperience(experience, routable);
		const skill = routed === undefined ? undefined : skillNameByComponent.get(routed);
		const taskId = flippedOn.get(experienceId);
		triples.push({
			at: now().toISOString(),
			experienceId,
			improvementId: id,
			...(version === undefined ? {} : { skillVersion: version }),
			...(taskId === undefined ? {} : { taskId }),
			...(routed === undefined ? {} : { component: routed }),
			...(skill === undefined ? {} : { skill }),
			...(routed !== undefined && !targets.includes(routed) ? { misrouted: true } : {}),
			...(adoptionByExperience.get(experienceId) === true ? { adoptionSignal: true } : {}),
		});
	}
	try {
		await recordAttribution(options.rsiDir, triples);
	} catch (error) {
		bookkeepingErrors.push(`attribution: ${error instanceof Error ? error.message : String(error)}`);
	}
	// Graduation: the lesson is now part of the skill's bytes, so the next
	// round should stop offering it first and the digest should stop repeating
	// it. A misrouted citation did not land in the skill it names, so it
	// graduates nothing.
	const graduationInputs = triples
		.filter((triple) => triple.misrouted !== true && triple.skill !== undefined && triple.skillVersion !== undefined)
		.map((triple) => ({
			experienceId: triple.experienceId,
			cwd: options.cwd,
			skill: triple.skill as string,
			version: triple.skillVersion as number,
			improvementId: id,
		}));
	// A missing lineage version silently emptied the graduation list; say why
	// the lessons landed in the text but no graduation record was written.
	const ungraduated = triples.filter((triple) => triple.misrouted !== true && triple.skill !== undefined && triple.skillVersion === undefined);
	if (ungraduated.length > 0) {
		bookkeepingErrors.push(
			`graduation: ${ungraduated.length} landed lesson(s) not recorded (${lineage === undefined ? "lineage bookkeeping failed" : "lineage has no version"}): ${ungraduated.map((triple) => triple.experienceId).join(", ")}`,
		);
	}
	try {
		await recordGraduations(options.rsiDir, graduationInputs);
	} catch (error) {
		bookkeepingErrors.push(`graduation: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (bookkeepingErrors.length > 0) {
		report.bookkeepingErrors = bookkeepingErrors;
		console.warn(`[rsi] promotion bookkeeping incomplete (${id}): ${bookkeepingErrors.join("; ")}`);
	}

	return finish(
		{ ok: true, status: "promoted", message: `promoted ${written.length} component(s): ${gate.reason}`, promoted: true, report },
		{
			components: targets,
			hypothesis: proposal.hypothesis,
			score,
			deltaS: score - (best?.score ?? score),
			deltaC: calls,
			accepted: true,
			reason: gate.reason,
			...(outcomes.length === 0 ? {} : { cases: outcomes }),
		},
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
	model?: string,
	observation = false,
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
		...(observation ? { observation: true } : {}),
		...(model === undefined ? {} : { model }),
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
	skillsRoot?: string;
}): Promise<{ ok: boolean; reason: string }> {
	// Resolve the configured skills root when the caller has none: a global-scope
	// promotion lives in the user skills dir and a rollback that resolves
	// `<cwd>/.pi/skills` skips the skill spec, reports success and leaves the
	// broken skill live while revoking the lessons it claimed.
	const skillsRoot = options.skillsRoot ?? skillsRootFor(options.cwd, readRsiFileConfig(options.rsiDir));
	const { specs } = await resolveHarnessSurface({
		cwd: options.cwd,
		rsiDir: options.rsiDir,
		config: options.harness,
		envSkill: process.env.PI_RSI_SKILL,
		skillsRoot,
	});
	const result = await rollbackHarnessImprovement({ dir: options.rsiDir, improvementId: options.improvementId, specs });
	// A restored skill no longer contains the lessons it claimed: make them
	// unapplied recollections again, or they stay hidden from the pools that
	// could re-land them in the next version.
	if (result.ok) {
		await revokeGraduationsForImprovement(options.rsiDir, options.improvementId, "skill version rolled back").catch(
			() => 0,
		);
		// The lessons are unlanded; the *reason* they were landed must go too.
		// A `necessary` claim says "this case flipped because of this lesson" and
		// is what lets the lesson earn weight and a gate case. The world has now
		// contradicted the version that claim justified, so it stops counting —
		// otherwise the next round re-derives from the same premise and the
		// rollback only undoes the symptom.
		await retractEvidenceForImprovement(options.rsiDir, {
			improvementId: options.improvementId,
			reason: `the version this claim justified was rolled back (${options.improvementId})`,
		}).catch(() => ({ retracted: 0, lessons: [] }));
		// Whatever path triggered the rollback — a human, or the regression
		// watcher — the bytes are now refused for the cooldown. Recording here
		// rather than in each caller means there is exactly one place that knows
		// what "a rolled back version" is.
		try {
			const appliedPath = join(options.rsiDir, "improvements", options.improvementId, "applied.json");
			const applied = JSON.parse(await readFile(appliedPath, "utf8")) as {
				components?: Array<{ id?: string; path?: string; hash?: string }>;
			};
			for (const component of applied.components ?? []) {
				if (typeof component.path !== "string" || typeof component.hash !== "string") continue;
				// Every component, not only skills: a prompt promotion has no
				// `SKILL.md` and used to be exempt, so the exact bytes the real world
				// rejected came back in the very next round. The revert key is the
				// skill folder for a skill (the same key `reuse.jsonl` uses) and the
				// component id otherwise.
				const skill = /[\\/]SKILL\.md$/i.test(component.path)
					? skillFolderName(component.path)
					: (component.id ?? undefined);
				if (skill === undefined) continue;
				// Shared files (recall-prompt / tool-policy in the RSI data dir) are
				// loaded by every project, so their rejection stays global; a local
				// component's rejection is scoped to the project that ran it or the
				// same bytes in another workspace would be refused for someone else's
				// failure.
				const shared = [
					join(options.rsiDir, "recall-prompt.md"),
					join(options.rsiDir, "tool-policy.json"),
				].some((path) => resolve(path) === resolve(component.path as string));
				await recordRevert(options.rsiDir, {
					at: new Date().toISOString(),
					skill,
					improvementId: options.improvementId,
					hash: component.hash,
					...(shared ? {} : { cwd: options.cwd }),
				});
			}
		} catch {
			// The bytes are restored; the guard note is best-effort.
		}
	}
	return result;
}

/** Exported for tests: decode a persisted bundle back into component bodies. */
export { decodeHarnessBundle };
