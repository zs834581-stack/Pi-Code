/**
 * Real-session regression → rollback of the skill version that caused it.
 *
 * The round already has a stop rule: the sealed holdout and the gate reject a
 * candidate that does not beat its baseline. What it cannot see is the world
 * *after* promotion — a skill that passed replay and then made real sessions
 * worse. Until now that evidence only moved an experience's weight, so a bad
 * version could sit in `.pi/skills` forever while the loop kept refining on top
 * of it.
 *
 * This module closes that hop. It looks at the only external signal the fork
 * records — a skill was read in a session that ended in `error` *and* penalised
 * one of the lessons that skill carries — and, when two distinct sessions agree,
 * restores the bytes the promotion replaced. Guards keep it from acting on noise:
 *
 *   - only the *latest* applied run is eligible, so a regression cannot undo a
 *     newer, working version;
 *   - the file on disk must still hash to what that run wrote, otherwise a
 *     human (or a newer round) has already changed it and a byte restore would
 *     destroy that work;
 *   - the session must implicate the skill's own graduated lesson, not merely
 *     have read it — an unrelated crash must not revert a good version;
 *   - two distinct failing sessions are required, and a single session counts
 *     once however many lessons it touched.
 *
 * The rollback itself is the same audited path the API exposes, so the applied
 * record, audit log and component backups stay the single source of truth. The
 * restored version's bytes are then refused for a week (`rsi-reverts`), which
 * is what stops the next round from re-deriving the change the world rejected.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hashText } from "./pi-rsi/improve/skill-block.ts";
import { nextRound, appendLedgerEntry, readLedger } from "./rsi-ledger.ts";
import { readLineage } from "./rsi-genealogy.ts";
import { readRecallEvents } from "./rsi-recall-log.ts";
import { readReuse } from "./rsi-reuse.ts";
import { liveGraduations, readGraduations } from "./rsi-graduation.ts";
import { rollbackHarnessRun } from "./rsi-harness-improve.ts";
import { blockInProject } from "./rsi-scope.ts";
import { effectiveProjectCwd, inProjectScope, projectScopeCwds } from "./rsi-project-scope.ts";
import type { RsiHarnessConfig } from "./rsi-harness-surface.ts";

/** Two independent failures: one is an unlucky session, two are a pattern. */
export const MIN_FAILED_SESSIONS = 2;

export interface AppliedSkillRun {
	improvementId: string;
	appliedAt: string;
	skillPath: string;
	/** Skill folder, the key `reuse.jsonl` records. */
	skill: string;
	/** Hash the run wrote, compared with what is on disk now. */
	hash: string;
	version?: number;
	/** Project the promotion ran in; absent on records written before it was kept. */
	cwd?: string;
}

interface AppliedRecordLike {
	id?: unknown;
	at?: unknown;
	cwd?: unknown;
	components?: unknown;
}

function skillComponent(record: AppliedRecordLike): { path: string; hash: string } | undefined {
	if (!Array.isArray(record.components)) return undefined;
	for (const entry of record.components) {
		if (typeof entry !== "object" || entry === null) continue;
		const raw = entry as Record<string, unknown>;
		const path = typeof raw.path === "string" ? raw.path : undefined;
		const hash = typeof raw.hash === "string" ? raw.hash : undefined;
		if (path === undefined || hash === undefined) continue;
		if (raw.id === "skill" || /[\\/]SKILL\.md$/i.test(path)) return { path, hash };
	}
	return undefined;
}

/**
 * The most recent promotion that wrote a skill and has not been rolled back.
 *
 * Reads every `improvements/<id>/applied.json` instead of `findLastApplied`,
 * because a harness record has no `skillPath` and the vendored reader rejects
 * it — the same reason the harness writes its own shape in the first place.
 * Only harness records carry a component list, and only those are eligible: the
 * legacy single-skill path keeps its own backup layout, which this module does
 * not pretend to understand.
 */
