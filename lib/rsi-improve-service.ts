import { completeRsiText } from "./rsi-completion";
import { effectiveRsiSettings } from "./rsi-config";
import { dedupeEvalTasks, listEvalTasksSafe, readSealedIntegrity } from "./rsi-eval-ingest";
import { seedDecidableEvals } from "./rsi-eval-seeds";
import { readParentBaseline, recordLineage } from "./rsi-genealogy";
import { tryClaimImprovementCwd } from "./rsi-jobs";
import { createGuardrail, resolveGuardrailConfig } from "./rsi-guardrail";
import { recordHarnessPreflightFailure, runHarnessImprovement, type HarnessImproveReport } from "./rsi-harness-improve";
import { resolveHarnessSettings, type HarnessSettings } from "./rsi-harness-surface";
import { autoGenerateProjectSkill, listProjectSkills } from "./rsi-skill-gen.ts";
import { appendGateCalibration, calibrateGate, type GateCalibration } from "./rsi-gate-auto.ts";
import { openRsiCompletion } from "./rsi-runtime";
import { chooseReplayStrategy, createReplayRunnerFor } from "./rsi-replay";
import { configuredReplayBin } from "./rsi-replay-bin";
import { createJudge } from "./pi-rsi/improve/judge";
import { runImprovement } from "./pi-rsi/improve/run";
import type { ImprovementReport } from "./pi-rsi/improve/types";
import type { ImproveConfig } from "./pi-rsi/improve/config.ts";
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
	/** R11 — branch the proposal from a chosen parent improvement's candidate. */
	parentImprovementId?: string;
	/** ③ — recursive harness rounds (1 = unchanged single round); clamped to 5. */
	recursionDepth?: number;
}

export interface ImproveRunResult {
	ok: boolean;
	status: string;
	message: string;
	improvementId?: string;
	report?: ImprovementReport;
	/** RRSI multi-component pipeline report (present instead of `report`). */
	harnessReport?: HarnessImproveReport;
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
 * Run one improvement round. Every entry point funnels through here (UI job,
 * scheduled task, auto-learn, synchronous route), so the per-project claim is
 * what actually prevents two rounds from writing the same components at once.
 */
export async function runImproveForProject(options: ImproveRunOptions): Promise<ImproveRunResult> {
	const release = tryClaimImprovementCwd(options.cwd);
	if (release === undefined) {
		return {
			ok: false,
			status: "skipped",
			message: "an improvement round is already running for this project",
		};
	}
	try {
		return await runImproveForProjectInner(options);
	} finally {
		release();
	}
}

/**
 * The harness can only rewrite an existing `SKILL.md`; with no project skill it
 * silently skips the skill component and keeps editing `recall-prompt`. Seed one
 * from the experience store first so the round has a real target.
 */
async function ensureSeedSkill(cwd: string, dir: string, harness: HarnessSettings): Promise<void> {
	const enabled = harness.components.some((component) => component.kind === "skill" && component.enabled !== false);
	if (!enabled) return;
	const existing = await listProjectSkills(cwd);
	if (existing.some((skill) => skill.hasBlock)) return;
	await autoGenerateProjectSkill({ cwd, dir });
}

/**
 * Fit the sample-size bar to the feedback pool so an unattended run is not
 * blocked forever by a store that cannot grow fast enough. Quality lines
 * (`minAbsoluteGain`, `maxRegressions`, `minRuns`) are never relaxed — see
 * `rsi-gate-auto.ts`. Best-effort: a read failure leaves the configured policy.
 */
async function calibrateGateForStore(dir: string, improve: ImproveConfig): Promise<GateCalibration> {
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
		if (calibration.adjusted) {
			void appendGateCalibration(dir, { ...calibration, at: new Date().toISOString() });
		}
		return calibration;
	} catch {
		return { policy: improve.gate, adjusted: false, gateTasks: 0 };
	}
}

