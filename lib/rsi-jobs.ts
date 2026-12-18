import { randomUUID } from "node:crypto";
import type { RsiImproveResponse } from "./api-types";
import { projectKey } from "./rsi-project-key";

/**
 * Runs one improvement in the background so the settings panel can poll it.
 *
 * `runImprovement` writes its report only when it finishes, so the honest
 * progress signal is elapsed time plus a running/done state, not a task
 * counter. Jobs live in this process: the desktop app serves one Node process,
 * and a reload loses only the banner, never the improvement records on disk.
 */

export type RsiJobStatus = "running" | "done" | "error";

export interface RsiJobInfo {
  id: string;
  cwd: string;
  status: RsiJobStatus;
  startedAt: string;
  finishedAt?: string;
  elapsedMs: number;
  result?: RsiImproveResponse;
}

interface JobRecord {
  id: string;
  cwd: string;
  status: RsiJobStatus;
  startedAt: string;
  startedMs: number;
  finishedAt?: string;
  finishedMs?: number;
  result?: RsiImproveResponse;
}

const JOB_TTL_MS = 10 * 60 * 1000;
/** A running job that never settles must not block its project forever. */
const JOB_MAX_RUNNING_MS = 2 * 60 * 60 * 1000 + 5 * 60 * 1000;
const jobs = new Map<string, JobRecord>();

/**
 * Worst-case wall clock of one `runImproveForProject` call.
 *
 * The entry point can run up to `MAX_RECURSIVE_DEPTH` (5) fully-gated rounds in
 * sequence, and each of those aborts at `improve.totalTimeoutMs`, which the
 * config clamps at 2h. A cap below that product expires the claim under a round
 * that is still running — exactly the overlap the claim exists to prevent (the
 * second round reads a baseline the first has not written yet and overwrites its
 * backup). The bound is the configured maximum, not a measured runtime: being
 * generous here only delays the recovery of a *crashed* holder, and that case is
 * handled by the pid probe and the token, not by this timer.
 */
export const IMPROVEMENT_WORST_CASE_MS = 5 * 7_200_000;

/**
 * One improvement round per project, across every entry point: the UI job, the
 * scheduled task, auto-learn and the synchronous route. The job registry alone
 * only covers the background route, so two callers could still write the same
 * components at once (the second backup overwrote the first).
 *
 * The claim carries the time it was taken. A `Set` only released by the round's
 * own `finally` leaks whenever the process loses the round without unwinding —
 * a killed replay, an `ENOSPC` rejection in a fire-and-forget caller, or a
 * machine restart. The project then reports "an improvement is already running"
 * forever, and every later round, scheduled or manual, is refused. Expiring a
 * claim after a hard cap bounds that leak without letting two live rounds
 * overlap: the cap is the worst case of a whole recursive call
 * (`IMPROVEMENT_WORST_CASE_MS`), which no real round can outlive.
 */
const runningCwds = new Map<string, { at: number; token: number }>();
let claimSeq = 0;

/**
 * How long a claim survives without being released.
 *
 * It must cover the longest legitimate round, not the longest single round: a
 * recursive run holds one claim across all its steps. `JOB_MAX_RUNNING_MS` — the
 * single-round job cap — was used here and expired a live recursive round.
 */
export const IMPROVEMENT_CLAIM_TTL_MS = Math.max(JOB_MAX_RUNNING_MS, IMPROVEMENT_WORST_CASE_MS);

function cwdKey(cwd: string): string {
	// Same canonical key as the on-disk improve lock (`projectKey`): a key that
	// lowercased only on Windows made two spellings of one macOS project pass the
	// in-process claim while the disk lock saw them as one project.
	return projectKey(cwd);
}

/** Drop claims whose owner can no longer be running. */
function pruneImprovementClaims(now: number): void {
	for (const [key, claim] of runningCwds) {
		if (now - claim.at > IMPROVEMENT_CLAIM_TTL_MS) runningCwds.delete(key);
	}
}

/** Returns a release function, or undefined when a round is already running. */
export function tryClaimImprovementCwd(cwd: string, now: number = Date.now()): (() => void) | undefined {
	const key = cwdKey(cwd);
	pruneImprovementClaims(now);
	if (runningCwds.has(key)) return undefined;
	const token = ++claimSeq;
	runningCwds.set(key, { at: now, token });
	let released = false;
	return () => {
		if (released) return;
		released = true;
		// Only clear the claim this round took: once a leaked claim has expired
		// and been replaced, a late `finally` from the dead round must not free
		// the live one.
		if (runningCwds.get(key)?.token === token) runningCwds.delete(key);
	};
}

function toInfo(job: JobRecord, now: number): RsiJobInfo {
  return {
    id: job.id,
    cwd: job.cwd,
    status: job.status,
    startedAt: job.startedAt,
    ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
    elapsedMs: Math.max(0, (job.finishedMs ?? now) - job.startedMs),
    ...(job.result === undefined ? {} : { result: job.result }),
  };
}

/** Finished jobs stay readable for ten minutes; running jobs never expire. */
export function pruneRsiJobs(now: number = Date.now()): void {
  for (const [id, job] of jobs) {
    if (job.status === "running") {
      // A hung runner keeps the project's "running" slot forever, so the next
      // Improve click would just reuse a job that never finishes.
      if (now - job.startedMs > JOB_MAX_RUNNING_MS) {
        job.status = "error";
        job.result = {
          ok: false,
          status: "error",
          message: "improvement job exceeded the 2h hard cap without finishing",
        };
        job.finishedMs = now;
        job.finishedAt = new Date(now).toISOString();
      }
      continue;
    }
    if (now - (job.finishedMs ?? job.startedMs) > JOB_TTL_MS) jobs.delete(id);
  }
}

/** Start (or return) the running job for a project. */
export function startRsiJob(
  cwd: string,
  run: () => Promise<RsiImproveResponse>,
  now: () => number = Date.now,
): RsiJobInfo {
  pruneRsiJobs(now());
  const key = cwdKey(cwd);
  for (const job of jobs.values()) {
    if (job.status === "running" && cwdKey(job.cwd) === key) return toInfo(job, now());
  }

  const startedMs = now();
  const job: JobRecord = {
    id: randomUUID(),
    cwd,
    status: "running",
    startedAt: new Date(startedMs).toISOString(),
    startedMs,
  };
  jobs.set(job.id, job);

  void Promise.resolve()
    .then(run)
    .then(
      (result) => {
        job.status = result.ok ? "done" : "error";
        job.result = result;
        job.finishedMs = now();
        job.finishedAt = new Date(job.finishedMs).toISOString();
      },
      (error: unknown) => {
        job.status = "error";
        job.result = {
          ok: false,
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        };
        job.finishedMs = now();
        job.finishedAt = new Date(job.finishedMs).toISOString();
      },
    );

  return toInfo(job, startedMs);
}

export function readRsiJob(id: string, now: number = Date.now()): RsiJobInfo | undefined {
  pruneRsiJobs(now);
  const job = jobs.get(id);
  return job === undefined ? undefined : toInfo(job, now);
}

/** Test hook: forget every job and every improvement claim. */
export function resetRsiJobs(): void {
  jobs.clear();
  runningCwds.clear();
}

/** Wait until a job is no longer running. Test hook; the UI polls instead. */
export async function waitForRsiJob(id: string, timeoutMs = 10_000): Promise<RsiJobInfo | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = readRsiJob(id);
    if (job === undefined || job.status !== "running") return job;
    if (Date.now() > deadline) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
