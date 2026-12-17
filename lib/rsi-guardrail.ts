import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tokenizeProposal } from "./pi-rsi/improve/proposal.ts";
import { findManagedBlock } from "./pi-rsi/improve/skill-block.ts";
import type {
	GuardrailContext,
	GuardrailNoveltyCheck,
	GuardrailResult,
	GuardrailSurfaceCheck,
} from "./pi-rsi/improve/types.ts";

/**
 * R12 — declared mutation surface + guardrail (CheckSurface + Novelty).
 *
 * The vendored engine exposes a `deps.guardrail` hook (types.ts / gate.ts /
 * run.ts carry the recorded patches). The actual logic lives here, in fork glue,
 * so it is freely testable and never inflates the vendored diff:
 *
 *  - **CheckSurface** compares the *actual* baseline→candidate difference (not
 *    what the mutator claims) and verifies that everything outside the declared
 *    managed block is untouched. `replaceManagedBlock` normally guarantees this,
 *    but the check is a guardrail, not a trust assumption.
 *  - **Novelty** compares the candidate's managed-block body against recent
 *    candidates and skips near-duplicates, so repeated proposals do not burn
 *    the eval budget.
 */

export interface RsiSurfaceConfig {
	/** Only "managed-block" is supported today (the declared mutable surface). */
	kind?: "managed-block";
	/** Disable the outside-block check. Default false (strict). */
	allowOutsideChanges?: boolean;
}

export interface RsiNoveltyConfig {
	/** Opt-in near-duplicate rejection. Default false. */
	enabled?: boolean;
	/** Jaccard similarity at/above which a proposal is skipped. Default 0.95. */
	threshold?: number;
	/** How many recent candidates to compare against. Default 10. */
	window?: number;
}

export interface RsiGuardrailConfig {
	/** Master switch for the guardrail callback. Default true (CheckSurface). */
	enabled?: boolean;
	surface?: RsiSurfaceConfig;
	novelty?: RsiNoveltyConfig;
}

export interface ResolvedGuardrailConfig {
	enabled: boolean;
	surface: { kind: "managed-block"; allowOutsideChanges: boolean };
	novelty: { enabled: boolean; threshold: number; window: number };
}

function clampNumber(raw: unknown, min: number, max: number, fallback: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	return Math.min(max, Math.max(min, raw));
}

/** Fill defaults. Safe to call with a partially-sanitized config object. */
export function resolveGuardrailConfig(raw: RsiGuardrailConfig | undefined): ResolvedGuardrailConfig {
	return {
		enabled: raw?.enabled !== false,
		surface: {
			kind: "managed-block",
			allowOutsideChanges: raw?.surface?.allowOutsideChanges === true,
		},
		novelty: {
			enabled: raw?.novelty?.enabled === true,
			threshold: clampNumber(raw?.novelty?.threshold, 0, 1, 0.95),
			window: Math.trunc(clampNumber(raw?.novelty?.window, 1, 50, 10)),
		},
	};
}

