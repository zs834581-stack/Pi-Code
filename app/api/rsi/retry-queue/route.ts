import { NextResponse } from "next/server";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";
import {
  DEFAULT_RETRY_QUEUE_OPTIONS,
  clearRetryJob,
  clearRetryQueue,
  defaultRetryQueueIO,
  loadRetryQueue,
  mutateRetryQueue,
  rescheduleDeadRetryJobs,
  retryQueueSummary,
  RetryQueueLockedError,
  type RetryQueue,
} from "@/lib/rsi-retry-queue";

export const dynamic = "force-dynamic";

function rsiDir(): string {
  return resolvePiRsiDataDir({ env: process.env });
}

/** Read-only view: no full rule snapshot, no prompt or answer content. */
function view(queue: RetryQueue) {
  return {
    summary: retryQueueSummary(queue, new Date()),
    jobs: queue.jobs.map((job) => ({
      key: job.key,
      action: job.rule.action,
      status: job.status,
      attempts: job.attempts,
      nextRunAt: job.nextRunAt,
      lastError: job.lastError,
      cwd: job.cwd,
    })),
  };
}

export async function GET() {
  return NextResponse.json(view(loadRetryQueue(rsiDir())));
}

/**
 * Operator escape hatch. `retry_now` puts exhausted entries back in play (one
 * rule when `key` is given), `clear` removes entries. Neither runs an action:
 * the next auto-learn event or session start will drain the queue as usual.
 */
export async function POST(req: Request) {
  let body: unknown = null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const raw = body as { action?: unknown; key?: unknown } | null;
  const action = raw?.action;
  if (action !== "retry_now" && action !== "clear") {
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }
  const key = typeof raw?.key === "string" && raw.key.length > 0 ? raw.key.slice(0, 64) : undefined;
  try {
    const now = new Date();
    let count = 0;
    const queue = mutateRetryQueue(rsiDir(), (current) => {
      if (action === "clear") {
        count = key === undefined
          ? current.jobs.length
          : current.jobs.filter((job) => job.key === key).length;
        return key === undefined ? clearRetryQueue() : clearRetryJob(current, key);
      }
      const rescheduled = rescheduleDeadRetryJobs(current, now, key);
      count = rescheduled.count;
      return rescheduled.queue;
    }, defaultRetryQueueIO, DEFAULT_RETRY_QUEUE_OPTIONS);
    return NextResponse.json({ ok: true, count, ...view(queue) });
  } catch (error) {
    // Another process holds the write lock: the action is retryable, not a
    // server fault, and the panel should not claim the queue is broken.
    const locked = error instanceof RetryQueueLockedError;
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : String(error),
        ...(locked ? { retryable: true } : {}),
      },
      { status: locked ? 409 : 500 },
    );
  }
}
