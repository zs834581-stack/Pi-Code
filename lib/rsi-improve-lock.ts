/**
 * Cross-process claim for one improvement round.
 *
 * `tryClaimImprovementCwd` is a module-level `Map`, so it serializes rounds
 * inside a single Node process and nothing more. The desktop app runs at least
 * two: the Next server that owns the panel and the scheduler lease, and the
 * agent process that fires the lifecycle hooks. When both decide to improve the
 * same project the second claim is invisible to the first, and the loser does
 * not fail loudly — it replays against its own baseline and writes the same
 * components, so the later `backup` overwrites the earlier one and `applied.json`
 * ends up describing whichever round finished last. A promoted round can be
 * undone by a stale baseline that never saw it.
 *
 * The claim is an exclusive-create file (`wx`) under `<rsiDir>/locks`. `wx` is
 * atomic across processes on every platform we ship, and unlike a lock
 * *directory* it is cheap to remove on Windows. The holder records pid, host and
 * a token so:
 *
 * - a claim left behind by a killed process is reclaimed immediately (the pid is
 *   probed), instead of blocking that project until the TTL expires;
 * - a late `release` from a round whose claim already expired cannot delete the
 *   live holder's file (the token no longer matches);
 * - a shared data directory on another machine (no pid to probe) still expires
 *   after the same hard cap the job registry uses.
 */

import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { IMPROVEMENT_CLAIM_TTL_MS } from "./rsi-jobs";
import { projectKey } from "./rsi-project-key";

export const IMPROVE_LOCK_DIR = "locks";

/**
 * A claim older than this is considered abandoned.
 *
 * It must cover the longest legitimate round. The single-round job cap
 * (`JOB_MAX_RUNNING_MS`, 2h5m) does not: one entry point runs up to five
 * sequential graded rounds, so a real round can hold the claim for 2.5h+. When
 * the cap is short, the *next* round steals the live claim and replays against a
 * baseline the running round has not written yet — the exact corruption the
 * file exists to prevent. A crashed holder is still recovered immediately by the
 * pid probe; the TTL only guards a foreign host or a reused pid.
 */
export const IMPROVE_LOCK_STALE_MS = IMPROVEMENT_CLAIM_TTL_MS;

/**
 * Reading a lock file that is mid-write (created by `wx`, not yet filled) must
 * not be mistaken for a corrupt claim worth stealing.
 */
const PARTIAL_WRITE_GRACE_MS = 5_000;

export interface ImproveLockOwner {
	pid: number;
	host: string;
	token: string;
	at: string;
}

export type ImproveLockClaim =
	/** This process owns the project; call `release` when the round ends. */
	| { kind: "held"; release: () => void }
	/** Another live round owns it. */
	| { kind: "busy"; owner?: ImproveLockOwner }
	/**
	 * The lock could not be created at all (read-only data dir, missing mount).
	 * The caller proceeds on the in-process claim alone: refusing the round here
	 * would report "busy" for a fault that has nothing to do with contention, and
	 * the round will fail honestly on its first write anyway.
	 */
	| { kind: "degraded"; reason: string };

/** Deterministic so every process derives the same file for one project. */
export function improveLockPath(rsiDir: string, cwd: string): string {
	const digest = createHash("sha1").update(projectKey(cwd)).digest("hex").slice(0, 16);
	return join(rsiDir, IMPROVE_LOCK_DIR, `improve-${digest}.lock`);
}

function readOwner(path: string): ImproveLockOwner | undefined {
	try {
		const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (typeof raw !== "object" || raw === null) return undefined;
		const record = raw as Record<string, unknown>;
		if (typeof record.pid !== "number" || typeof record.host !== "string") return undefined;
		if (typeof record.token !== "string" || typeof record.at !== "string") return undefined;
		return { pid: record.pid, host: record.host, token: record.token, at: record.at };
	} catch {
		return undefined;
	}
}

function lockAgeMs(path: string, now: number): number | undefined {
	try {
		return Math.max(0, now - statSync(path).mtimeMs);
	} catch {
		return undefined;
	}
}

