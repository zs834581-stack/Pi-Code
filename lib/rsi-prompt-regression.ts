/**
 * Real-session regression → rollback of a *prompt* promotion.
 *
 * The gate already rejects a candidate that does not beat its baseline in replay,
 * and `rsi-regression` undoes a *skill* whose own lesson was penalised in two
 * failing sessions. Neither could touch a prompt-only promotion: it writes no
 * skill file, so it has no `reuse.jsonl` row and no graduated lesson, which were
 * the only two joins the skill detector knew. A prompt that made real work worse
 * therefore stayed live forever — the one direction of the loop that had no way
 * back.
 *
 * This module closes it with a cohort comparison rather than an attribution:
 * sessions that received the live prompt bytes (`promptHash`) are compared with
 * the same model's sessions from before the promotion. The prompt is global and
 * always-on, so there is no control arm to randomise; what is left is an
 * interrupted time series, and that is what this is — with the honesty that
 * implies:
 *
 *   - the metric is call-level (`toolErrors / toolCalls`) because a handful of
 *     sessions cannot move a session-level rate far enough to be decidable;
 *   - statistics only ever *withdraw* a change. Nothing here can promote one;
 *     promotion stays with replay, so a false positive costs a cheap, reversible
 *     byte restore rather than a bad edit that stays;
 *   - four independent conditions must agree (lift, ratio, exact test, and a
 *     majority of sessions), so a single unlucky session cannot fire it;
 *   - `p < 0.01` rather than 0.05 because calls inside one session are correlated,
 *     so the pooled test is optimistic by construction. The session-level
 *     majority rule is the conservative half of the pair.
 */
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hashText } from "./pi-rsi/improve/skill-block.ts";
import { appendLedgerEntry, nextRound, readLedger } from "./rsi-ledger.ts";
import { rollbackHarnessRun } from "./rsi-harness-improve.ts";
import type { RsiHarnessConfig } from "./rsi-harness-surface.ts";
import {
	latestObservations,
	promptFingerprint,
	readObservations,
	type SessionObservation,
} from "./rsi-session-watch.ts";

/**
 * Post-cohort size needed before the comparison is allowed to decide anything.
 *
 * Four, not eight. The statistical power of this test comes from the call counts
 * (`REQUIRED_CALLS`) and the exact test, not from the number of sessions; eight
 * only guaranteed that one session stayed below a quarter of the evidence. In a
 * single-user install, however, eight sessions under one promoted prompt can take
 * weeks, so the check never becomes decidable at all — and an undecidable check
 * protects nothing. Four sessions still require a majority to agree and two
 * failing sessions to act, which is what the conservative half of the rule is.
 */
export const REQUIRED_POST_SESSIONS = 4;
/** Two baseline sessions is thin, but they can still supply ~100 calls each. */
export const REQUIRED_BASELINE_SESSIONS = 2;
/** Calls, not sessions: the exact test is on calls, so it needs call-level n. */
export const REQUIRED_CALLS = 100;
/** Absolute rise in the call failure rate that is worth acting on. */
export const MIN_LIFT = 0.08;
/** A doubling is a signal; a 10% wobble is not. */
export const MIN_RATIO = 2;
export const ALPHA = 0.01;
/** Two failing sessions: one is an unlucky day. */
export const REQUIRED_ERROR_SESSIONS = 2;

/** A session with fewer calls than this is chatter, not work. */
const MIN_SESSION_CALLS = 4;

export interface AppliedPromptRun {
	improvementId: string;
	appliedAt: string;
	path: string;
	/** Hash of the whole file the promotion wrote. */
	hash: string;
	cwd?: string;
	model?: string;
}

interface AppliedRecordLike {
	id?: unknown;
	at?: unknown;
	cwd?: unknown;
	model?: unknown;
	components?: unknown;
}

function promptComponent(record: AppliedRecordLike): { path: string; hash: string } | undefined {
	if (!Array.isArray(record.components)) return undefined;
	for (const entry of record.components) {
		if (typeof entry !== "object" || entry === null) continue;
		const raw = entry as Record<string, unknown>;
		const path = typeof raw.path === "string" ? raw.path : undefined;
		const hash = typeof raw.hash === "string" ? raw.hash : undefined;
		if (path === undefined || hash === undefined) continue;
		if (raw.id === "recall-prompt" || /recall-prompt\.md$/i.test(path)) return { path, hash };
	}
	return undefined;
}

