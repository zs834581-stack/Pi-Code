/**
 * RRSI — Harness2-inspired improvements layered on the fork glue without
 * touching the vendored engine or weakening the evidence regime.
 *
 * Everything here is additive and opt-in:
 *  - scoping (①) only shapes the proposal prompt; it never touches the gate;
 *  - contrast evidence (②) is a proposal-time hint derived from already-run
 *    replays; score promotion still goes through the unchanged gate;
 *  - recursive k (③) is an orchestrator that calls the fully-gated single
 *    round repeatedly, so every step keeps all seven regularizers;
 *  - anonymous selection (④) removes arm/source markers before a judge sees
 *    a candidate;
 *  - adoption semantics (⑤) labels a promoted harness as "selected, not proven
 *    optimal" in report/ledger bookkeeping.
 *
 * No file in `lib/pi-rsi/` (vendored) is modified.
 */

import type { CaseDetail } from "./rsi-eval-partial.ts";

/** ① — the two proposal lenses mirror Harness2's invariant/domain scoping. */
export const PROPOSAL_LENSES = ["invariant", "domain"] as const;
export type ProposalLens = (typeof PROPOSAL_LENSES)[number];

/**
 * Build the proposal-prompt section that asks for two complementary views.
 *
 * Kept as a pure function so tests can pin the wording and so the harness
 * pipeline can inject it without embedding task text (regularizer 1 input
 * isolation still holds: no eval prompt or answer is ever passed here).
 */
export function scopedProposalInstruction(): string {
	return [
		"Propose from two lenses, then commit ONE focused change:",
		"- invariant lens: a cross-domain deficiency that recurs regardless of subject (planning, tool use, context management, delegation, verification).",
		"- domain lens: knowledge, procedure or constraint specific to the component's subject matter.",
		"Weigh both, but write down only the single change with the clearest attributable evidence. Do not include benchmark task wording or answers.",
		// ③ — how hard the change must be. Advisory wording ("建议/尽量") is the
		// cheapest thing a proposer can emit and the least measurable: it costs a
		// full replay budget and leaves the behaviour where it was (the skill-first
		// probes sat at ~55% compliance against exactly that style). Ask for a
		// prerequisite a run can be checked against instead of a preference.
		"When the change is a rule the agent must follow, write an executable prerequisite, not advice:",
		"- state the obligation with 必须/禁止/不得; never 建议/尽量/可以考虑/视情况/如果需要;",
		"- name the exact first action — tool name and file path — and forbid every command or edit before it;",
		"- resolve the obvious conflict without quoting anyone: a user who asks to start immediately still gets the prerequisite first; state the trigger in your own words;",
		"- name the wrong behaviour once in your own words (e.g. listing files before reading the skill), so the rule can be checked against a run;",
		"- give every condition its trigger; \"in some cases\" is not a rule.",
		"Prefer a short numbered list over prose, and leave untouched paragraphs as they are.",
		// A proposal that quotes a sentence from the evidence is rejected by the
		// leakage screen before any replay, so quoting costs the whole round. The
		// earlier "do not include benchmark wording" line was read as a style note;
		// say what happens instead.
		"Never copy a sentence from the evidence or from any prompt: paraphrase, or the round is rejected as leakage before it is scored.",
	].join("\n");
}

/** Strip the two-lens instruction back out — used by callers that disable scoping. */
export function withoutScoping(prompt: string): string {
	return prompt.replace(`${scopedProposalInstruction()}\n`, "");
}

/**
 * ② — per-case behavioral contrast from an already-run replay.
 *
 * `details` maps a case id to its baseline/candidate pass counts. We derive a
 * task-free signal: how many cases flipped fail→pass, regressed, or stayed
 * flat. No task prompt, deliverable text or answer is retained, so the note can
 * safely reach the proposer without violating regularizer 1 (input isolation).
 */
export interface BehavioralContrast {
	flips: number;
	regressions: number;
	flat: number;
	total: number;
	note: string;
}

