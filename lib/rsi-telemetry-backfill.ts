/**
 * Backfill recall/reuse telemetry from pi session transcripts.
 *
 * `recall.jsonl` and `reuse.jsonl` only gained a writer in the loop-closure
 * wave. Every injection before that point is recorded in the session as a
 * `rsi-usage` custom entry, which the live hook never re-reads — it walks the
 * *current* branch only. On a real store this left 427 injections, 105 usage
 * entries and zero adoption/reuse rows: the funnel looked dead even though the
 * events were on disk all along.
 *
 * This module is the one-time, auditable bridge. It is deliberately a pure
 * extraction plus an explicit apply step:
 *
 *  - extraction reads session jsonl and returns events; it never writes;
 *  - events are keyed by the session entry id, so a second pass is a no-op;
 *  - adoption is derived with the same `adoptedIds` rule the live hook uses,
 *    never invented — an errored or aborted run credits nothing;
 *  - `reuse.jsonl` is deliberately NOT backfilled: a transcript mentioning a
 *    SKILL.md path is not proof the skill was loaded, and inventing reuse rows
 *    would make the funnel look healthy on evidence it cannot support. The live
 *    hook keeps writing it from real tool reads;
 *  - applying rewrites `experience.jsonl` only for ids whose adoption count in
 *    the backfilled log exceeds the counter already stored, so re-running after
 *    a partial failure cannot double-credit.
 *
 * Nothing here touches `weight`: survival in a completed run is not proof a
 * lesson caused the success. The CLI defaults to --dry-run; --apply is explicit.
 */
import { mkdir, readFile, readdir } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { adoptedIds, appendRecallEvent, readRecallEvents, summarizeRecall, type RecallEvent, type RecallOutcome } from "./rsi-recall-log.ts";
import { experienceFilePath, loadExperiences, rewriteExperiences } from "./pi-rsi/store.ts";

export interface UsageRecord {
	entryId: string;
	sessionId?: string;
	at: string;
	ids: string[];
	outcome: RecallOutcome;
	penalized: string[];
}

export interface TelemetryBackfill {
	sessionsScanned: number;
	usageFound: number;
	recallAdded: number;
	adoptionCredited: number;
	events: RecallEvent[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function outcomeOf(value: unknown): RecallOutcome {
	return value === "completed" || value === "aborted" || value === "error" ? value : "unknown";
}

/** Read one session jsonl line by line; malformed lines are skipped, not fatal. */
export function usageFromSession(text: string, sessionId?: string): UsageRecord[] {
	const found: UsageRecord[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (entry.type !== "custom" || entry.customType !== "rsi-usage" || !isRecord(entry.data)) continue;
		const ids = strings(entry.data.ids);
		if (ids.length === 0) continue;
		const entryId = typeof entry.id === "string" ? entry.id : "";
		found.push({
			entryId,
			...(sessionId === undefined ? {} : { sessionId }),
			at: typeof entry.data.at === "string"
				? entry.data.at
				: typeof entry.timestamp === "string"
					? entry.timestamp
					: new Date().toISOString(),
			ids,
			outcome: outcomeOf(entry.data.outcome),
			penalized: strings(entry.data.penalized),
		});
	}
	return found;
}

async function walkSessions(root: string): Promise<Array<{ path: string; sessionId: string }>> {
	const out: Array<{ path: string; sessionId: string }> = [];
	const walk = async (dir: string): Promise<void> => {
	let entries: Dirent[];
	try {
		entries = (await readdir(dir, { withFileTypes: true })) as Dirent[];
	} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				const name = entry.name.replace(/\.jsonl$/, "");
				const sessionId = name.includes("_") ? name.slice(name.lastIndexOf("_") + 1) : "";
				out.push({ path, sessionId });
			}
		}
	};
	await walk(root);
	return out;
}

/**
 * Extract what the transcripts can prove. No writes and no state changes.
 * `sessionsDir` is resolved by the caller (default `<agentDir>/sessions`).
 */
export async function planBackfill(options: {
	rsiDir: string;
	sessionsDir: string;
}): Promise<TelemetryBackfill> {
	const files = await walkSessions(options.sessionsDir);
	const existing = await readRecallEvents(options.rsiDir);
	const logged = new Set(existing.flatMap((event) => event.entryId === undefined ? [] : [event.entryId]));

	const events: RecallEvent[] = [];
	let usageFound = 0;
	for (const file of files) {
		const text = await readFile(file.path, "utf8").catch(() => "");
		if (text.length === 0) continue;
		const usages = usageFromSession(text, file.sessionId || undefined);
		usageFound += usages.length;
		for (const usage of usages) {
			if (usage.entryId.length > 0 && logged.has(usage.entryId)) continue;
			const adopted = adoptedIds(usage.ids, usage.penalized, usage.outcome);
			events.push({
				at: usage.at,
				...(usage.sessionId === undefined ? {} : { sessionId: usage.sessionId }),
				...(usage.entryId.length === 0 ? {} : { entryId: usage.entryId }),
				ids: usage.ids,
				outcome: usage.outcome,
				penalized: usage.penalized,
				adopted,
			});
		}
	}
	events.sort((a, b) => a.at.localeCompare(b.at));

	const summary = summarizeRecall([...existing, ...events]);
	const list = await loadExperiences(experienceFilePath(options.rsiDir));
	const adoptionCredited = list.filter((experience) =>
		(summary.byId[experience.id]?.adopted ?? 0) > experience.stats.adopted,
	).length;

	return {
		sessionsScanned: files.length,
		usageFound,
		recallAdded: events.length,
		adoptionCredited,
		events,
	};
}

/** Apply a planned backfill. Idempotent: entry ids and reuse skills are deduped. */
export async function applyBackfill(options: {
	rsiDir: string;
	plan: TelemetryBackfill;
}): Promise<void> {
	const { rsiDir, plan } = options;
	await mkdir(rsiDir, { recursive: true });
	for (const event of plan.events) await appendRecallEvent(rsiDir, event);
	if (plan.adoptionCredited === 0) return;

	const events = await readRecallEvents(rsiDir);
	const summary = summarizeRecall(events);
	const file = experienceFilePath(rsiDir);
	const list = await loadExperiences(file);
	const updated = list.map((experience) => {
		const earned = summary.byId[experience.id]?.adopted ?? 0;
		return earned > experience.stats.adopted
			? { ...experience, stats: { ...experience.stats, adopted: earned } }
			: experience;
	});
	await rewriteExperiences(file, updated);
}
