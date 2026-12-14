"use client";

import { useCallback, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { SESSION_ID_PATTERN } from "@/lib/session-ui-state-shared";

export interface FamilyDeleteResult {
  /** ids actually removed (the root and every subagent below it). */
  deleted: string[];
  /** named ids that were already gone. */
  missing: string[];
  /** named ids kept because a run started since the confirmation. */
  running: string[];
}

/**
 * Delete a Mission Control / group-chat family by its root session id.
 *
 * The server reuses the sidebar's family delete: it removes the root and every
 * subagent below it in one pass, and with `keepRunning` it refuses a family
 * whose run started after the user confirmed, instead of stopping that run.
 * Both console surfaces share this hook so confirmation, busy and error states
 * behave identically.
 */
export function useFamilyDelete() {
  const { t } = useI18n();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const removeFamily = useCallback(async (rootId: string): Promise<FamilyDeleteResult | null> => {
    if (!SESSION_ID_PATTERN.test(rootId) || busyId) return null;
    setBusyId(rootId);
    setError(null);
    try {
      const res = await fetch("/api/sessions/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [rootId] }),
      });
      const data = await res.json().catch(() => ({})) as Partial<FamilyDeleteResult> & { error?: string };
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      return {
        deleted: Array.isArray(data.deleted) ? data.deleted : [],
        missing: Array.isArray(data.missing) ? data.missing : [],
        running: Array.isArray(data.running) ? data.running : [],
      };
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusyId(null);
    }
  }, [busyId]);

  /** True when a family was kept because its run is still active. */
  const runningNotice = useCallback(
    (result: FamilyDeleteResult) => result.running.length > 0 ? t("consoleDelete.running") : null,
    [t],
  );

  return { removeFamily, runningNotice, busyId, error, setError };
}