async function runImproveForProjectInner(options: ImproveRunOptions): Promise<ImproveRunResult> {
	// R13 — frozen evaluator: refuse to run the self-improvement loop against a
	// sealed set that was tampered with, is missing locked cases, has unfrozen
	// additions, or whose checksum changed. The gate is the only thing keeping a
	// bad self-modification out, so its held-out set must be intact first.
	const sealed = await readSealedIntegrity(options.dir);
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
			improvementId = await recordHarnessPreflightFailure(options.dir, message);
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

	// Cold start: a feedback set made entirely of long model_rubric cases is
	// effectively unscorable — baseline and candidate both ~0, so no gain and no
	// regression can ever be measured. Seed neutral decidable format regressions
	// once, then let the evidence regime judge real proposals as usual.
	try {
		await seedDecidableEvals(options.dir);
	} catch {
		// Best-effort: a locked or read-only eval set must not block improve.
	}

	const settings = effectiveRsiSettings(options.dir);
	// Automatic gate calibration: the sample-size requirement follows the eval
	// pool that actually exists. A small project no longer needs a human to edit
	// thresholds before anything can be promoted; a too-small pool (< 5) still
	// keeps the configured bar and waits for the automatic solidify rule.
	const gate = await calibrateGateForStore(options.dir, settings.improve);
	const improve = gate.adjusted ? { ...settings.improve, gate: gate.policy } : settings.improve;
	const gateNote = options.proposalOnly === true
		? ""
		: gate.adjusted
			? `; gate auto-calibrated: minCases ${settings.improve.gate.minCases}→${gate.policy.minCases} for ${gate.gateTasks} eval case(s)`
			: gate.reason === undefined
				? ""
				: `; ${gate.reason}`;
	// A configured bare `pi` that is not on PATH would otherwise select the CLI
	// runner and make every replay fail with spawnError. Resolve it once for both
	// pipelines so the replay and the status report never disagree.
	const replayBin = configuredReplayBin(settings.file.improve?.piBin);

	// RRSI — the declared multi-component Harness surface is the default path.
	// A run that explicitly branches from a parent improvement keeps the original
	// single-skill pipeline, which is the only path that understands parent text.
	const harness = resolveHarnessSettings(settings.harness);
	if (harness.enabled) {
		// Best-effort: a read-only project must not turn into an improve failure.
		try {
			await ensureSeedSkill(options.cwd, options.dir, harness);
		} catch {
			// The harness will report "no writable components" on its own if this fails.
		}
	}
	if (harness.enabled && (options.parentImprovementId === undefined || options.parentImprovementId.length === 0)) {
		const depth = clampRecursiveDepth(options.recursionDepth);
		// ③ — each step calls the SAME fully-gated single round. Because a promoted
		// round writes the components and advances the ledger before returning, the
		// next step automatically refines from the new baseline with a fresh round
		// number — no gate/authority/sealed check is bypassed or duplicated here.
		// `runRecursiveSteps` owns the stop-on-rejection policy; we keep the real
		// report of each step in `reports` so the caller still gets rich output.
		const reports: Awaited<ReturnType<typeof runHarnessImprovement>>[] = [];
		await runRecursiveSteps(depth, async () => {
			const result = await runHarnessImprovement({
				cwd: options.cwd,
				rsiDir: options.dir,
				config: {
					...improve,
					...(options.runs === undefined ? {} : { runs: options.runs }),
				},
				harness: settings.harness,
				model: settings.improve.model,
				piBin: replayBin,
				envSkill: options.skill,
				proposalOnly: options.proposalOnly,
				dryRun: options.dryRun,
				force: options.force,
			});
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
		return {
			ok: last?.promoted === true,
			status: last?.status ?? "rejected",
			message: `recursive harness run: ${reports.filter((report) => report.promoted).length}/${reports.length} step(s) promoted (anonymous best: ${anonymousIndex + 1})${gateNote}`,
			improvementId: last?.improvementId,
			...(last?.report === undefined ? {} : { harnessReport: last.report }),
		};
	}

	const proposalOnly = options.proposalOnly === true;
	const completion = proposalOnly
		? undefined
		: await openRsiCompletion(settings.improve.model ?? settings.config.model);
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
		: judgeFor(completion, settings.improve.model, settings.improve.timeoutMs);

	// R12 — inject the declared-surface + novelty guardrail. When disabled in
	// config, the hook is absent so the vendored engine behaves exactly as before.
	const guardrailConfig = resolveGuardrailConfig(settings.guardrail);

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

	const outcome = await runImprovement({
		cwd: options.cwd,
		rsiDir: options.dir,
		config: improve,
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
	if (outcome.report !== undefined) {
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

	return {
		ok: outcome.ok,
		status: outcome.status,
		message: `${outcome.message}${gateNote}`,
		...(outcome.improvementId === undefined ? {} : { improvementId: outcome.improvementId }),
		...(outcome.report === undefined ? {} : { report: outcome.report }),
	};
}
