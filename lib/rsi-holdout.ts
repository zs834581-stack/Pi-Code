/**
 * Growing the held-out set to a size that can actually hold anything out.
 *
 * The gate decides promotions by comparing the candidate against the sealed
 * split, and a sealed split of two cases decides almost nothing: two coin flips
 * agree with each other a quarter of the time. The floor here is eight, which is
 * the smallest count where a single lucky case cannot carry a verdict.
 *
 * Selection is restricted to cases that are honestly held out:
 *
 *   - `train` (or an undeclared legacy split), never an existing `gate` — moving
 *     a case the loop is already optimizing against would launder it;
 *   - decidable check only — a rubric case cannot be frozen meaningfully and
 *     cannot differ between arms in this environment;
 *   - provenance present and current, of a kind the workspace can vouch for
 *     (`contract-policy`, `trace-policy`). `experience` cases are
 *     the loop's own regression guards, `adversarial` records are refutations,
 *     and `measured-failure` prompts are shown to the proposer, so none of them
 *     is exam material. `trace-policy` is derived
 *     from an observed project trajectory (its `evidence` names the project, not
 *     the loop), so it is vouched for exactly like a contract policy — leaving it
 *     out was an oversight that kept a store with ten derivation rules at a
 *     two-case exam;
 *   - not already withdrawn — evidence a rollback voided must not be promoted
 *     into the exam.
 *
 * Order is deterministic (hash of the case identity, then id), so two runs over
 * the same store promote the same cases and the lock does not churn.
 */
import { readEvalStore } from "./rsi-eval-ingest.ts";
import { artifactHash, readProvenance } from "./rsi-eval-provenance.ts";
import { recordSealedAppend, verifySealed, readSealedLockState } from "./rsi-sealed-lock.ts";
import { GATE_FLOORS } from "./rsi-gate-auto.ts";
import { listEvalTasksSafe } from "./rsi-eval-ingest.ts";
import type { EvalTask } from "./pi-rsi/improve/types.ts";
import { writeEvalSplit } from "./rsi-eval-ingest.ts";

/** Smallest sealed set where one lucky case cannot decide a verdict. */
export const SEALED_FLOOR = 8;

export interface HoldoutResult {
	/** Cases moved from train to sealed this call. */
	promoted: string[];
	/** Sealed cases after the call. */
	sealed: number;
	/** Eligible cases that exist at all (for reporting a real shortfall). */
	eligible: number;
	/** Why the floor could not be met, when it could not. */
	shortfall?: string;
	/**
	 * Whether the sealed split is large enough to decide anything. A shortfall
	 * exam may still be scored, but its pass-rate difference is noise: two cases
	 * disagree with themselves a quarter of the time, so nothing may revert or
	 * be justified on that difference.
	 */
	decisive: boolean;
}

/**
 * Raise the sealed split to `floor` (default 8), freezing what it promotes.
 *
 * Never throws on a store it cannot read: the caller is the round entry point,
 * and a holdout that cannot be built must not become a failed round. It returns
 * `promoted: []` with a reason instead, which the caller reports.
 */
