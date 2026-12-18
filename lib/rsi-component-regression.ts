/**
 * Real-session regression → rollback of a promoted Harness component that has
 * no dedicated detector yet.
 *
 * `rsi-regression` handles `skill` (attributed through reuse + graduation) and
 * `rsi-prompt-regression` handles `recall-prompt` (attributed through the hash
 * of the injected bytes). That left `project-rules`, `context`, `subagent` and
 * `tool-policy` with no way back: a promotion could make real sessions worse
 * and stay live until somebody rolled it back by hand.
 *
 * This closes that hop with an interrupted time series over the same
 * observations the two dedicated detectors use. Attribution is the promotion
 * time, not a per-component hash: these components have no single injected
 * section to fingerprint. The statistical rule stays conservative — four
 * conditions plus a session majority must agree before any bytes are restored,
 * and a human edit of any promoted component blocks the rollback.
 */
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { hashText } from "./pi-rsi/improve/skill-block.ts";
import { projectKey } from "./rsi-project-key.ts";
import { projectScopeCwds } from "./rsi-project-scope.ts";
import { appendLedgerEntry, nextRound, readLedger } from "./rsi-ledger.ts";
import { rollbackHarnessRun } from "./rsi-harness-improve.ts";
import type { RsiHarnessConfig } from "./rsi-harness-surface.ts";
import {
	ALPHA,
	cohortStats,
	fisherGreater,
	MIN_LIFT,
	MIN_RATIO,
	REQUIRED_BASELINE_SESSIONS,
	REQUIRED_CALLS,
	REQUIRED_ERROR_SESSIONS,
	REQUIRED_POST_SESSIONS,
	type CohortStats,
} from "./rsi-prompt-regression.ts";
import { latestObservations, readObservations } from "./rsi-session-watch.ts";

/** Same chatter filter as the prompt watcher; duplicated so this file stays standalone. */
const MIN_SESSION_CALLS = 4;
/** Components with a dedicated attribution path — this detector handles the rest. */
const DEDICATED = new Set(["skill", "recall-prompt"]);

export interface AppliedComponentRun {
	improvementId: string;
	appliedAt: string;
	cwd?: string;
	model?: string;
	components: Array<{ id: string; path: string; hash: string }>;
}

interface ComponentEntryLike {
	id?: unknown;
	path?: unknown;
	hash?: unknown;
}

interface AppliedRecordLike {
	id?: unknown;
	at?: unknown;
	cwd?: unknown;
	model?: unknown;
	components?: unknown;
}

function otherComponents(record: AppliedRecordLike): AppliedComponentRun["components"] | undefined {
	if (!Array.isArray(record.components)) return undefined;
	const components: AppliedComponentRun["components"] = [];
	for (const entry of record.components) {
		if (typeof entry !== "object" || entry === null) continue;
		const raw = entry as ComponentEntryLike;
		if (typeof raw.id !== "string" || DEDICATED.has(raw.id)) continue;
		if (typeof raw.path !== "string" || typeof raw.hash !== "string") continue;
		components.push({ id: raw.id, path: raw.path, hash: raw.hash });
	}
	return components.length > 0 ? components : undefined;
}

function recordComponents(value: unknown): Array<{ id: string; path?: string }> {
	if (!Array.isArray(value)) return [];
	const out: Array<{ id: string; path?: string }> = [];
	for (const entry of value) {
		if (typeof entry !== "object" || entry === null) continue;
		const raw = entry as { id?: unknown; path?: unknown };
		if (typeof raw.id !== "string") continue;
		out.push({ id: raw.id, ...(typeof raw.path === "string" ? { path: raw.path } : {}) });
	}
	return out;
}

function sameProject(left: string, right: string): boolean {
	return projectKey(left) === projectKey(right);
}

function isWithin(parent: string, child: string): boolean {
	const base = projectKey(parent);
	const target = projectKey(child);
	const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
	return target === base || target.startsWith(prefix);
}

function toComponentRun(parsed: AppliedRecordLike): AppliedComponentRun | undefined {
	if (typeof parsed.id !== "string") return undefined;
	if ("rolledBack" in parsed || "rolledBackAt" in parsed) return undefined;
	if (typeof parsed.at !== "string") return undefined;
	const components = otherComponents(parsed);
	if (components === undefined) return undefined;
	return {
		improvementId: parsed.id,
		appliedAt: parsed.at,
		components,
		...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
		...(typeof parsed.model === "string" && parsed.model.trim().length > 0 ? { model: parsed.model } : {}),
	};
}