/** Is the recorded holder still able to run this round? */
function isAlive(owner: ImproveLockOwner, now: number): boolean {
	const startedAt = new Date(owner.at).getTime();
	// A clock rollback leaves `at` in the future; the TTL is the only bound that
	// still holds, so a bad timestamp must not keep the claim alive forever.
	if (!Number.isFinite(startedAt) || now - startedAt > IMPROVE_LOCK_STALE_MS) return false;
	if (owner.host !== hostname()) {
		// Shared data dir across machines: there is no pid to probe, so freshness
		// (checked above) is the whole test.
		return true;
	}
	if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
	// Our own pid means this process already holds the claim: a second call is a
	// duplicate (the in-process claim refuses those first), so it must read as
	// busy rather than as a leftover to steal. A file left behind by a previous
	// process whose pid was later reused still expires through the TTL above.
	if (owner.pid === process.pid) return true;
	try {
		process.kill(owner.pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Take the cross-process claim for `cwd`, or say why it was not taken.
 *
 * Synchronous on purpose: the callers already hold a synchronous in-process
 * claim, and a round that must wait for a lock would hold a job slot doing
 * nothing. Contention is reported, not queued.
 */
export function claimImproveLock(rsiDir: string, cwd: string, now: number = Date.now()): ImproveLockClaim {
	const path = improveLockPath(rsiDir, cwd);
	const token = randomUUID();
	const payload = JSON.stringify({
		pid: process.pid,
		host: hostname(),
		token,
		at: new Date(now).toISOString(),
	} satisfies ImproveLockOwner);

	let fd: number | undefined;
	try {
		mkdirSync(join(rsiDir, IMPROVE_LOCK_DIR), { recursive: true });
		fd = openSync(path, "wx");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EEXIST") {
			// Node's fs errors already carry their code in `message`; prefixing it
			// again made the degraded reason read "ENOENT: ENOENT: ...".
			return { kind: "degraded", reason: (error as Error).message || `${code ?? "error"} while creating the lock` };
		}
		const owner = readOwner(path);
		// A file we cannot parse is only worth stealing once the writer has had
		// time to fill it; before that it is an in-flight claim.
		if (owner === undefined) {
			const age = lockAgeMs(path, now);
			if (age !== undefined && age < PARTIAL_WRITE_GRACE_MS) return { kind: "busy" };
		} else if (isAlive(owner, now)) {
			return { kind: "busy", owner };
		}
		try {
			unlinkSync(path);
		} catch {
			// Windows reports EBUSY while another handle is open; a live holder is
			// already excluded above, so this is a transient reader. Report busy
			// and let the next round retry rather than claim without the file.
			return { kind: "busy", owner };
		}
		try {
			fd = openSync(path, "wx");
		} catch (retryError) {
			// Another process won the race between unlink and open.
			const retryCode = (retryError as NodeJS.ErrnoException).code;
			if (retryCode === "EEXIST") return { kind: "busy", owner: readOwner(path) };
			return { kind: "degraded", reason: (retryError as Error).message || `${retryCode ?? "error"} while creating the lock` };
		}
	}

	try {
		writeSync(fd, payload, null, "utf8");
	} catch (error) {
		try {
			closeSync(fd);
		} catch {
			// Nothing to recover from: the claim is dropped below.
		}
		releaseFile(path, token);
		return { kind: "degraded", reason: `lock write failed: ${(error as Error).message}` };
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Already closed by the error path.
		}
	}

	let released = false;
	return {
		kind: "held",
		release: () => {
			if (released) return;
			released = true;
			releaseFile(path, token);
		},
	};
}

/** Remove the claim only if it is still ours. */
function releaseFile(path: string, token: string): void {
	try {
		const current = readOwner(path);
		if (current !== undefined && current.token !== token) return;
		unlinkSync(path);
	} catch {
		// A vanished file or a foreign lock: nothing this round owns to release.
	}
}
