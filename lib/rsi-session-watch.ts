/**
 * Session observations — one row per real session that says which harness bytes
 * it actually received, what it did with them, and how it ended.
 *
 * Both remaining holes in the closed loop were the same missing row. A promotion
 * writes `recall-prompt.md` and `before_agent_start` injects it, but nothing
 * recorded "session S ran with bytes H, made N tool calls, M of them failed, and
 * ended like this". So:
 *
 *   - `rsi-regression` could only see a *skill* promotion (it needs a skill path
 *     plus a `reuse.jsonl` row), which left a prompt-only promotion with no way
 *     back to the bytes it replaced;
 *   - "the promoted rule changed real behaviour" could only be asserted from
 *     replay, never observed in work.
 *
 * The row is deliberately cheap and content-free: counts, one boolean, and a
 * hash. It never stores prompt text or tool output, so it can be written on
 * every settle and still be safe to read back.
 *
 * `agent_settled` fires repeatedly inside one session, so a row is cumulative
 * and readers keep the last row per session (`latestObservations`). The same
 * shape is produced by `scripts/rsi-backfill-observations.mjs` from the host
 * transcripts: that is what gives a promotion a baseline cohort immediately
 * instead of an empty exam.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { inferOutcome, type TranscriptEntry } from "./pi-rsi/episode.ts";

export const SESSION_OBSERVATIONS_FILE = "session-observations.jsonl";

export type SessionOutcome = "completed" | "aborted" | "error" | "unknown";

export interface SessionObservation {
	/** When the observation was taken (last settle, or the transcript's last entry). */
	at: string;
	/** Absent when the host exposes no session id; such a row cannot be deduped. */
	sessionId?: string;
	cwd?: string;
	/** `provider/id`, so two models' sessions are never pooled. */
	model?: string;
	/** Hash of the exact harness bytes injected into this session. */
	promptHash?: string;
	turns: number;
	toolCalls: number;
	toolErrors: number;
	outcome: SessionOutcome;
	/**
	 * The first tool call of the session read a `skills/<name>/SKILL.md`.
	 *
	 * That is the one thing the promoted prompt can demand that is both
	 * unambiguous and observable: "the first tool call must read the project
	 * skill". It is a proxy for adherence, not for quality — a session can
	 * comply and still fail, which is why `outcome` and `toolErrors` are
	 * recorded beside it instead of being folded into it.
	 */
	compliance: boolean;
	source: "live" | "backfill";
}

interface EntryLike {
	type?: string;
	id?: string;
	message?: {
		role?: string;
		content?: unknown;
		toolName?: string;
		isError?: boolean;
		stopReason?: string;
	};
}

/** Hash of the bytes a session received — the join key to `applied.json`. */
export function promptFingerprint(injected: string): string {
	return createHash("sha256").update(injected, "utf8").digest("hex");
}

/**
 * What the session actually received, remembered across the settle.
 *
 * `before_agent_start` is the only place that knows the injected text; the
 * settle handler is the only place that knows the outcome. They are different
 * callbacks, so the hash is stashed here rather than re-read from disk at settle
 * time — a later round can rewrite the file mid-session, and re-reading would
 * attribute the session to bytes it never saw.
 *
 * Bounded on purpose: the map lives for the life of the process and must not
 * grow with the number of sessions the app has ever opened.
 */
const injectedPrompts = new Map<string, string>();
const INJECTED_CACHE_MAX = 64;

export function noteInjectedPrompt(sessionId: string, fingerprint: string): void {
	if (sessionId.length === 0 || fingerprint.length === 0) return;
	injectedPrompts.delete(sessionId);
	injectedPrompts.set(sessionId, fingerprint);
	while (injectedPrompts.size > INJECTED_CACHE_MAX) {
		const oldest = injectedPrompts.keys().next().value;
		if (oldest === undefined) break;
		injectedPrompts.delete(oldest);
	}
}

export function injectedPromptFor(sessionId: string): string | undefined {
	return injectedPrompts.get(sessionId);
}

const SKILL_PATH = /(?:^|[\\/])skills[\\/][^\\/]+[\\/]SKILL\.md/i;

