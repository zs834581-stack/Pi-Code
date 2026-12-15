/**
 * Trigger ledger — one line every time a self-learning rule is considered.
 *
 * The unattended path had exactly one observable: `lastRunAt` in
 * `auto-learn-state.json`, which only moves when the rule *runs*. Everything
 * else — a cooldown in another project, a missing eval set, a disabled rule, a
 * dispatch error — collapsed into the word "guardrail" in a status field, and
 * "the trigger has not fired since 12-03" could not be told apart from "the
 * trigger is broken". That is a loop you cannot audit and therefore cannot
 * trust.
 *
 * So every consideration is recorded, including the ones that did nothing. The
 * file is small, append-only, and rotated by size: it answers "why not" and
 * "when last", which is the whole point.
 */
import { appendFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const AUTOLEARN_EVENTS_FILE = "auto-learn-events.jsonl";

/** Rotate once the log is large enough that reading it in a status call hurts. */
const MAX_BYTES = 512 * 1024;
/**
 * Lines kept after rotation. Sized so the kept file is comfortably under
 * `MAX_BYTES` (a row is a few hundred bytes): keeping exactly `MAX_BYTES` worth
 * would rotate again on the very next event.
 */
const KEEP_LINES = 800;

export type AutoLearnEventDecision = "ran" | "guardrail" | "disabled" | "error";

export interface AutoLearnEvent {
	at: string;
	ruleId: string;
	action: string;
	/** `task_complete` | `session_end` (the lifecycle hook that fired). */
	trigger: string;
	cwd?: string;
	decision: AutoLearnEventDecision;
	/**
	 * The rule's own reason, when it did not run: `cooldown` / `daily-cap` /
	 * `no-evals` / `disabled`, plus a dispatch error message for `error`.
	 */
	reason?: string;
	/** Minutes since the previous run, when a cooldown was evaluated. */
	elapsedMin?: number;
	/** Minutes left in the cooldown, when `reason === "cooldown"`. */
	waitMin?: number;
	/** Outcome of a run, collapsed to the same status the panel shows. */
	status?: string;
	summary?: string;
	/** Promotion/round id, when the action produced one. */
	roundId?: string;
}

export function autoLearnEventsPath(dir: string): string {
	return join(dir, AUTOLEARN_EVENTS_FILE);
}

/** Keep the log bounded without losing the recent history that matters. */
async function rotateIfLarge(path: string): Promise<void> {
	let bytes: number;
	try {
		bytes = (await stat(path)).size;
	} catch {
		return;
	}
	if (bytes <= MAX_BYTES) return;
	const text = await readFile(path, "utf8").catch(() => "");
	const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
	if (lines.length <= KEEP_LINES) return;
	const kept = `${lines.slice(-KEEP_LINES).join("\n")}\n`;
	// Overwrite, never append: a `.rotating` file left by a crash mid-rotation
	// would otherwise be kept in front of the new tail, duplicating old lines.
	await writeFile(`${path}.rotating`, kept, "utf8");
	await rename(`${path}.rotating`, path).catch(() => undefined);
}

export async function recordAutoLearnEvent(dir: string, event: AutoLearnEvent): Promise<void> {
	await mkdir(dir, { recursive: true });
	const path = autoLearnEventsPath(dir);
	await rotateIfLarge(path);
	await appendFile(path, `${JSON.stringify(event)}\n`, "utf8");
}

function asDecision(value: unknown): AutoLearnEventDecision {
	return value === "ran" || value === "guardrail" || value === "disabled" || value === "error" ? value : "error";
}

export async function readAutoLearnEvents(dir: string): Promise<AutoLearnEvent[]> {
	const text = await readFile(autoLearnEventsPath(dir), "utf8").catch(() => "");
	const events: AutoLearnEvent[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Record<string, unknown>;
			if (typeof value.at !== "string" || typeof value.ruleId !== "string") continue;
			events.push({
				at: value.at,
				ruleId: value.ruleId,
				action: typeof value.action === "string" ? value.action : "?",
				trigger: typeof value.trigger === "string" ? value.trigger : "?",
				...(typeof value.cwd === "string" ? { cwd: value.cwd } : {}),
				decision: asDecision(value.decision),
				...(typeof value.reason === "string" ? { reason: value.reason } : {}),
				...(typeof value.elapsedMin === "number" ? { elapsedMin: value.elapsedMin } : {}),
				...(typeof value.waitMin === "number" ? { waitMin: value.waitMin } : {}),
				...(typeof value.status === "string" ? { status: value.status } : {}),
				...(typeof value.summary === "string" ? { summary: value.summary } : {}),
				...(typeof value.roundId === "string" ? { roundId: value.roundId } : {}),
			});
		} catch {
			// A torn line must not hide the rest of the history.
		}
	}
	return events;
}

export interface RuleTriggerSummary {
	ruleId: string;
	lastFiredAt?: string;
	lastRanAt?: string;
	lastSkippedAt?: string;
	lastSkippedReason?: string;
	/** Considerations in the trailing 7 days, by decision. */
	last7d: { ran: number; guardrail: number; disabled: number; error: number };
}

/**
 * What the status report needs to answer "is this rule alive".
 *
 * "Never ran" and "skipped 40 times because another project held the cooldown"
 * are different facts; a single timestamp cannot express either.
 */
export function summarizeRuleTriggers(events: readonly AutoLearnEvent[], now: Date): RuleTriggerSummary[] {
	const weekAgo = now.getTime() - 7 * 24 * 60 * 60 * 1000;
	const byRule = new Map<string, RuleTriggerSummary>();
	for (const event of events) {
		const summary = byRule.get(event.ruleId) ?? {
			ruleId: event.ruleId,
			last7d: { ran: 0, guardrail: 0, disabled: 0, error: 0 },
		};
		const at = new Date(event.at).getTime();
		if (Number.isFinite(at) && at >= weekAgo) summary.last7d[event.decision] += 1;
		if (summary.lastFiredAt === undefined || event.at > summary.lastFiredAt) summary.lastFiredAt = event.at;
		if (event.decision === "ran") {
			if (summary.lastRanAt === undefined || event.at > summary.lastRanAt) summary.lastRanAt = event.at;
		} else if (summary.lastSkippedAt === undefined || event.at > summary.lastSkippedAt) {
			summary.lastSkippedAt = event.at;
			summary.lastSkippedReason = event.reason ?? event.decision;
		}
		byRule.set(event.ruleId, summary);
	}
	return [...byRule.values()].sort((left, right) => left.ruleId.localeCompare(right.ruleId));
}