export async function latestAppliedSkillRun(
	dir: string,
	options: { cwd?: string; cwdAliases?: readonly string[] } = {},
): Promise<AppliedSkillRun | undefined> {
	const root = join(dir, "improvements");
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return undefined;
	}
	const runs: AppliedSkillRun[] = [];
	for (const name of names) {
		let parsed: AppliedRecordLike;
		try {
			const raw: unknown = JSON.parse(await readFile(join(root, name, "applied.json"), "utf8"));
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
			parsed = raw as AppliedRecordLike;
		} catch {
			continue;
		}
		if (parsed.id === undefined) continue;
		// Both markers: the harness path writes `rolledBack`, the vendored one
		// writes `rolledBackAt`.
		if ("rolledBack" in parsed || "rolledBackAt" in parsed) continue;
		const skill = skillComponent(parsed);
		if (skill === undefined) continue;
		const appliedAt = typeof parsed.at === "string" ? parsed.at : "";
		if (appliedAt.length === 0) continue;
		const folder = skill.path.split(/[\\/]/).filter((part) => part.length > 0);
		const parent = folder.length >= 2 ? folder[folder.length - 2] : undefined;
		if (parent === undefined) continue;
		runs.push({
			improvementId: String(parsed.id),
			appliedAt,
			skillPath: skill.path,
			skill: parent,
			hash: skill.hash,
			...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
		});
	}
	// The RSI directory is shared by every project. A newer skill promotion in
	// project B used to hide project A's live skill version from A's detector,
	// so A never auto-reverted its own bad version. Prefer this project's runs;
	// fall back to records that predate the `cwd` field.
	const pool = options.cwd === undefined
		? runs
		: (() => {
				const aliases = [options.cwd as string, ...(options.cwdAliases ?? [])];
				const scoped = runs.filter((run) => run.cwd !== undefined && inProjectScope(run.cwd, aliases));
				return scoped.length > 0 ? scoped : runs.filter((run) => run.cwd === undefined);
			})();
	if (pool.length === 0) return undefined;
	pool.sort((left, right) => right.appliedAt.localeCompare(left.appliedAt));
	const latest = pool[0];
	const lineage = await readLineage(dir).catch(() => undefined);
	const version = lineage?.nodes.find((node) => node.id === latest.improvementId)?.version;
	return version === undefined ? latest : { ...latest, version };
}

export interface RegressionFinding {
	run: AppliedSkillRun;
	/** Distinct sessions that read this skill and ended in `error`. */
	failedSessions: string[];
	/**
	 * Lessons this version graduated. Captured here because the rollback revokes
	 * them, and the scope note written afterwards needs the ids.
	 */
	lessons: string[];
}

/**
 * Sessions attributable to the current skill version.
 *
 * Three joins, in this order, because a byte restore needs better evidence than
 * a weight nudge:
 *   1. the skill folder appears in the session's transcript (`reuse.jsonl`), not
 *      merely "a skill existed" — and the read happened after this promotion;
 *   2. the session's recall record ended in `error`;
 *   3. that same record *penalised a lesson this skill graduated*.
 *
 * The third join is what stops an unrelated failure from reverting a good
 * version: a session can fail for a hundred reasons, but only a penalty on the
 * skill's own lesson says the skill was implicated. A version that cited no
 * lessons has no such evidence and is therefore never auto-reverted — the
 * conservative direction, since the gate already covers measured regressions.
 */
export async function detectSkillRegression(
	dir: string,
	options: { cwd: string; now?: Date; minFailedSessions?: number },
): Promise<RegressionFinding | undefined> {
	const scope = projectScopeCwds(dir, options.cwd);
	const run = await latestAppliedSkillRun(dir, { cwd: options.cwd, cwdAliases: scope });
	if (run === undefined) return undefined;
	const [reuse, recall, graduations] = await Promise.all([
		readReuse(dir).catch(() => []),
		readRecallEvents(dir).catch(() => []),
		readGraduations(dir).catch(() => []),
	]);
	const lessons = new Set(liveGraduations(graduations, { cwds: scope, skill: run.skill }).keys());
	if (lessons.size === 0) return undefined;
	const implicated = new Set(
		recall
			.filter((event) => event.outcome === "error" && event.sessionId !== undefined)
			.filter((event) => event.penalized.some((id) => lessons.has(id)))
			.map((event) => event.sessionId as string),
	);
	if (implicated.size === 0) return undefined;
	const sessions = new Set<string>();
	for (const use of reuse) {
		if (use.skill !== run.skill) continue;
		if (use.sessionId === undefined || !implicated.has(use.sessionId)) continue;
		if (use.at.length > 0 && use.at < run.appliedAt) continue;
		sessions.add(use.sessionId);
	}
	const min = Math.max(1, options.minFailedSessions ?? MIN_FAILED_SESSIONS);
	if (sessions.size < min) return undefined;
	return { run, failedSessions: [...sessions].sort(), lessons: [...lessons].sort() };
}

export interface RegressionOutcome {
	rolledBack: boolean;
	reason: string;
	finding?: RegressionFinding;
}

/**
 * Detect and undo the current version, or explain why nothing was done.
 *
 * Never throws: this runs on the unattended path, where a bookkeeping failure
 * must not become a failed improvement round.
 */
