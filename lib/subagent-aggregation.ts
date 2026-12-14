/**
 * Aggregate N subagent runs into a single structured report for the parent
 * (commander) agent. The existing subagent system already handles dispatch,
 * parallel execution and per-run result recovery; what it lacks is a fan-in
 * step that turns "several independent results" into one汇报 the main agent
 * can read and relay to the user in a single pass.
 *
 * This module is pure (no I/O) so the grouping / ordering / rendering rules
 * are unit-testable. The I/O side (finding a parent's child sessions and
 * reading their runs) lives in the collection helper next to it.
 */

import type { SubagentRunInfo } from "./subagents.ts";
import type { SubagentSessionStatus } from "./types.ts";

export type AggregationStatus = "empty" | "in-progress" | "complete" | "partial";

export interface AggregatedReport {
  /** Overall state of the whole dispatch batch. */
  status: AggregationStatus;
  total: number;
  counts: Record<"completed" | "failed" | "aborted" | "interrupted" | "running" | "queued" | "starting", number>;
  /** Runs whose work finished, regardless of success, in completion order. */
  finished: SubagentRunInfo[];
  /** Runs still working — the parent should wait or poll again. */
  pending: SubagentRunInfo[];
  /** Short neutral flags for the model; never interpreted as success. */
  flags: string[];
}

function emptyCounts(): AggregatedReport["counts"] {
  return { completed: 0, failed: 0, aborted: 0, interrupted: 0, running: 0, queued: 0, starting: 0 };
}

function isPending(status: SubagentSessionStatus): boolean {
  return status === "running" || status === "queued" || status === "starting";
}

/**
 * Group runs by terminal vs pending and derive an honest overall status.
 * A batch is "complete" only when every run finished successfully; any
 * failure/abort alongside successes makes it "partial" — the parent must not
 * present a partial batch as fully done.
 */
export function aggregateRuns(runs: readonly SubagentRunInfo[]): AggregatedReport {
  const counts = emptyCounts();
  for (const run of runs) {
    if (run.status in counts) counts[run.status as keyof typeof counts] += 1;
  }
  const pending = runs.filter((run) => isPending(run.status));
  const finished = runs
    .filter((run) => !isPending(run.status))
    .sort((a, b) => (a.completedAt ?? "").localeCompare(b.completedAt ?? ""));

  const total = runs.length;
  let status: AggregationStatus;
  if (total === 0) status = "empty";
  else if (pending.length > 0) status = "in-progress";
  else if (counts.failed > 0 || counts.aborted > 0 || counts.interrupted > 0) status = "partial";
  else status = "complete";

  const flags: string[] = [];
  if (counts.failed > 0) flags.push(`${counts.failed} failed`);
  if (counts.aborted > 0) flags.push(`${counts.aborted} aborted`);
  if (counts.interrupted > 0) flags.push(`${counts.interrupted} interrupted`);
  if (pending.length > 0) flags.push(`${pending.length} still running`);

  return { status, total, counts, finished, pending, flags };
}

/** Render one run as a compact, attributable block. */
function renderRun(run: SubagentRunInfo, index: number): string {
  const label = run.description || run.profile || `Agent ${index + 1}`;
  const head = `${index + 1}. [${run.status}] ${label} (profile: ${run.profile})`;
  const body = run.status === "completed"
    ? (run.result?.trim() || "(no result text)")
    : run.status === "failed"
      ? `Error: ${run.error?.trim() || "(no error detail)"}`
      : run.status === "aborted"
        ? "Aborted before completion."
        : "Interrupted (session ended mid-run).";
  return `${head}\n${indent(body)}`;
}

function indent(text: string): string {
  return text.split("\n").map((line) => `   ${line}`).join("\n");
}

/**
 * Text form returned to the commander agent as a tool result. Keeps each
 * subagent's output attributable so the parent can relay it faithfully.
 */
export function formatAggregatedReport(report: AggregatedReport): string {
  if (report.status === "empty") {
    return "No subagent runs were found for this session. Nothing to report.";
  }

  const lines: string[] = [];
  const summary = `Subagent batch: ${report.total} task(s) — ${report.counts.completed} completed, ${report.counts.failed} failed, ${report.counts.aborted} aborted, ${report.pending.length} in progress.`;
  lines.push(summary);
  if (report.flags.length > 0) lines.push(`Flags: ${report.flags.join("; ")}.`);

  if (report.finished.length > 0) {
    lines.push("", "Results:");
    report.finished.forEach((run, index) => lines.push(renderRun(run, index)));
  }
  if (report.pending.length > 0) {
    lines.push("", "Still working:");
    report.pending.forEach((run) => {
      lines.push(`   - ${run.description || run.profile} (${run.status})`);
    });
    lines.push("", "Call collect_subagent_results again after they finish to collect their results.");
  }

  const tone = report.status === "complete"
    ? "All delegated tasks succeeded."
    : report.status === "partial"
      ? "Some delegated tasks did not succeed — report them honestly, do not claim full success."
      : "Some tasks are still running — do not claim the work is done.";
  lines.push("", tone);
  return lines.join("\n");
}

/** Convenience: aggregate + render in one call. */
export function summarizeRuns(runs: readonly SubagentRunInfo[]): string {
  return formatAggregatedReport(aggregateRuns(runs));
}

/** Stable ordering keys used by the report; exported for tests. */
export function statusOrder(status: SubagentSessionStatus): number {
  const order: Record<SubagentSessionStatus, number> = {
    failed: 0, aborted: 1, interrupted: 2, completed: 3, running: 4, queued: 5, starting: 6,
  };
  return order[status] ?? 99;
}
