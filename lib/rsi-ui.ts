export type RsiRunOutcome = "completed" | "aborted" | "error" | "unknown";

export interface RsiUsageSummary {
  injected: number;
  penalized: number;
  outcome: RsiRunOutcome;
  ids: string[];
  at?: string;
}

const OUTCOMES = new Set(["completed", "aborted", "error"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/**
 * Read the `rsi-usage` custom entry the embedded extension appends after a run.
 * Old or hand-edited entries are ignored rather than rendered as empty rows.
 */
export function parseRsiUsage(value: unknown): RsiUsageSummary | undefined {
  if (!isRecord(value)) return undefined;
  const ids = strings(value.ids);
  if (ids.length === 0) return undefined;
  const outcome = typeof value.outcome === "string" && OUTCOMES.has(value.outcome)
    ? (value.outcome as RsiRunOutcome)
    : "unknown";
  return {
    injected: ids.length,
    penalized: strings(value.penalized).length,
    outcome,
    ids,
    ...(typeof value.at === "string" ? { at: value.at } : {}),
  };
}

/** One-line fallback used by the session reader's custom message content. */
export function formatRsiUsageLine(summary: RsiUsageSummary): string {
  const parts = [`RSI used ${summary.injected} experience(s)`];
  if (summary.penalized > 0) parts.push(`${summary.penalized} penalized`);
  if (summary.outcome !== "unknown") parts.push(`run ${summary.outcome}`);
  return parts.join(" · ");
}
