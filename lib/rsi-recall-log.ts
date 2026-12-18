/**
 * Recall attribution — the missing foreign key between "an experience was
 * injected" and "the run that received it".
 *
 * The vendored extension already knows both facts when a turn settles: which
 * ids it injected, which of them it penalised, and how the run ended. It writes
 * that as a session entry (`rsi-usage`), which is visible to the chat UI and to
 * nothing else. So `stats.injected` and `stats.failed` accumulated while
 * `stats.adopted` had no writer at all: the conversion ratio the settings panel
 * renders was structurally 0.
 *
 * This module turns the session entry into an append-only log under the RSI data
 * directory, and derives the only adoption signal the runtime can honestly
 * support: an experience that was injected, was not penalised, and whose run
 * completed. That is "not refuted by this run", not "caused the success" — the
 * difference is recorded in the field name (`adopted`) and in this comment rather
 * than being mistaken for causality.
 *
 * Keeping the log outside the session means an experience can be asked, later,
 * which runs it appeared in — the question the weight/stats counters alone could
 * never answer.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Experience } from "./pi-rsi/types.ts";
import { withStoreLock } from "./pi-rsi/lock.ts";

export const RECALL_FILE = "recall.jsonl";

export type RecallOutcome = "completed" | "aborted" | "error" | "unknown";

export interface RecallEvent {
	at: string;
	/** Session the injection happened in, when the host exposes one. */
	sessionId?: string;
	/** Session entry id, so the same run is never logged twice. */
	entryId?: string;
	ids: readonly string[];
	outcome: RecallOutcome;
	penalized: readonly string[];
	/** Injected, unpenalised, run completed. Not evidence of causation. */
	adopted: readonly string[];
}

export function recallPath(dir: string): string {
	return join(dir, RECALL_FILE);
}

/**
 * Adoption is the complement of refutation, restricted to runs that finished.
 * An aborted or errored run says nothing about whether the advice was usable, so
 * it must not credit anything.
 */
export function adoptedIds(
	ids: readonly string[],
	penalized: readonly string[],
	outcome: RecallOutcome,
): string[] {
	if (outcome !== "completed") return [];
	const refuted = new Set(penalized);
	return ids.filter((id) => !refuted.has(id));
}

export async function appendRecallEvent(dir: string, event: RecallEvent): Promise<void> {
	await withStoreLock(dir, async () => {
		await mkdir(dir, { recursive: true });
		await appendFile(recallPath(dir), `${JSON.stringify(event)}\n`, "utf8");
	});
}

export async function readRecallEvents(dir: string): Promise<RecallEvent[]> {
	let text: string;
	try {
		text = await readFile(recallPath(dir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const events: RecallEvent[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Partial<RecallEvent>;
			if (!Array.isArray(value.ids)) continue;
			events.push({
				at: typeof value.at === "string" ? value.at : "",
				...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
				...(typeof value.entryId === "string" ? { entryId: value.entryId } : {}),
				ids: value.ids.filter((id): id is string => typeof id === "string"),
				outcome: value.outcome === "completed" || value.outcome === "aborted" || value.outcome === "error"
					? value.outcome
					: "unknown",
				penalized: Array.isArray(value.penalized)
					? value.penalized.filter((id): id is string => typeof id === "string")
					: [],
				adopted: Array.isArray(value.adopted) ? value.adopted.filter((id): id is string => typeof id === "string") : [],
			});
		} catch {
			// A torn line from a crash must not hide the rest of the history.
		}
	}
	return events;
}

export interface RecallSummary {
	runs: number;
	injected: number;
	adopted: number;
	byId: Record<string, { injected: number; adopted: number; refuted: number }>;
}

/** Per-experience counts; the log is the authority, not the mutable weight. */
export function summarizeRecall(events: readonly RecallEvent[]): RecallSummary {
	const byId: RecallSummary["byId"] = {};
	let injected = 0;
	let adopted = 0;
	const bump = (id: string) => {
		byId[id] ??= { injected: 0, adopted: 0, refuted: 0 };
		return byId[id];
	};
	for (const event of events) {
		for (const id of event.ids) {
			bump(id).injected += 1;
			injected += 1;
		}
		for (const id of event.adopted) {
			bump(id).adopted += 1;
			adopted += 1;
		}
		for (const id of event.penalized) bump(id).refuted += 1;
	}
	return { runs: events.length, injected, adopted, byId };
}

/**
 * Give the dead counter a writer.
 *
 * Weight is deliberately untouched: survival in a completed run is a weaker
 * signal than an explicit good verdict, and promoting weight for it would make
 * "was injected often" look like "worked well".
 */
export function applyAdoption(list: readonly Experience[], ids: readonly string[]): Experience[] {
	if (ids.length === 0) return [...list];
	const target = new Set(ids);
	return list.map((experience) =>
		target.has(experience.id)
			? { ...experience, stats: { ...experience.stats, adopted: experience.stats.adopted + 1 } }
			: experience,
	);
}
