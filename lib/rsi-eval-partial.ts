/**
 * P2a — partial-credit eval contract (GUARD, arXiv 2611.23476 §4.2) — fork layer.
 *
 * A case with two independent assertions used to be all-or-nothing: a candidate
 * that fixed one of them scored 0, exactly like one that fixed neither, so a
 * baseline that was already fully passing had no gradient left. This module
 * scores a case as "how many of its `checks` passed", and exposes the two
 * verdict rules the gate needs.
 *
 * Everything lives outside `lib/pi-rsi/` on purpose: that tree is a verbatim
 * upstream copy with per-file patches (`UPSTREAM.md`), and its `validateTask()`
 * rebuilds the known keys, silently dropping any `checks` field. The field is
 * therefore mounted by the fork loader (`rsi-eval-ingest.ts`) *after* the
 * vendored validation, and `check` stays required and equal to the conjunction
 * of `checks`, so every legacy reader keeps today's binary semantics.
 *
 * Only `assert` checks are allowed in `checks`: `regex`/`reference`/
 * `model_rubric` cannot be expressed as one equivalent `check`, and a rubric
 * would multiply judge calls. A case without `checks` is scored exactly as
 * before, byte for byte.
 */

import { evaluateCheck } from "./pi-rsi/improve/checks.ts";
import type { Check, EvalTask, Judge, ReplayOutcome } from "./pi-rsi/improve/types.ts";

/** A task as persisted: `checks` is a fork-only companion to the vendored `check`. */
export type CheckedTask = EvalTask & { checks?: Check[] };

/**
 * Upper bound on sub-checks. Without it a case can be diluted with many cheap
 * assertions: the denominator grows, so "passing 4 of 5" sounds better than
 * "passing 1 of 1" while measuring less.
 */
export const MAX_PARTIAL_CHECKS = 5;

type AssertCheck = Extract<Check, { type: "assert" }>;

/** The graded checks of a task: its `checks` when present, else the single `check`. */
export function checksOf(task: EvalTask): Check[] {
	const checks = (task as CheckedTask).checks;
	return checks !== undefined && checks.length > 0 ? checks : [task.check];
}

/** True when the task is graded as a fraction instead of pass/fail. */
export function isPartial(task: EvalTask): boolean {
	const checks = (task as CheckedTask).checks;
	return checks !== undefined && checks.length >= 2;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(raw: Record<string, unknown>, field: string, where: string): string[] | undefined {
	if (raw[field] === undefined) return undefined;
	const value = raw[field];
	if (!Array.isArray(value) || value.length === 0) {
		throw new Error(`${where}: ${field} must be a non-empty string array`);
	}
	return value.map((item, index) => {
		if (typeof item !== "string" || item.length === 0) {
			throw new Error(`${where}: ${field}[${index}] must be a non-empty string`);
		}
		return item;
	});
}

function assertCheck(value: unknown, where: string): AssertCheck {
	if (!isRecord(value)) throw new Error(`${where}: check must be an object`);
	if (value.type !== "assert") {
		throw new Error(`${where}: checks may only contain assert checks (got ${String(value.type)})`);
	}
	const contains = stringList(value, "contains", where);
	const notContains = stringList(value, "notContains", where);
	if (contains === undefined && notContains === undefined && value.exitCode === undefined) {
		throw new Error(`${where}: assert needs contains, notContains, or exitCode`);
	}
	if (value.exitCode !== undefined && (typeof value.exitCode !== "number" || !Number.isInteger(value.exitCode))) {
		throw new Error(`${where}: exitCode must be an integer`);
	}
	return {
		type: "assert",
		...(contains === undefined ? {} : { contains }),
		...(notContains === undefined ? {} : { notContains }),
		...(value.exitCode === undefined ? {} : { exitCode: value.exitCode }),
	};
}

/**
 * Validate the raw `checks` field of a stored case. Throws with the caller's
 * `file:line` label so a bad line is diagnosable, matching how the vendored
 * loader reports malformed cases.
 */
export function validateChecks(raw: unknown, where: string): Check[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new Error(`${where}: checks must be a non-empty array`);
	}
	if (raw.length > MAX_PARTIAL_CHECKS) {
		throw new Error(`${where}: checks has ${raw.length} entries; maximum is ${MAX_PARTIAL_CHECKS}`);
	}
	return raw.map((entry, index) => assertCheck(entry, `${where}: checks[${index}]`));
}

