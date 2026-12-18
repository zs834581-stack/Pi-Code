import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ImproveGatePolicy } from "./pi-rsi/improve/config.ts";

/**
 * Automatic, conservative gate calibration for unattended runs.
 *
 * The gate used to be a fixed policy: a project whose eval store holds fewer
 * cases than `minCases` could never promote anything, and nothing but a human
 * editing `rsi-config.json` (or hand-crafting more cases) could change that.
 *
 * This module keeps the quality bar intact and only adapts the *sample-size*
 * requirement to the evidence that actually exists:
 *
 * - `minCases` may drop to the size of the feedback pool, never below
 *   `GATE_FLOORS.minCases` (5). A pool of 4 keeps the configured value, so the
 *   round is rejected and the automatic solidify rule keeps collecting cases.
 * - `minAbsoluteGain`, `maxRegressions` and `minRuns` are never relaxed. A 5%
 *   absolute gain with zero regressions and three runs stays the bar even when
 *   the pool is small. `minWinFraction` is re-based onto the addressable set by
 *   `rebaseWinFraction`, which keeps the configured fraction as its intent.
 * - Every adjustment is appended to `gate-calibration.jsonl` (best-effort) and
 *   reported on the run message, so an unattended change is still auditable.
 */
export const GATE_AUDIT_FILE = "gate-calibration.jsonl";
/** Keep the audit bounded; older rounds stay in the ledger. */
export const GATE_AUDIT_MAX_LINES = 200;

/** Values the automatic calibration will never go below. */
export const GATE_FLOORS = {
	minCases: 5,
	minAbsoluteGain: 0.05,
	maxRegressions: 0,
	minRuns: 3,
} as const;

export interface GateCalibrationInput {
	/** Configured policy (defaults merged with rsi-config.json overrides). */
	policy: ImproveGatePolicy;
	/** How many non-sealed eval cases the round can actually score. */
	gateTasks: number;
	/** Opt-out for callers that must run the exact configured policy. */
	enabled?: boolean;
}

export interface GateCalibration {
	policy: ImproveGatePolicy;
	adjusted: boolean;
	gateTasks: number;
	/** Present whenever the decision needs explaining (adjusted or floored). */
	reason?: string;
}

export interface GateCalibrationRecord extends GateCalibration {
	at: string;
}

function cleanCount(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.floor(value));
}

/**
 * Clamp `minCases` to the available feedback pool, within the hard floor.
 * Pure: returns a new policy and never mutates the input.
 */
export function calibrateGate(input: GateCalibrationInput): GateCalibration {
	const policy: ImproveGatePolicy = { ...input.policy };
	const gateTasks = cleanCount(input.gateTasks);
	if (input.enabled === false) return { policy, adjusted: false, gateTasks };
	// Enough evidence already: honour the configured policy verbatim.
	if (gateTasks === 0) {
		return {
			policy,
			adjusted: false,
			gateTasks,
			reason: `eval pool has 0 case(s); keeping minCases ${policy.minCases}`,
		};
	}
	if (policy.minCases <= gateTasks) return { policy, adjusted: false, gateTasks };
	// Too small to measure anything meaningful: keep the configured bar and let
	// the automatic eval-solidify rule grow the pool instead of lowering it.
	if (gateTasks < GATE_FLOORS.minCases) {
		return {
			policy,
			adjusted: false,
			gateTasks,
			reason: `eval pool has ${gateTasks} case(s), below the ${GATE_FLOORS.minCases}-case floor; keeping minCases ${policy.minCases}`,
		};
	}
	const from = policy.minCases;
	policy.minCases = gateTasks;
	return {
		policy,
		adjusted: true,
		gateTasks,
		reason: `eval pool has ${gateTasks} case(s), cannot satisfy minCases ${from}; scoring all ${gateTasks} (gain, regressions and runs unchanged)`,
	};
}

/**
 * Append one calibration record, trimming the file to the newest
 * `GATE_AUDIT_MAX_LINES` lines. Never throws: bookkeeping must not fail a round.
 */
export async function appendGateCalibration(dir: string, record: GateCalibrationRecord): Promise<void> {
	const path = join(dir, GATE_AUDIT_FILE);
	try {
		let lines: string[] = [];
		try {
			const text = await readFile(path, "utf8");
			lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		lines.push(JSON.stringify(record));
		if (lines.length > GATE_AUDIT_MAX_LINES) lines = lines.slice(-GATE_AUDIT_MAX_LINES);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, `${lines.join("\n")}\n`, "utf8");
	} catch {
		// Best-effort audit trail.
	}
}

/** Read the audit trail newest-last; tolerant of a missing or partial file. */
export async function readGateCalibrations(dir: string): Promise<GateCalibrationRecord[]> {
	try {
		const text = await readFile(join(dir, GATE_AUDIT_FILE), "utf8");
		const records: GateCalibrationRecord[] = [];
		for (const line of text.split(/\r?\n/)) {
			if (line.trim().length === 0) continue;
			try {
				records.push(JSON.parse(line) as GateCalibrationRecord);
			} catch {
				// A torn line is skipped, not fatal.
			}
		}
		return records;
	} catch {
		return [];
	}
}

/**
 * Re-base the win requirement onto the cases that can actually move.
 *
 * `minWinFraction` is a fraction of *all* scored cases, but a replay-consistency
 * case asserts strings from one recorded session: no skill edit can flip it. With
 * 40 replay cases and 6 policy probes, `30% of 46 = 14` wins is unreachable while
 * the real headroom is 6 — the gate is then correct and the loop is dead.
 *
 * This keeps the configured fraction as the *intent* ("a third of what can move")
 * and applies it to the addressable set instead of the whole pool. It never
 * lowers the gain line, the zero-regression rule, the run count or the noise
 * band, and every rebase is written to the calibration audit.
 */
export function rebaseWinFraction(input: {
	policy: ImproveGatePolicy;
	/** Non-sealed cases the round scores. */
	gateTasks: number;
	/** Cases whose check depends on behaviour the skill controls. */
	addressable: number;
}): { policy: ImproveGatePolicy; adjusted: boolean; required: number; reason?: string } {
	const { policy, addressable } = input;
	const gateTasks = Math.max(1, Math.floor(input.gateTasks));
	// The addressable set is drawn from the same store as the scored set, so it
	// cannot be larger than it. Without the cap a stale or over-counted pool
	// produced a requirement above the number of cases that could ever win.
	const pool = Math.min(Math.max(0, Math.floor(addressable)), gateTasks);
	if (pool === 0) return { policy, adjusted: false, required: 0 };
	const required = Math.max(1, Math.ceil(policy.minWinFraction * pool));
	const fraction = Math.min(policy.minWinFraction, required / gateTasks);
	if (fraction >= policy.minWinFraction) return { policy, adjusted: false, required };
	return {
		policy: { ...policy, minWinFraction: fraction },
		adjusted: true,
		required,
		reason: `wins re-based to ${required} of ${pool} addressable case(s) instead of ${Math.ceil(policy.minWinFraction * gateTasks)} of ${gateTasks}`,
	};
}
