import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { RsiConfig } from "./pi-rsi/config.ts";
import {
  buildExtractionPrompt,
  EXTRACTION_SYSTEM_PROMPT,
  parseExtractionArray,
  withTimeout,
} from "./pi-rsi/extract.ts";
import { withStoreLock } from "./pi-rsi/lock.ts";
import { mergeInto } from "./pi-rsi/merge.ts";
import {
  defaultRsiDir,
  experienceFilePath,
  listPending,
  loadExperiences,
  prunePending,
  removePending,
  rewriteExperiences,
  type PendingEntry,
} from "./pi-rsi/store.ts";

export const PENDING_REPORT_FILE = "rsi-pending-report.json";

/** A model call shaped like the extraction completion the extension uses. */
export interface PendingReplayCompleteRequest {
  systemPrompt: string;
  prompt: string;
  signal: AbortSignal;
}

export type PendingReplayComplete = (request: PendingReplayCompleteRequest) => Promise<string>;

export interface PendingRetryOptions {
  /** Missing means "no model available"; pending items are kept untouched. */
  complete?: PendingReplayComplete;
  config: Pick<RsiConfig, "maxPerSession" | "timeoutMs" | "mergeThreshold" | "pendingTtlDays" | "pendingMax">;
  /** Upper bound for this run, independent of `config.pendingMax`. */
  max?: number;
  now?: () => Date;
}

export interface PendingReplayFailure {
  /** Creation stamp of the pending entry, so a failure can be matched to it. */
  createdAt: string;
  /** Why the replay failed (model/parse/store error), bounded for the report. */
  error: string;
}

export interface PendingRetryResult {
  attempted: number;
  processed: number;
  kept: number;
  skipped: number;
  /** Number of experiences merged or created by the successful replays. */
  experiences: number;
  /** Entries where the model returned a valid empty `[]` and were archived. */
  noExperience?: number;
  error?: string;
  /** Per-entry failure reasons; kept entries were not dropped, only diagnosed. */
  failures?: PendingReplayFailure[];
}

export interface PendingReplayReport extends PendingRetryResult {
  at: string;
}

export function pendingReportPath(dir: string = defaultRsiDir()): string {
  return join(dir, PENDING_REPORT_FILE);
}

function emptyResult(kept = 0): PendingRetryResult {
  return { attempted: 0, processed: 0, kept, skipped: 0, experiences: 0 };
}

function clampRunLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(20, Math.max(1, Math.trunc(value)));
}

type ReplayOutcome = { kind: "experiences"; count: number } | { kind: "no_experience" };

/** Move a settled pending entry to the archive directory instead of deleting it. */
async function archivePending(dir: string, entry: PendingEntry): Promise<void> {
  const archive = join(dir, "archive", "pending");
  await mkdir(archive, { recursive: true });
  const target = join(archive, basename(entry.path));
  await rename(entry.path, target);
}

async function replayOne(
  dir: string,
  entry: PendingEntry,
  options: PendingRetryOptions,
  complete: PendingReplayComplete,
  now: Date,
): Promise<ReplayOutcome> {
  const signal = AbortSignal.timeout(options.config.timeoutMs);
  const prompt = buildExtractionPrompt(entry.item.digest, entry.item.cwd);
  const text = await withTimeout(
    complete({ systemPrompt: EXTRACTION_SYSTEM_PROMPT, prompt, signal }),
    options.config.timeoutMs,
  );
  const { rawCount, inputs } = parseExtractionArray(text, entry.item.errors, options.config.maxPerSession);
  // A valid empty array is a settled verdict: the transcript contained nothing
  // verified to learn. Archive the entry so the failure episode survives without
  // retrying it five times into a dead queue. A non-empty array whose rows all
  // fail validation, a malformed output, a timeout or a model error is still a
  // real failure and stays queued for retry.
  if (rawCount === 0) return { kind: "no_experience" };
  if (inputs.length === 0) throw new Error("extraction returned no usable experience");
  await withStoreLock(dir, async () => {
    const file = experienceFilePath(dir);
    let list = await loadExperiences(file);
    for (const input of inputs) {
      list = mergeInto(
        list,
        { ...input, originCwd: input.originCwd ?? entry.item.cwd },
        now,
        options.config.mergeThreshold,
      ).list;
    }
    await rewriteExperiences(file, list);
  });
  return { kind: "experiences", count: inputs.length };
}

/**
 * Replay queued extractions once. Mirrors `/rsi-consolidate`: prune first,
 * remove each item that replays, keep the ones that fail so the next run can
 * retry them. Never throws for a single bad item.
 */
export async function retryPendingExperiences(
  dir: string = defaultRsiDir(),
  options: PendingRetryOptions,
  now: Date = options.now?.() ?? new Date(),
): Promise<PendingRetryResult> {
  const entries = await listPending(dir);
  if (entries.length === 0) return emptyResult();

  const complete = options.complete;
  if (complete === undefined) {
    return { ...emptyResult(entries.length), error: "no model available for extraction" };
  }

  await prunePending(dir, options.config.pendingTtlDays, options.config.pendingMax, now);
  const remaining = await listPending(dir);
  const limit = clampRunLimit(options.max, options.config.pendingMax);
  const batch = remaining.slice(0, limit);
  const result: PendingRetryResult = {
    ...emptyResult(),
    skipped: remaining.length - batch.length,
  };

  for (const entry of batch) {
    result.attempted += 1;
    try {
      const outcome = await replayOne(dir, entry, options, complete, now);
      if (outcome.kind === "no_experience") {
        await archivePending(dir, entry);
        result.noExperience = (result.noExperience ?? 0) + 1;
      } else {
        result.experiences += outcome.count;
        await removePending(entry.path);
      }
      result.processed += 1;
    } catch (error) {
      result.kept += 1;
      const message = error instanceof Error ? error.message : String(error);
      (result.failures ??= []).push({
        createdAt: entry.item.createdAt,
        error: message.slice(0, 300),
      });
    }
  }

  return result;
}

export async function readPendingReport(dir: string = defaultRsiDir()): Promise<PendingReplayReport | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(pendingReportPath(dir), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const raw = parsed as Record<string, unknown>;
    const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    if (typeof raw.at !== "string") return undefined;
    const failures = Array.isArray(raw.failures)
      ? raw.failures
          .filter(
            (entry): entry is { createdAt: string; error: string } =>
              typeof entry === "object" &&
              entry !== null &&
              typeof (entry as Record<string, unknown>).createdAt === "string" &&
              typeof (entry as Record<string, unknown>).error === "string",
          )
          .slice(0, 20)
          .map((entry) => ({ createdAt: entry.createdAt, error: entry.error.slice(0, 300) }))
      : [];
    return {
      at: raw.at,
      attempted: number(raw.attempted),
      processed: number(raw.processed),
      kept: number(raw.kept),
      skipped: number(raw.skipped),
      experiences: number(raw.experiences),
      ...(typeof raw.noExperience === "number" ? { noExperience: number(raw.noExperience) } : {}),
      ...(typeof raw.error === "string" ? { error: raw.error } : {}),
      ...(failures.length === 0 ? {} : { failures }),
    };
  } catch {
    return undefined;
  }
}

/** Persist the last replay outcome for the panel. Counts only; never digests. */
export async function writePendingReport(
  dir: string,
  result: PendingRetryResult,
  now: Date = new Date(),
): Promise<PendingReplayReport> {
  const report: PendingReplayReport = { at: now.toISOString(), ...result };
  const path = pendingReportPath(dir);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await rename(tmp, path);
  return report;
}
