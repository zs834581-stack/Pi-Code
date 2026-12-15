/**
 * RRSI — directional regret for the proposer (GUARD, arXiv 2611.23476 §4.1).
 *
 * A measured round already knows, per case, how the baseline and the candidate
 * scored. Collapsing that into "wins: 0, regressions: 1" loses the distinction
 * the next proposal needs most: a case that *used to pass* and now fails is a
 * regression caused by the last edit, while a case that failed both times is a
 * gap the edit never addressed. The paper ranks the first above the second
 * (`Priority = Δ_hurt + Δ_gap`) and asks for a narrowed scope rather than a
 * deletion, because deleting a specialised fix trades one regression for a
 * forgotten capability.
 *
 * Everything here is prompt-side. The gate still decides promotion, and no
 * expectation text is ever emitted: only the question, as `failureEvidence`
 * already does.
 */

import { caseVerdict, type CaseDetail } from "./rsi-eval-partial.ts";

export interface CaseOutcome {
	id: string;
	/** Baseline full-pass runs for this case, 0..runs. */
	base: number;
	/** Candidate full-pass runs for this case, 0..runs. */
	cand: number;
	/**
	 * Summed per-run score for a partial case. Absent for binary cases, where
	 * `base`/`cand` already are the score. Kept optional so old ledger lines and
	 * old readers keep their exact meaning.
	 */
	baseScore?: number;
	candScore?: number;
}

/** Compact per-case outcome, safe to persist in the ledger (ids and counts only). */
export function caseOutcomes(details: Readonly<Record<string, CaseDetail>>): CaseOutcome[] {
	return Object.entries(details)
		.map(([id, detail]) => (
			detail.partial === true
				? {
						id,
						base: detail.baseline,
						cand: detail.candidate,
						baseScore: detail.baseScore ?? 0,
						candScore: detail.candScore ?? 0,
					}
				: { id, base: detail.baseline, cand: detail.candidate }
		))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The newest round that recorded per-case outcomes; older rounds predate the field. */
export function latestCaseOutcomes(
	entries: readonly { cases?: readonly CaseOutcome[]; observation?: boolean }[],
): readonly CaseOutcome[] {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		// An observation round (proposal-only / dry-run) was never promoted and
		// did not become the baseline the next round builds on.
		if (entry.observation === true) continue;
		const cases = entry.cases;
		if (cases !== undefined && cases.length > 0) return cases;
	}
	return [];
}

export interface RegretSplit {
	/** Passed at baseline, fails now: caused by the last edit. */
	regressed: CaseOutcome[];
	/** Failed before and after: a gap the last edit did not address. */
	unsolved: CaseOutcome[];
}

/**
 * Split one round's outcomes into the paper's two lists. Binary cases use the
 * same majority rule as `summarize()`; partial cases use the score rule from
 * `caseVerdict()`, so the ledger never calls a half-fixed case "unsolved".
 */
export function partitionRegret(cases: readonly CaseOutcome[], runs: number, limit = 6): RegretSplit {
	const regressed: CaseOutcome[] = [];
	const unsolved: CaseOutcome[] = [];
	const threshold = Math.max(1, Math.ceil(runs / 2));
	for (const item of cases) {
		const partial = item.baseScore !== undefined && item.candScore !== undefined;
		const detail: CaseDetail = partial
			? {
					baseline: item.base,
					candidate: item.cand,
					baseScore: item.baseScore,
					candScore: item.candScore,
					partial: true,
				}
			: { baseline: item.base, candidate: item.cand };
		const verdict = caseVerdict(detail, runs);
		if (verdict === "regression") {
			regressed.push(item);
			continue;
		}
		// "Unsolved" keeps its old meaning for a binary case: below the majority
		// rule on both arms. A 3→2 dip is neither a gap nor a regression.
		const below = partial
			? (item.baseScore ?? 0) < runs && (item.candScore ?? 0) < runs
			: item.base < threshold && item.cand < threshold;
		if (verdict === "flat" && below) unsolved.push(item);
	}
	// Deepest loss first; ties keep the stable id order from `caseOutcomes`.
	regressed.sort((a, b) => {
		const lostA = (a.baseScore ?? a.base) - (a.candScore ?? a.cand);
		const lostB = (b.baseScore ?? b.base) - (b.candScore ?? b.cand);
		return lostB - lostA;
	});
	// Closest to flipping first: that is where a near-miss edit still pays.
	unsolved.sort((a, b) => (b.candScore ?? b.cand) - (a.candScore ?? a.cand));
	const cap = Math.max(0, limit);
	const regressedCap = Math.min(cap, Math.max(1, Math.ceil(cap / 2)));
	return {
		regressed: regressed.slice(0, regressedCap),
		unsolved: unsolved.slice(0, cap - regressedCap),
	};
}

/**
 * Render the regret bundle for the proposer. Regressions come first and carry
 * the narrowing instruction; unresolved gaps follow without it, so the proposer
 * does not read an old gap as damage caused by its own last edit.
 */
export function regretEvidence(
	split: RegretSplit,
	prompts: ReadonlyMap<string, string>,
	limit = 6,
): string {
	const pick = (list: readonly CaseOutcome[]): string[] =>
		list
			.map((item) => prompts.get(item.id))
			.filter((prompt): prompt is string => typeof prompt === "string" && prompt.trim().length > 0)
			.map((prompt) => `- ${prompt.replace(/\s+/g, " ").trim().slice(0, 240)}`);
	const regressed = pick(split.regressed).slice(0, Math.max(0, limit));
	const unsolved = pick(split.unsolved).slice(0, Math.max(0, limit - regressed.length));
	if (regressed.length === 0 && unsolved.length === 0) return "";
	const sections: string[] = [];
	if (regressed.length > 0) {
		sections.push(
			[
				"Regressions caused by the last edit — highest priority. Narrow the rule that caused them with an explicit scope condition (\"only when ...\") instead of deleting the fix, and keep every rule this evidence does not implicate:",
				...regressed,
			].join("\n"),
		);
	}
	if (unsolved.length > 0) {
		sections.push(
			[
				"Still unsolved: failed before and after the last edit, so the edit did not address them. Lower priority than a regression:",
				...unsolved,
			].join("\n"),
		);
	}
	return sections.join("\n\n").slice(0, 1_600);
}