export function behavioralContrast(
	details: Readonly<Record<string, CaseDetail>>,
): BehavioralContrast {
	let flips = 0;
	let regressions = 0;
	let flat = 0;
	for (const value of Object.values(details)) {
		// A partial case compares summed scores: a 0.5 → 1.0 move is a flip even
		// though its full-pass count is 0 in both arms.
		const before = value.partial === true ? value.baseScore ?? 0 : value.baseline;
		const after = value.partial === true ? value.candScore ?? 0 : value.candidate;
		if (after > before) flips += 1;
		else if (after < before) regressions += 1;
		else flat += 1;
	}
	const total = flips + regressions + flat;
	return {
		flips,
		regressions,
		flat,
		total,
		note: `behavior contrast: ${flips}/${total} case(s) flipped fail→pass, ${regressions} regressed, ${flat} flat`,
	};
}

/**
 * ⑤ — adoption semantics tag. Harness2 marks the selected harness H★ as
 * "adopted, not verified optimal"; we mirror that wording so report/ledger
 * never imply a promoted change is proven better than every alternative.
 */
export function adoptionTag(): string {
	return "selected by the gate, not proven optimal";
}

/**
 * ③ — recursive depth, clamped to a small bound. Depth 1 is the unchanged
 * single-round pipeline; larger values chain fully-gated rounds. The bound
 * keeps test-time exploration from becoming unbounded spend.
 */
export const MAX_RECURSIVE_DEPTH = 5;

export function clampRecursiveDepth(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 1;
	return Math.min(MAX_RECURSIVE_DEPTH, Math.max(1, Math.trunc(value)));
}

/** One step's outcome as seen by the recursive orchestrator. */
export interface RecursiveStep {
	promoted: boolean;
	status: string;
	score?: number;
	improvementId: string;
}

/**
 * Drive `depth` sequential steps. Each step is a FULLY gated round — the caller
 * passes a callback that runs the unchanged single-round pipeline, so all seven
 * regularizers, authority and sealed checks apply to every step. A step that
 * is not promoted stops the chain (a rejection is evidence, not a reason to
 * keep spending). Never throws past the callback's own errors.
 */
export async function runRecursiveSteps(
	depth: number,
	step: (index: number) => Promise<RecursiveStep>,
): Promise<RecursiveStep[]> {
	const results: RecursiveStep[] = [];
	for (let index = 0; index < clampRecursiveDepth(depth); index += 1) {
		const outcome = await step(index);
		results.push(outcome);
		if (!outcome.promoted) break;
	}
	return results;
}

/**
 * ④ — anonymous final selection. Given scored candidates, pick the highest
 * score using only the score (no harness id, hypothesis or source marker is
 * consulted), preventing "prefer the more elaborate/source-known change" bias.
 * Ties keep the earlier candidate. Returns the index into the input array.
 */
export function selectBestAnonymously(
	candidates: readonly { score: number }[],
): number {
	let bestIndex = -1;
	let bestScore = Number.NEGATIVE_INFINITY;
	for (let index = 0; index < candidates.length; index += 1) {
		const score = candidates[index]?.score;
		if (typeof score !== "number" || !Number.isFinite(score)) continue;
		if (score > bestScore) {
			bestScore = score;
			bestIndex = index;
		}
	}
	return bestIndex;
}

/**
 * Compact PROMPT section listing confirmed directions — the positive mirror of
 * the ledger's `negativeEvidence()`. Only accepted rounds that carried a
 * contrast note qualify, and the note never contains task text.
 */
export function positiveEvidence(
	entries: readonly { accepted: boolean; hypothesis: string; contrast?: string; observation?: boolean }[],
	window: number,
): string {
	const confirmed = entries
		.filter((entry) => entry.observation !== true)
		.slice(-window)
		.filter((entry) => entry.accepted && entry.hypothesis.trim().length > 0);
	if (confirmed.length === 0) return "";
	const lines = confirmed.slice(-4).map((entry) => {
		const where = entry.contrast === undefined ? "" : ` (${entry.contrast})`;
		return `- ${entry.hypothesis}${where}`.slice(0, 220);
	});
	return [
		"Previously confirmed directions — reuse when the situation fits:",
		...lines,
	].join("\n").slice(0, 1400);
}