function firstToolCall(entries: readonly EntryLike[]): { name: string; args: string } | undefined {
	for (const entry of entries) {
		const content = entry.message?.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (typeof block !== "object" || block === null) continue;
			const typed = block as { type?: string; name?: unknown; arguments?: unknown };
			if (typed.type !== "toolCall") continue;
			let args = "";
			try {
				args = typeof typed.arguments === "string" ? typed.arguments : JSON.stringify(typed.arguments ?? "");
			} catch {
				args = "";
			}
			return { name: String(typed.name ?? ""), args };
		}
	}
	return undefined;
}

export interface SessionSignals {
	turns: number;
	toolCalls: number;
	toolErrors: number;
	outcome: SessionOutcome;
	compliance: boolean;
}

/**
 * Count what a session did, from the session entries themselves.
 *
 * Only two facts are needed: how much work happened (so a three-message chat is
 * not compared with a 500-call refactor) and whether the first tool call
 * obeyed the promoted precondition. Outcome is delegated to the vendored
 * `inferOutcome` so the loop has one definition of "this run ended badly".
 */
export function summarizeSession(entries: readonly unknown[]): SessionSignals {
	const list: EntryLike[] = [];
	for (const entry of entries) {
		if (typeof entry === "object" && entry !== null) list.push(entry as EntryLike);
	}
	let turns = 0;
	let toolCalls = 0;
	let toolErrors = 0;
	for (const entry of list) {
		const message = entry.message;
		if (message === undefined) continue;
		if (message.role === "assistant") turns += 1;
		if (message.role === "toolResult" && message.isError === true) toolErrors += 1;
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (typeof block !== "object" || block === null) continue;
			if ((block as { type?: string }).type === "toolCall") toolCalls += 1;
		}
	}
	let outcome: SessionOutcome = "unknown";
	try {
		outcome = inferOutcome(list as unknown as TranscriptEntry[], false);
	} catch {
		// A malformed entry must not hide the counts that were already gathered.
	}
	const first = firstToolCall(list);
	return {
		turns,
		toolCalls,
		toolErrors,
		outcome,
		compliance: first !== undefined && first.name === "read" && SKILL_PATH.test(first.args),
	};
}

export async function observeSession(dir: string, observation: SessionObservation): Promise<void> {
	await mkdir(dir, { recursive: true });
	await appendFile(join(dir, SESSION_OBSERVATIONS_FILE), `${JSON.stringify(observation)}\n`, "utf8");
}

function asOutcome(value: unknown): SessionOutcome {
	return value === "completed" || value === "aborted" || value === "error" ? value : "unknown";
}

export async function readObservations(dir: string): Promise<SessionObservation[]> {
	const text = await readFile(join(dir, SESSION_OBSERVATIONS_FILE), "utf8").catch(() => "");
	const rows: SessionObservation[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Record<string, unknown>;
			if (typeof value.at !== "string") continue;
			rows.push({
				at: value.at,
				...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
				...(typeof value.cwd === "string" ? { cwd: value.cwd } : {}),
				...(typeof value.model === "string" ? { model: value.model } : {}),
				...(typeof value.promptHash === "string" ? { promptHash: value.promptHash } : {}),
				turns: typeof value.turns === "number" ? value.turns : 0,
				toolCalls: typeof value.toolCalls === "number" ? value.toolCalls : 0,
				toolErrors: typeof value.toolErrors === "number" ? value.toolErrors : 0,
				outcome: asOutcome(value.outcome),
				compliance: value.compliance === true,
				source: value.source === "backfill" ? "backfill" : "live",
			});
		} catch {
			// A torn line must not hide the rest of the history.
		}
	}
	return rows;
}

/**
 * One row per session, latest wins.
 *
 * Rows are cumulative within a session, so an earlier row is a prefix of a later
 * one. Sessions without an id cannot be deduped and are kept as-is: dropping
 * them would silently lose the only observation some hosts produce.
 */
export function latestObservations(rows: readonly SessionObservation[]): SessionObservation[] {
	const bySession = new Map<string, SessionObservation>();
	const anonymous: SessionObservation[] = [];
	for (const row of rows) {
		if (row.sessionId === undefined) {
			anonymous.push(row);
			continue;
		}
		const previous = bySession.get(row.sessionId);
		// "Latest wins" compares the timestamp, not file order: append order can
		// put an older backfilled row after a newer live one.
		if (previous === undefined || row.at >= previous.at) bySession.set(row.sessionId, row);
	}
	return [...bySession.values(), ...anonymous];
}
