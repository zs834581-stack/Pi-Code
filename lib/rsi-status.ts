/**
 * RRSI — one shared, read-only status source (fork glue).
 *
 * Before this module the evidence regime was invisible from both the settings UI
 * and the agent: the UI's /api/rsi/config did not expose `harness`, and the agent
 * had no way to ask what the system can actually do, so a self-check could only
 * conclude "I only have remember/recall, therefore there is no closed loop".
 *
 * Both consumers now read the same snapshot: an agent tool, the settings panel,
 * and the approval endpoint. Nothing here mutates state except `approveImprovement`.
 */

import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readRecallEvents } from "./rsi-recall-log.ts";
import { readExperienceReuse, readReuse, summarizeReuse } from "./rsi-reuse.ts";
import { readAttribution } from "./rsi-attribution.ts";
import { liveGraduations, readGraduations } from "./rsi-graduation.ts";
import { readFeedback } from "./rsi-feedback.ts";
import { readProvenance } from "./rsi-eval-provenance.ts";
import { readExperienceBindings } from "./rsi-experience-case.ts";
import { isUnmeasuredReason, readLedger, type LedgerEntry } from "./rsi-ledger.ts";
import { readBestScore, type BestScore } from "./rsi-evidence.ts";
import { readAudit, APPROVALS_DIR, type AuditEntry } from "./rsi-authority.ts";
import { autoLearnStateKey, latestRunEntry, loadAutoLearnState } from "./rsi-autolearn.ts";
import { dedupeEvalTasks, readEvalStore } from "./rsi-eval-ingest.ts";
import { evalSetQuality } from "./rsi-eval-seeds.ts";
import { configuredReplayBin } from "./rsi-replay-bin.ts";
import {
	DEFAULT_AUTO_REVIVE_OPTIONS,
	loadRetryQueue,
	loadRevivalCounts,
	retryQueueSummary,
	type RetryQueueSummary,
} from "./rsi-retry-queue.ts";
import { HEALED_AUTOLEARN_FAULT } from "./rsi-autolearn-retry.ts";
import {
	resolveHarnessSettings,
	resolveHarnessSurface,
	type HarnessSettings,
} from "./rsi-harness-surface.ts";
import { effectiveRsiSettings, skillsRootFor } from "./rsi-config.ts";
import { effectiveProjectCwd, projectScopeCwds } from "./rsi-project-scope.ts";

const VERIFICATION_FILE = "verification.jsonl";
const EXPERIENCE_FILE = "experience.jsonl";
const EVALS_DIR = "evals";
const IMPROVEMENTS_DIR = "improvements";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Consecutive rounds without a promotion that mean the current tactic is spent. */
export const STALLED_ROUNDS = 3;

async function lineCount(path: string): Promise<number> {
	try {
		const text = await readFile(path, "utf8");
		return text.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
	} catch {
		return 0;
	}
}

async function dirCount(path: string): Promise<number> {
	try {
		return (await readdir(path)).length;
	} catch {
		return 0;
	}
}