/**
 * Newest live promotion that wrote at least one component without a dedicated
 * regression detector. A rolled-back run cannot undo a newer, working one.
 *
 * With a `cwd`, only promotions of *that* project (or legacy records that do
 * not say which project they came from) are eligible. The RSI data directory is
 * shared by every project, so without this a component promotion in project A
 * hid project B's live promotion from B's own detector, and B's sessions were
 * compared against A's files.
 */
export async function latestAppliedComponentRun(
	dir: string,
	options: { cwd?: string; cwdAliases?: readonly string[] } = {},
): Promise<AppliedComponentRun | undefined> {
	const root = join(dir, "improvements");
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return undefined;
	}
	const runs: AppliedComponentRun[] = [];
	for (const name of names) {
		let parsed: AppliedRecordLike;
		try {
			const raw: unknown = JSON.parse(await readFile(join(root, name, "applied.json"), "utf8"));
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
			parsed = raw as AppliedRecordLike;
		} catch {
			continue;
		}
		const run = toComponentRun(parsed);
		if (run !== undefined) runs.push(run);
	}
	const pool = options.cwd === undefined
		? runs
		: (() => {
				const aliases = [options.cwd as string, ...(options.cwdAliases ?? [])];
				const scoped = runs.filter(
					(run) => run.cwd !== undefined && aliases.some((alias) => sameProject(run.cwd as string, alias)),
				);
				return scoped.length > 0 ? scoped : runs.filter((run) => run.cwd === undefined);
			})();
	if (pool.length === 0) return undefined;
	pool.sort((left, right) => right.appliedAt.localeCompare(left.appliedAt));
	return pool[0];
}

/** The applied record named by a verdict, even if a newer promotion has since landed. */
async function appliedComponentRunById(dir: string, improvementId: string): Promise<AppliedComponentRun | undefined> {
	try {
		const raw: unknown = JSON.parse(await readFile(join(dir, "improvements", improvementId, "applied.json"), "utf8"));
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
		return toComponentRun(raw as AppliedRecordLike);
	} catch {
		return undefined;
	}
}

/**
 * Every live promotion's timestamp, regardless of which component it carried.
 * A component's post cohort must stop at the *next* promotion: a later
 * recall-prompt or skill promotion changes the same live sessions, and a plain
 * `at >= appliedAt` split would credit its failures to the component under test
 * and roll back an innocent change. The baseline likewise starts after the
 * previous promotion so the two cohorts differ by exactly this one intervention.
 *
 * Promotions in other projects only bound this project's cohort when they touch
 * bytes every project loads (`recall-prompt`, or a path outside the promoting
 * project's own directory such as the global skills root). A project-local edit
 * in project B never changed project A's live sessions.
 */
export async function appliedPromotionTimes(
	dir: string,
	options: { cwd?: string; cwdAliases?: readonly string[] } = {},
): Promise<Array<{ id: string; at: string }>> {
	const root = join(dir, "improvements");
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return [];
	}
	const out: Array<{ id: string; at: string }> = [];
	for (const name of names) {
		try {
			const raw: unknown = JSON.parse(await readFile(join(root, name, "applied.json"), "utf8"));
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
			const parsed = raw as AppliedRecordLike;
			if (typeof parsed.id !== "string" || typeof parsed.at !== "string") continue;
			if ("rolledBack" in parsed || "rolledBackAt" in parsed) continue;
			const aliases = [options.cwd, ...(options.cwdAliases ?? [])].filter((value): value is string => value !== undefined);
			if (options.cwd !== undefined && typeof parsed.cwd === "string" && !aliases.some((alias) => sameProject(parsed.cwd as string, alias))) {
				const components = recordComponents(parsed.components);
				const global = components.some((component) =>
					component.id === "recall-prompt" ||
					(component.path !== undefined && !isWithin(parsed.cwd as string, component.path)),
				);
				if (!global) continue;
			}
			out.push({ id: parsed.id, at: parsed.at });
		} catch {
			continue;
		}
	}
	return out;
}

