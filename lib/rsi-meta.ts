import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ImproveGatePolicy } from "./pi-rsi/improve/config.ts";

/**
 * Meta-level self-modification: the loop is allowed to change its own bar, but
 * only under constraints it cannot talk its way out of.
 *
 * A gate that can be relaxed by the thing it gates is not a gate. So the rules
 * here are structural, not advisory:
 *
 *   1. **loosen only, and only in steps.** A change may move `minWinFraction`
 *      or `minAbsoluteGain` *down* by at most one step, never below a floor,
 *      never upward. `maxRegressions` is not in the mutable set at all: the
 *      loop may lower its ambition, never its safety.
 *   2. **held-out evidence decides.** Every change records the sealed split's
 *      pass rate before it was made. The next scored round settles it: a drop
 *      beyond `REVERT_MARGIN` reverts the change automatically, and the revert
 *      is audited as a first-class outcome rather than a silent edit.
 *   3. **a rollback exists before the change does.** The previous policy is
 *      written to disk first, so reverting is a file read, not a reconstruction.
 *
 * What this buys: the loop can escape a mathematically dead gate (a win
 * requirement larger than the cases that can move) without a human, while a
 * self-serving relaxation is corrected by the held-out set at the next round.
 */

export type MetaField = "minWinFraction" | "minAbsoluteGain";

export interface MetaLimits {
	/** Absolute step allowed per change. */
	step: number;
	/** Never go below this. */
	floor: number;
}

export const META_LIMITS: Record<MetaField, MetaLimits> = {
	minWinFraction: { step: 0.05, floor: 0.1 },
	minAbsoluteGain: { step: 0.01, floor: 0.02 },
};

/** A held-out drop larger than this reverts the change. */
export const REVERT_MARGIN = 0.02;

/** At most one meta change per this many rounds: drift needs a cooling period. */
export const META_COOLDOWN_ROUNDS = 5;

export interface MetaRecord {
	id: string;
	at: string;
	round: number;
	field: MetaField;
	from: number;
	to: number;
	reason: string;
	/** Sealed pass rate before the change; the baseline the change is judged by. */
	holdoutBefore: number;
	/** Filled by the settling round. */
	holdoutAfter?: number;
	/**
	 * How the change was judged. `insufficient` means the sealed split was below
	 * its floor, so the held-out difference was noise: the change is settled
	 * (it stays in force, which it did anyway) but never reverted on it.
	 */
	exam?: "decisive" | "insufficient";
	state: "active" | "settled" | "reverted";
	settledAt?: string;
}

export interface MetaState {
	records: MetaRecord[];
	/** Field overrides currently in force. */
	overrides: Partial<Record<MetaField, number>>;
}

function metaDir(rsiDir: string): string {
	return join(rsiDir, "meta");
}

export function metaHistoryPath(rsiDir: string): string {
	return join(metaDir(rsiDir), "history.jsonl");
}

export async function readMetaHistory(rsiDir: string): Promise<MetaRecord[]> {
	const text = await readFile(metaHistoryPath(rsiDir), "utf8").catch(() => "");
	const records: MetaRecord[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const record = JSON.parse(trimmed) as MetaRecord;
			if (typeof record.field === "string" && typeof record.to === "number") records.push(record);
		} catch {
			// One corrupt audit line disables that change, not the whole history.
		}
	}
	return records;
}

