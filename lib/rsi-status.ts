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
import { readLedger, type LedgerEntry } from "./rsi-ledger.ts";
import { readBestScore, type BestScore } from "./rsi-evidence.ts";
import { readAudit, APPROVALS_DIR, type AuditEntry } from "./rsi-authority.ts";
import { loadAutoLearnState } from "./rsi-autolearn.ts";
import { listEvalTasksSafe } from "./rsi-eval-ingest.ts";
import { evalSetQuality } from "./rsi-eval-seeds.ts";
import { configuredReplayBin } from "./rsi-replay-bin.ts";
import { loadRetryQueue, retryQueueSummary, type RetryQueueSummary } from "./rsi-retry-queue.ts";
import {
	resolveHarnessSettings,
	resolveHarnessSurface,
	type HarnessSettings,
} from "./rsi-harness-surface.ts";
import { effectiveRsiSettings } from "./rsi-config.ts";

const VERIFICATION_FILE = "verification.jsonl";
const EXPERIENCE_FILE = "experience.jsonl";
const EVALS_DIR = "evals";
const IMPROVEMENTS_DIR = "improvements";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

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
		/** Cases with a deterministic check; zero means no measurable gain/regression. */
		decidableEvals: number;
		/** model_rubric cases built from a long verbatim reference answer. */
		opaqueEvals: number;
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

	const [ledger, best, audit, autoLearnState] = await Promise.all([
		readLedger(dir),
		readBestScore(dir),
		readAudit(dir),
		Promise.resolve().then(() => {
			try {
				return loadAutoLearnState(dir);
			} catch {
				return {};
			}
		}),
	]);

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
		evalQuality,
	] = await Promise.all([
		lineCount(join(dir, VERIFICATION_FILE)),
		lineCount(join(dir, EXPERIENCE_FILE)),
		evalTaskCount(dir),
		dirCount(join(dir, IMPROVEMENTS_DIR)),
		listEvalTasksSafe(dir).then(evalSetQuality),
	]);

	const last = ledger.at(-1) as LedgerEntry | undefined;
	const surface = await (async () => {
		try {
			const resolved = await resolveHarnessSurface({
				cwd: options.cwd ?? dir,
				rsiDir: dir,
				config: settings.harness,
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
		return {
			id: rule.id,
			enabled: rule.enabled,
			...(entry?.lastRunAt !== undefined ? { lastRunAt: entry.lastRunAt } : {}),
			...(entry?.count !== undefined ? { count: entry.count } : {}),
			...(entry?.lastStatus !== undefined ? { lastStatus: entry.lastStatus } : {}),
			...(entry?.lastSummary !== undefined ? { lastSummary: entry.lastSummary } : {}),
			...(entry?.lastFinishedAt !== undefined ? { lastFinishedAt: entry.lastFinishedAt } : {}),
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
		agentTools: ["rsi_remember", "rsi_recall", "rsi_verify", "rsi_feedback", "rsi_self_correct", "rsi_evidence_status"],
		evidence: {
			ledgerEntries: ledger.length,
			auditEntries: audit.length,
			improvementRuns,
			approvals: approvalFiles.length,
			verificationEntries,
			experiences,
			evalTasks,
			decidableEvals: evalQuality.decidable,
			opaqueEvals: evalQuality.opaque,
			...(best === undefined ? {} : { bestScore: best }),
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
		pendingApprovals: pendingApprovalIds(audit, approvalFiles),
		retryQueue: retryQueueSummary(loadRetryQueue(dir), new Date()),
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
			? `in-process fallback (configured '${status.replay.configuredBin}' is not on PATH)`
			: status.replay.configuredBin === undefined
				? "in-process (no CLI configured)"
				: `cli (${status.replay.configuredBin})`}`,
		`Evidence artifacts: ledger=${status.evidence.ledgerEntries} audit=${status.evidence.auditEntries} improvements=${status.evidence.improvementRuns} approvals=${status.evidence.approvals} experiences=${status.evidence.experiences} evals=${status.evidence.evalTasks} verifications=${status.evidence.verificationEntries}` +
			(status.evidence.bestScore === undefined ? "" : ` best=${status.evidence.bestScore.score.toFixed(3)}`),
		`Eval set quality: ${status.evidence.decidableEvals}/${status.evidence.evalTasks} decidable, ${status.evidence.opaqueEvals} opaque model-rubric cases` +
			(status.evidence.decidableEvals === 0
				? " — an all-opaque set cannot measure gain or regression; add assert/regex cases"
				: ""),
		`Harness pipeline has ${status.harnessRanEver ? "run at least once" : "NOT run yet (no ledger/audit entries) — the evidence regime above is enabled; artifacts appear after the first improve round"}.`,
		...(status.lastRun === undefined ? [] : [
			`Last round #${status.lastRun.round} (${status.lastRun.createdAt}): ${status.lastRun.accepted ? "promoted" : "rejected"} — ${status.lastRun.reason}`,
		]),
		`Auto-learn: ${status.autoLearn.map((rule) => {
			const outcome = rule.lastStatus === undefined
				? ""
				: ` last=${rule.lastStatus}${rule.lastSummary === undefined ? "" : `: ${rule.lastSummary.slice(0, 120)}`}`;
			return `${rule.id}=${rule.enabled ? "on" : "off"}${rule.count === undefined ? "" : `(${rule.count})`}${outcome}`;
		}).join(", ") || "(none)"}`,
		`Durable retry queue: ${status.retryQueue.pending} pending (${status.retryQueue.due} due), ${status.retryQueue.running} running, ${status.retryQueue.dead} exhausted` +
			(status.retryQueue.nextRunAt === undefined ? "" : `; next retry ${status.retryQueue.nextRunAt}`) +
			". Failed auto-learn rounds are persisted and replayed with backoff; 'NOT run yet' never means the queue is broken.",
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