/**
 * The most recent promotion that wrote the prompt and has not been rolled back.
 *
 * Reads every `applied.json` because a harness record has no `skillPath`: the
 * vendored reader rejects it, which is the same reason the harness writes its own
 * shape. Only the newest eligible run is considered, so an old rollback can never
 * undo a newer, working version.
 */
function toAppliedPromptRun(parsed: AppliedRecordLike): AppliedPromptRun | undefined {
	if (parsed.id === undefined) return undefined;
	if ("rolledBack" in (parsed as object) || "rolledBackAt" in (parsed as object)) return undefined;
	const component = promptComponent(parsed);
	if (component === undefined) return undefined;
	const appliedAt = typeof parsed.at === "string" ? parsed.at : "";
	if (appliedAt.length === 0) return undefined;
	return {
		improvementId: String(parsed.id),
		appliedAt,
		path: component.path,
		hash: component.hash,
		...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
		...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
	};
}

/**
 * The applied record the verdict names, not whatever is newest now: another
 * promotion landing between detect and settle must not supply this rollback's
 * cwd or component list (same rule as the component detector).
 */
export async function appliedPromptRunById(dir: string, improvementId: string): Promise<AppliedPromptRun | undefined> {
	try {
		const raw: unknown = JSON.parse(await readFile(join(dir, "improvements", improvementId, "applied.json"), "utf8"));
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
		return toAppliedPromptRun(raw as AppliedRecordLike);
	} catch {
		return undefined;
	}
}

export async function latestAppliedPromptRun(dir: string): Promise<AppliedPromptRun | undefined> {
	const root = join(dir, "improvements");
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return undefined;
	}
	const runs: AppliedPromptRun[] = [];
	for (const name of names) {
		let parsed: AppliedRecordLike;
		try {
			const raw: unknown = JSON.parse(await readFile(join(root, name, "applied.json"), "utf8"));
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
			parsed = raw as AppliedRecordLike;
		} catch {
			continue;
		}
		const run = toAppliedPromptRun(parsed);
		if (run !== undefined) runs.push(run);
	}
	if (runs.length === 0) return undefined;
	runs.sort((left, right) => right.appliedAt.localeCompare(left.appliedAt));
	return runs[0];
}

export interface CohortStats {
	sessions: number;
	toolCalls: number;
	toolErrors: number;
	errorSessions: number;
	compliant: number;
	toolErrorRate: number;
	errorRate: number;
	complianceRate: number;
}

export function cohortStats(rows: readonly SessionObservation[]): CohortStats {
	const sessions = rows.length;
	const toolCalls = rows.reduce((sum, row) => sum + row.toolCalls, 0);
	const toolErrors = rows.reduce((sum, row) => sum + row.toolErrors, 0);
	const errorSessions = rows.filter((row) => row.outcome === "error").length;
	const compliant = rows.filter((row) => row.compliance).length;
	const rate = (part: number, whole: number) => (whole === 0 ? 0 : part / whole);
	return {
		sessions,
		toolCalls,
		toolErrors,
		errorSessions,
		compliant,
		toolErrorRate: rate(toolErrors, toolCalls),
		errorRate: rate(errorSessions, sessions),
		complianceRate: rate(compliant, sessions),
	};
}