function linesOf(text: string): string[] {
	return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Lines with the managed block removed — the "outside" of the declared surface. */
function outsideLines(text: string): string[] {
	const lines = linesOf(text);
	const block = findManagedBlock(text);
	if (block === undefined) return lines;
	return [...lines.slice(0, block.begin), ...lines.slice(block.end + 1)];
}

/** The managed-block body, or the whole text when there is no block. */
function blockBody(text: string): string {
	const block = findManagedBlock(text);
	if (block === undefined) return text;
	return linesOf(text).slice(block.begin + 1, block.end).join("");
}

function normalizeForCompare(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Only trailing whitespace/blank lines are normalized: `replaceManagedBlock`
 * appends a blank line when the baseline has no managed block, which is not a
 * real outside edit. Interior line edits are always detected.
 */
function normalizeOutside(lines: readonly string[]): string {
	return lines
		.map((line) => line.replace(/[ \t]+$/, ""))
		.join("")
		.replace(/\s+$/, "");
}

function diffLineCount(before: readonly string[], after: readonly string[]): number {
	let changed = 0;
	const max = Math.max(before.length, after.length);
	for (let index = 0; index < max; index += 1) {
		if ((before[index] ?? "") !== (after[index] ?? "")) changed += 1;
	}
	return changed;
}

/** Pure: verify the real diff stays inside the declared managed block. */
export function checkSurface(
	baselineText: string,
	candidateText: string,
	surface: ResolvedGuardrailConfig["surface"],
): GuardrailSurfaceCheck {
	if (surface.allowOutsideChanges) {
		return { ok: true, declared: "unrestricted", outsideChanges: 0 };
	}
	const before = outsideLines(baselineText);
	const after = outsideLines(candidateText);
	const ok = normalizeOutside(before) === normalizeOutside(after);
	return {
		ok,
		declared: "managed-block",
		outsideChanges: ok ? 0 : diffLineCount(before, after),
	};
}

function tokenSimilarity(a: string, b: string): number {
	if (normalizeForCompare(a) === normalizeForCompare(b)) return 1;
	const tokensA = new Set(tokenizeProposal(a));
	const tokensB = new Set(tokenizeProposal(b));
	let shared = 0;
	for (const token of tokensA) if (tokensB.has(token)) shared += 1;
	const union = tokensA.size + tokensB.size - shared;
	return union === 0 ? 0 : shared / union;
}

/** Pure: compare a candidate body against recent candidate bodies. */
export function noveltyCheck(
	candidateText: string,
	recent: readonly { id: string; text: string }[],
	novelty: ResolvedGuardrailConfig["novelty"],
): GuardrailNoveltyCheck {
	const body = blockBody(candidateText);
	let score = 0;
	let similarTo: string | undefined;
	for (const entry of recent) {
		const candidateScore = tokenSimilarity(body, blockBody(entry.text));
		if (candidateScore > score) {
			score = candidateScore;
			similarTo = entry.id;
		}
	}
	return {
		skipped: novelty.enabled && score >= novelty.threshold,
		score,
		...(similarTo === undefined ? {} : { similarTo }),
		threshold: novelty.threshold,
		compared: recent.length,
	};
}

/** Read recent candidates (newest first), excluding the run being evaluated. */
export async function recentCandidates(
	rsiDir: string,
	excludeId: string,
	window: number,
): Promise<Array<{ id: string; text: string }>> {
	let names: string[];
	try {
		names = await readdir(join(rsiDir, "improvements"));
	} catch {
		return [];
	}
	// Harness rounds live beside legacy ones under the same directory but use
	// `harness-<stamp>-<suffix>`. The vendored validator only knows `imp_*`, so
	// filtering through it made novelty blind to every harness candidate — the
	// default RRSI path. Accept both exact shapes here, never a loose path.
	const validId = /^(?:imp_[0-9]{14}_[0-9a-f]{8}|harness-[0-9]{12}-[0-9a-z]{4,8})$/;
	const valid = names
		.filter((name) => validId.test(name) && name !== excludeId)
		.sort()
		.reverse();
	const results: Array<{ id: string; text: string }> = [];
	for (const id of valid) {
		// Window counts *comparable* candidates: a run without candidate.md must
		// not consume a slot (it was e.g. an early rejection before preparation).
		if (results.length >= window) break;
		try {
			const text = await readFile(join(rsiDir, "improvements", id, "candidate.md"), "utf8");
			results.push({ id, text });
		} catch {
			// A run without a candidate.md is simply not comparable.
		}
	}
	return results;
}

/** Build the callback injected into `ImproveDeps.guardrail`. */
export function createGuardrail(
	config: ResolvedGuardrailConfig,
): (context: GuardrailContext) => Promise<GuardrailResult> {
	return async (context: GuardrailContext): Promise<GuardrailResult> => {
		const surface = checkSurface(context.baselineText, context.candidateText, config.surface);
		const recent = config.novelty.enabled
			? await recentCandidates(context.rsiDir, context.improvementId, config.novelty.window)
			: [];
		const novelty = noveltyCheck(context.candidateText, recent, config.novelty);
		const ok = surface.ok && !novelty.skipped;
		const reason = !surface.ok
			? `changes escaped the declared surface (${surface.outsideChanges} outside line(s))`
			: novelty.skipped
				? `near-duplicate of ${novelty.similarTo ?? "a recent candidate"} (score ${novelty.score.toFixed(2)} >= ${novelty.threshold})`
				: undefined;
		return {
			ok,
			...(reason === undefined ? {} : { reason }),
			surface,
			novelty,
		};
	};
}
