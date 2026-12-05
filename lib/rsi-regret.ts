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

export interface CaseOutcome {
	id: string;
	/** Baseline passes for this case, 0..runs. */
	base: number;
	/** Candidate passes for this case, 0..runs. */
	cand: number;
}

/** Compact per-case outcome, safe to persist in the ledger (ids and counts only). */
export function caseOutcomes(
	details: Readonly<Record<string, { baseline: number; candidate: number }>>,
): CaseOutcome[] {
	return Object.entries(details)
		.map(([id, detail]) => ({ id, base: detail.baseline, cand: detail.candidate }))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The newest round that recorded per-case outcomes; older rounds predate the field. */
export function latestCaseOutcomes(entries: readonly { cases?: readonly CaseOutcome[] }[]): readonly CaseOutcome[] {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const cases = entries[index].cases;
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
 * Split one round's outcomes into the paper's two lists. The majority rule
 * matches `summarize()`, so a 1-of-3 dip is neither a win nor a regression.
 */
export function partitionRegret(cases: readonly CaseOutcome[], runs: number, limit = 6): RegretSplit {
	const threshold = Math.max(1, Math.ceil(runs / 2));
	const regressed: CaseOutcome[] = [];
	const unsolved: CaseOutcome[] = [];
	for (const item of cases) {
		const basePasses = item.base >= threshold;
		const candPasses = item.cand >= threshold;
		if (basePasses && !candPasses) regressed.push(item);
		else if (!basePasses && !candPasses) unsolved.push(item);
	}
	// Deepest loss first; ties keep the stable id order from `caseOutcomes`.
	regressed.sort((a, b) => b.base - b.cand - (a.base - a.cand));
	// Closest to flipping first: that is where a near-miss edit still pays.
	unsolved.sort((a, b) => b.cand - a.cand);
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
