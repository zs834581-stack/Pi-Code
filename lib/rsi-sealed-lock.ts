import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { replaceFileAtomicSync } from "./atomic-file.ts";
import { hashText } from "./pi-rsi/improve/skill-block.ts";
import type { EvalTask } from "./pi-rsi/improve/types.ts";
import type { CheckedTask } from "./rsi-eval-partial.ts";

/**
 * R13 — frozen evaluator protection for the `sealed` eval split.
 *
 * R8 introduced `sealed` tasks as a held-out generalization set, but the evals
 * directory is still writable by the solidify path. A self-improving agent must
 * not be able to rewrite its own exam questions: once a sealed case is frozen
 * (recorded in this lock), its content is read-only. New sealed cases may be
 * appended as curated cases, and are frozen on append; existing ones can never
 * be modified or deleted. The lock carries a checksum of the whole sealed set so
 * external (out-of-band) edits are detectable.
 *
 * The lock lives at `<rsiDir>/evals/.sealed.lock.json`. It deliberately does not
 * end in `.jsonl`, so `loadEvalTasks` (which only scans `*.jsonl`) never mistakes
 * it for an eval task. This is fork glue — it never touches the vendored tree.
 */

export const SEALED_LOCK_FILE = ".sealed.lock.json";

export interface SealedLockEntry {
	id: string;
	hash: string;
}

export interface SealedLock {
	version: 1;
	frozen: boolean;
	entries: SealedLockEntry[];
	/** SHA-256 of the sorted `id:hash` lines for the whole sealed set. */
	checksum: string;
	updatedAt: string;
}

/** Raised when a write/delete would violate the frozen sealed evaluator. */
export class SealedFrozenError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SealedFrozenError";
	}
}

/**
 * Full-content hash of a sealed task. Unlike R9's `evalSetHash` (which uses
 * `check.type` only for comparability), freezing must detect *any* content edit —
 * changing a rubric/pattern/answer without changing its type must still be caught.
 */
export function sealedTaskHash(task: EvalTask): string {
	const checks = (task as CheckedTask).checks;
	return hashText(
		JSON.stringify({
			id: task.id,
			prompt: task.prompt,
			check: task.check,
			// P2 — the sub-checks are graded, so they are part of the frozen content.
			// Absent on a binary case, so every existing checksum stays identical.
			...(checks === undefined ? {} : { checks }),
			...(task.cwd === undefined ? {} : { cwd: task.cwd }),
			...(task.timeoutMs === undefined ? {} : { timeoutMs: task.timeoutMs }),
			split: task.split ?? "train",
		}),
	);
}

/** Stable checksum of the current sealed subset (order-independent). */
export function computeSealedChecksum(tasks: readonly EvalTask[]): string {
	const lines = tasks
		.filter((task) => task.split === "sealed")
		.map((task) => `${task.id}:${sealedTaskHash(task)}`)
		.sort();
	return hashText(lines.join("\n"));
}

export function sealedLockPath(dir: string): string {
	return join(dir, "evals", SEALED_LOCK_FILE);
}

function isValidEntry(value: unknown): value is SealedLockEntry {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const raw = value as Record<string, unknown>;
	return typeof raw.id === "string" && raw.id.length > 0 && typeof raw.hash === "string" && raw.hash.length > 0;
}

export type SealedLockRead =
	| { status: "ok"; lock: SealedLock }
	| { status: "missing" }
	| { status: "corrupt"; reason: string };

/**
 * Read the lock while distinguishing "no lock yet" from "lock exists but is
 * unreadable". Writers must not treat a corrupt lock as permission to freeze
 * whatever set happens to be on disk.
 */
