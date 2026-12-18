import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EvalTask } from "./pi-rsi/improve/types.ts";
import type { CheckedTask } from "./rsi-eval-partial.ts";

/**
 * Where a gate case comes from.
 *
 * A recursive loop is only as honest as its fitness function. An eval case a
 * human invented measures what that human guessed; a case the loop *earned* —
 * because the workspace says so, because the last round measured a failure, or
 * because a refuter could not break the claim — measures the system. This
 * module keeps that distinction as data instead of convention:
 *
 *   * `gate` split is a *claim* that a case is a fair fitness signal;
 *   * a claim without provenance is demoted to `train` (still scored, never
 *     deciding a promotion).
 *
 * Nothing here trusts a task's own text: the hash covers prompt, check and cwd,
 * so editing a case invalidates the evidence that justified it and it has to
 * earn admission again.
 */

export const PROVENANCE_FILE = "provenance.jsonl";

export type ProvenanceKind = "contract-policy" | "trace-policy" | "measured-failure" | "adversarial" | "experience";

export interface Provenance {
	taskId: string;
	kind: ProvenanceKind;
	at: string;
	/** sha256 of the case identity; any edit to the case voids this record. */
	artifactHash: string;
	/** Machine-readable justification: `package.json#scripts.typecheck`, an improvement id, ... */
	evidence: string;
	cwd?: string;
	/** For `measured-failure`: the round that observed it. */
	improvementId?: string;
	/** For `measured-failure`: baseline passes out of the scored runs (0). */
	baselinePasses?: number;
	/** For `adversarial`: who tried to refute the claim. */
	refuter?: string;
	/** For `experience`: the stored lesson this case was derived from. */
	experienceId?: string;
	/** For `experience`: the *other* cases it was independently verified on. */
	verifiedOn?: readonly string[];
	/**
	 * For `experience`: the candidate arm flipped this case while citing the
	 * lesson, so the lesson is not merely present — it is load-bearing. Only this
	 * flag justifies moving the lesson's weight (see `rsi-feedback`).
	 */
	necessary?: boolean;
	/**
	 * For `experience`: whether the winning proposal named the lesson itself
	 * (`explicit`) or the citation came from the code-side fallback for lessons
	 * injected into a changed component (`fallback`). Kept separate so the
	 * advisory fallback can be measured before deciding whether it should gate.
	 */
	necessarySource?: "explicit" | "fallback";
	/**
	 * The workspace refuted this claim. Sticky on purpose: a case whose premise
	 * the repository contradicts must not become a fitness signal again just
	 * because a later round re-discovered it.
	 */
	refuted?: boolean;
	/**
	 * The change this claim justified was rolled back, so the claim lost its
	 * authority even though the flip it recorded really happened.
	 *
	 * Sticky for the same reason `refuted` is: the next round re-derives its
	 * candidate from the same lessons, so without this a premise the world
	 * already rejected would be quietly re-admitted and used to justify the
	 * same text again. The record is kept rather than deleted — "this was
	 * believed, then withdrawn" is evidence about the loop, not noise.
	 */
	retractedAt?: string;
	/** Which rollback voided it, for the operator. */
	retraction?: string;
	/**
	 * The scenario, never the expectation. A failed case may be shown to the
	 * proposer as "this is where you were wrong" — that is what makes the gate
	 * winnable — while the check itself stays out of the skill's reach.
	 */
	prompt?: string;
}

export interface Demotion {
	id: string;
	reason: string;
}

export interface AdmissionResult {
	tasks: EvalTask[];
	demoted: Demotion[];
	/** Gate cases that kept their claim. */
	admitted: string[];
}

function stableCheck(task: EvalTask): string {
	const check = task.check;
	const entries = Object.entries(check as unknown as Record<string, unknown>)
		.filter(([, value]) => value !== undefined)
		.sort(([a], [b]) => a.localeCompare(b));
	// A graded case is identified by its sub-checks too: changing one of them is
	// a different measurement, even when the conjunction `check` is unchanged.
	const checks = (task as CheckedTask).checks;
	if (checks !== undefined) entries.push(["checks", checks]);
	return JSON.stringify(entries);
}