/** The conjunction of the graded checks, as the single `check` a legacy reader sees. */
export function mergeChecks(checks: readonly Check[]): Check | undefined {
	const contains: string[] = [];
	const notContains: string[] = [];
	let exitCode: number | undefined;
	for (const check of checks) {
		if (check.type !== "assert") return undefined;
		for (const value of check.contains ?? []) {
			if (!contains.includes(value)) contains.push(value);
		}
		for (const value of check.notContains ?? []) {
			if (!notContains.includes(value)) notContains.push(value);
		}
		if (check.exitCode !== undefined) {
			// Two different exit codes cannot both hold, so this is not a conjunction.
			if (exitCode !== undefined && exitCode !== check.exitCode) return undefined;
			exitCode = check.exitCode;
		}
	}
	if (contains.length === 0 && notContains.length === 0 && exitCode === undefined) return undefined;
	return {
		type: "assert",
		...(contains.length === 0 ? {} : { contains }),
		...(notContains.length === 0 ? {} : { notContains }),
		...(exitCode === undefined ? {} : { exitCode }),
	};
}

function sameStrings(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
	const a = left ?? [];
	const b = right ?? [];
	if (a.length !== b.length) return false;
	const set = new Set(a);
	return b.every((value) => set.has(value));
}

/**
 * Whether `check` really is the conjunction of `checks`.
 *
 * Order-insensitive on purpose: a hand-written case may list the same anchors
 * in a different order, and that is still the same requirement.
 */
export function sameConjunction(checks: readonly Check[], check: Check): boolean {
	if (check.type !== "assert") return false;
	const merged = mergeChecks(checks);
	if (merged === undefined || merged.type !== "assert") return false;
	return sameStrings(merged.contains, check.contains)
		&& sameStrings(merged.notContains, check.notContains)
		&& merged.exitCode === check.exitCode;
}

export interface PartialVerdict {
	/** Every check passed. */
	pass: boolean;
	/** Fraction of checks that passed, 0..1. */
	score: number;
	reason: string;
	/** One entry per graded check, in declaration order. */
	perCheck: Array<{ pass: boolean; reason: string }>;
}

/**
 * Grade one replay against every check. A timed-out run fails each assertion
 * for the same reason `evaluateCheck` gives; a judge error still surfaces via
 * `judgeError` so the harness can classify it as a transport fault rather than
 * as a measured loss.
 */
export async function evaluatePartial(
	task: EvalTask,
	outcome: ReplayOutcome,
	judge: Judge,
): Promise<PartialVerdict & { judgeError?: boolean }> {
	const checks = checksOf(task);
	const perCheck: Array<{ pass: boolean; reason: string }> = [];
	let judgeError = false;
	for (const check of checks) {
		const result = await evaluateCheck({ ...task, check }, outcome, judge);
		if (result.judgeError === true) judgeError = true;
		perCheck.push({ pass: result.pass, reason: result.reason });
	}
	const passed = perCheck.filter((entry) => entry.pass).length;
	return {
		pass: passed === perCheck.length,
		score: perCheck.length === 0 ? 0 : passed / perCheck.length,
		reason: passed === perCheck.length
			? `all ${perCheck.length} checks passed`
			: `${passed}/${perCheck.length} checks passed: ${perCheck
					.filter((entry) => !entry.pass)
					.map((entry) => entry.reason)
					.join("; ")}`,
		perCheck,
		...(judgeError ? { judgeError: true } : {}),
	};
}

/**
 * Per-case outcome of one measured round.
 *
 * `baseline`/`candidate` are full-score run counts (0..runs) and keep their old
 * meaning; `baseScore`/`candScore` are the summed per-run scores and are only
 * present for partial cases, so an older reader can ignore them.
 */
export interface CaseDetail {
	baseline: number;
	candidate: number;
	baseScore?: number;
	candScore?: number;
	partial?: boolean;
}

export type CaseVerdict = "win" | "regression" | "flat";

/**
 * Win / regression for one case.
 *
 * Binary cases keep the historical majority rule (`Δ passes >= ceil(runs/2)`).
 * Partial cases need a different one because the unit is a fraction: a win must
 * close at least half of the remaining gap (`Δ >= gap/2`), and a regression must
 * lose at least half of the score the case already had. Keeping the binary rule
 * untouched is deliberate — it is calibrated against noisy real stores, and
 * loosening it would quietly promote noise.
 */
export function caseVerdict(detail: CaseDetail, runs: number): CaseVerdict {
	const threshold = Math.max(1, Math.ceil(runs / 2));
	if (detail.partial !== true) {
		if (detail.candidate - detail.baseline >= threshold) return "win";
		if (detail.baseline - detail.candidate >= threshold) return "regression";
		return "flat";
	}
	const base = detail.baseScore ?? 0;
	const cand = detail.candScore ?? 0;
	const gap = Math.max(0, runs - base);
	if (gap > 0 && (cand - base) * 2 >= gap) return "win";
	if (base > 0 && (base - cand) * 2 >= base) return "regression";
	return "flat";
}

/** Score lost on a case, 0..1, counted only when the case actually regressed. */
export function hurtOf(detail: CaseDetail, runs: number): number {
	if (caseVerdict(detail, runs) !== "regression") return 0;
	const base = detail.partial === true ? detail.baseScore ?? 0 : detail.baseline;
	const cand = detail.partial === true ? detail.candScore ?? 0 : detail.candidate;
	return (base - cand) / Math.max(1, runs);
}
