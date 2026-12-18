import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { completeRsiText } from "./rsi-completion";
import { effectiveRsiSettings, effectiveSkillCwd, readRsiFileConfig, resolveRsiModelSpec, skillsRootFor } from "./rsi-config";
import { dedupeEvalTasks, listEvalTasksSafe, readSealedIntegrity, withEvalStoreLock } from "./rsi-eval-ingest";
import { seedDecidableEvals } from "./rsi-eval-seeds";
import { backfillEvalFixtures, repairSealedCwdDrift } from "./rsi-eval-fixtures.ts";
import { ensureProbeEvals } from "./rsi-eval-probes.ts";
import { deriveExperienceCases, readExperienceBindings } from "./rsi-experience-case.ts";
import { experienceFilePath, loadExperiences } from "./pi-rsi/store.ts";
import { contractEpoch, discoverContract, ensureContractEvals, MAX_EPOCH, setContractEpoch } from "./rsi-eval-contract.ts";
import { checkCannotFail } from "./rsi-eval-provenance.ts";
import { admitPropositions, propositionsFromItems, type RefuterSummary } from "./rsi-adversarial.ts";
import { createCompletionRefuter } from "./rsi-refuter.ts";
import { readParentBaseline, recordLineage } from "./rsi-genealogy";
import { claimImproveLock } from "./rsi-improve-lock";
import { tryClaimImprovementCwd } from "./rsi-jobs";
import { createGuardrail, resolveGuardrailConfig } from "./rsi-guardrail";
import { recordHarnessPreflightFailure, runHarnessImprovement, type HarnessImproveReport } from "./rsi-harness-improve";
import { resolveHarnessSettings, type HarnessSettings } from "./rsi-harness-surface";
import { ensureProjectSkill } from "./rsi-skill-gen.ts";
import { promoteFromEvidence } from "./rsi-scope.ts";
import { settleFeedback } from "./rsi-feedback.ts";
import { settleSkillRegression } from "./rsi-regression.ts";
import { appendGateCalibration, calibrateGate, rebaseWinFraction, type GateCalibration } from "./rsi-gate-auto.ts";
import {
	applyMetaChange,
	describeMetaResult,
	policyFromHistory,
	proposeMetaChange,
	readMetaState,
	settleMetaChanges,
} from "./rsi-meta.ts";
import { openRsiCompletion } from "./rsi-runtime";
import { chooseReplayStrategy, createReplayRunnerFor } from "./rsi-replay";
import { configuredReplayBin } from "./rsi-replay-bin";
import { createJudge } from "./pi-rsi/improve/judge";
import { runImprovement } from "./pi-rsi/improve/run";
import type { ImprovementReport } from "./pi-rsi/improve/types";
import type { HarnessImproveResult } from "./rsi-harness-improve.ts";
import type { MetaRecord } from "./rsi-meta.ts";
import type { ImproveConfig, ImproveGatePolicy } from "./pi-rsi/improve/config.ts";
import {
	clampRecursiveDepth,
	runRecursiveSteps,
	selectBestAnonymously,
} from "./rsi-recursion.ts";

/**
 * The improve pipeline as both the HTTP route and the scheduler need it:
 * resolve the RSI settings, wire the replay runner and judge, and run.
 *
 * Keeping this out of the route means an unattended scheduled run performs the
 * exact same gated flow as clicking "Improve" in the settings panel — one
 * implementation, so the two can never drift.
 */
export interface ImproveRunOptions {
	/** RSI data directory (reports, evals, applied records). */
	dir: string;
	/** Project folder whose `.pi/skills` is being improved. */
	cwd: string;
	skill?: string;
	runs?: number;
	proposalOnly?: boolean;
	dryRun?: boolean;
	force?: boolean;
	/** Explicit skills root override; otherwise resolved from `skillScope`/`skillCwd`. */
	skillsRoot?: string;
	/** R11 — branch the proposal from a chosen parent improvement's candidate. */
	parentImprovementId?: string;
	/** ③ — recursive harness rounds (1 = unchanged single round); clamped to 5. */
	recursionDepth?: number;
	/**
	 * The calling session's model (`provider/id`). Used only when the user has
	 * not configured a model; web jobs and scheduled tasks have no session and
	 * leave this unset, so the runtime resolves its default model.
	 */
	model?: string;
	/** Scheduler cancellation; cooperative, checked between costly steps. */
	signal?: AbortSignal;
}

export interface ImproveRunResult {
	ok: boolean;
	status: string;
	message: string;
	improvementId?: string;
	report?: ImprovementReport;
	/** RRSI multi-component pipeline report (present instead of `report`). */
	harnessReport?: HarnessImproveReport;
	/** Contract refutation result for this run (includes a missing-model error). */
	refuter?: RefuterSummary;
}

const REFUTER_STATE_FILE = "refuter-state.json";
/** The refuter spends real model calls, so an unchanged contract is re-checked daily. */
const REFUTER_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Claims interrogated per pass. A refuter that runs forever is a stall, not evidence. */
const REFUTER_LIMIT = 4;

