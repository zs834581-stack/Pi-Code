/**
 * RRSI — selector-side evidence regime (fork glue).
 *
 * Everything here runs *before* a candidate is allowed to consume replay
 * budget or reach the promotion gate. The four checks correspond to RRSI
 * regularizers 1 (leakage), 2 (noise floor), 3 (cost-aware acceptance) and
 * 5 (annealed edit budget). All are pure except best-score persistence.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EvalTask } from "./pi-rsi/improve/types.ts";
import type { HarnessSettings } from "./rsi-harness-surface.ts";
import { checksOf } from "./rsi-eval-partial.ts";

/* ------------------------------------------------------------------ 1 leakage */

export interface LeakageVerdict {
	ok: boolean;
	matches: string[];
	reason?: string;
}

function quotedFragments(text: string, minLen: number): string[] {
	const found = text.match(/["'`]([^"'`\n]{4,200})["'`]/g) ?? [];
	return found.map((raw) => raw.slice(1, -1).trim()).filter((value) => value.length >= minLen);
}

/**
 * Literal text carried by a regex pattern.
 *
 * A pattern is a matcher, not a string. Adding it whole to the sensitive list
 * made the matcher itself "benchmark content": a plain-literal pattern like
 * `rsi_recall` then flagged a candidate for using the very word the case is
 * *about* — which is what a good candidate does — and the round was rejected
 * before a single replay ran.
 *
 * Only the literal runs survive, and they come out as single tokens: regex
 * syntax and token separators both break them, so ordinary vocabulary can no
 * longer become a sensitive string. Phrases stay covered where they are written
 * out in full — the case prompt and `reference` answers.
 */
function regexLiterals(pattern: string): string[] {
	const plain = pattern
		// Character classes and inline-flag groups are structure, never content.
		.replace(/\[[^\]]*\]/g, " ")
		.replace(/\(\?[a-zA-Z:]*\)?/g, " ")
		// Class escapes (`\s`, `\b`, `\d`, backreferences) are not text.
		.replace(/\\[sSdDwWbBnrtfv0-9]/g, " ")
		// Whatever metacharacters remain separate one literal run from the next.
		.replace(/[.*+?^${}()|$]/g, " ");
	return plain
		.split(/\s+/)
		.filter((token) => token.length > 0)
		.map((token) => token.replace(/\\(.)/g, "$1"));
}

/** High-signal strings that must never be copied into a candidate. */
export function sensitiveFragments(tasks: readonly EvalTask[], minLen: number): string[] {
	const out: string[] = [];
	const add = (value: string | undefined): void => {
		const text = (value ?? "").trim();
		if (text.length >= minLen) out.push(text);
	};
	for (const task of tasks) {
		add(task.id);
		// Every graded check is content, not just the conjunction: otherwise a
		// candidate could copy the second anchor from `checks` while the legacy
		// `check` view stays out of reach.
		for (const check of checksOf(task)) {
			if (check.type === "reference") add(check.answer);
			else if (check.type === "assert") {
				for (const value of check.contains ?? []) add(value);
				for (const value of check.notContains ?? []) add(value);
			} else if (check.type === "regex") {
				for (const value of regexLiterals(check.pattern)) add(value);
			} else if (check.type === "model_rubric") {
				for (const value of quotedFragments(check.rubric, minLen)) add(value);
			}
		}
		for (const value of quotedFragments(task.prompt, minLen)) add(value);
		for (const word of task.prompt.split(/\s+/)) {
			if (word.length >= 16 && /[^a-zA-Z\u4e00-\u9fa5]/.test(word)) add(word);
		}
	}
	return [...new Set(out)];
}

export const BENCHMARK_REDACTION = "[redacted:benchmark-wording]";

function escapeRegExp(text: string): string {
	return text
		.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		.replace(/\n/g, "\\n")
		.replace(/\r/g, "\\r")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

/**
 * Remove benchmark fragments from prompt-side evidence before a proposer sees
 * it. Uses the same `sensitiveFragments` list as the leakage screen so evidence
 * and guard cannot disagree about what is benchmark text; the guard itself is
 * unchanged. Returns the rewritten text and how many fragments were replaced.
 */
export function redactBenchmarkText(
	text: string,
	tasks: readonly EvalTask[],
	minLen: number,
): { text: string; redacted: number } {
	if (text.length === 0) return { text, redacted: 0 };
	const fragments = sensitiveFragments(tasks, minLen)
		.filter((fragment) => fragment.length > 0)
		.sort((left, right) => right.length - left.length);
	let out = text;
	let redacted = 0;
	for (const fragment of fragments) {
		const pattern = new RegExp(escapeRegExp(fragment), "gi");
		out = out.replace(pattern, () => {
			redacted += 1;
			return BENCHMARK_REDACTION;
		});
	}
	return { text: out, redacted };
}

function addedLines(before: string, after: string): string {
	const beforeSet = new Set(before.split(/\r?\n/).map((line) => line.trim()));
	return after
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0 && !beforeSet.has(line.trim()))
		.join("\n");
}

/** Reject benchmark-specific text before any scoring happens. */
export function screenLeakage(options: {
	baseline: Readonly<Record<string, string>>;
	candidate: Readonly<Record<string, string>>;
	tasks: readonly EvalTask[];
	settings: HarnessSettings;
}): LeakageVerdict {
	const { settings } = options;
	if (!settings.leakage.enabled) return { ok: true, matches: [] };
	const fragments = sensitiveFragments(options.tasks, settings.leakage.minMatchChars);
	const haystack = Object.keys(options.candidate)
		.map((id) => addedLines(options.baseline[id] ?? "", options.candidate[id] ?? ""))
		.join("\n")
		.toLowerCase();
	const matches = fragments.filter((fragment) => haystack.includes(fragment.toLowerCase()));
	return matches.length === 0
		? { ok: true, matches: [] }
		: { ok: false, matches: matches.slice(0, 5), reason: `candidate copies benchmark content: ${matches.slice(0, 3).join(" | ")}` };
}

/* ------------------------------------------------------------------ 2 noise floor */

export interface BestScore {
	score: number;
	improvementId: string;
	updatedAt: string;
	/** Measurement tuple the score was produced under (absent on legacy records). */
	identity?: ScoreIdentity;
}

/** The comparable part of a round identity; also stored on `best.json`. */
export interface ScoreIdentity {
	evalSetHash: string;
	gateConfigHash: string;
	judgeModel: string | null;
	runtime?: string;
}

export function sameScoreIdentity(
	left: ScoreIdentity | undefined,
	right: ScoreIdentity | undefined,
): boolean {
	if (left === undefined || right === undefined) return false;
	return left.evalSetHash === right.evalSetHash
		&& left.gateConfigHash === right.gateConfigHash
		&& left.judgeModel === right.judgeModel
		&& (left.runtime ?? "") === (right.runtime ?? "");
}

function parseScoreIdentity(value: unknown): ScoreIdentity | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw = value as Record<string, unknown>;
	if (
		typeof raw.evalSetHash !== "string"
		|| typeof raw.gateConfigHash !== "string"
		|| (typeof raw.judgeModel !== "string" && raw.judgeModel !== null)
	) return undefined;
	return {
		evalSetHash: raw.evalSetHash,
		gateConfigHash: raw.gateConfigHash,
		judgeModel: raw.judgeModel,
		...(typeof raw.runtime === "string" ? { runtime: raw.runtime } : {}),
	};
}

export const BEST_SCORE_FILE = "best.json";

export async function readBestScore(dir: string): Promise<BestScore | undefined> {
	try {
		const raw: unknown = JSON.parse(await readFile(join(dir, BEST_SCORE_FILE), "utf8"));
		if (typeof raw !== "object" || raw === null) return undefined;
		const value = raw as Record<string, unknown>;
		if (typeof value.score !== "number" || !Number.isFinite(value.score)) return undefined;
		const identity = parseScoreIdentity(value.identity);
		return {
			score: value.score,
			improvementId: typeof value.improvementId === "string" ? value.improvementId : "",
			updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
			...(identity === undefined ? {} : { identity }),
		};
	} catch {
		return undefined;
	}
}

export async function writeBestScore(dir: string, best: BestScore): Promise<void> {
	await mkdir(dir, { recursive: true });
	const path = join(dir, BEST_SCORE_FILE);
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify(best, null, 2)}\n`, "utf8");
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}

export function measureStddev(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
	const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
	return Math.sqrt(variance);
}

export interface NoiseVerdict {
	ok: boolean;
	floor: number;
	delta: number;
	/** What the floor was anchored to. `none` means no ratchet could be applied. */
	basis: "best" | "baseline" | "none";
	reason?: string;
}

/**
 * RRSI's S >= S* - delta: a chain of small regressions must not walk downhill.
 *
 * `bestScore` is the all-time best (`best.json`). On a store that never promoted
 * anything there is no S*, and falling back to *this round's* score made the
 * check vacuously true — `score >= score - delta` always holds — so item E of
 * the admission list was never actually enforced on a first or failed round.
 * The ratchet falls back to the baseline arm instead ("do not end below where
 * you started"), which is a real floor, and says which anchor it used.
 */
export function checkNoiseFloor(options: {
	score: number;
	bestScore: number | undefined;
	/** Fallback anchor when no best score exists yet. */
	baselineScore?: number;
	/** This round's measurement identity, when available. */
	identity?: ScoreIdentity;
	/** Identity recorded with `bestScore`; absent on legacy `best.json`. */
	bestIdentity?: ScoreIdentity;
	stddev: number;
	sigmas: number;
	settings: HarnessSettings;
	/** Control runs that actually completed. Absent means the caller did not measure them. */
	controlMeasured?: number;
	/** Control runs that were configured. Defaults to `settings.noise.controlRuns`. */
	controlConfigured?: number;
}): NoiseVerdict {
	const { settings } = options;
	if (!settings.noise.enabled) return { ok: true, floor: -Infinity, delta: 0, basis: "none" };
	const configured = options.controlConfigured ?? settings.noise.controlRuns;
	const measured = options.controlMeasured ?? configured;
	// A truncated loop yields 0/1 samples (σ = 0) or a partial σ that is too small.
	// Both make the floor weaker than a fully measured one, so neither may be
	// used to promote — report the round as unmeasured instead of scored.
	if (configured > 0 && measured < configured) {
		return {
			ok: false,
			floor: -Infinity,
			delta: Math.max(settings.noise.delta, options.sigmas * options.stddev),
			basis: "none",
			reason: `noise floor not measured: ${measured}/${configured} control run(s) completed (replay budget truncated)`,
		};
	}
	const delta = Math.max(settings.noise.delta, options.sigmas * options.stddev);
	// A historical best from a different measurement tuple (eval set, gate
	// config, judge, runtime) is not comparable to this score. Ignore it as a
	// ratchet and anchor to this round's baseline instead; the old champion is
	// still left on disk, never deleted.
	const comparableBest = options.bestScore !== undefined
		&& (options.identity === undefined || sameScoreIdentity(options.identity, options.bestIdentity))
		? options.bestScore
		: undefined;
	const best = comparableBest ?? options.baselineScore;
	if (best === undefined) {
		// Nothing to ratchet against: report it instead of pretending a pass.
		return { ok: true, floor: -Infinity, delta, basis: "none" };
	}
	const basis = comparableBest === undefined ? "baseline" : "best";
	const floor = best - delta;
	return options.score >= floor
		? { ok: true, floor, delta, basis }
		: {
				ok: false,
				floor,
				delta,
				basis,
				reason: `score ${options.score.toFixed(4)} below noise floor ${floor.toFixed(4)} (${basis === "best" ? "S*" : "baseline"} ${best.toFixed(4)} - ${delta.toFixed(4)})`,
			};
}

/* ------------------------------------------------------------------ 3 cost */

export interface CostVerdict {
	ok: boolean;
	deltaC: number;
	budget: number;
	reason?: string;
}

/**
 * Cost-aware acceptance: dC <= beta0 + beta1 * dS(%).
 * Units: dC = extra replay calls over the baseline arm; dS is in percentage
 * points, so beta1 is "extra calls allowed per percentage point of gain".
 */
export function checkCostAcceptance(options: {
	deltaS: number;
	actualCalls: number;
	baselineCalls: number;
	settings: HarnessSettings;
}): CostVerdict {
	const { settings } = options;
	const deltaC = Math.max(0, options.actualCalls - options.baselineCalls);
	const budget = settings.cost.beta0 + settings.cost.beta1 * Math.max(0, options.deltaS) * 100;
	if (!settings.cost.enabled || deltaC <= budget) return { ok: true, deltaC, budget };
	return {
		ok: false,
		deltaC,
		budget,
		reason: `cost ${deltaC} calls exceeds budget ${budget.toFixed(1)} for gain ${(options.deltaS * 100).toFixed(2)}%`,
	};
}

/* ------------------------------------------------------------------ 5 edit budget */

/** Count independent edit hunks across components — the attribution unit of bt. */
export function countEditedSections(
	baseline: Readonly<Record<string, string>>,
	candidate: Readonly<Record<string, string>>,
): { sections: number; perComponent: Record<string, number> } {
	const perComponent: Record<string, number> = {};
	let sections = 0;
	for (const id of new Set([...Object.keys(baseline), ...Object.keys(candidate)])) {
		const before = (baseline[id] ?? "").split(/\r?\n/).map((line) => line.trim());
		const after = (candidate[id] ?? "").split(/\r?\n/).map((line) => line.trim());
		const changed: number[] = [];
		const max = Math.max(before.length, after.length);
		for (let index = 0; index < max; index += 1) {
			if ((before[index] ?? "") !== (after[index] ?? "")) changed.push(index);
		}
		let hunks = 0;
		let previous = -10;
		for (const index of changed) {
			if (index - previous > 2) hunks += 1;
			previous = index;
		}
		perComponent[id] = hunks;
		sections += hunks;
	}
	return { sections, perComponent };
}

export interface EditBudgetVerdict {
	ok: boolean;
	limit: number;
	sections: number;
	reason?: string;
}

/** Cosine anneal from `base` edits down to `min`, so late runs stay attributable. */
export function editBudgetAt(round: number, settings: HarnessSettings): number {
	const { base, min, annealRounds } = settings.edits;
	const progress = Math.min(round, annealRounds) / annealRounds;
	const annealed = Math.ceil(base * (1 + Math.cos(Math.PI * progress)) / 2);
	return Math.max(min, annealed);
}

export function checkEditBudget(options: {
	baseline: Readonly<Record<string, string>>;
	candidate: Readonly<Record<string, string>>;
	round: number;
	settings: HarnessSettings;
}): EditBudgetVerdict {
	const { sections } = countEditedSections(options.baseline, options.candidate);
	const limit = editBudgetAt(options.round, options.settings);
	if (!options.settings.edits.enabled || sections <= limit) return { ok: true, limit, sections };
	return {
		ok: false,
		limit,
		sections,
		reason: `${sections} independent edit section(s) exceeds annealed budget ${limit} at round ${options.round}`,
	};
}

/* ------------------------------------------------------------------ combined */

export interface EvidenceVerdict {
	ok: boolean;
	leakage: LeakageVerdict;
	edits: EditBudgetVerdict;
	noise: NoiseVerdict;
	cost: CostVerdict;
	reasons: string[];
}

/** One call site, so no candidate can slip through a partially-wired pipeline. */
export function evaluateEvidence(options: {
	baseline: Readonly<Record<string, string>>;
	candidate: Readonly<Record<string, string>>;
	tasks: readonly EvalTask[];
	round: number;
	score: number;
	/** This run's baseline pass rate: dS is the gain over it, not over S*. */
	baselineScore: number;
	bestScore: number | undefined;
	stddev: number;
	sigmas: number;
	actualCalls: number;
	baselineCalls: number;
	settings: HarnessSettings;
	identity?: ScoreIdentity;
	bestIdentity?: ScoreIdentity;
	controlMeasured?: number;
	controlConfigured?: number;
}): EvidenceVerdict {
	const deltaS = options.score - options.baselineScore;
	const leakage = screenLeakage({
		baseline: options.baseline,
		candidate: options.candidate,
		tasks: options.tasks,
		settings: options.settings,
	});
	const edits = checkEditBudget({
		baseline: options.baseline,
		candidate: options.candidate,
		round: options.round,
		settings: options.settings,
	});
	const noise = checkNoiseFloor({
		score: options.score,
		bestScore: options.bestScore,
		baselineScore: options.baselineScore,
		stddev: options.stddev,
		sigmas: options.sigmas,
		settings: options.settings,
		...(options.identity === undefined ? {} : { identity: options.identity }),
		...(options.bestIdentity === undefined ? {} : { bestIdentity: options.bestIdentity }),
		...(options.controlMeasured === undefined ? {} : { controlMeasured: options.controlMeasured }),
		...(options.controlConfigured === undefined ? {} : { controlConfigured: options.controlConfigured }),
	});
	const cost = checkCostAcceptance({
		deltaS,
		actualCalls: options.actualCalls,
		baselineCalls: options.baselineCalls,
		settings: options.settings,
	});
	const reasons = [leakage.reason, edits.reason, noise.reason, cost.reason].filter(
		(value): value is string => value !== undefined,
	);
	return { ok: reasons.length === 0, leakage, edits, noise, cost, reasons };
}
