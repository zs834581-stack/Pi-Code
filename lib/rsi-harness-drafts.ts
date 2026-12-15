/**
 * Near-miss drafts as proposer context.
 *
 * The evidence regime only ever records a proposal as accepted or rejected, so a
 * candidate that won one case and lost nothing — but fell short of the gain bar
 * — leaves no trace in the next round's prompt. The proposer then rewrites from
 * the current baseline, which for an empty component means starting from nothing
 * every single round; that is why 36 rounds of `recall-prompt` edits never
 * accumulated.
 *
 * This module extracts those near misses and hands their text back as positive
 * evidence. It deliberately carries no eval-task text (input isolation stays
 * intact): only the hypothesis, the gate reason and the previous draft body.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { LedgerEntry } from "./rsi-ledger.ts";

export interface NearMissDraft {
	id: string;
	round: number;
	components: string[];
	reason: string;
}

/** A gate reason that shows measurable progress but no promotion. */
const WINS = /wins:\s*(\d+)\s*<\s*\d+/;
const REGRESSIONS = /regressions:\s*(\d+)\s*>/;
const POSITIVE_GAIN = /no measurable gain \(\+([0-9.]+)%\)/;

/**
 * Rounds worth continuing rather than restarting: at least one case flipped in
 * the candidate's favour, nothing regressed, and the gate still refused. A round
 * that merely failed to load, timed out or ran dry is excluded — those carry no
 * direction to continue.
 */
export function nearMissDrafts(entries: readonly LedgerEntry[], window: number, limit = 3): NearMissDraft[] {
	const picked: NearMissDraft[] = [];
	// An observation round was never measured against a gate: its "close" wording
	// cannot be continued, so keep it out of the window as well as out of stats.
	const measured = entries.filter((entry) => entry.observation !== true);
	for (const entry of measured.slice(-window)) {
		if (entry.accepted) continue;
		if (entry.hypothesis.trim().length === 0) continue;
		const reason = entry.reason.trim();
		const regressions = REGRESSIONS.exec(reason);
		if (regressions !== null && Number(regressions[1]) > 0) continue;
		const wins = WINS.exec(reason);
		const gain = POSITIVE_GAIN.exec(reason);
		const wonAtLeastOne = wins !== null && Number(wins[1]) >= 1;
		const gainedSomething = gain !== null && Number(gain[1]) > 0;
		if (!wonAtLeastOne && !gainedSomething) continue;
		picked.push({
			id: entry.id,
			round: entry.round,
			components: [...entry.components],
			reason,
		});
	}
	return picked.slice(-limit);
}

/**
 * Read the drafts and format them for the proposer. A draft file that vanished
 * is skipped: the ledger entry alone still tells the proposer which direction
 * was close, it just cannot quote the body.
 */
export async function nearMissEvidence(
	dir: string,
	entries: readonly LedgerEntry[],
	window: number,
	options: { limit?: number; excerptChars?: number } = {},
): Promise<{ text: string; drafts: NearMissDraft[] }> {
	const drafts = nearMissDrafts(entries, window, options.limit ?? 3);
	if (drafts.length === 0) return { text: "", drafts };
	const excerptChars = options.excerptChars ?? 700;
	const lines: string[] = [];
	for (const draft of drafts) {
		let body = "";
		try {
			body = await readFile(join(dir, "improvements", draft.id, "candidate.md"), "utf8");
		} catch {
			body = "";
		}
		const condensed = body.replace(/\s+/g, " ").trim().slice(0, excerptChars);
		const where = draft.components.length > 0 ? draft.components.join("+") : "bundle";
		lines.push(
			`- [${where}] round ${draft.round}: ${draft.reason}${condensed.length > 0 ? `\n  draft: ${condensed}` : ""}`,
		);
	}
	return {
		drafts,
		text: [
			"Previous drafts that nearly passed — continue from the closest one instead of rewriting from scratch:",
			...lines,
		].join("\n").slice(0, 2_400),
	};
}