/** Lanczos log-gamma: the exact test needs factorials far beyond 2^53. */
function logGamma(x: number): number {
	const coefficients = [
		76.18009172947146, -86.50532032941677, 24.01409824083091,
		-1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5,
	];
	let y = x;
	let tmp = x + 5.5;
	tmp -= (x + 0.5) * Math.log(tmp);
	let ser = 1.000000000190015;
	for (const coefficient of coefficients) {
		y += 1;
		ser += coefficient / y;
	}
	return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

function logChoose(n: number, k: number): number {
	if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
	return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

/**
 * One-sided Fisher exact test: is the post-arm failure rate *higher*?
 *
 * Table is [[postErrors, postOk], [baseErrors, baseOk]]. Returning the upper tail
 * (rather than a two-sided p) is deliberate: an improvement is not evidence of
 * harm, and this test is only ever used to withdraw a change.
 */
export function fisherGreater(postErrors: number, postOk: number, baseErrors: number, baseOk: number): number {
	const n1 = postErrors + postOk;
	const totalErrors = postErrors + baseErrors;
	const n = n1 + baseErrors + baseOk;
	if (n1 === 0 || n === 0 || totalErrors === 0) return 1;
	const denominator = logChoose(n, n1);
	let p = 0;
	const upper = Math.min(n1, totalErrors);
	for (let x = postErrors; x <= upper; x += 1) {
		p += Math.exp(logChoose(totalErrors, x) + logChoose(n - totalErrors, n1 - x) - denominator);
	}
	// A tail that sums to 0.99999999999 is 1: snapping avoids printing a p-value
	// of "0.9999999999946462" in a ledger line that a human has to read.
	return p >= 1 - 1e-9 ? 1 : Math.min(1, Math.max(0, p));
}

export interface PromptRegressionVerdict {
	/**
	 * `insufficient` is not "healthy": it means the loop cannot yet tell, and the
	 * report must say so instead of implying the promotion was verified.
	 */
	action: "none" | "rollback" | "insufficient";
	reason: string;
	baseline: CohortStats;
	post: CohortStats;
	improvementId?: string;
	pValue?: number;
	/** The live bytes still hash to the applied hash. */
	liveBytesMatch?: boolean;
}

const EMPTY: CohortStats = {
	sessions: 0,
	toolCalls: 0,
	toolErrors: 0,
	errorSessions: 0,
	compliant: 0,
	toolErrorRate: 0,
	errorRate: 0,
	complianceRate: 0,
};

function modal(values: readonly string[]): string | undefined {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	let best: string | undefined;
	let bestCount = 0;
	for (const [value, count] of counts) {
		if (count > bestCount) {
			best = value;
			bestCount = count;
		}
	}
	return best;
}

/**
 * Compare the live prompt's sessions against the same model's earlier sessions.
 *
 * Never throws: this runs from the settle hook, where a bookkeeping failure must
 * not become a session error.
 */
export async function detectPromptRegression(dir: string): Promise<PromptRegressionVerdict> {
	try {
		const run = await latestAppliedPromptRun(dir);
		if (run === undefined) {
			return { action: "insufficient", reason: "no prompt promotion is live", baseline: EMPTY, post: EMPTY };
		}
		const current = await readFile(run.path, "utf8").catch(() => undefined);
		if (current === undefined) {
			return {
				action: "insufficient",
				reason: `prompt file missing: ${run.path}`,
				baseline: EMPTY,
				post: EMPTY,
				improvementId: run.improvementId,
				liveBytesMatch: false,
			};
		}
		// A human edit (or a newer write that skipped the record) means the bytes
		// on disk are not the bytes this cohort was measured with; restoring now
		// would destroy that work.
		if (hashText(current) !== run.hash) {
			return {
				action: "insufficient",
				reason: "prompt changed since this promotion; refusing to overwrite newer bytes",
				baseline: EMPTY,
				post: EMPTY,
				improvementId: run.improvementId,
				liveBytesMatch: false,
			};
		}
		// The session row stores the fingerprint of the *injected* text (trimmed and
		// clipped), not of the file, so the cohort key is derived the same way.
		const injectedHash = promptFingerprint(current.trim().slice(0, 4000));

		const rows = latestObservations(await readObservations(dir)).filter(
			(row) => row.toolCalls >= MIN_SESSION_CALLS,
		);
		const post = rows.filter((row) => row.promptHash === injectedHash && row.at >= run.appliedAt);
		// Until the promotion record carries a model (older records do not), fall
		// back to the model that actually ran under the new bytes. Mixing models
		// would compare two different brains.
		const model = run.model ?? modal(post.map((row) => row.model).filter((value): value is string => value !== undefined));
		const baseline = rows.filter(
			(row) =>
				row.at < run.appliedAt
				&& row.promptHash !== injectedHash
				&& (model === undefined || row.model === model),
		);
		const postMatched = model === undefined ? post : post.filter((row) => row.model === model);
		const baseStats = cohortStats(baseline);
		const postStats = cohortStats(postMatched);
		const context = { improvementId: run.improvementId, liveBytesMatch: true };

		if (postStats.sessions < REQUIRED_POST_SESSIONS) {
			return {
				...context,
				action: "insufficient",
				reason: `only ${postStats.sessions}/${REQUIRED_POST_SESSIONS} session(s) with the live prompt${model === undefined ? "" : ` on ${model}`}`,
				baseline: baseStats,
				post: postStats,
			};
		}
		if (baseStats.sessions < REQUIRED_BASELINE_SESSIONS || baseStats.toolCalls < REQUIRED_CALLS) {
			return {
				...context,
				action: "insufficient",
				reason: `baseline too small: ${baseStats.sessions} session(s), ${baseStats.toolCalls} call(s)`,
				baseline: baseStats,
				post: postStats,
			};
		}
		if (postStats.toolCalls < REQUIRED_CALLS) {
			return {
				...context,
				action: "insufficient",
				reason: `only ${postStats.toolCalls} call(s) under the live prompt`,
				baseline: baseStats,
				post: postStats,
			};
		}

		const pValue = fisherGreater(
			postStats.toolErrors,
			postStats.toolCalls - postStats.toolErrors,
			baseStats.toolErrors,
			baseStats.toolCalls - baseStats.toolErrors,
		);
		const lift = postStats.toolErrorRate - baseStats.toolErrorRate;
		const ratio = baseStats.toolErrorRate === 0
			? (postStats.toolErrorRate > 0 ? Number.POSITIVE_INFINITY : 0)
			: postStats.toolErrorRate / baseStats.toolErrorRate;
		const majority = postMatched.filter(
			(row) => row.toolErrors / Math.max(1, row.toolCalls) > baseStats.toolErrorRate,
		).length;
		const failures = [] as string[];
		if (lift < MIN_LIFT) failures.push(`lift ${(lift * 100).toFixed(1)}pp < ${(MIN_LIFT * 100).toFixed(0)}pp`);
		if (ratio < MIN_RATIO) failures.push(`ratio ${ratio.toFixed(2)} < ${MIN_RATIO}x`);
		if (pValue >= ALPHA) failures.push(`p ${pValue.toFixed(4)} >= ${ALPHA}`);
		if (majority < Math.ceil(postStats.sessions / 2)) failures.push(`only ${majority}/${postStats.sessions} sessions above baseline`);
		if (postStats.errorSessions < REQUIRED_ERROR_SESSIONS) failures.push(`${postStats.errorSessions} error session(s) < ${REQUIRED_ERROR_SESSIONS}`);
		// A prompt that *reduced* the outcome failure rate is not undone even if the
		// call-level metric wobbled: two metrics disagreeing is not a verdict.
		if (postStats.errorRate < baseStats.errorRate) failures.push("outcome error rate improved, so the metrics disagree");

		if (failures.length === 0) {
			return {
				...context,
				action: "rollback",
				reason: `tool-error rate ${(baseStats.toolErrorRate * 100).toFixed(1)}% → ${(postStats.toolErrorRate * 100).toFixed(1)}% on ${baseStats.toolCalls}/${postStats.toolCalls} calls (p=${pValue.toFixed(4)}, ${majority}/${postStats.sessions} sessions worse)`,
				baseline: baseStats,
				post: postStats,
				pValue,
			};
		}
		return {
			...context,
			action: "none",
			reason: `no degradation (${(baseStats.toolErrorRate * 100).toFixed(1)}% → ${(postStats.toolErrorRate * 100).toFixed(1)}% calls, ${(baseStats.errorRate * 100).toFixed(1)}% → ${(postStats.errorRate * 100).toFixed(1)}% sessions; ${failures.join(", ")})`,
			baseline: baseStats,
			post: postStats,
			pValue,
		};
	} catch (error) {
		return {
			action: "insufficient",
			reason: error instanceof Error ? error.message : String(error),
			baseline: EMPTY,
			post: EMPTY,
		};
	}
}

export interface PromptRegressionOutcome {
	rolledBack: boolean;
	reason: string;
	verdict: PromptRegressionVerdict;
}/**
 * Detect and undo the live prompt, or explain why nothing was done.
 *
 * The rollback goes through the same audited path as a manual one, so the applied
 * record, audit log and component backups stay the single source of truth. The
 * restored (rejected) bytes are recorded in `reverts.jsonl`, which is what stops
 * the next round from re-deriving the same text.
 */
export async function settlePromptRegression(options: {
	dir: string;
	cwd?: string;
	harness?: RsiHarnessConfig;
	now?: Date;
}): Promise<PromptRegressionOutcome> {
	const verdict = await detectPromptRegression(options.dir);
	if (verdict.action !== "rollback" || verdict.improvementId === undefined) {
		return { rolledBack: false, reason: verdict.reason, verdict };
	}
	const run = await appliedPromptRunById(options.dir, verdict.improvementId);
	const cwd = run?.cwd ?? options.cwd ?? process.cwd();
	const rolled = await rollbackHarnessRun({
		rsiDir: options.dir,
		improvementId: verdict.improvementId,
		cwd,
		...(options.harness === undefined ? {} : { harness: options.harness }),
	});
	if (!rolled.ok) {
		return { rolledBack: false, reason: `rollback failed: ${rolled.reason}`, verdict };
	}
	const at = options.now ?? new Date();
	try {
		const ledger = await readLedger(options.dir);
		await appendLedgerEntry(options.dir, {
			id: `revert-prompt-${verdict.improvementId}`.slice(0, 120),
			createdAt: at.toISOString(),
			round: nextRound(ledger),
			components: ["recall-prompt"],
			hypothesis: "",
			score: 0,
			deltaS: 0,
			deltaC: 0,
			accepted: false,
			reason: `real-session regression: ${verdict.reason}`,
		});
	} catch {
		// The bytes are restored; the ledger note is best-effort.
	}
	return { rolledBack: true, reason: verdict.reason, verdict };
}

/** Throttle state: the settle hook fires many times per session. */
export const PROMPT_WATCH_STATE = "prompt-watch-state.json";
/** At most one evaluation per quarter hour, or one per new observation. */
export const WATCH_INTERVAL_MS = 15 * 60 * 1000;

interface WatchState {
	lastCheckedAt?: string;
	observations?: number;
}

/**
 * Evaluate at most once per interval, and only when something new arrived.
 *
 * `agent_settled` fires on every turn, and the cohort comparison reads two files
 * and runs an exact test: doing that per settle would be pure waste, and a
 * rollback decided from the same unchanged data twice would be two ledger rows
 * for one fact.
 */
export async function maybeSettlePromptRegression(options: {
	dir: string;
	cwd?: string;
	harness?: RsiHarnessConfig;
	now?: Date;
	intervalMs?: number;
	force?: boolean;
}): Promise<PromptRegressionOutcome | undefined> {
	const now = options.now ?? new Date();
	const interval = options.intervalMs ?? WATCH_INTERVAL_MS;
	// Nothing is live, so there is nothing to check and nothing to write. This is
	// also what keeps a normal session's teardown clean: no promotion means no
	// state file appearing mid-shutdown.
	if (options.force !== true && (await latestAppliedPromptRun(options.dir)) === undefined) return undefined;
	const statePath = join(options.dir, PROMPT_WATCH_STATE);
	let state: WatchState = {};
	try {
		state = JSON.parse(await readFile(statePath, "utf8")) as WatchState;
	} catch {
		state = {};
	}
	// Count *settled sessions*, not raw rows: one session appends a cumulative
	// row on every settle, so the raw line count changes on every turn and used
	// to defeat this interval — re-reading both files and re-running the exact
	// test after each message. A new session is the new evidence the throttle
	// waits for; an in-progress session is re-judged when the interval elapses.
	const observations = latestObservations(await readObservations(options.dir)).length;
	if (options.force !== true && state.observations === observations) {
		const last = state.lastCheckedAt === undefined ? NaN : Date.parse(state.lastCheckedAt);
		if (Number.isFinite(last) && now.getTime() - last < interval) return undefined;
	}
	try {
		await writeFile(
			statePath,
			`${JSON.stringify({ lastCheckedAt: now.toISOString(), observations })}\n`,
			"utf8",
		);
	} catch {
		// A read-only data dir must not stop the check itself.
	}
	return settlePromptRegression({
		dir: options.dir,
		...(options.cwd === undefined ? {} : { cwd: options.cwd }),
		...(options.harness === undefined ? {} : { harness: options.harness }),
		now,
	});
}