/**
 * Put the independent refuter on the unattended path.
 *
 * `ensureContractEvals` re-derives every claim from the workspace, which catches
 * a claim the repository stopped making but not a claim *worded* so its regex
 * probe passes while the statement is false. Until now only the manual
 * `scripts/rsi-eval-contract.mjs` pass ran a reviewer, so every automatic round
 * gated on claims nobody had tried to break.
 *
 * The reviewer is a veto, never a grant: it may only return a counterexample,
 * and `verifyCounterexample` re-checks that counterexample against the
 * workspace. A refutation is stored as `adversarial` provenance; the next
 * `admitGateTasks` demotes the case from `gate` by itself.
 */
async function writeRefuterState(
	dir: string,
	state: { at?: string; epoch: number; checked?: number; refuted?: number; error?: string },
): Promise<void> {
	const statePath = join(dir, "contracts", REFUTER_STATE_FILE);
	await mkdir(join(dir, "contracts"), { recursive: true }).catch(() => undefined);
	await writeFile(statePath, `${JSON.stringify(state)}\n`, "utf8").catch(() => undefined);
}

async function refuteContractClaims(
	dir: string,
	options: { cwd: string; model?: string; skillsRoot?: string },
): Promise<RefuterSummary> {
	const statePath = join(dir, "contracts", REFUTER_STATE_FILE);
	const epoch = await contractEpoch(dir);
	const previous = await readFile(statePath, "utf8")
		.then((text) => JSON.parse(text) as { at?: unknown; epoch?: unknown })
		.catch(() => undefined);
	if (previous !== undefined && previous.epoch === epoch && typeof previous.at === "string") {
		const age = Date.now() - Date.parse(previous.at);
		if (Number.isFinite(age) && age >= 0 && age < REFUTER_INTERVAL_MS) return { checked: 0, refuted: 0 };
	}
	const items = await discoverContract({
		cwd: options.cwd,
		epoch,
		...(options.skillsRoot === undefined ? {} : { skillsRoot: options.skillsRoot }),
	});
	const propositions = propositionsFromItems(items);
	if (propositions.length === 0) return { checked: 0, refuted: 0 };
	const completion = await openRsiCompletion(options.model);
	if (completion === undefined) {
		const error = `no model available${options.model === undefined ? "" : ` for configured model "${options.model}"`}`;
		// Keep any existing `at` so a missing model is visible without resetting
		// the cooldown that throttles successful passes.
		await writeRefuterState(dir, {
			...(typeof previous?.at === "string" ? { at: previous.at } : {}),
			epoch,
			error,
		});
		return { checked: 0, refuted: 0, error };
	}
	const refute = createCompletionRefuter({ completion, cwd: options.cwd, limit: REFUTER_LIMIT });
	const tasks = await listEvalTasksSafe(dir).catch(() => []);
	const admission = await admitPropositions({ dir, items, propositions, tasks, refute });
	await writeRefuterState(dir, {
		at: new Date().toISOString(),
		epoch,
		checked: propositions.length,
		refuted: admission.refuted.length,
	});
	return { checked: propositions.length, refuted: admission.refuted.length };
}