export async function ensureSealedFloor(
	dir: string,
	options: { floor?: number } = {},
): Promise<HoldoutResult> {
	const floor = Math.max(1, options.floor ?? SEALED_FLOOR);
	const store = await readEvalStore(dir).catch(() => undefined);
	if (store === undefined || store.error !== undefined) {
		return { promoted: [], sealed: 0, eligible: 0, shortfall: store?.error ?? "eval store unreadable", decisive: false };
	}
	const sealed = store.tasks.filter((task) => task.split === "sealed");
	if (sealed.length >= floor) {
		return { promoted: [], sealed: sealed.length, eligible: 0, decisive: true };
	}

	const records = await readProvenance(dir).catch(() => new Map());
	const eligible = store.tasks
		.filter((task) => task.split !== "sealed" && task.split !== "gate")
		.filter((task) => task.check.type !== "model_rubric")
		.filter((task) => {
			const record = records.get(task.id);
			if (record === undefined) return false;
			if (record.artifactHash !== artifactHash(task)) return false;
			// The exam comes from the workspace, not from the loop's own lessons.
			// An `experience` case is a regression guard for one specific lesson;
			// sealing it would remove that guard and, worse, let the loop grade
			// itself on material it produced. `adversarial` records are refutations
			// (`refuted: true`), so they can never justify a sealed case either.
			if (record.refuted === true) return false;
			if (record.kind !== "contract-policy" && record.kind !== "trace-policy") return false;
			if (record.retractedAt !== undefined) return false;
			return true;
		})
		.sort((left, right) => {
			const byHash = artifactHash(left).localeCompare(artifactHash(right));
			return byHash !== 0 ? byHash : left.id.localeCompare(right.id);
		});

	const need = floor - sealed.length;
	// Leave the gate a pool of its own. A holdout that consumes the whole store
	// makes every later round uncalibratable (`GATE_FLOORS.minCases`), and a round
	// with no gate cases cannot promote anything. On a store too small to satisfy
	// both, the floor wins only as far as the gate allows and the shortfall is
	// reported.
	const nonSealed = store.tasks.length - sealed.length;
	// A store already below the gate floor cannot spare a large holdout: keep at
	// least one case for the gate rather than sealing everything.
	const cap = nonSealed <= GATE_FLOORS.minCases ? Math.max(0, nonSealed - 1) : nonSealed - GATE_FLOORS.minCases;
	const chosen = eligible.slice(0, Math.min(need, cap));
	if (chosen.length === 0) {
		return {
			promoted: [],
			sealed: sealed.length,
			eligible: eligible.length,
			shortfall:
				eligible.length === 0
					? `no eligible train case (need ${need}; measured-failure prompts are training material, not holdout)`
					: `no room to grow the sealed split (need ${need}; ${eligible.length} eligible; gate reserve leaves cap ${cap})`,
			decisive: false,
		};
	}

	// Refuse to rewrite the split when a locked sealed case has already been
	// modified or removed: writing first and discovering the tamper at freeze time
	// would leave the files changed while the lock still describes the old set.
	// A corrupt lock is not "no lock": fail closed before touching the split.
	const lockState = await readSealedLockState(dir);
	if (lockState.status === "corrupt") {
		return {
			promoted: [],
			sealed: sealed.length,
			eligible: eligible.length,
			shortfall: `sealed lock is unreadable (${lockState.reason}); refusing to grow the exam`,
			decisive: false,
		};
	}
	const lock = lockState.status === "ok" ? lockState.lock : undefined;
	if (lock !== undefined) {
		const existing = verifySealed(store.tasks, lock);
		if (existing.violations.length > 0) {
			return {
				promoted: [],
				sealed: sealed.length,
				eligible: eligible.length,
				shortfall: `sealed split failed integrity check (${existing.violations
					.map((violation) => `${violation.type} ${violation.id}`)
					.join(", ")}); refusing to grow the exam`,
				decisive: false,
			};
		}
	}

	const chosenIds = new Set(chosen.map((task) => task.id));
	const written = await writeEvalSplit(dir, chosenIds, "sealed");
	if (written === 0) {
		return {
			promoted: [],
			sealed: sealed.length,
			eligible: eligible.length,
			shortfall: "eval files did not contain the selected cases",
			decisive: false,
		};
	}

	// Freeze immediately: an unfrozen sealed case makes `readSealedIntegrity`
	// refuse the next round, so promoting without freezing would convert a
	// shortfall into a hard stop. A tamper racing this write rolls the split back
	// so the files and the lock never disagree.
	const after = await listEvalTasksSafe(dir);
	const integrity = verifySealed(after, lock);
	if (integrity.violations.length > 0) {
		const rolledBack = await writeEvalSplit(dir, chosenIds, "train").catch(() => 0);
		return {
			promoted: [],
			sealed: sealed.length,
			eligible: eligible.length,
			shortfall: `sealed split failed integrity check while freezing (${integrity.violations
				.map((violation) => `${violation.type} ${violation.id}`)
				.join(", ")})${rolledBack === chosen.length ? "; split change rolled back" : "; split change may remain"}`,
			decisive: false,
		};
	}
	if (!integrity.ok) {
		try {
			await recordSealedAppend(dir, after);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			const rolledBack = await writeEvalSplit(dir, chosenIds, "train").catch(() => 0);
			return {
				promoted: [],
				sealed: sealed.length,
				eligible: eligible.length,
				shortfall: `could not freeze the grown holdout: ${reason}${rolledBack === chosen.length ? " (split change rolled back)" : " (split change may remain)"}`,
				decisive: false,
			};
		}
	}
	const frozen = await listEvalTasksSafe(dir).catch(() => after);
	const sealedAfter = frozen.filter((task) => task.split === "sealed").length;
	return {
		promoted: chosen.map((task) => task.id),
		sealed: sealedAfter,
		eligible: eligible.length,
		...(sealedAfter >= floor
			? {}
			: { shortfall: `only ${eligible.length} eligible train case(s); sealed ${sealedAfter}/${floor}` }),
		decisive: sealedAfter >= floor,
	};
}

/** Ids the proposer must not see, derived from the current sealed split. */
export async function sealedCaseIds(dir: string): Promise<Set<string>> {
	const tasks = await listEvalTasksSafe(dir).catch(() => [] as EvalTask[]);
	return new Set(tasks.filter((task) => task.split === "sealed").map((task) => task.id));
}