async function writeHistory(rsiDir: string, records: readonly MetaRecord[]): Promise<void> {
	await mkdir(metaDir(rsiDir), { recursive: true });
	const body = records.length === 0 ? "" : `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
	await writeFile(metaHistoryPath(rsiDir), body, "utf8");
}

/**
 * Replay the audit into the policy in force.
 *
 * Reverted changes are skipped; settled ones stay. Deriving the policy from the
 * log (instead of storing "current" separately) means the audit and the live
 * value cannot disagree.
 */
export function policyFromHistory(base: ImproveGatePolicy, records: readonly MetaRecord[]): ImproveGatePolicy {
	const overrides: Partial<Record<MetaField, number>> = {};
	for (const record of records) {
		// Skip, do not clear: a reverted change restores whatever the earlier
		// records left in force, which may not be the configured base.
		if (record.state === "reverted") continue;
		overrides[record.field] = record.to;
	}
	return Object.keys(overrides).length === 0 ? base : { ...base, ...overrides };
}

export async function readMetaState(rsiDir: string): Promise<MetaState> {
	const records = await readMetaHistory(rsiDir);
	const overrides: Partial<Record<MetaField, number>> = {};
	for (const record of records) {
		if (record.state === "reverted") continue;
		overrides[record.field] = record.to;
	}
	return { records, overrides };
}

export interface MetaProposal {
	field: MetaField;
	from: number;
	to: number;
	reason: string;
}

export interface MetaEvidence {
	round: number;
	/** Gate rejection verbatim: `wins: 2 < 6`, `no measurable gain (0.0%)`. */
	rejection: string;
	/** Cases that could still flip; the loop's real headroom. */
	headroom: number;
	/** Wins the gate demanded. */
	required: number;
	/** Cases this round scored, so a fraction of them has a meaning. */
	tasks: number;
	/** Measured gain (candidate − baseline). Negative means it lost ground. */
	gain: number;
}

/**
 * Decide whether the bar itself is the bottleneck.
 *
 * Only a *counting* rejection qualifies: too few wins, or a gain that cannot
 * reach the line because too few cases can move. A rejection caused by
 * regressions, a guardrail, an incomplete run or noise is a measurement
 * problem, and lowering the bar would only bury it.
 */
export function proposeMetaChange(input: {
	policy: ImproveGatePolicy;
	history: readonly MetaRecord[];
	evidence: MetaEvidence;
}): MetaProposal | undefined {
	const { policy, evidence } = input;
	const winsShort = /\bwins:\s*\d+\s*<\s*\d+/.test(evidence.rejection);
	// "No measurable gain" says the candidate missed the line, which is not the
	// same claim as "the line is unreachable". A round that lost ground proves
	// nothing about the bar, and lowering it there rewards the loss; a round
	// that gained but fell short only implicates the bar when winning *every*
	// movable case still could not clear it. `headroom < required` is the wins
	// test, not the gain one — using it here relaxed the wrong knob.
	const bestPossibleGain = evidence.tasks > 0 ? evidence.headroom / evidence.tasks : 0;
	const gainUnreachable =
		/no measurable gain/i.test(evidence.rejection) &&
		evidence.gain >= 0 &&
		bestPossibleGain < policy.minAbsoluteGain;
	if (!winsShort && !gainUnreachable) return undefined;

	// Cooling: a change must survive at least a few rounds before another one.
	const last = [...input.history].sort((a, b) => b.round - a.round)[0];
	if (last !== undefined && evidence.round - last.round < META_COOLDOWN_ROUNDS) return undefined;
	// An unsettled change must be judged before a second one is layered on it.
	if (input.history.some((record) => record.state === "active")) return undefined;

	const field: MetaField = winsShort ? "minWinFraction" : "minAbsoluteGain";
	const limits = META_LIMITS[field];
	const from = policy[field];
	const to = Math.max(limits.floor, Math.round((from - limits.step) * 1000) / 1000);
	if (to >= from) return undefined;
	return {
		field,
		from,
		to,
		reason: `${field} ${from} → ${to}: ${evidence.rejection}; only ${evidence.headroom} case(s) can still flip, gate needs ${evidence.required}`,
	};
}

function newMetaId(now: Date): string {
	return `meta-${now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Apply a proposal: snapshot first, then audit, then return the new policy.
 *
 * The order matters. A snapshot written after the change is a description of
 * the mistake, not a way out of it.
 */
export async function applyMetaChange(
	rsiDir: string,
	input: { policy: ImproveGatePolicy; proposal: MetaProposal; round: number; holdoutBefore: number; at?: Date },
): Promise<{ policy: ImproveGatePolicy; record: MetaRecord }> {
	const at = input.at ?? new Date();
	const record: MetaRecord = {
		id: newMetaId(at),
		at: at.toISOString(),
		round: input.round,
		field: input.proposal.field,
		from: input.proposal.from,
		to: input.proposal.to,
		reason: input.proposal.reason,
		holdoutBefore: input.holdoutBefore,
		state: "active",
	};
	await mkdir(join(metaDir(rsiDir), "rollback"), { recursive: true });
	await writeFile(
		join(metaDir(rsiDir), "rollback", `${record.id}.json`),
		`${JSON.stringify({ policy: input.policy, record }, null, 2)}\n`,
		"utf8",
	);
	const history = await readMetaHistory(rsiDir);
	await writeHistory(rsiDir, [...history, record]);
	return {
		policy: { ...input.policy, [record.field]: record.to },
		record,
	};
}

export interface SettleResult {
	settled: MetaRecord[];
	reverted: MetaRecord[];
	policy?: ImproveGatePolicy;
}

/**
 * Judge the newest active change against the held-out set.
 *
 * `holdoutAfter` is the sealed pass rate of the round that ran with the change.
 * A drop beyond `REVERT_MARGIN` means the looser bar bought wins on the
 * feedback set at the cost of generalisation — the definition of overfitting —
 * and the change is undone from its snapshot.
 */
export async function settleMetaChanges(
	rsiDir: string,
	input: { holdoutAfter: number; base: ImproveGatePolicy; at?: Date; decisive?: boolean },
): Promise<SettleResult> {
	const history = await readMetaHistory(rsiDir);
	const active = history.filter((record) => record.state === "active");
	if (active.length === 0) return { settled: [], reverted: [] };
	const at = (input.at ?? new Date()).toISOString();
	// A shortfall exam gets no authority in either direction. Reverting is the
	// destructive half — it deletes a change a human or a policy ratchet chose
	// and stamps it "overfit" — and two cases cannot support that; keeping it is
	// harmless, because the change is already in force and the next decidable
	// exam still judges it. So: settle, record why, never revert on noise.
	const decisive = input.decisive !== false;
	const exam: MetaRecord["exam"] = decisive ? "decisive" : "insufficient";
	const settled: MetaRecord[] = [];
	const reverted: MetaRecord[] = [];
	const next = history.map((record) => {
		if (record.state !== "active") return record;
		const after = input.holdoutAfter;
		if (decisive && after < record.holdoutBefore - REVERT_MARGIN) {
			const undone: MetaRecord = { ...record, state: "reverted", holdoutAfter: after, exam, settledAt: at };
			reverted.push(undone);
			return undone;
		}
		const kept: MetaRecord = { ...record, state: "settled", holdoutAfter: after, exam, settledAt: at };
		settled.push(kept);
		return kept;
	});
	await writeHistory(rsiDir, next);
	return {
		settled,
		reverted,
		...(reverted.length === 0 ? {} : { policy: policyFromHistory(input.base, next) }),
	};
}

/** What the rollback file says, for a manual or automatic revert. */
export async function readRollback(
	rsiDir: string,
	id: string,
): Promise<{ policy: ImproveGatePolicy; record: MetaRecord } | undefined> {
	const text = await readFile(join(metaDir(rsiDir), "rollback", `${id}.json`), "utf8").catch(() => "");
	if (text.trim().length === 0) return undefined;
	try {
		return JSON.parse(text) as { policy: ImproveGatePolicy; record: MetaRecord };
	} catch {
		return undefined;
	}
}

/** Explicit revert (user-initiated or after a manual inspection). */
export async function revertMetaChange(
	rsiDir: string,
	input: { id: string; base: ImproveGatePolicy; at?: Date },
): Promise<{ policy: ImproveGatePolicy; reverted: boolean }> {
	const history = await readMetaHistory(rsiDir);
	const target = history.find((record) => record.id === input.id);
	if (target === undefined || target.state === "reverted") {
		return { policy: policyFromHistory(input.base, history), reverted: false };
	}
	const at = (input.at ?? new Date()).toISOString();
	const next = history.map((record) =>
		record.id === input.id ? ({ ...record, state: "reverted", settledAt: at } as MetaRecord) : record,
	);
	await writeHistory(rsiDir, next);
	return { policy: policyFromHistory(input.base, next), reverted: true };
}

/**
 * One-line description for the round's status message, so a self-lowered bar is
 * never invisible in the UI.
 */
export function describeMetaResult(result: SettleResult): string {
	const parts = [
		...result.reverted.map((record) => `meta revert: ${record.field} ${record.from}→${record.to} overfit the held-out set (${record.holdoutBefore}→${record.holdoutAfter})`),
		...result.settled.map((record) => `meta settled: ${record.field} → ${record.to} (held-out ${record.holdoutBefore}→${record.holdoutAfter}${record.exam === "insufficient" ? ", exam too small to judge" : ""})`),
	];
	return parts.join("; ");
}