function judgeFor(
	completion: NonNullable<Awaited<ReturnType<typeof openRsiCompletion>>>,
	model: string | undefined,
	timeoutMs: number,
) {
	return createJudge(
		{
			// Attach the model id to transport failures so the recorded error is
			// diagnosable instead of a bare "Connection error".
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
		{ ...(model === undefined ? {} : { model }), timeoutMs },
	);
}

/**
 * Replay calls one legacy round will spend: both arms per case, plus the noise
 * baseline. The baseline used to be invisible here, so an enabled control run
 * turned into a `total timeout` instead of a refused, explainable budget.
 */
export function legacyRoundCalls(input: { tasks: number; runs: number; controlRuns: number }): number {
	return Math.max(0, input.tasks) * (Math.max(1, input.runs) * 2 + Math.max(0, input.controlRuns));
}

/**
 * Run one improvement round. Every entry point funnels through here (UI job,
 * scheduled task, auto-learn, synchronous route), so the per-project claim is
 * what actually prevents two rounds from writing the same components at once.
 */
/**
 * Settle feedback after a round. Bookkeeping must not turn a measured round
 * into an error, but a locked/full store has to leave a diagnosable line
 * instead of vanishing behind an empty `.catch`.
 */
async function settleFeedbackLogged(dir: string): Promise<void> {
	try {
		await settleFeedback(dir);
	} catch (error) {
		console.warn(`[rsi] settleFeedback failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted !== true) return;
	throw signal.reason instanceof Error ? signal.reason : new Error("improve aborted");
}

export async function runImproveForProject(options: ImproveRunOptions): Promise<ImproveRunResult> {
	if (options.signal?.aborted === true) {
		return { ok: false, status: "aborted", message: "improve round aborted before start" };
	}
	// One canonical project folder for every entry point: the routes and
	// auto-learn already resolve the configured `skillCwd` before calling here,
	// while the scheduled task and the agent tool passed the session cwd. The
	// latter recorded promotions under a folder the regression detectors (and the
	// project lock) did not use, so the round improved one directory and the
	// rollback watcher looked at another.
	const cwd = effectiveSkillCwd(options.cwd, readRsiFileConfig(options.dir));
	const resolved: ImproveRunOptions = cwd === options.cwd ? options : { ...options, cwd };
	const release = tryClaimImprovementCwd(resolved.cwd);
	if (release === undefined) {
		return {
			ok: false,
			status: "skipped",
			message: "an improvement round is already running for this project",
		};
	}
	// The in-process claim cannot see the agent process (or a second app window),
	// so the round also takes the on-disk claim. Without it both processes replay
	// against their own baseline and write the same components: the later backup
	// overwrites the earlier one and `applied.json` describes the wrong round.
	const disk = claimImproveLock(resolved.dir, resolved.cwd);
	if (disk.kind === "busy") {
		release();
		const who = disk.owner === undefined ? "" : ` (pid ${disk.owner.pid})`;
		return {
			ok: false,
			status: "skipped",
			message: `another process is already improving this project${who}`,
		};
	}
	try {
		return await runImproveForProjectInner(resolved);
	} catch (error) {
		if (resolved.signal?.aborted === true) {
			const reason = resolved.signal.reason;
			return {
				ok: false,
				status: "aborted",
				message: `improve round aborted: ${reason instanceof Error ? reason.message : String(reason ?? "cancelled")}`,
			};
		}
		throw error;
	} finally {
		if (disk.kind === "held") disk.release();
		release();
	}
}

/**
 * The harness can only rewrite an existing `SKILL.md`; with no project skill it
 * silently skips the skill component and keeps editing `recall-prompt`. Seed one
 * from the experience store first so the round has a real target.
 */
async function ensureSeedSkill(cwd: string, dir: string, harness: HarnessSettings, skillsRoot?: string): Promise<void> {
	const enabled = harness.components.some((component) => component.kind === "skill" && component.enabled !== false);
	if (!enabled) return;
	// Seed from the workspace contract, at the epoch the loop has reached: the
	// skill starts as a fact sheet, and the behaviours the probes demand are the
	// headroom the improver has to close.
	await ensureProjectSkill({
		cwd,
		dir,
		epoch: await contractEpoch(dir),
		...(skillsRoot === undefined ? {} : { skillsRoot }),
	});
}

/**
 * Contract-epoch ratchet.
 *
 * A round can only be promoted if enough cases actually flip, and a case that
 * already passes at baseline can never flip. When the remaining failures are
 * fewer than the gate demands, the measurement surface is saturated — no
 * candidate, however good, can pass. The fix is not a lower bar but a wider
 * contract: move to the next epoch, which discovers facts that were out of scope
 * (build shape, docs coupling, CI, other ecosystems). That is the recursion:
 * each adopted round makes the skill more specific, and each saturated epoch
 * gives the next round something new to be measured against.
 */
/**
 * P2 — settle the previous meta change, then propose the next one.
 *
 * Order is deliberate. The change already in force is judged first: if the
 * sealed split fell, it is reverted *and* no new proposal is made, so a bad
 * relaxation cannot be followed by another. Only a clean, still-bottlenecked
 * round is allowed to move the bar again, and only `proposeMetaChange` decides
 * that — a regression, a guardrail or an incomplete run never qualifies.
 * Only a writing round may take part at all: a dry or proposal-only round is an
 * observation, and letting it settle moved the bar under the next real round.
 */
export async function settleAndProposeMeta(input: {
	dir: string;
	base: ImproveGatePolicy;
	policy: ImproveGatePolicy;
	history: readonly MetaRecord[];
	last: HarnessImproveResult | undefined;
	/** False for proposal-only and dry rounds, which write nothing. */
	writing: boolean;
}): Promise<string> {
	// A round that wrote nothing must not teach the loop anything. A dry run is
	// an observation: settling a change on it moves the bar the next *real*
	// round is judged against, and proposing on it moves the bar twice.
	if (!input.writing) return "";
	const report = input.last?.report;
	const holdout = report?.sealedScore;
	if (report === undefined || holdout === undefined) return "";
	// A two-case exam cannot guard a policy change: at a 0.02 revert margin the
	// spread of two coin flips is routinely larger than the margin, so a
	// shortfall holdout would revert a sound change — or bless a bad one — on
	// noise. `decisive` is passed through so the change is settled, never
	// reverted, on an exam that cannot judge it. A *missing* exam is not a
	// decisive one: `holdout` is absent exactly when no exam could be measured,
	// and defaulting to decisive recorded unguarded changes as guarded.
	const decisive = report.holdout !== undefined && report.holdout.decisive !== false;
	const settled = await settleMetaChanges(input.dir, { holdoutAfter: holdout, base: input.base, decisive });
	const examNote = decisive
		? ""
		: report.holdout === undefined
			? "; no exam measured (settled unjudged)"
			: `; held-out ${report.holdout.sealed}/${report.holdout.floor} cannot judge it (settled unjudged)`;
	const notes = [describeMetaResult(settled) + examNote];
	if (settled.reverted.length > 0 || input.last?.status !== "rejected") {
		return notes.filter((note) => note.length > 0).map((note) => `; ${note}`).join("");
	}
	const { records } = await readMetaState(input.dir);
	const tasks = Math.max(1, report.summary.tasks);
	const headroom = Math.max(0, Math.round(tasks * (1 - report.summary.baselinePassRate)));
	const required = Math.max(1, Math.ceil(tasks * input.policy.minWinFraction));
	const proposal = proposeMetaChange({
		policy: input.policy,
		history: records.length === 0 ? input.history : records,
		evidence: {
			round: report.round,
			rejection: report.gateReason,
			headroom,
			required,
			tasks,
			gain: report.summary.candidatePassRate - report.summary.baselinePassRate,
		},
	});
	if (proposal === undefined) return notes.filter((note) => note.length > 0).map((note) => `; ${note}`).join("");
	await applyMetaChange(input.dir, {
		policy: input.policy,
		proposal,
		round: report.round,
		holdoutBefore: holdout,
	});
	notes.push(`meta applied: ${proposal.reason} (held-out ${holdout} guarded, auto-revert if it drops)`);
	return notes.filter((note) => note.length > 0).map((note) => `; ${note}`).join("");
}

async function ratchetContractEpoch(
	dir: string,
	summary: { tasks: number; baselinePassRate: number },
	gate: { minWinFraction: number },
): Promise<{ epoch: number; advanced: boolean; headroom: number; required: number }> {
	const epoch = await contractEpoch(dir);
	if (summary.tasks === 0) return { epoch, advanced: false, headroom: 0, required: 0 };
	// Cases the current skill still fails: the only ones a candidate can flip.
	const headroom = Math.round(summary.tasks * (1 - summary.baselinePassRate));
	const required = Math.max(1, Math.ceil(summary.tasks * gate.minWinFraction));
	// Headroom of one case is noise, not a surface: keep the ladder moving until
	// a new epoch hands the next round a meaningfully different test.
	if (headroom > 1 || epoch >= MAX_EPOCH) return { epoch, advanced: false, headroom, required };
	await setContractEpoch(dir, epoch + 1);
	return { epoch: epoch + 1, advanced: true, headroom, required };
}

/**
 * Fit the sample-size bar to the feedback pool so an unattended run is not
 * blocked forever by a store that cannot grow fast enough. Quality lines
 * (`minAbsoluteGain`, `maxRegressions`, `minRuns`) are never relaxed — see
 * `rsi-gate-auto.ts`. Best-effort: a read failure leaves the configured policy.
 */
async function calibrateGateForStore(
	dir: string,
	improve: ImproveConfig,
	/** Observation rounds still need the fitted gate to grade, but must not
	 * append an audit line that changes the store they are measuring. */
	record: boolean,
): Promise<GateCalibration> {
	try {
		const tasks = dedupeEvalTasks(await listEvalTasksSafe(dir));
		const sealed = tasks.filter((task) => task.split === "sealed").length;
		const feedback = tasks.length - sealed;
		// Mirror the harness selection: sealed cases are served first out of a
		// budget of `max(maxTasks, sealed)`, so only what is left can be scored
		// against the gate. Never calibrate to more cases than the round measures.
		const budget = Math.max(1, improve.maxTasks);
		const gateTasks = Math.max(0, Math.min(feedback, Math.max(budget, sealed) - sealed));
		const calibration = calibrateGate({ policy: improve.gate, gateTasks });
		if (calibration.adjusted && record) {
			// Recording calibration is bookkeeping: an unhandled rejection here
			// (read-only data dir, full disk) would surface as a process error
			// while the round itself is fine.
			await appendGateCalibration(dir, { ...calibration, at: new Date().toISOString() }).catch(() => {});
		}
		return calibration;
	} catch {
		return { policy: improve.gate, adjusted: false, gateTasks: 0 };
	}
}

async function runImproveForProjectInner(options: ImproveRunOptions): Promise<ImproveRunResult> {
	throwIfAborted(options.signal);
	// A proposal-only or dry round is an observation of the current store. It
	// grades with the same fitted gate as a writing round, but must leave every
	// downstream input (gate audit, contract epoch, feedback weights, lineage)
	// byte-identical. All such writes are gated by this single flag.
	const writing = options.proposalOnly !== true && options.dryRun !== true;
	// R13 — frozen evaluator: refuse to run the self-improvement loop against a
	// sealed set that was tampered with, is missing locked cases, has unfrozen
	// additions, or whose checksum changed. The gate is the only thing keeping a
	// bad self-modification out, so its held-out set must be intact first.
	// The integrity snapshot and the repair decision are one critical section
	// with eval writers: reading outside the store lock could observe a mid-write
	// store or race a concurrent solidify, and the repair rewrite would then
	// overwrite a just-appended case. `readSealedIntegrity` itself only reads, so
	// take the eval write lock around each snapshot; `repairSealedCwdDrift` takes
	// the same lock internally.
	const readSealedIntact = (): Promise<Awaited<ReturnType<typeof readSealedIntegrity>>> =>
		withEvalStoreLock(options.dir, () => readSealedIntegrity(options.dir));
	let sealed = await readSealedIntact();
	if (!sealed.ok) {
		// An install that ran the old fixture backfill has sealed cases moved to
		// their snapshots, which reads as `modified` and would block every round
		// forever. That drift is repairable *provably* (see `repairSealedCwdDrift`),
		// so try it once before refusing; a real content edit still fails the proof.
		// Repair rewrites the eval store, so an observation round refuses on the
		// drifted store instead of writing to the exam it promised to leave alone.
		if (writing) {
			const repair = await repairSealedCwdDrift(options.dir).catch(() => ({ repaired: [], unresolved: [] as string[] }));
			if (repair.repaired.length > 0) sealed = await readSealedIntact();
		}
	}
	if (!sealed.ok) {
		const problem =
			sealed.violations.length > 0
				? sealed.violations.map((violation) => `${violation.type}: ${violation.id}`).join(", ")
				: `${sealed.unfrozen.length} unfrozen sealed case(s)`;
		const message = `sealed eval integrity check failed; refusing to improve (${problem})`;
		// Every attempted round must leave evidence, including a refusal raised
		// before the harness pipeline is entered. Without this the auto-learn
		// daemon counts the round but the UI reports "never ran".
		let improvementId: string | undefined;
		try {
			// Failure path only: read the configured/session model so the refusal
			// is still attributable to the model that was about to run.
			const spec = effectiveRsiSettings(options.dir);
			improvementId = await recordHarnessPreflightFailure(
				options.dir,
				message,
				undefined,
				resolveRsiModelSpec(spec, options.model),
				!writing,
			);
		} catch {
			// Bookkeeping must not mask the real refusal.
		}
		return {
			ok: false,
			status: "error",
			message,
			...(improvementId === undefined ? {} : { improvementId }),
		};
	}

	const settings = effectiveRsiSettings(options.dir);
	// One model spec for the whole round: the user's configured model wins,
	// otherwise the calling session's model; undefined leaves the runtime
	// unrestricted instead of forcing a hard-coded default.
	const modelSpec = resolveRsiModelSpec(settings, options.model);
	// One skills root for the whole round: generation, contract discovery,
	// harness discovery and the legacy improver must all target the same place.
	// `skillScope: global` moves the entire loop to the user-level skills dir so
	// any project's session can load the result. An explicit override wins.
	const skillsRoot = options.skillsRoot ?? skillsRootFor(options.cwd, settings.file);
	// R12 — resolved once for both engines: the legacy path injects it as a
	// vendored hook, the harness path runs it over every declared component.
	const guardrailConfig = resolveGuardrailConfig(settings.guardrail);

	// A proposal-only or dry round promises to leave the store exactly as it
	// found it. Seeding probes/cases changes the exam *while it is being graded*,
	// so an observation run could not be replayed against the same eval set. All
	// four producers below are writing-round only; the harness already gates its
	// own holdout growth and trace cases the same way.
	if (options.proposalOnly !== true && options.dryRun !== true) {
		// Cold start: a feedback set made entirely of long model_rubric cases is
		// effectively unscorable — baseline and candidate both ~0, so no gain and no
		// regression can ever be measured. Seed neutral decidable format regressions
		// once, then let the evidence regime judge real proposals as usual.
		try {
			await seedDecidableEvals(options.dir);
		} catch {
			// Best-effort: a locked or read-only eval set must not block improve.
		}
		// A replay-consistency corpus cannot be moved by a skill rewrite: its
		// assertions name strings from one session, so every round measures 0.0% and
		// the gate correctly rejects. Seed two kinds of case instead:
		//   * contract probes (`split: gate`) — facts only this workspace can supply,
		//     ranked ahead of the replay cases, so a skill edit is measurable;
		//   * practice probes (`split: sealed`) — general engineering practice, kept
		//     as a held-out regression guard. An ablation showed 10/12 of them pass
		//     with the skill removed, so they cannot gate anything.
		try {
			await ensureContractEvals(options.dir, {
				cwd: options.cwd,
				epoch: await contractEpoch(options.dir),
				skillsRoot,
			});
		} catch {
			// Probing is an improvement of the measurement, never a gate.
		}
		try {
			await ensureProbeEvals(options.dir);
		} catch {
			// Probing is an improvement of the measurement, never a gate.
		}
		// The experience→case edge: without a producer, `recordExperienceProvenance`
		// could never fire, because no case ever carried an experience binding.
		// Capped per round and silent on failure — a workspace with no matching
		// sessions should simply keep the cases it has.
		try {
			await deriveExperienceCases({
				dir: options.dir,
				cwd: options.cwd,
				experiences: await loadExperiences(experienceFilePath(options.dir)),
				limit: 4,
			});
		} catch {
			// A derived case is measurement, never a gate.
		}
	}
	// A case that asserts on a project file is only measurable in a workspace
	// that contains it. Snapshot those files once, then every later round replays
	// from the snapshot; a case already snapshotted is skipped, so this stays
	// cheap on the hot path.
	//
	// A dry or proposal-only round promises to change nothing, so it only reports
	// what it would snapshot: writing fixtures and rewriting eval `cwd`s there
	// changed the store under a caller who asked for an observation.
	try {
		await backfillEvalFixtures(options.dir, {
			maxSourceFiles: 20_000,
			...(options.dryRun === true || options.proposalOnly === true ? { dryRun: true } : {}),
		});
	} catch {
		// Snapshotting is an optimisation of the measurement, never a gate.
	}

	// Refutation runs before anything is scored, because `admitGateTasks` reads
	// the resulting `adversarial` provenance when it loads the store. Writes are
	// skipped for a proposal-only or dry round: both promise not to change state.
	let refuter: RefuterSummary | undefined;
	if (writing) {
		refuter = await refuteContractClaims(options.dir, {
			cwd: options.cwd,
			model: modelSpec,
			...(skillsRoot === undefined ? {} : { skillsRoot }),
		}).catch((error: unknown): RefuterSummary => ({
			checked: 0,
			refuted: 0,
			error: error instanceof Error ? error.message : String(error),
		}));
	}
	const refuterNote = refuter?.error === undefined ? "" : `; contract refuter skipped: ${refuter.error}`;
	// Automatic gate calibration: the sample-size requirement follows the eval
	// pool that actually exists. A small project no longer needs a human to edit
	// thresholds before anything can be promoted; a too-small pool (< 5) still
	// keeps the configured bar and waits for the automatic solidify rule.
	const gate = await calibrateGateForStore(options.dir, settings.improve, writing);
	// `minWinFraction` is a fraction of all scored cases, and most of them are
	// replay-consistency assertions no skill edit can move. Apply the same intent
	// to the addressable set, or the required win count is unreachable by
	// construction (40 replay cases * 30% = 12 wins, 6 probes to win).
	//
	// "Addressable" is counted from the eval store, not from the workspace
	// contract: the contract counts discovered items (the probes the workspace
	// offers) while `gateTasks` counts cases this round can score. Mixing the two
	// denominators made the rebase fire on unrelated numbers — a probe-heavy
	// workspace lowered the bar for a store of replay cases, and a probe-poor one
	// left it unreachable. The proxy for "a skill edit can move this" is whether
	// the check can fail at all and moves with the answer instead of with the
	// judge: an inert or rubric case is not part of the win denominator.
	let addressable = 0;
	try {
		const boundIds = new Set(
			(await readExperienceBindings(options.dir).catch(() => [])).map((binding) => binding.taskId),
		);
		const tasks = dedupeEvalTasks(await listEvalTasksSafe(options.dir), boundIds);
		addressable = tasks.filter(
			(task) => task.split !== "sealed" && task.check.type !== "model_rubric" && !checkCannotFail(task.check),
		).length;
	} catch {
		addressable = 0;
	}
	const rebased = gate.gateTasks > 0 ? rebaseWinFraction({ policy: gate.policy, gateTasks: gate.gateTasks, addressable }) : undefined;
	const gatePolicy = rebased?.adjusted === true ? rebased.policy : gate.policy;
	// P2 — the loop may have lowered its own bar in an earlier round. Replay that
	// audit onto the policy instead of trusting a stored "current" value; a
	// reverted change simply stops contributing.
	const meta = await readMetaState(options.dir).catch(() => ({ records: [], overrides: {} }));
	const effectiveGate = policyFromHistory(gatePolicy, meta.records);
	const metaChanged =
		effectiveGate.minWinFraction !== gatePolicy.minWinFraction ||
		effectiveGate.minAbsoluteGain !== gatePolicy.minAbsoluteGain;
	const improve = gate.adjusted || rebased?.adjusted === true || metaChanged
		? { ...settings.improve, gate: effectiveGate }
		: settings.improve;
	const gateNote = options.proposalOnly === true
		? ""
		: [
				gate.adjusted
					? `; gate auto-calibrated: minCases ${settings.improve.gate.minCases}→${gate.policy.minCases} for ${gate.gateTasks} eval case(s)`
					: gate.reason === undefined
						? ""
						: `; ${gate.reason}`,
				rebased?.adjusted === true ? `; ${rebased.reason}` : "",
			].join("");
	// A configured bare `pi` that is not on PATH would otherwise select the CLI
	// runner and make every replay fail with spawnError. Resolve it once for both
	// pipelines so the replay and the status report never disagree.
	const replayBin = configuredReplayBin(settings.file.improve?.piBin);

	// RRSI — the declared multi-component Harness surface is the default path.
	// A run that explicitly branches from a parent improvement keeps the original
	// single-skill pipeline, which is the only path that understands parent text.
	const harness = resolveHarnessSettings(settings.harness);
	// Real-session regression: a version that passed replay and then made live
	// sessions fail is removed *before* this round measures on top of it,
	// otherwise every later round refines a baseline the world already rejected.
	// Only the latest promotion is eligible, only when its bytes are still the
	// ones on disk, and only in a writing round — see `rsi-regression.ts`.
	const regression = options.proposalOnly === true || options.dryRun === true
		? { rolledBack: false, reason: "not a writing round" }
		: await settleSkillRegression({
				dir: options.dir,
				cwd: options.cwd,
				harness: settings.harness,
			});
	const regressionNote = regression.rolledBack ? `; ${regression.reason}` : "";
	// Cross-project scope: a lesson that flipped two independent cases here is not
	// repository-specific, so it stops being pinned to this cwd and becomes
	// offerable to other projects. Writing rounds only — a proposal-only round
	// must not rewrite the store.
	const promotion = options.proposalOnly === true || options.dryRun === true
		? { promoted: [] as string[] }
		: await promoteFromEvidence(options.dir, { cwd: options.cwd }).catch(() => ({ promoted: [] as string[] }));
	const scopeNote = promotion.promoted.length === 0
		? ""
		: `; ${promotion.promoted.length} lesson(s) promoted to global (${promotion.promoted.slice(0, 3).join(", ")})`;
	if (harness.enabled && options.dryRun !== true && options.proposalOnly !== true) {
		// Best-effort: a read-only project must not turn into an improve failure.
		try {
			await ensureSeedSkill(options.cwd, options.dir, harness, skillsRoot);
		} catch {
			// The harness will report "no writable components" on its own if this fails.
		}
	}
	if (harness.enabled && (options.parentImprovementId === undefined || options.parentImprovementId.length === 0)) {
		// The file setting is the default for every entry point; an explicit
		// option (API body, test) still wins for a one-off run.
		const depth = clampRecursiveDepth(options.recursionDepth ?? settings.recursionDepth);
		// ③ — each step calls the SAME fully-gated single round. Because a promoted
		// round writes the components and advances the ledger before returning, the
		// next step automatically refines from the new baseline with a fresh round
		// number — no gate/authority/sealed check is bypassed or duplicated here.
		// `runRecursiveSteps` owns the stop-on-rejection policy; we keep the real
		// report of each step in `reports` so the caller still gets rich output.
		const reports: Awaited<ReturnType<typeof runHarnessImprovement>>[] = [];
		await runRecursiveSteps(depth, async () => {
			throwIfAborted(options.signal);
			const result = await runHarnessImprovement({
				cwd: options.cwd,
				rsiDir: options.dir,
				config: {
					...improve,
					...(modelSpec === undefined ? {} : { model: modelSpec }),
					...(options.runs === undefined ? {} : { runs: options.runs }),
				},
				harness: settings.harness,
				model: modelSpec,
				piBin: replayBin,
				envSkill: options.skill,
				...(settings.sealedFloor === undefined ? {} : { sealedFloor: settings.sealedFloor }),
				skillsRoot,
				guardrail: guardrailConfig,
				...(refuter === undefined ? {} : { refuter }),
				proposalOnly: options.proposalOnly,
				dryRun: options.dryRun,
				force: options.force,
				...(options.signal === undefined ? {} : { signal: options.signal }),
			});
			throwIfAborted(options.signal);
			reports.push(result);
			return {
				promoted: result.promoted,
				status: result.status,
				score: result.report?.score,
				improvementId: result.improvementId,
			};
		});
		const last = reports[reports.length - 1];
		// ④ — anonymous choice: rank the promoted rounds by score alone (no source
		// marker) to record which adoption is the strongest. Serial rounds are
		// monotonic, so this confirms the last; it guards against a future parallel
		// mode and documents the "selected, not proven optimal" semantics.
		const anonymousIndex = last === undefined ? -1 : selectBestAnonymously(
			reports.map((report) => ({ score: report.report?.score ?? 0 })),
		);
		// Advancing the contract epoch feeds a *different* contract into the next
		// round. An observation must measure the current one, not silently promote
		// the ladder it is supposed to be grading.
		const ratchet =
			!writing || last?.report === undefined
				? { epoch: 0, advanced: false, headroom: 0, required: 0 }
				: await ratchetContractEpoch(options.dir, last.report.summary, improve.gate).catch(() => ({
						epoch: 0,
						advanced: false,
						headroom: 0,
						required: 0,
					}));
		const epochNote = ratchet.advanced
			? `; contract epoch → ${ratchet.epoch} (only ${ratchet.headroom} case(s) could still flip, gate needs ${ratchet.required})`
			: "";
		const metaNote = await settleAndProposeMeta({
			dir: options.dir,
			base: settings.improve.gate,
			policy: effectiveGate,
			history: meta.records,
			last,
		writing,
	}).catch(() => "");
		// The only edge from evidence back into the store: a lesson the rounds
		// proved or dropped changes how likely it is to be recalled next time.
		// An observation rewrites experience weights and the feedback ledger,
		// which changes what the *next* round recalls — keep it writing-only.
		if (writing) await settleFeedbackLogged(options.dir);
		return {
			// The harness result already distinguishes a completed observation
			// round from a gate rejection; `promoted` alone turned proposal-only
			// previews into ok:false even when they measured both cases.
			ok: last?.ok === true,
			status: last?.status ?? "rejected",
			message: `recursive harness run: ${reports.filter((report) => report.promoted).length}/${reports.length} step(s) promoted (anonymous best: ${anonymousIndex + 1})${gateNote}${scopeNote}${epochNote}${metaNote}${regressionNote}${refuterNote}`,
			improvementId: last?.improvementId,
			...(last?.report === undefined ? {} : { harnessReport: last.report }),
			...(refuter === undefined ? {} : { refuter }),
		};
	}

	const proposalOnly = options.proposalOnly === true;
	const completion = proposalOnly
		? undefined
		: await openRsiCompletion(modelSpec);
	const replay = chooseReplayStrategy({
		env: process.env,
		dataDir: options.dir,
		filePiBin: replayBin,
	});
	const runner = createReplayRunnerFor(replay);
	const judge = completion === undefined
		? {
				async judge() {
					return { pass: false, reason: "no judge model available", error: "network" as const };
				},
			}
		: judgeFor(completion, modelSpec, settings.improve.timeoutMs);

	// R11 — resolve the selected parent version's full skill text. The engine
	// uses it as the proposal's baseline skeleton while `baseHash` still guards
	// the on-disk skill against a concurrent edit at apply time.
	const parentId = options.parentImprovementId;
	let parentBaselineText: string | undefined;
	if (parentId !== undefined && parentId.length > 0) {
		parentBaselineText = await readParentBaseline(options.dir, parentId);
		if (parentBaselineText === undefined) {
			return {
				ok: false,
				status: "error",
				message: `parent improvement ${parentId} has no candidate.md to branch from`,
			};
		}
	}

	// The legacy engine reads its noise baseline from `PI_RSI_EVAL_CONTROL_RUNS`
	// and defaults to none, so a branched round could promote a gain that is pure
	// run-to-run noise while the harness path already measures two control runs.
	// The settings are the single source of that number (the panel shows it, and
	// the harness default is 2); an operator-provided value always wins. The
	// variable is process-wide and the vendored reader looks nowhere else, so the
	// first round in a process fixes it — extra baseline runs are the safe
	// direction to be wrong in.
	const noise = resolveHarnessSettings(settings.harness).noise;
	if (process.env.PI_RSI_EVAL_CONTROL_RUNS === undefined && noise.enabled) {
		process.env.PI_RSI_EVAL_CONTROL_RUNS = String(noise.controlRuns);
	}
	const parsedControlRuns = Number.parseInt(process.env.PI_RSI_EVAL_CONTROL_RUNS ?? "0", 10);
	const legacyControlRuns = Number.isFinite(parsedControlRuns) ? Math.max(0, parsedControlRuns) : 0;

	// The legacy engine replays every loaded case (it has no scoring plan), so a
	// store that grew past the wall clock used to end in `total timeout`, which
	// then read like a rejected candidate. Refuse up front with a reason a human
	// can act on instead of burning the whole window first.
	const legacyTasks = dedupeEvalTasks(await listEvalTasksSafe(options.dir));
	const legacyRuns = Math.max(3, options.runs ?? improve.runs);
	const legacyPerCall = Math.max(1_000, Math.min(improve.timeoutMs, improve.totalTimeoutMs) / 4);
	const legacyNeed = legacyRoundCalls({ tasks: legacyTasks.length, runs: legacyRuns, controlRuns: legacyControlRuns }) * legacyPerCall;
	if (legacyTasks.length > 0 && legacyNeed > improve.totalTimeoutMs * 0.8) {
		return {
			ok: false,
			status: "error",
			message: `legacy pipeline cannot score ${legacyTasks.length} case(s) x ${legacyRuns} runs within ${Math.round(improve.totalTimeoutMs / 1000)}s; enable the harness path or raise improve.totalTimeoutMs`,
		};
	}

	throwIfAborted(options.signal);
	const outcome = await runImprovement({
		cwd: options.cwd,
		rsiDir: options.dir,
		skillsRoot,
		// The legacy engine throws when the store holds more cases than
		// `maxTasks` ("count exceeds maximum 20"), and that throw was recorded as
		// a rejection even though nothing had been measured. Keep the per-round
		// budget but lift the loader cap to the configuration maximum: the engine
		// still stops itself on `totalTimeoutMs`, so this cannot hang a job.
		config: {
			...improve,
			...(modelSpec === undefined ? {} : { model: modelSpec }),
			maxTasks: Math.max(improve.maxTasks, 100),
		},
		deps: {
			runner,
			judge,
			now: () => new Date(),
			...(guardrailConfig.enabled ? { guardrail: createGuardrail(guardrailConfig) } : {}),
		},
		...(options.skill === undefined ? {} : { skill: options.skill }),
		...(process.env.PI_RSI_SKILL === undefined ? {} : { envSkill: process.env.PI_RSI_SKILL }),
		proposalOnly,
		dryRun: options.dryRun === true,
		force: options.force === true,
		...(options.runs === undefined ? {} : { runs: options.runs }),
		modelAvailable: completion !== undefined,
		...(parentBaselineText === undefined ? {} : { parentBaselineText }),
		...(parentId === undefined || parentId.length === 0 ? {} : { parentImprovementId: parentId }),
	});

	// R11 — genealogy is bookkeeping: record every run that produced a report,
	// assign skill versions to applied ones, and never let it fail the improve.
	// Observation rounds still get their report under `improvements/<id>/`; they
	// must not add a lineage node (the regression detectors read the latest
	// promotion from it) while claiming to change nothing.
	if (writing && outcome.report !== undefined) {
		try {
			await recordLineage(options.dir, {
				id: outcome.report.id,
				...(outcome.report.parentId === undefined ? {} : { parentId: outcome.report.parentId }),
				status: outcome.report.status,
				gatePromote: outcome.report.gate.promote,
				candidateHash: outcome.report.candidateHash,
				createdAt: outcome.report.createdAt,
			});
		} catch {
			// A lineage write failure must not turn a successful improve into an error.
		}
	}

	if (writing) await settleFeedbackLogged(options.dir);
	return {
		ok: outcome.ok,
		status: outcome.status,
		message: `${outcome.message}${gateNote}${regressionNote}${scopeNote}${refuterNote}`,
		...(outcome.improvementId === undefined ? {} : { improvementId: outcome.improvementId }),
		...(outcome.report === undefined ? {} : { report: outcome.report }),
		...(refuter === undefined ? {} : { refuter }),
	};
}