/**
 * Identity of a case, not of the file it lives in: the same prompt graded by a
 * different check is a different measurement.
 */
export function artifactHash(task: EvalTask): string {
	const payload = [task.id, task.prompt, stableCheck(task), task.cwd ?? ""].join("\u0000");
	return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function provenancePath(dir: string): string {
	return join(dir, "contracts", PROVENANCE_FILE);
}

/** Latest record per task id; a later round supersedes an earlier one. */
export async function readProvenance(dir: string): Promise<Map<string, Provenance>> {
	let text: string;
	try {
		text = await readFile(provenancePath(dir), "utf8");
	} catch (error) {
		// Only a missing file means "no evidence yet". Any other read failure
		// (permissions, a directory in its place) must stay distinguishable from
		// an empty store instead of silently disabling the record it held.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
		throw error;
	}
	const latest = new Map<string, Provenance>();
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const record = JSON.parse(trimmed) as Provenance;
			if (typeof record.taskId !== "string" || typeof record.artifactHash !== "string") continue;
			const previous = latest.get(record.taskId);
			if (previous === undefined || (record.at ?? "") >= (previous.at ?? "")) latest.set(record.taskId, record);
		} catch {
			// A corrupt audit line must not take the whole store down.
		}
	}
	return latest;
}

async function writeAll(dir: string, records: readonly Provenance[]): Promise<void> {
	const path = provenancePath(dir);
	await mkdir(join(dir, "contracts"), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	const body = records.length === 0 ? "" : `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
	await writeFile(tmp, body, "utf8");
	await rename(tmp, path);
}

/**
 * Append-only in spirit, rewritten in practice: `contract-policy` records are
 * re-derived every round, so a stale one (case gone, workspace changed) has to
 * disappear rather than linger as false evidence. Everything else is kept.
 */
export async function recordProvenance(dir: string, records: readonly Provenance[]): Promise<number> {
	if (records.length === 0) return 0;
	const existing = [...(await readProvenance(dir)).values()];
	const refuted = new Set(existing.filter((record) => record.refuted === true).map((record) => record.taskId));
	// A refuted claim is only replaceable by another refutation: otherwise a
	// routine refresh would quietly restore a claim a counterexample disproved.
	const incoming = records.filter((record) => !refuted.has(record.taskId) || record.refuted === true);
	const replaceIds = new Set(incoming.map((record) => record.taskId));
	const kept = existing.filter((record) => !replaceIds.has(record.taskId));
	const merged = [...kept, ...incoming];
	await writeAll(dir, merged);
	return incoming.length;
}

export interface ContractProvenanceInput {
	tasks: readonly EvalTask[];
	cwd: string;
	at?: string;
}

/**
 * Refresh the contract half of the store.
 *
 * The probes were just discovered from the live workspace, so the evidence is
 * checkable by construction — but only for the probes that still exist. A
 * contract record whose case disappeared is dropped here, which is what makes
 * "the workspace no longer says this" refute the claim automatically.
 */
export async function recordContractProvenance(
	dir: string,
	input: ContractProvenanceInput,
): Promise<{ recorded: number; dropped: number }> {
	const at = input.at ?? new Date().toISOString();
	const existing = [...(await readProvenance(dir)).values()];
	const live = new Map(input.tasks.map((task) => [task.id, task]));
	const kept: Provenance[] = [];
	let dropped = 0;
	for (const record of existing) {
		if (record.kind !== "contract-policy") {
			kept.push(record);
			continue;
		}
		const task = live.get(record.taskId);
		if (task === undefined) {
			dropped += 1;
			continue;
		}
		if (record.artifactHash !== artifactHash(task)) {
			dropped += 1;
			continue;
		}
		kept.push(record);
	}
	const known = new Set(kept.map((record) => record.taskId));
	const fresh: Provenance[] = [];
	for (const task of input.tasks) {
		if (known.has(task.id)) continue;
		fresh.push({
			taskId: task.id,
			kind: "contract-policy",
			at,
			artifactHash: artifactHash(task),
			evidence: `contract discovery@${input.cwd}`,
			cwd: input.cwd,
		});
	}
	await writeAll(dir, [...kept, ...fresh]);
	return { recorded: fresh.length, dropped };
}

/**
 * A case the loop actually failed is the most defensible fitness signal there
 * is: no human chose it, the measurement did. Only a case that failed *every*
 * scored run counts — a flaky case must never become a gate.
 */
export async function recordMeasuredFailures(
	dir: string,
	input: {
		tasks: readonly EvalTask[];
		/** Baseline passes per task id, as measured this round. */
		baselinePasses: Readonly<Record<string, number>>;
		runs: number;
		improvementId: string;
		/**
		 * Replays that actually executed per task id. A round that ran out of
		 * budget leaves the remaining cases at 0 passes, which is indistinguishable
		 * from "measured and failed" unless the attempts are counted separately —
		 * and a case that was never run must never become evidence of failure.
		 */
		attempted?: Readonly<Record<string, number>>;
		at?: string;
	},
): Promise<string[]> {
	const at = input.at ?? new Date().toISOString();
	const existing = await readProvenance(dir);
	const byId = new Map(input.tasks.map((task) => [task.id, task]));
	const fresh: Provenance[] = [];
	for (const [taskId, passes] of Object.entries(input.baselinePasses)) {
		if (passes > 0) continue;
		if (input.runs < 1) continue;
		if (input.attempted !== undefined && (input.attempted[taskId] ?? 0) !== input.runs) continue;
		const task = byId.get(taskId);
		if (task === undefined) continue;
		const hash = artifactHash(task);
		const previous = existing.get(taskId);
		if (previous !== undefined && previous.artifactHash === hash && previous.kind === "measured-failure") continue;
		fresh.push({
			taskId,
			kind: "measured-failure",
			at,
			artifactHash: hash,
			evidence: `${input.improvementId}: 0/${input.runs} baseline passes`,
			improvementId: input.improvementId,
			baselinePasses: 0,
			prompt: task.prompt,
		});
	}
	if (fresh.length === 0) return [];
	await recordProvenance(dir, fresh);
	return fresh.map((record) => record.taskId);
}

/**
 * Withdraw the evidence a rolled-back version was built on.
 *
 * A rollback means real sessions contradicted the candidate, but until now it
 * only restored bytes and revoked graduations: `provenance.jsonl` still said
 * "this lesson is load-bearing for this case", so the very same evidence could
 * endorse the next candidate. This is the missing retraction hop.
 *
 * Scope is deliberately narrow. Only `experience` claims carry an
 * `improvementId` that names the candidate which cited the lesson, and only the
 * `necessary` kind asserts something about *that* candidate. A
 * `measured-failure` record measures the baseline, which the rollback does not
 * change; a `contract-policy` record is re-derived from the workspace every
 * round. Retracting either would destroy true evidence.
 */
export async function retractEvidenceForImprovement(
	dir: string,
	input: { improvementId: string; reason: string; at?: string },
): Promise<{ retracted: number; lessons: string[] }> {
	if (input.improvementId.trim().length === 0) return { retracted: 0, lessons: [] };
	const at = input.at ?? new Date().toISOString();
	const existing = [...(await readProvenance(dir)).values()];
	const lessons = new Set<string>();
	let retracted = 0;
	const next = existing.map((record) => {
		if (record.kind !== "experience" || record.necessary !== true) return record;
		if (record.improvementId !== input.improvementId) return record;
		if (record.retractedAt !== undefined) return record;
		retracted += 1;
		if (record.experienceId !== undefined) lessons.add(record.experienceId);
		return { ...record, retractedAt: at, retraction: input.reason };
	});
	if (retracted === 0) return { retracted: 0, lessons: [] };
	await writeAll(dir, next);
	return { retracted, lessons: [...lessons] };
}

/**
 * Admission.
 *
 * `sealed`, `train` and an absent split are not claims, so they pass untouched.
 * A `gate` claim needs a record for the *current* text of the case; without one
 * it keeps being measured but stops deciding promotions. Silent acceptance of
 * an unproven gate is exactly how a hand-written curriculum disguised itself as
 * a fitness function.
 */
export async function admitGateTasks(
	dir: string,
	tasks: readonly EvalTask[],
): Promise<AdmissionResult> {
	const records = await readProvenance(dir);
	const demoted: Demotion[] = [];
	const admitted: string[] = [];
	const next = tasks.map((task) => {
		if (task.split !== "gate") return task;
		// A model-graded check moves with the judge, not with the skill. In a real
		// store 23 of 43 solidified cases were `model_rubric`, and the rounds that
		// used them reported +0.0%: the judge scored both arms the same. Such a
		// case may still be measured (it stays `train`), it just may not decide.
		if (task.check.type === "model_rubric") {
			demoted.push({ id: task.id, reason: "model-graded check cannot decide a promotion" });
			return { ...task, split: "train" as const };
		}
		const record = records.get(task.id);
		const hash = artifactHash(task);
		if (record === undefined) {
			demoted.push({ id: task.id, reason: "gate claim without provenance" });
			return { ...task, split: "train" as const };
		}
		// Refutation is version-free: a claim the repository contradicts stays
		// contradicted until the claim itself changes (which changes the hash).
		if (record.refuted === true) {
			demoted.push({ id: task.id, reason: `refuted by ${record.refuter ?? "the workspace"} (${record.evidence})` });
			return { ...task, split: "train" as const };
		}
		if (record.retractedAt !== undefined) {
			demoted.push({
				id: task.id,
				reason: `evidence withdrawn after a rollback: ${record.retraction ?? "no reason recorded"}`,
			});
			return { ...task, split: "train" as const };
		}
		if (record.artifactHash !== hash) {
			demoted.push({ id: task.id, reason: `provenance refers to an older version (${record.artifactHash || "unversioned"} != ${hash})` });
			return { ...task, split: "train" as const };
		}
		admitted.push(task.id);
		return task;
	});
	return { tasks: next, demoted, admitted };
}

/**
 * Bootstrap the fitness function from measured failure.
 *
 * A case the loop failed in every run is promoted to `gate`: the system did not
 * choose it, the round did. `train` qualifies together with a legacy case (no
 * declared split) — both mean "measured, never allowed to decide", and the
 * measurement is what changes that. An existing `gate` claim is left to
 * admission, and `sealed` is never promoted. Deterministic checks only — the
 * judge model in this environment is too unreliable to decide a promotion — and
 * capped, because a round that must flip twenty cases at once is not a
 * measurement either.
 *
 * An `experience` claim (a lesson's case that passed together with an
 * independent case) is promoted the same way. It is a *regression* guard, not a
 * win: the lesson came from a session that succeeded, so the baseline usually
 * passes; promotion only means the loop is no longer allowed to break it.
 */
export async function promoteMeasuredFailures(
	dir: string,
	tasks: readonly EvalTask[],
	options: { max?: number } = {},
): Promise<{ tasks: EvalTask[]; promoted: string[] }> {
	const max = Math.max(0, options.max ?? 4);
	const records = await readProvenance(dir);
	const promoted: string[] = [];
	const next = tasks.map((task) => {
		if (promoted.length >= max) return task;
		if (task.split === "gate" || task.split === "sealed") return task;
		if (task.check.type === "model_rubric") return task;
		const record = records.get(task.id);
		if (record === undefined) return task;
		// Withdrawn evidence is not a promotion candidate: the case may come back
		// once something new justifies it, not on the strength of a withdrawn claim.
		if (record.retractedAt !== undefined) return task;
		if (record.kind !== "measured-failure" && record.kind !== "experience") return task;
		// An experience case guards only when its check can actually fail.
		if (record.kind === "experience" && !checkIsSpecific(task.check)) return task;
		if (record.artifactHash !== artifactHash(task)) return task;
		promoted.push(task.id);
		return { ...task, split: "gate" as const };
	});
	return { tasks: next, promoted };
}

/**
 * Is this check strong enough to guard a regression?
 *
 * A derived case can only become a `gate` guard if its check can *fail*.
 * `extractDecidableCheck` frequently lifts a single generic token out of a
 * reference answer ("package.json"), which every answer contains; a case built
 * on that is scored but can never trip. The case is still kept as `train` (it is
 * a real scenario and the proposer may learn from the score), it just never
 * decides a promotion. A rubric is excluded here for the same reason the
 * promotion path excludes it: this environment's judge is not reliable enough
 * to decide, and a case that cannot decide is not a guard.
 */
export function checkIsSpecific(check: EvalTask["check"]): boolean {
	if (check.type === "assert") {
		if (check.exitCode !== undefined) return true;
		const entries = [...(check.contains ?? []), ...(check.notContains ?? [])]
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0);
		return entries.some((entry) => entry.length >= 16) || entries.filter((entry) => entry.length >= 8).length >= 2;
	}
	if (check.type === "regex") return check.pattern.trim().length >= 12;
	if (check.type === "reference") return check.answer.trim().length >= 80;
	return false;
}

/**
 * Does this pass count as a stable flip over `runs` replays?
 *
 * Shared by `settleExperienceCases` (which decides whether to make the claim)
 * and `recordExperienceProvenance` (which decides whether to accept it). When
 * the two carried separate bars, a 1/3 cited flip was offered as `necessary`
 * and then rejected as noisy, so the mismatch looked like a closed door.
 */
export function isStableFlip(passes: number, runs: number): boolean {
	if (passes < 1) return false;
	return runs <= 1 || passes * 2 > runs;
}

/**
 * May a clean flip on this check carry a `necessary` experience claim?
 *
 * Gate guards still require `checkIsSpecific`: a weak check must not decide a
 * promotion. A causal claim only needs a check that actually discriminated the
 * two arms, and a derived experience case usually carries a `model_rubric`
 * (there is no literal anchor to assert). Refusing rubrics here left those
 * cases unable to record provenance or move weight at all; a substantive
 * rubric is graded and can fail, while a weak literal assertion stays out.
 * Model rubrics remain excluded from gate promotion separately.
 */
export function checkCarriesNecessity(check: EvalTask["check"]): boolean {
	if (checkIsSpecific(check)) return true;
	return check.type === "model_rubric" && check.rubric.trim().length >= 16;
}

/**
 * Does this check pass for any answer at all?
 *
 * Different question from `checkIsSpecific`, and a much lower bar: `contains:
 * ["PASS"]` is short but perfectly decidable — it fails whenever the agent does
 * not produce PASS. What cannot be decided is a wildcard regex (the trace
 * placeholder), an `assert` with no conditions and no exit code, or a
 * `reference` with an empty answer. Those are inert: every arm passes them, so
 * they can never win, and they must not be planned into a scored slot ahead of
 * a case that can move.
 */
export function checkCannotFail(check: EvalTask["check"]): boolean {
	if (check.type === "regex") return isWildcardRegex(check.pattern);
	if (check.type === "assert") {
		if (check.exitCode !== undefined) return false;
		const entries = [...(check.contains ?? []), ...(check.notContains ?? [])]
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0);
		return entries.length === 0;
	}
	if (check.type === "reference") return check.answer.trim().length === 0;
	return false;
}

/** A regex that matches any string. The trace placeholder is one of these. */
export function isWildcardRegex(pattern: string): boolean {
	const compact = pattern.replace(/\s+/g, "");
	return compact === "[\\s\\S]*"
		|| compact === "[\\s\\S]+"
		|| compact === ".*"
		|| compact === "(?s).*"
		|| compact === "(.|\n)*"
		|| compact === "[^]*";
}

export interface ExperienceClaim {
	taskId: string;
	experienceId: string;
	/** Cases the lesson was verified on. Must not include `taskId` itself. */
	verifiedOn: readonly string[];
	passes: number;
	runs: number;
	/**
	 * Causal claim: the baseline failed this case in every run and the candidate
	 * arm — which cited this lesson — passed it.
	 *
	 * This is the one claim that may be made *about the case the lesson produced*,
	 * because the flip is its own evidence: two arms, one variable, opposite
	 * outcomes. The guard claim (`verifiedOn`) stays banned from self-scoring; a
	 * case that already passes proves nothing about the text that was added.
	 */
	necessary?: boolean;
	/** Baseline passes out of `runs`, required for a necessary claim (must be 0). */
	baselinePasses?: number;
	/** The improvement whose candidate cited this lesson. */
	improvementId?: string;
	/** Where a necessary claim's citation came from (`explicit` vs `fallback`). */
	necessarySource?: "explicit" | "fallback";
}

/**
 * Admission for a case derived from a stored experience.
 *
 * The experience store's own verification counts reuses of the same lesson in
 * the sessions that produced it, so a lesson can "confirm itself". The only
 * independent evidence is a *different* case that the lesson's guidance also
 * passes: `verifiedOn` must not be the case the lesson was derived from, and the
 * verification must have been run more than zero times. A claim that cannot show
 * that is rejected here instead of quietly widening the gate.
 */
export async function recordExperienceProvenance(
	dir: string,
	input: { tasks: readonly EvalTask[]; claims: readonly ExperienceClaim[]; at?: string },
): Promise<{ recorded: string[]; rejected: Array<{ taskId: string; reason: string }> }> {
	const at = input.at ?? new Date().toISOString();
	const byId = new Map(input.tasks.map((task) => [task.id, task]));
	const existing = await readProvenance(dir);
	const records: Provenance[] = [];
	const rejected: Array<{ taskId: string; reason: string }> = [];
	for (const claim of input.claims) {
		const task = byId.get(claim.taskId);
		if (task === undefined) {
			rejected.push({ taskId: claim.taskId, reason: "case is not in this round's eval set" });
			continue;
		}
		if (claim.experienceId.trim().length === 0) {
			rejected.push({ taskId: claim.taskId, reason: "no experience id" });
			continue;
		}
		const independent = claim.verifiedOn.filter((id) => id !== claim.taskId);
		if (claim.necessary === true) {
			// A withdrawn claim stays withdrawn for the same lesson and the same
			// case text. Re-recording it would let the next round resurrect the
			// premise a rollback removed — this is the guard, not a courtesy.
			const previous = existing.get(claim.taskId);
			if (
				previous !== undefined
				&& previous.retractedAt !== undefined
				&& previous.experienceId === claim.experienceId
				&& previous.artifactHash === artifactHash(task)
			) {
				rejected.push({
					taskId: claim.taskId,
					reason: `evidence for ${claim.experienceId} was withdrawn when ${previous.improvementId ?? "its version"} was rolled back`,
				});
				continue;
			}
			// A causal claim is stronger and differently shaped: the case is allowed
			// to be the lesson's own, but only a clean flip counts.
			if (claim.baselinePasses !== 0) {
				rejected.push({ taskId: claim.taskId, reason: `not a flip: baseline passed ${claim.baselinePasses ?? "?"}/${claim.runs}` });
				continue;
			}
			if (claim.passes < 1) {
				rejected.push({ taskId: claim.taskId, reason: `not a flip: candidate passed ${claim.passes}/${claim.runs}` });
				continue;
			}
			// A flip must survive repetition. Baseline 0/3 with candidate 1/3 is one
			// lucky run, and a case that flips by chance would earn a lesson weight and
			// a gate seat on noise. Majority is the weakest bar that excludes it while
			// still allowing a genuinely non-deterministic behaviour to qualify.
			if (!isStableFlip(claim.passes, claim.runs)) {
				rejected.push({
					taskId: claim.taskId,
					reason: `not a stable flip: candidate passed ${claim.passes}/${claim.runs} (needs a majority)`,
				});
				continue;
			}
			if (!checkCarriesNecessity(task.check)) {
				rejected.push({ taskId: claim.taskId, reason: "check cannot fail, so a flip would mean nothing" });
				continue;
			}
			records.push({
				taskId: claim.taskId,
				kind: "experience",
				at,
				artifactHash: artifactHash(task),
				evidence: `experience:${claim.experienceId} necessary: baseline 0/${claim.runs} → candidate ${claim.passes}/${claim.runs} (cited by ${claim.improvementId ?? "the round"})`,
				...(claim.improvementId === undefined ? {} : { improvementId: claim.improvementId }),
				experienceId: claim.experienceId,
				verifiedOn: [],
				necessary: true,
				...(claim.necessarySource === undefined ? {} : { necessarySource: claim.necessarySource }),
				baselinePasses: 0,
				prompt: task.prompt,
			});
			continue;
		}
		if (independent.length === 0) {
			rejected.push({ taskId: claim.taskId, reason: "the case would verify the lesson it was derived from" });
			continue;
		}
		if (claim.runs < 1 || claim.passes < 1) {
			rejected.push({ taskId: claim.taskId, reason: `unverified: ${claim.passes}/${claim.runs} passes` });
			continue;
		}
		records.push({
			taskId: claim.taskId,
			kind: "experience",
			at,
			artifactHash: artifactHash(task),
			evidence: `experience:${claim.experienceId} verified on ${independent.length} other case(s) (${independent.slice(0, 3).join(", ")})`,
			experienceId: claim.experienceId,
			verifiedOn: [...independent],
			prompt: task.prompt,
		});
	}
	if (records.length > 0) await recordProvenance(dir, records);
	return { recorded: records.map((record) => record.taskId), rejected };
}

export interface ProvenanceSummary {
	gate: number;
	admitted: number;
	byKind: Record<ProvenanceKind, number>;
}

export function summarizeProvenance(tasks: readonly EvalTask[], records: ReadonlyMap<string, Provenance>): ProvenanceSummary {
	const byKind: Record<ProvenanceKind, number> = {
		"contract-policy": 0,
		"trace-policy": 0,
		"measured-failure": 0,
		adversarial: 0,
		experience: 0,
	};
	let gate = 0;
	let admitted = 0;
	for (const task of tasks) {
		if (task.split !== "gate") continue;
		gate += 1;
		const record = records.get(task.id);
		if (record === undefined || record.artifactHash !== artifactHash(task)) continue;
		admitted += 1;
		byKind[record.kind] += 1;
	}
	return { gate, admitted, byKind };
}

/** Append an audit line; kept out of the provenance store, which is a state file. */
export async function appendAdmissionLog(
	dir: string,
	entry: { at?: string; admitted: number; demoted: readonly Demotion[]; promoted: readonly string[] },
): Promise<void> {
	const path = join(dir, "contracts", "admission.jsonl");
	await mkdir(join(dir, "contracts"), { recursive: true });
	const line = JSON.stringify({
		at: entry.at ?? new Date().toISOString(),
		admitted: entry.admitted,
		demoted: entry.demoted,
		promoted: entry.promoted,
	});
	await appendFile(path, `${line}\n`, "utf8");
}

/**
 * Scenarios the loop failed, for the proposer.
 *
 * `exclude` carries the sealed ids: a held-out prompt shown to the proposer is
 * no longer held out, and a case that was moved into sealed after being recorded
 * as a measured failure must stop appearing here.
 *
 * Deliberately excludes the expectation: the candidate has to derive the
 * behaviour, and the check still decides whether it did. Handing over the
 * pattern as well would turn the gate into a dictation exercise.
 */
export async function failureEvidence(
	dir: string,
	options: { limit?: number; exclude?: ReadonlySet<string> } = {},
): Promise<string> {
	const limit = Math.max(0, options.limit ?? 6);
	if (limit === 0) return "";
	const excluded = options.exclude ?? new Set<string>();
	const records = [...(await readProvenance(dir)).values()].filter(
		(record) =>
			record.kind === "measured-failure"
			&& typeof record.prompt === "string"
			&& !excluded.has(record.taskId),
	);
	if (records.length === 0) return "";
	const recent = records.slice(-limit);
	return [
		"Scenarios where the current skill failed every measured run (question only; the grader is withheld):",
		// No case ids here on purpose. The leakage screen treats an eval id as
		// benchmark content, so naming one invited a candidate that cited it and a
		// round that then refused the candidate for copying the benchmark. The
		// proposer needs the scenario, not the key.
		...recent.map((record) => `- ${record.prompt}`),
		"Write guidance that would change what the agent does in these situations.",
	].join("\n");
}