export interface ComponentRegressionVerdict {
	/** `insufficient` means the loop cannot tell, not that the change was verified. */
	action: "none" | "rollback" | "insufficient";
	reason: string;
	baseline: CohortStats;
	post: CohortStats;
	improvementId?: string;
	pValue?: number;
	/** Every promoted component still hashes to the bytes this cohort measured. */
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

/** Never throws: this runs from the settle hook, where bookkeeping must be silent. */
export async function detectComponentRegression(
	dir: string,
	options: { cwd?: string; cwdAliases?: readonly string[] } = {},
): Promise<ComponentRegressionVerdict> {
	try {
		const scope = options.cwd === undefined ? [] : projectScopeCwds(dir, options.cwd);
		const run = await latestAppliedComponentRun(dir, {
			...options,
			...(options.cwd === undefined ? {} : { cwdAliases: scope }),
		});
		if (run === undefined) {
			return { action: "insufficient", reason: "no component promotion is live", baseline: EMPTY, post: EMPTY };
		}
		const project = run.cwd ?? options.cwd;
		if (project === undefined) {
			// Pooling every project's sessions to judge one promotion is never a
			// measurement of that project: refuse instead of blending cohorts.
			return {
				action: "insufficient",
				reason: "promotion and caller have no project scope; refusing to pool sessions across projects",
				baseline: EMPTY,
				post: EMPTY,
			};
		}
		const aliases = [project, ...scope];
		const context = { improvementId: run.improvementId };
		for (const component of run.components) {
			const current = await readFile(component.path, "utf8").catch(() => undefined);
			if (current === undefined || hashText(current) !== component.hash) {
				return {
					...context,
					action: "insufficient",
					reason: `component ${component.id} changed since this promotion; refusing to overwrite newer bytes`,
					baseline: EMPTY,
					post: EMPTY,
					liveBytesMatch: false,
				};
			}
		}

		// Interrupted time series: bound both cohorts by the promotions around
		// this one. Without the upper bound, a later prompt/skill promotion's bad
		// sessions land in `post` and this detector rolls back a component that
		// never caused them. With it, an intervening promotion simply makes the
		// window too short (→ insufficient), which is the safe answer.
		const promotions = await appliedPromotionTimes(
			dir,
			project === undefined ? {} : { cwd: project, cwdAliases: aliases },
		);
		const later = promotions.filter((entry) => entry.at > run.appliedAt).map((entry) => entry.at).sort();
		const earlier = promotions.filter((entry) => entry.at < run.appliedAt).map((entry) => entry.at).sort();
		const nextAt = later[0];
		const prevAt = earlier[earlier.length - 1];
		// Sessions from another project never loaded these components: including
		// them made the cohorts a blend of unrelated workspaces (and could roll
		// back a component because a different project's sessions failed).
		const rows = latestObservations(await readObservations(dir)).filter(
			(row) => row.toolCalls >= MIN_SESSION_CALLS
				&& (project === undefined
					|| (row.cwd !== undefined && aliases.some((alias) => sameProject(row.cwd as string, alias)))),
		);
		const postAll = rows.filter(
			(row) => row.at >= run.appliedAt && (nextAt === undefined || row.at < nextAt),
		);
		const model = run.model !== undefined && run.model.trim().length > 0
			? run.model
			: modal(postAll.map((row) => row.model).filter((value): value is string => value !== undefined));
		const baseline = rows.filter(
			(row) => row.at < run.appliedAt
				&& (prevAt === undefined || row.at >= prevAt)
				&& (model === undefined || row.model === model),
		);
		const post = model === undefined ? postAll : postAll.filter((row) => row.model === model);
		const baseStats = cohortStats(baseline);
		const postStats = cohortStats(post);
		const live = { ...context, liveBytesMatch: true };

		if (postStats.sessions < REQUIRED_POST_SESSIONS) {
			return {
				...live,
				action: "insufficient",
				reason: `only ${postStats.sessions}/${REQUIRED_POST_SESSIONS} session(s) with the promoted components${model === undefined ? "" : ` on ${model}`}`,
				baseline: baseStats,
				post: postStats,
			};
		}
		if (baseStats.sessions < REQUIRED_BASELINE_SESSIONS || baseStats.toolCalls < REQUIRED_CALLS) {
			return {
				...live,
				action: "insufficient",
				reason: `baseline too small: ${baseStats.sessions} session(s), ${baseStats.toolCalls} call(s)`,
				baseline: baseStats,
				post: postStats,
			};
		}
		if (postStats.toolCalls < REQUIRED_CALLS) {
			return {
				...live,
				action: "insufficient",
				reason: `only ${postStats.toolCalls} call(s) under the promoted components`,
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
		const majority = post.filter(
			(row) => row.toolErrors / Math.max(1, row.toolCalls) > baseStats.toolErrorRate,
		).length;
		const failures: string[] = [];
		if (lift < MIN_LIFT) failures.push(`lift ${(lift * 100).toFixed(1)}pp < ${(MIN_LIFT * 100).toFixed(0)}pp`);
		if (ratio < MIN_RATIO) failures.push(`ratio ${ratio.toFixed(2)} < ${MIN_RATIO}x`);
		if (pValue >= ALPHA) failures.push(`p ${pValue.toFixed(4)} >= ${ALPHA}`);
		if (majority < Math.ceil(postStats.sessions / 2)) failures.push(`only ${majority}/${postStats.sessions} sessions above baseline`);
		if (postStats.errorSessions < REQUIRED_ERROR_SESSIONS) failures.push(`${postStats.errorSessions} error session(s) < ${REQUIRED_ERROR_SESSIONS}`);
		if (postStats.errorRate < baseStats.errorRate) failures.push("outcome error rate improved, so the metrics disagree");

		if (failures.length === 0) {
			return {
				...live,
				action: "rollback",
				reason: `tool-error rate ${(baseStats.toolErrorRate * 100).toFixed(1)}% → ${(postStats.toolErrorRate * 100).toFixed(1)}% on ${baseStats.toolCalls}/${postStats.toolCalls} calls (p=${pValue.toFixed(4)}, ${majority}/${postStats.sessions} sessions worse)`,
				baseline: baseStats,
				post: postStats,
				pValue,
			};
		}
		return {
			...live,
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

export interface ComponentRegressionOutcome {
	rolledBack: boolean;
	reason: string;
	verdict: ComponentRegressionVerdict;
}

/** Detect and undo, through the same audited rollback path as a manual one. */
export async function settleComponentRegression(options: {
	dir: string;
	cwd?: string;
	harness?: RsiHarnessConfig;
	now?: Date;
}): Promise<ComponentRegressionOutcome> {
	const verdict = await detectComponentRegression(options.dir, options.cwd === undefined ? {} : { cwd: options.cwd });
	if (verdict.action !== "rollback" || verdict.improvementId === undefined) {
		return { rolledBack: false, reason: verdict.reason, verdict };
	}
	// Resolve the record the verdict names, not whatever is newest now: another
	// promotion landing between detect and settle must not supply this rollback's
	// cwd or component list.
	const run = await appliedComponentRunById(options.dir, verdict.improvementId);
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
			id: `revert-components-${verdict.improvementId}`.slice(0, 120),
			createdAt: at.toISOString(),
			round: nextRound(ledger),
			components: run?.components.map((component) => component.id) ?? [],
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

/** Cursor for the settle-time check; mirrors `prompt-watch-state.json`. */
export const COMPONENT_WATCH_STATE = "component-watch-state.json";
const INTERVAL_MS = 15 * 60 * 1000;

interface WatchState {
	lastCheckedAt?: string;
	observations?: number;
}

/** Throttled entry point: the settle hook fires on every turn. */
export async function maybeSettleComponentRegression(options: {
	dir: string;
	cwd?: string;
	harness?: RsiHarnessConfig;
	now?: Date;
	intervalMs?: number;
	force?: boolean;
}): Promise<ComponentRegressionOutcome | undefined> {
	const now = options.now ?? new Date();
	const scope = options.cwd === undefined ? [] : projectScopeCwds(options.dir, options.cwd);
	if (
		options.force !== true &&
		(await latestAppliedComponentRun(
			options.dir,
			options.cwd === undefined ? {} : { cwd: options.cwd, cwdAliases: scope },
		)) === undefined
	) return undefined;
	const statePath = join(options.dir, COMPONENT_WATCH_STATE);
	let state: WatchState = {};
	try {
		state = JSON.parse(await readFile(statePath, "utf8")) as WatchState;
	} catch {
		state = {};
	}
	// Count settled sessions, not raw rows (same reason as the prompt watcher):
	// cumulative rows from one session change the raw count every turn and would
	// bypass the interval on every settle.
	const observations = latestObservations(await readObservations(options.dir)).length;
	if (options.force !== true && state.observations === observations) {
		const last = state.lastCheckedAt === undefined ? NaN : Date.parse(state.lastCheckedAt);
		if (Number.isFinite(last) && now.getTime() - last < (options.intervalMs ?? INTERVAL_MS)) return undefined;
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
	return settleComponentRegression({
		dir: options.dir,
		...(options.cwd === undefined ? {} : { cwd: options.cwd }),
		...(options.harness === undefined ? {} : { harness: options.harness }),
		now,
	});
}