export async function readSealedLockState(dir: string): Promise<SealedLockRead> {
	let text: string;
	try {
		text = await readFile(sealedLockPath(dir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
		return { status: "corrupt", reason: error instanceof Error ? error.message : String(error) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { status: "corrupt", reason: "lock file is not valid JSON" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { status: "corrupt", reason: "lock file is not an object" };
	}
	const raw = parsed as Record<string, unknown>;
	if (
		raw.version !== 1 ||
		typeof raw.frozen !== "boolean" ||
		!Array.isArray(raw.entries) ||
		!raw.entries.every(isValidEntry) ||
		typeof raw.checksum !== "string" ||
		typeof raw.updatedAt !== "string"
	) {
		return { status: "corrupt", reason: "lock file is malformed" };
	}
	return {
		status: "ok",
		lock: {
			version: 1,
			frozen: raw.frozen,
			entries: raw.entries as SealedLockEntry[],
			checksum: raw.checksum,
			updatedAt: raw.updatedAt,
		},
	};
}

/** Read the lock, treating a missing/corrupt file as "no lock" (never throws). */
export async function readSealedLock(dir: string): Promise<SealedLock | undefined> {
	const state = await readSealedLockState(dir);
	return state.status === "ok" ? state.lock : undefined;
}

export async function writeSealedLock(dir: string, lock: SealedLock): Promise<void> {
	const path = sealedLockPath(dir);
	await mkdir(join(dir, "evals"), { recursive: true });
	// Atomic replace: a truncated lock reads as "no lock" (freezeSealed would
	// then accept any tampered set as fresh, and integrity would look unfrozen).
	replaceFileAtomicSync(path, `${JSON.stringify(lock, null, 2)}\n`);
}

export interface SealedViolation {
	type: "modified" | "missing";
	id: string;
}

export interface SealedIntegrity {
	/** Whether the lock exists and marks the set as frozen. */
	frozen: boolean;
	/** Number of sealed cases currently present on disk. */
	count: number;
	/** Number of cases recorded in the lock. */
	lockedCount: number;
	/** Checksum of the current sealed subset. */
	checksum: string;
	/** Checksum recorded in the lock (undefined when there is no valid lock). */
	recordedChecksum?: string;
	/**
	 * True when the sealed set is fully protected and matches the lock. A set with
	 * zero sealed cases is trivially OK. Any modified/missing/unfrozen case or a
	 * checksum mismatch makes this false, so callers can refuse to run/improve.
	 */
	ok: boolean;
	violations: SealedViolation[];
	/** Sealed ids present on disk but not recorded in the lock (uncurated additions). */
	unfrozen: string[];
	/**
	 * Set when the eval store could not be read at all. The caller should report
	 * the real load error (and let the normal load path do so) rather than treat
	 * an unreadable file as tampering.
	 */
	unreadable?: string;
}

/** Compare the on-disk sealed subset against a lock, without touching the fs. */
export function verifySealed(tasks: readonly EvalTask[], lock: SealedLock | undefined): SealedIntegrity {
	const sealed = tasks.filter((task) => task.split === "sealed");
	const checksum = computeSealedChecksum(sealed);
	const lockedCount = lock?.entries.length ?? 0;

	// No sealed cases and no recorded entries: nothing to protect, trivially fine.
	if (sealed.length === 0 && lockedCount === 0) {
		return {
			frozen: lock?.frozen ?? false,
			count: 0,
			lockedCount: 0,
			checksum,
			...(lock === undefined ? {} : { recordedChecksum: lock.checksum }),
			ok: true,
			violations: [],
			unfrozen: [],
		};
	}

	const byId = new Map(sealed.map((task) => [task.id, task]));
	const locked = new Map((lock?.entries ?? []).map((entry) => [entry.id, entry]));
	const violations: SealedViolation[] = [];
	for (const entry of locked.values()) {
		const task = byId.get(entry.id);
		if (task === undefined) violations.push({ type: "missing", id: entry.id });
		else if (sealedTaskHash(task) !== entry.hash) violations.push({ type: "modified", id: entry.id });
	}
	const unfrozen = sealed.filter((task) => !locked.has(task.id)).map((task) => task.id);
	const frozen = lock?.frozen === true;
	const ok = frozen && violations.length === 0 && unfrozen.length === 0 && lock?.checksum === checksum;
	return {
		frozen,
		count: sealed.length,
		lockedCount,
		checksum,
		...(lock === undefined ? {} : { recordedChecksum: lock.checksum }),
		ok,
		violations,
		unfrozen,
	};
}

/**
 * Freeze the current sealed set. Only *new* cases may be added — a modified or
 * missing locked case is refused, so an attacker cannot launder a tampered
 * evaluator by pressing "re-freeze". Returns the written lock.
 */
export async function freezeSealed(dir: string, tasks: readonly EvalTask[]): Promise<SealedLock> {
	const sealed = tasks.filter((task) => task.split === "sealed");
	const state = await readSealedLockState(dir);
	if (state.status === "corrupt") {
		throw new SealedFrozenError(`cannot freeze: sealed lock is unreadable (${state.reason}); restore or remove it deliberately`);
	}
	const existing = state.status === "ok" ? state.lock : undefined;
	for (const entry of existing?.entries ?? []) {
		const task = sealed.find((candidate) => candidate.id === entry.id);
		if (task === undefined) {
			throw new SealedFrozenError(`cannot freeze: frozen sealed case ${entry.id} is missing; restore it first`);
		}
		if (sealedTaskHash(task) !== entry.hash) {
			throw new SealedFrozenError(`cannot freeze: frozen sealed case ${entry.id} was modified; restore it first`);
		}
	}
	const entries = sealed
		.map((task) => ({ id: task.id, hash: sealedTaskHash(task) }))
		.sort((a, b) => a.id.localeCompare(b.id));
	const lock: SealedLock = {
		version: 1,
		frozen: true,
		entries,
		checksum: computeSealedChecksum(sealed),
		updatedAt: new Date().toISOString(),
	};
	await writeSealedLock(dir, lock);
	return lock;
}

/**
 * Record a newly appended sealed case into the lock (freezing it). `tasks` must
 * be the sealed set *including* the new case. The integrity of any pre-existing
 * frozen entries is checked first, so an out-of-band tamper cannot be absorbed.
 */
export async function recordSealedAppend(dir: string, tasks: readonly EvalTask[]): Promise<void> {
	const state = await readSealedLockState(dir);
	if (state.status === "corrupt") {
		// Re-freezing over a corrupt lock would launder any tampered sealed set.
		throw new SealedFrozenError(`cannot append: sealed lock is unreadable (${state.reason})`);
	}
	const existing = state.status === "ok" ? state.lock : undefined;
	if (existing !== undefined) {
		for (const entry of existing.entries) {
			const task = tasks.find((candidate) => candidate.id === entry.id);
			if (task === undefined || sealedTaskHash(task) !== entry.hash) {
				throw new SealedFrozenError(`cannot append: frozen sealed case ${entry.id} no longer matches the lock`);
			}
		}
	}
	await freezeSealed(dir, tasks);
}

/** Short human label for UI display. */
export function shortChecksum(checksum: string | undefined): string {
	return checksum === undefined ? "—" : `${checksum.slice(0, 12)}…`;
}