async function readRefuterState(
	dir: string,
): Promise<{ at?: string; checked?: number; refuted?: number; error?: string } | undefined> {
	try {
		const parsed = JSON.parse(
			await readFile(join(dir, "contracts", "refuter-state.json"), "utf8"),
		) as Record<string, unknown>;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		return {
			...(typeof parsed.at === "string" ? { at: parsed.at } : {}),
			...(typeof parsed.checked === "number" ? { checked: parsed.checked } : {}),
			...(typeof parsed.refuted === "number" ? { refuted: parsed.refuted } : {}),
			...(typeof parsed.error === "string" && parsed.error.length > 0 ? { error: parsed.error } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Count every `*.jsonl` under evals/ — the same set loadEvalTasks() replays. */
async function evalTaskCount(rsiDir: string): Promise<number> {
	const folder = join(rsiDir, EVALS_DIR);
	let names: string[];
	try {
		names = (await readdir(folder)).filter((name) => name.endsWith(".jsonl"));
	} catch {
		return 0;
	}
	const counts = await Promise.all(names.map((name) => lineCount(join(folder, name))));
	return counts.reduce((sum, value) => sum + value, 0);
}

export interface RsiCapability {
	id: string;
	enabled: boolean;
	/** Short machine-readable description of what the regularizer does. */
	detail: string;
}

export interface RsiStatus {
	/** Effective (defaults merged) harness settings, not just the raw file. */
	harness: HarnessSettings;
	/** Seven RRSI regularizers in order 1..7, plus the independent authority gate. */
	capabilities: RsiCapability[];
	/** Tools the in-app agent can call to drive the loop itself. */
	agentTools: string[];
	evidence: {
		ledgerEntries: number;
		auditEntries: number;
		improvementRuns: number;
		/** Unused pre-authorization tokens for `authority.mode: "review"`. */
		approvals: number;
		verificationEntries: number;
		experiences: number;
		evalTasks: number;
		/** Distinct prompts actually scored after de-duplication. */
		uniqueEvalTasks: number;
		/** Cases with a deterministic check; zero means no measurable gain/regression. */
		decidableEvals: number;
		/** model_rubric cases built from a long verbatim reference answer. */
		opaqueEvals: number;
		/** Set when the eval store could not be parsed; counts above are then 0. */
		evalStoreError?: string;
		/** Set when the ledger/audit could not be read; their counters are then 0. */
		ledgerError?: string;
		auditError?: string;
		bestScore?: BestScore;
	};
	/** Replay runner selection, so a 0-vs-0 score is diagnosable. */
	replay: {
		configuredBin?: string;
		/** A configured bare command was ignored because it is not on PATH. */
		fallback: boolean;
	};
	/** True once the multi-component pipeline has written any ledger entry. */
	harnessRanEver: boolean;
	lastRun?: {
		id: string;
		round: number;
		createdAt: string;
		accepted: boolean;
		reason: string;
		components: string[];
	};
	autoLearn: Array<{
		id: string;
		enabled: boolean;
		lastRunAt?: string;
		count?: number;
		lastStatus?: string;
		lastSummary?: string;
		lastFinishedAt?: string;
	}>;
	surface: {
		components: Array<{ id: string; kind: string; path: string; mode: string }>;
		skipped: string[];
	};
	/** Improvement ids waiting for an approval file in `authority.mode: "review"`. */
	pendingApprovals: string[];
	/** Durable auto-learn retry queue — failures survive a restart. */
	retryQueue: RetryQueueSummary;
	/** Last independent contract-refuter state; `error` explains a skipped pass. */
	refuter?: { at?: string; checked?: number; refuted?: number; error?: string };
	/** Cross-step attribution the round counters cannot express. */
	edges: {
		recallRuns: number;
		recallAdopted: number;
		skillsReused: number;
		/** Distinct lessons whose action/trigger clause appeared in a transcript (advisory). */
		experienceReused: number;
		attributions: number;
		creditedExperiences: number;
		/** Lessons with causal evidence: the candidate arm flipped their case. */
		necessaryLessons: number;
		/** Distinct cases joined to a promoted lesson (see `rsi-attribution`). */
		creditedCases: number;
		/** Weight moves applied from evidence (see `rsi-feedback`). */
		weightMoves: number;
		/** Lessons that already live in a project skill (see `rsi-graduation`). */
		graduated: number;
		/** Skill versions restored after a real-session regression. */
		rollbacks: number;
		/** Claims withdrawn because the version they justified was rolled back. */
		revokedEvidence: number;
	};
	/**
	 * The loop as a funnel, not a set of counters.
	 *
	 * Every edge above answers "how many", never "how many of those". A loop
	 * that injects forty lessons, adopts none, and still reports a healthy
	 * `recallRuns` looks identical to one that is working. Each step here is
	 * measured against the previous one, so the leaking hop is visible without
	 * reading the raw jsonl files.
	 */
	funnel: {
		steps: Array<{ hop: string; count: number; rate?: number }>;
		/** Trailing ledger entries that ended without a promotion. */
		rejectedStreak: number;
		/** Consecutive rejections at which the next round should change tactics. */
		stalled: boolean;
	};
}

export function harnessCapabilities(settings: HarnessSettings): RsiCapability[] {
	return [
		{ id: "1-leakage", enabled: settings.leakage.enabled, detail: "screenLeakage: reject candidates containing eval content before any replay" },
		{ id: "2-noise", enabled: settings.noise.enabled, detail: `noise floor S >= S* - ${settings.noise.delta} with ${settings.noise.controlRuns} control runs` },
		{ id: "3-cost", enabled: settings.cost.enabled, detail: `cost acceptance dC <= ${settings.cost.beta0} + ${settings.cost.beta1} * dS` },
		{ id: "4-ledger", enabled: true, detail: `append-only evidence ledger with negative evidence (window ${settings.ledger.window})` },
		{ id: "5-edits", enabled: settings.edits.enabled, detail: `annealed edit budget ${settings.edits.base} -> ${settings.edits.min} over ${settings.edits.annealRounds} rounds` },
		{ id: "6-prune", enabled: settings.prune.enabled, detail: `component pruning after ${settings.prune.minRounds} low-yield rounds (window ${settings.prune.window})` },
		{ id: "7-exploration", enabled: true, detail: `cold-component structured exploration (window ${settings.exploration.coldWindow})` },
		{ id: "gate-authority", enabled: true, detail: `independent authority gate (mode: ${settings.authority.mode}), audit + continuity + replay protection` },
	];
}

/** Ids denied by the authority gate because a review approval file was missing. */
export function pendingApprovalIds(audit: readonly AuditEntry[], approved: readonly string[] = []): string[] {
	const done = new Set(approved);
	const ids = new Set<string>();
	for (const entry of audit) {
		if (entry.action !== "deny") continue;
		if (!/review required/.test(entry.reason)) continue;
		if (!SAFE_ID.test(entry.improvementId)) continue;
		if (done.has(entry.improvementId)) continue;
		ids.add(entry.improvementId);
	}
	return [...ids];
}

/** Read the whole status snapshot. Never throws: a missing data dir is a valid state. */
export async function readRsiStatus(options: {
	dir: string;
	cwd?: string;
	envSkill?: string;
}): Promise<RsiStatus> {
	const { dir } = options;
	const settings = effectiveRsiSettings(dir);
	const harness = resolveHarnessSettings(settings.harness);

	// A broken ledger/audit is reported, not silently read as empty: "0 rounds"
	// and "no grants" are indistinguishable from a fresh install and would tell
	// the operator the loop never ran.
	const [ledgerRead, best, auditRead, autoLearnState] = await Promise.all([
		readLedger(dir).then(
			(entries) => ({ entries }),
			(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
		),
		readBestScore(dir),
		readAudit(dir).then(
			(entries) => ({ entries }),
			(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
		),
		Promise.resolve().then(() => {
			try {
				return loadAutoLearnState(dir);
			} catch {
				return {};
			}
		}),
	]);
	const ledger = "entries" in ledgerRead ? ledgerRead.entries : [];
	const audit = "entries" in auditRead ? auditRead.entries : [];

	// Only unconsumed tokens count; a consumed one has been renamed .approved.consumed.
	const approvalFiles = await (async () => {
		try {
			return (await readdir(join(dir, APPROVALS_DIR)))
				.filter((name) => name.endsWith(".approved"))
				.map((name) => name.slice(0, -".approved".length));
		} catch {
			return [];
		}
	})();

	// Replay scans every *.jsonl under evals/, including the solidified cases
	// appended there. Count that same set so status cannot report evals=0 while
	// the improvement pipeline actually has cases to score.
	const [
		verificationEntries,
		experiences,
		evalTasks,
		improvementRuns,
		evalStore,
		recallEvents,
		reuseEvents,
		experienceUses,
		attributions,
		provenanceRecords,
		feedbackMoves,
		graduations,
		bindings,
		refuterState,
	] = await Promise.all([
		lineCount(join(dir, VERIFICATION_FILE)),
		lineCount(join(dir, EXPERIENCE_FILE)),
		evalTaskCount(dir),
		dirCount(join(dir, IMPROVEMENTS_DIR)),
		// Keep the parse error: a broken file used to read as "0 cases" here,
		// which looked like an empty flywheel instead of an unreadable store.
		readEvalStore(dir),
		readRecallEvents(dir).catch(() => []),
		readReuse(dir).catch(() => []),
		readExperienceReuse(dir).catch(() => []),
		readAttribution(dir).catch(() => []),
		readProvenance(dir).catch(() => new Map()),
		readFeedback(dir).catch(() => []),
		readGraduations(dir).catch(() => []),
		readExperienceBindings(dir).catch(() => []),
		readRefuterState(dir),
	]);
	// Status counts stored lines; the round scores one case per (split, prompt).
	// Report both so a set with duplicated prompts cannot look bigger than what
	// actually runs.
	const boundIds = new Set(bindings.map((binding) => binding.taskId));
	const uniqueTasks = dedupeEvalTasks(evalStore.tasks, boundIds);
	const evalQuality = evalSetQuality(uniqueTasks);

	// The status panel's "last round" is the last *measured* round. A
	// proposal-only preview appended an observation row after a promotion and
	// used to replace it on screen with "rejected — proposal only", making a
	// successful round look rolled back. Observation rows are evidence only, so
	// skip them here exactly like the rejection streak below does.
	let last: LedgerEntry | undefined;
	for (let index = ledger.length - 1; index >= 0; index -= 1) {
		if (ledger[index].observation !== true) {
			last = ledger[index];
			break;
		}
	}

	// Funnel arithmetic, lesson-centric end to end so the rates are comparable:
	// every step counts *lessons* (or lesson-injections), never a mix of lessons
	// and versions. `injected` counts injections rather than sessions because one
	// session that receives five lessons is five chances to be adopted, and that
	// is the rate the loop needs to know.
	// A configured `skillCwd` records graduations under that folder while a
	// session reports its own cwd; count both spellings as the same project or
	// the funnel shows zero graduated lessons in the setup the setting exists for.
	const scope = options.cwd === undefined ? [] : projectScopeCwds(dir, options.cwd);
	const live = liveGraduations(graduations, options.cwd === undefined ? {} : { cwd: options.cwd, cwds: scope });
	const injected = recallEvents.reduce((sum, event) => sum + event.ids.length, 0);
	const adopted = recallEvents.reduce((sum, event) => sum + event.adopted.length, 0);
	const cased = new Set(bindings.map((binding) => binding.experienceId)).size;
	const necessary = new Set(
		[...provenanceRecords.values()]
			.filter((record) => record.kind === "experience" && record.necessary === true && record.retractedAt === undefined)
			.map((record) => record.experienceId)
			.filter((id): id is string => id !== undefined),
	).size;
	const landed = new Set(
		attributions
			.filter((triple) => triple.skillVersion !== undefined)
			.map((triple) => triple.experienceId),
	).size;
	const reusedSkills = new Set(reuseEvents.map((use) => use.skill));
	const reused = [...live.values()].filter((record) => reusedSkills.has(record.skill)).length;
	const experienceReused = new Set(experienceUses.map((use) => use.experienceId)).size;
	const funnelSteps: Array<{ hop: string; count: number; rate?: number }> = [
		{ hop: "injected", count: injected },
		{ hop: "adopted", count: adopted },
		{ hop: "cased", count: cased },
		{ hop: "necessary", count: necessary },
		{ hop: "landed", count: landed },
		{ hop: "graduated", count: live.size },
		{ hop: "reused", count: reused },
	];
	for (let index = 1; index < funnelSteps.length; index += 1) {
		const from = funnelSteps[index - 1].count;
		if (from === 0) continue;
		funnelSteps[index] = { ...funnelSteps[index], rate: Number((funnelSteps[index].count / from).toFixed(2)) };
	}
	// A rejected round is information; three in a row without a promotion is a
	// stuck loop. Counted from the measured ledger rows so it survives a restart;
	// observation rows (proposal-only / dry-run) are skipped so a preview can
	// neither reset nor extend the streak; a round that never reached replay
	// (proposer/judge unreachable, timeout) measured nothing either — counting
	// it as "no measurable gain" turned one DNS outage into a stalled loop.
	let rejectedStreak = 0;
	for (let index = ledger.length - 1; index >= 0; index -= 1) {
		if (ledger[index].observation === true) continue;
		if (isUnmeasuredReason(ledger[index].reason)) continue;
		if (ledger[index].accepted) break;
		rejectedStreak += 1;
	}
	const surface = await (async () => {
		try {
			// Surface at the folder the round actually mutates (`skillCwd` when
			// configured) and resolve the same skills root: without it a global-scope
			// skill looked skipped on the panel even though rounds were editing it.
			const surfaceCwd = options.cwd === undefined ? dir : effectiveProjectCwd(dir, options.cwd);
			const resolved = await resolveHarnessSurface({
				cwd: surfaceCwd,
				rsiDir: dir,
				config: settings.harness,
				skillsRoot: skillsRootFor(surfaceCwd, settings.file),
				...(options.envSkill !== undefined ? { envSkill: options.envSkill } : {}),
			});
			return {
				components: resolved.specs.map((spec) => ({ id: spec.id, kind: spec.kind, path: spec.path, mode: spec.mode })),
				skipped: resolved.skipped,
			};
		} catch {
			return { components: [], skipped: [] };
		}
	})();

	const rules = (settings.autoLearn.rules ?? []).map((rule) => {
		const entry = autoLearnState[rule.id];
		// Guardrail state is per project (`<rule>@<project>`); the outcome is
		// written under the rule id. Report the newest run anywhere, else the
		// rule looks like it never fired just because the last run was in a
		// different project.
		const ran = latestRunEntry(autoLearnState, rule.id);
		// When the report is about one project, prefer that project's own last
		// outcome: the global slot is last-write-wins across projects, so another
		// project's error used to be shown as this project's result.
		const scoped = options.cwd === undefined
			? undefined
			: scope.map((alias) => autoLearnState[autoLearnStateKey(rule.id, alias)]).find((entry) => entry !== undefined);
		const outcome = scoped?.lastStatus === undefined ? entry : scoped;
		return {
			id: rule.id,
			enabled: rule.enabled,
			...((ran?.lastRunAt ?? entry?.lastRunAt) !== undefined ? { lastRunAt: ran?.lastRunAt ?? entry?.lastRunAt } : {}),
			...((ran?.count ?? entry?.count) !== undefined ? { count: ran?.count ?? entry?.count } : {}),
			...(outcome?.lastStatus !== undefined ? { lastStatus: outcome.lastStatus } : {}),
			...(outcome?.lastSummary !== undefined ? { lastSummary: outcome.lastSummary } : {}),
			...(outcome?.lastFinishedAt !== undefined ? { lastFinishedAt: outcome.lastFinishedAt } : {}),
		};
	});

	const configuredBin = settings.file.improve?.piBin;
	const resolvedBin = configuredReplayBin(configuredBin);
	const replay = {
		...(configuredBin === undefined ? {} : { configuredBin }),
		fallback: configuredBin !== undefined
			&& configuredBin.trim().length > 0
			&& resolvedBin === undefined,
	};

	return {
		harness,
		replay,
		capabilities: harnessCapabilities(harness),
		agentTools: ["rsi_remember", "rsi_recall", "rsi_verify", "rsi_feedback", "rsi_self_correct", "rsi_retry_now", "rsi_evidence_status"],
		evidence: {
			ledgerEntries: ledger.length,
			auditEntries: audit.length,
			improvementRuns,
			approvals: approvalFiles.length,
			verificationEntries,
			experiences,
			evalTasks,
			uniqueEvalTasks: uniqueTasks.length,
			decidableEvals: evalQuality.decidable,
			opaqueEvals: evalQuality.opaque,
			...(evalStore.error === undefined ? {} : { evalStoreError: evalStore.error }),
			...("error" in ledgerRead ? { ledgerError: ledgerRead.error } : {}),
			...("error" in auditRead ? { auditError: auditRead.error } : {}),
			...(best === undefined ? {} : { bestScore: best }),
		},
		// The loop's edges: injection, reuse and attribution. Counted separately
		// from `evidence` because they answer different questions — "was the skill
		// read in real work" and "which lesson is credited with which version" —
		// that the round-level counters cannot.
		edges: {
			recallRuns: recallEvents.length,
			recallAdopted: recallEvents.reduce((sum, event) => sum + event.adopted.length, 0),
			skillsReused: Object.keys(summarizeReuse(reuseEvents)).length,
			experienceReused,
			attributions: attributions.length,
			creditedExperiences: new Set(attributions.map((triple) => triple.experienceId)).size,
			necessaryLessons: necessary,
			creditedCases: new Set(
				attributions.map((triple) => triple.taskId).filter((task): task is string => task !== undefined),
			).size,
			weightMoves: feedbackMoves.length,
			graduated: live.size,
			rollbacks: audit.filter((entry) => entry.action === "rollback").length,
			revokedEvidence: [...provenanceRecords.values()].filter((record) => record.retractedAt !== undefined).length,
		},
		funnel: {
			steps: funnelSteps,
			rejectedStreak,
			stalled: rejectedStreak >= STALLED_ROUNDS,
		},
		harnessRanEver: ledger.length > 0,
		...(last === undefined ? {} : {
			lastRun: {
				id: last.id,
				round: last.round,
				createdAt: last.createdAt,
				accepted: last.accepted,
				reason: last.reason,
				components: last.components,
			},
		}),
		autoLearn: rules,
		surface,
		...(refuterState === undefined ? {} : { refuter: refuterState }),
		pendingApprovals: pendingApprovalIds(audit, approvalFiles),
		retryQueue: retryQueueSummary(loadRetryQueue(dir), new Date(), {
			isHealable: (job) => HEALED_AUTOLEARN_FAULT.test(job.lastError),
			maxRevives: DEFAULT_AUTO_REVIVE_OPTIONS.maxRevives,
			cooldownMs: DEFAULT_AUTO_REVIVE_OPTIONS.cooldownMs,
			// Lifetime counters survive a cleared entry, so "0 of 3 left" is real.
			lifetimeCounts: loadRevivalCounts(dir),
		}),
	};
}

/** A concise, agent-readable rendering. Kept here so UI and tool cannot drift. */
export function formatRsiStatus(status: RsiStatus): string {
	const lines = [
		`RSI/RRSI status — multi-component pipeline ${status.harness.enabled ? "enabled" : "disabled"}; authority mode ${status.harness.authority.mode}.`,
		`Evidence regime (built into the backend, not agent tools — do not infer capability from the tool list):`,
		...status.capabilities.map((cap) => `  [${cap.enabled ? "on " : "off"}] ${cap.id}: ${cap.detail}`),
		`Agent tools: ${status.agentTools.join(", ")}`,
		`Writable components: ${status.surface.components.length === 0 ? "(none)" : status.surface.components.map((c) => `${c.id}:${c.mode}`).join(", ")}` +
			(status.surface.skipped.length > 0 ? ` (skipped: ${status.surface.skipped.join(", ")})` : ""),
		`Replay runner: ${status.replay.fallback
			? `in-process (built-in runner; configured '${status.replay.configuredBin}' is not on PATH, so it falls back automatically — expected behaviour, not a defect)`
			: status.replay.configuredBin === undefined
				? "in-process (built-in runner, no CLI configured — expected behaviour, not a defect)"
				: `cli (${status.replay.configuredBin})`}`,
		`Evidence artifacts: ledger=${status.evidence.ledgerEntries} audit=${status.evidence.auditEntries} improvements=${status.evidence.improvementRuns} approvals=${status.evidence.approvals} experiences=${status.evidence.experiences} evals=${status.evidence.evalTasks} verifications=${status.evidence.verificationEntries}` +
			(status.evidence.bestScore === undefined ? "" : ` best=${status.evidence.bestScore.score.toFixed(3)}`),
		`Loop edges: recall runs=${status.edges.recallRuns} adopted=${status.edges.recallAdopted} skills reused=${status.edges.skillsReused} experience-level reuse=${status.edges.experienceReused} (advisory) attributions=${status.edges.attributions} (${status.edges.creditedExperiences} lesson(s) credited with a version) necessary=${status.edges.necessaryLessons} cases=${status.edges.creditedCases} graduated=${status.edges.graduated} weight moves=${status.edges.weightMoves} rollbacks=${status.edges.rollbacks} revoked=${status.edges.revokedEvidence}` +
			(status.edges.recallRuns === 0 && status.edges.attributions === 0
				? " — no injection, reuse or citation has been observed yet; these appear only after real sessions, not from tests or proposal-only runs"
				: ""),
		...(status.refuter === undefined
			? []
			: [
				`Contract refuter: ${status.refuter.error === undefined
					? `${status.refuter.checked ?? 0} checked, ${status.refuter.refuted ?? 0} refuted${status.refuter.at === undefined ? "" : ` at ${status.refuter.at}`}`
					: `unavailable — ${status.refuter.error}`}`,
			]),
		// The counters above say how much happened; this line says where it stopped.
		`Funnel: ${status.funnel.steps
			.map((step, index) =>
				index === 0
					? `${step.hop} ${step.count}`
					: `${step.hop} ${step.count}${step.rate === undefined ? "" : ` (${Math.round(step.rate * 100)}%)`}`,
			)
			.join(" → ")}` +
			(status.funnel.stalled
				? ` — ${status.funnel.rejectedStreak} consecutive rounds added no measurable gain; the next round should widen the eval set or change the proposal lens instead of re-proposing the same shape`
				: ""),
		// An unreadable store has no meaningful quality numbers: saying "0 unique,
		// duplicate lines are not a failure" or "all-opaque, add cases" next to the
		// unreadable error would send the agent after the wrong fix.
		status.evidence.evalStoreError === undefined
			? `Eval set quality: ${status.evidence.decidableEvals}/${status.evidence.uniqueEvalTasks} decidable, ${status.evidence.opaqueEvals} opaque model-rubric cases` +
				(status.evidence.evalTasks !== status.evidence.uniqueEvalTasks
					? ` (${status.evidence.evalTasks} stored lines, ${status.evidence.uniqueEvalTasks} unique cases after de-duplication; the round scores the de-duplicated set up to the configured eval budget — extra stored lines are NOT a load failure)`
					: "") +
				(status.evidence.decidableEvals === 0
					? " — an all-opaque set cannot measure gain or regression; add assert/regex cases"
					: "")
			: "Eval set quality: unavailable — the eval store could not be read (see the unreadable-store line below)",
		...(status.evidence.evalStoreError === undefined ? [] : [
			`Eval store unreadable: ${status.evidence.evalStoreError} — stored cases are not counted and every round will report a load error until the file is repaired.`,
		]),
		...(status.evidence.ledgerError === undefined ? [] : [
			`Ledger unreadable: ${status.evidence.ledgerError} — round numbers and negative evidence are unavailable; improvement rounds are refused until it is repaired.`,
		]),
		...(status.evidence.auditError === undefined ? [] : [
			`Audit unreadable: ${status.evidence.auditError} — authority decisions cannot be verified; permanent writes are refused until it is repaired.`,
		]),
		`Harness pipeline has ${status.harnessRanEver ? "run at least once" : "NOT run yet (no ledger/audit entries) — the evidence regime above is enabled; artifacts appear after the first improve round"}.`,
		...(status.lastRun === undefined ? [] : [
			`Last round #${status.lastRun.round} (${status.lastRun.createdAt}): ${status.lastRun.accepted ? "promoted" : "rejected"} — ${status.lastRun.reason}`,
		]),
		`Auto-learn: ${status.autoLearn.map((rule) => {
			// A transport failure is not evidence that the loop cannot improve, and
			// it is already persisted for retry. An exhausted entry is different:
			// it no longer drains on its own, but healed fault classes are
			// automatically re-queued, so name it without calling the loop broken.
			// Queue keys are scoped per project (`rule@hash`), so a rule-level
			// verdict reads the de-duplicated rule ids, never the entry keys.
			const exhausted = status.retryQueue.deadRuleIds?.includes(rule.id) === true;
			const deadDetail = status.retryQueue.deadDetails?.find((entry) => entry.rule === rule.id);
			const transient = exhausted
				? deadDetail === undefined
					? " (exhausted — see the durable retry queue line below; use rsi_retry_now if it did not revive)"
					: ` (exhausted — ${deadDetail.remainingRevivals === 0
						? `revival budget spent (0 of ${deadDetail.maxRevives}); use rsi_retry_now`
						: deadDetail.healable
							? `${deadDetail.remainingRevivals} of ${deadDetail.maxRevives} automatic revivals left${deadDetail.cooldownActive ? ", cooldown still active" : ", eligible on the next drain"}; use rsi_retry_now if it does not revive`
							: `${deadDetail.remainingRevivals} of ${deadDetail.maxRevives} left, but this fault class is not auto-revived; use rsi_retry_now`})`
				: rule.lastStatus === "error"
					? " (transient failure — already queued for retry, not a missing capability)"
					: "";
			const outcome = rule.lastStatus === undefined
				? ""
				: ` last=${rule.lastStatus}${rule.lastSummary === undefined ? "" : `: ${rule.lastSummary.slice(0, 120)}`}`;
			return `${rule.id}=${rule.enabled ? "on" : "off"}${rule.count === undefined ? "" : `(${rule.count})`}${outcome}${transient}`;
		}).join(", ") || "(none)"}`,
		`Durable retry queue: ${status.retryQueue.pending} pending (${status.retryQueue.due} due), ${status.retryQueue.running} running, ${status.retryQueue.dead} exhausted` +
			(status.retryQueue.nextRunAt === undefined ? "" : `; next retry ${status.retryQueue.nextRunAt}`) +
			". A 'running' entry is inside its retry lease and returns to pending automatically if the process dies. A dead entry means the retry budget was exhausted, NOT that the loop is permanently broken: fault classes fixed in this build (eval overflow, total timeout from an oversized scoring set, and a scratch workspace the replay held open — `EBUSY ... rsi-eval-`) are re-queued automatically on the next drain — up to 3 times per entry with a 30min cooldown — when the eval set is healthy; the timeout class is now prevented by fitting the scored set to totalTimeoutMs, and cleanup no longer throws. An entry that has already used all 3 automatic revivals, or whose eval set is unhealthy, stays dead until rsi_retry_now — check rsi_evidence_status before assuming it healed. Any other cause needs the reported root cause fixed and rsi_retry_now (agent tool) or retry_now (settings panel / POST /api/rsi/retry-queue). Failed auto-learn rounds are persisted and replayed with backoff; 'NOT run yet' never means the queue is broken.",
		`Review pre-authorization tokens: ${status.evidence.approvals} (one token grants one future write).`,
		...(status.pendingApprovals.length > 0 ? [`Historical review denials awaiting a token: ${status.pendingApprovals.length}`] : []),
	];
	return lines.join("\n");
}

/**
 * Pre-authorize one future write in `review` mode.
 *
 * Improvement ids are generated per run, so approval cannot be tied to a past
 * id. The authority gate consumes any unused `.approved` token instead.
 */
export async function grantNextApproval(dir: string): Promise<{ ok: boolean; reason: string; token: string }> {
	const folder = join(dir, APPROVALS_DIR);
	await mkdir(folder, { recursive: true });
	const token = `preauth-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	await writeFile(
		join(folder, `${token}.approved`),
		`${JSON.stringify({ token, grantedAt: new Date().toISOString(), scope: "one future authority grant" }, null, 2)}\n`,
		"utf8",
	);
	return { ok: true, reason: "pre-authorized one future write", token };
}

/** Append a human decision to the same audit log the authority gate writes. */
export async function recordApprovalAudit(dir: string, improvementId: string, action: "grant" | "deny", reason: string): Promise<void> {
	const entry = {
		auditId: `approval-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		createdAt: new Date().toISOString(),
		action,
		improvementId,
		components: [],
		reason,
	};
	await mkdir(dir, { recursive: true });
	await appendFile(join(dir, "authority.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
}