export async function settleSkillRegression(options: {
	dir: string;
	cwd: string;
	harness?: RsiHarnessConfig;
	minFailedSessions?: number;
	now?: Date;
}): Promise<RegressionOutcome> {
	try {
		const finding = await detectSkillRegression(options.dir, {
			cwd: options.cwd,
			...(options.minFailedSessions === undefined ? {} : { minFailedSessions: options.minFailedSessions }),
		});
		if (finding === undefined) return { rolledBack: false, reason: "no recurring reuse failure" };
		const current = await readFile(finding.run.skillPath, "utf8").catch(() => undefined);
		if (current === undefined) return { rolledBack: false, reason: `skill file missing: ${finding.run.skillPath}`, finding };
		if (hashText(current) !== finding.run.hash) {
			return {
				rolledBack: false,
				reason: "skill changed since this promotion; refusing to overwrite newer bytes",
				finding,
			};
		}
		const projectCwd = finding.run.cwd ?? effectiveProjectCwd(options.dir, options.cwd);
		const rolled = await rollbackHarnessRun({
			rsiDir: options.dir,
			improvementId: finding.run.improvementId,
			cwd: projectCwd,
			...(options.harness === undefined ? {} : { harness: options.harness }),
		});
		if (!rolled.ok) return { rolledBack: false, reason: `rollback failed: ${rolled.reason}`, finding };
		const at = options.now ?? new Date();
		const version = finding.run.version === undefined ? "?" : `v${finding.run.version}`;
		const reason = `auto-rollback ${version}: ${finding.failedSessions.length} session(s) read ${finding.run.skill} and failed (${finding.failedSessions.join(", ")})`;
		// Scope, not only bytes: a lesson that was penalised in these failures is
		// not offered in this project again. It stays in the global store — another
		// workspace may still profit from it, and one project's failure is not
		// evidence about the lesson's truth.
		await blockInProject(options.dir, {
			cwd: effectiveProjectCwd(options.dir, options.cwd),
			experienceIds: finding.lessons,
			reason,
			now: at,
		}).catch(() => []);
		try {
			const ledger = await readLedger(options.dir);
			await appendLedgerEntry(options.dir, {
				id: `revert-${finding.run.improvementId}`.slice(0, 120),
				createdAt: at.toISOString(),
				round: nextRound(ledger),
				components: ["skill"],
				hypothesis: "",
				score: 0,
				deltaS: 0,
				deltaC: 0,
				accepted: false,
				reason,
			});
		} catch {
			// The bytes are restored; the ledger note is best-effort.
		}
		return { rolledBack: true, reason, finding };
	} catch (error) {
		return { rolledBack: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/** Cursor for the settle-time check; mirrors `prompt-watch-state.json`. */
export const SKILL_WATCH_STATE = "skill-watch-state.json";
const SKILL_WATCH_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Settle-time entry point for the skill regression check.
 *
 * `settleSkillRegression` used to run only inside a writing improve round, so a
 * version the world had already rejected stayed in `.pi/skills` until somebody
 * started another round — which, without a schedule, could be days or never.
 * This is the same shape as `maybeSettlePromptRegression`: the cheap guards run
 * first (nothing live, nothing new since the last check), then the audited
 * rollback. Every guard inside `settleSkillRegression` still applies.
 */
export async function maybeSettleSkillRegression(options: {
	dir: string;
	cwd: string;
	harness?: RsiHarnessConfig;
	minFailedSessions?: number;
	now?: Date;
	intervalMs?: number;
	force?: boolean;
}): Promise<RegressionOutcome | undefined> {
	const now = options.now ?? new Date();
	// Nothing is live, so there is nothing to check and nothing to write.
	const scope = projectScopeCwds(options.dir, options.cwd);
	if (options.force !== true && (await latestAppliedSkillRun(options.dir, { cwd: options.cwd, cwdAliases: scope })) === undefined) return undefined;
	const statePath = join(options.dir, SKILL_WATCH_STATE);
	let state: { lastCheckedAt?: string; reuse?: number } = {};
	try {
		state = JSON.parse(await readFile(statePath, "utf8")) as typeof state;
	} catch {
		state = {};
	}
	// Reuse rows are the only live signal this check consumes, so their count is
	// what says "there is something new to judge". The settle hook is on the
	// critical path of every turn: without this it would re-read the logs and
	// re-run the joins after each one.
	const events = (await readReuse(options.dir).catch(() => [])).length;
	if (options.force !== true && state.reuse === events) {
		const last = state.lastCheckedAt === undefined ? NaN : Date.parse(state.lastCheckedAt);
		const interval = options.intervalMs ?? SKILL_WATCH_INTERVAL_MS;
		if (Number.isFinite(last) && now.getTime() - last < interval) return undefined;
	}
	try {
		await writeFile(statePath, `${JSON.stringify({ lastCheckedAt: now.toISOString(), reuse: events })}\n`, "utf8");
	} catch {
		// A read-only data dir must not stop the check itself.
	}
	return settleSkillRegression({
		dir: options.dir,
		cwd: options.cwd,
		...(options.harness === undefined ? {} : { harness: options.harness }),
		...(options.minFailedSessions === undefined ? {} : { minFailedSessions: options.minFailedSessions }),
		now,
	});
}
