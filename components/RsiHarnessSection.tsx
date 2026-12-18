"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { rsiFetch as fetch } from "@/lib/rsi-client-data";
import type { RsiConfigResponse } from "@/lib/api-types";
import type { HarnessSettings } from "@/lib/rsi-harness-surface";
import type { RsiStatus } from "@/lib/rsi-status";
import { useI18n } from "@/hooks/useI18n";
import { AppSelect } from "./AppSelect";
import { ConfigButton, ConfigField } from "./SettingsUi";
import { LabeledSwitch } from "./RsiSettingsSection";

function cloneSettings(settings: HarnessSettings): HarnessSettings {
  return JSON.parse(JSON.stringify(settings)) as HarnessSettings;
}

async function readError(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown };
    if (typeof body.error === "string" && body.error.length > 0) return body.error;
  } catch {
    // fall through
  }
  return `HTTP ${response.status}`;
}

function NumberInput({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <ConfigField label={label}>
      <input
        className="settings-rsi-input settings-rsi-input-narrow"
        inputMode="decimal"
        value={String(value)}
        onChange={(event) => {
          const next = Number(event.target.value.trim());
          if (Number.isFinite(next)) onChange(next);
        }}
      />
    </ConfigField>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="settings-rsi-block settings-rsi-harness-group">
      <h4>{title}</h4>
      <div className="settings-rsi-form">{children}</div>
    </div>
  );
}

/**
 * RRSI settings + evidence status.
 *
 * The seven regularizers live in the backend improvement pipeline, not in the
 * agent's tool list. This panel is what makes them visible and editable; without
 * it the only way to change them was hand-editing rsi-config.json.
 */
export function RsiHarnessSection({
  config,
  onSaved,
  cwd,
}: {
  config: RsiConfigResponse;
  onSaved: () => void;
  cwd?: string | null;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<HarnessSettings>(() => cloneSettings(config.harness));
  const [status, setStatus] = useState<RsiStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [busy, setBusy] = useState(false);
  const [approving, setApproving] = useState("");
  const [queueBusy, setQueueBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const loadStatus = useCallback(async () => {
    setStatusError("");
    try {
      const query = cwd !== undefined && cwd !== null && cwd.length > 0
        ? `?cwd=${encodeURIComponent(cwd)}`
        : "";
      const response = await fetch(`/api/rsi/status${query}`, { cache: "no-store" });
      if (!response.ok) throw new Error(await readError(response));
      setStatus(await response.json() as RsiStatus);
    } catch (loadError) {
      setStatusError(loadError instanceof Error ? loadError.message : String(loadError));
    }
  }, [cwd]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // Re-sync the form when a save elsewhere in the panel changed the file.
  useEffect(() => {
    setDraft(cloneSettings(config.harness));
  }, [config.harness]);

  const patch = <K extends keyof HarnessSettings>(key: K, value: Partial<HarnessSettings[K]>) => {
    setDraft((current) => ({
      ...current,
      [key]: { ...(current[key] as object), ...(value as object) },
    }));
  };

  const save = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      // PUT replaces the whole file: keep every section this panel does not own.
      const response = await fetch("/api/rsi/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...config.file, harness: draft }),
      });
      if (!response.ok) throw new Error(await readError(response));
      setNotice(t("rsi.harnessSaved"));
      onSaved();
      await loadStatus();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(false);
    }
  };

  // Approval is a one-shot pre-authorization token, not an id-bound approval:
  // improvement ids are generated per run, so a past id can never be re-used.
  const approve = async () => {
    setApproving("next");
    setError("");
    try {
      const response = await fetch("/api/rsi/approvals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      });
      if (!response.ok) throw new Error(await readError(response));
      setNotice(t("rsi.harnessApproved"));
      await loadStatus();
    } catch (approveError) {
      setError(approveError instanceof Error ? approveError.message : String(approveError));
    } finally {
      setApproving("");
    }
  };

  // Durable retry queue: failures are persisted across restarts. Show it only
  // when there is something to explain, and keep the two operator actions
  // compact so the panel does not grow another settings form.
  const queueAction = async (action: "retry_now" | "clear") => {
    setQueueBusy(true);
    setError("");
    try {
      const response = await fetch("/api/rsi/retry-queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) throw new Error(await readError(response));
      const body = await response.json() as { count?: number };
      // `retry_now` only re-queues; the drain happens on the next session start
      // or auto-learn event, so the notice must not claim an immediate retry.
      setNotice(t(action === "retry_now" ? "rsi.retryQueueRequeued" : "rsi.retryQueueNotice", {
        count: body.count ?? 0,
      }));
      await loadStatus();
    } catch (queueError) {
      setError(queueError instanceof Error ? queueError.message : String(queueError));
    } finally {
      setQueueBusy(false);
    }
  };

  return (
    <section className="settings-general-section">
      <h3 className="settings-general-heading">{t("rsi.harnessTitle")}</h3>
      <p className="settings-rsi-hint">{t("rsi.harnessHint")}</p>

      <LabeledSwitch
        checked={draft.enabled}
        onChange={(value) => setDraft({ ...draft, enabled: value })}
        label={t("rsi.harnessEnabled")}
      />

      {draft.enabled && (
        <details className="settings-rsi-advanced">
          <summary>{t("rsi.harnessAdvanced")}</summary>
          <Group title={t("rsi.harnessLeakage")}>
            <LabeledSwitch
              checked={draft.leakage.enabled}
              onChange={(value) => patch("leakage", { enabled: value })}
              label={t("rsi.harnessEnabled")}
            />
            <NumberInput
              label={t("rsi.harnessLeakageMinMatch")}
              value={draft.leakage.minMatchChars}
              onChange={(value) => patch("leakage", { minMatchChars: value })}
            />
          </Group>

          <Group title={t("rsi.harnessNoise")}>
            <LabeledSwitch
              checked={draft.noise.enabled}
              onChange={(value) => patch("noise", { enabled: value })}
              label={t("rsi.harnessEnabled")}
            />
            <NumberInput
              label={t("rsi.harnessNoiseControlRuns")}
              value={draft.noise.controlRuns}
              onChange={(value) => patch("noise", { controlRuns: value })}
            />
            <NumberInput
              label={t("rsi.harnessNoiseDelta")}
              value={draft.noise.delta}
              onChange={(value) => patch("noise", { delta: value })}
            />
          </Group>

          <Group title={t("rsi.harnessCost")}>
            <LabeledSwitch
              checked={draft.cost.enabled}
              onChange={(value) => patch("cost", { enabled: value })}
              label={t("rsi.harnessEnabled")}
            />
            <NumberInput
              label={t("rsi.harnessCostBeta0")}
              value={draft.cost.beta0}
              onChange={(value) => patch("cost", { beta0: value })}
            />
            <NumberInput
              label={t("rsi.harnessCostBeta1")}
              value={draft.cost.beta1}
              onChange={(value) => patch("cost", { beta1: value })}
            />
          </Group>

          <Group title={t("rsi.harnessLedger")}>
            <NumberInput
              label={t("rsi.harnessLedgerWindow")}
              value={draft.ledger.window}
              onChange={(value) => patch("ledger", { window: value })}
            />
          </Group>

          <Group title={t("rsi.harnessEdits")}>
            <LabeledSwitch
              checked={draft.edits.enabled}
              onChange={(value) => patch("edits", { enabled: value })}
              label={t("rsi.harnessEnabled")}
            />
            <NumberInput
              label={t("rsi.harnessEditsBase")}
              value={draft.edits.base}
              onChange={(value) => patch("edits", { base: value })}
            />
            <NumberInput
              label={t("rsi.harnessEditsMin")}
              value={draft.edits.min}
              onChange={(value) => patch("edits", { min: value })}
            />
            <NumberInput
              label={t("rsi.harnessEditsAnnealRounds")}
              value={draft.edits.annealRounds}
              onChange={(value) => patch("edits", { annealRounds: value })}
            />
          </Group>

          <Group title={t("rsi.harnessPrune")}>
            <LabeledSwitch
              checked={draft.prune.enabled}
              onChange={(value) => patch("prune", { enabled: value })}
              label={t("rsi.harnessEnabled")}
            />
            <NumberInput
              label={t("rsi.harnessPruneWindow")}
              value={draft.prune.window}
              onChange={(value) => patch("prune", { window: value })}
            />
            <NumberInput
              label={t("rsi.harnessPruneMinRounds")}
              value={draft.prune.minRounds}
              onChange={(value) => patch("prune", { minRounds: value })}
            />
            <NumberInput
              label={t("rsi.harnessPruneMinYield")}
              value={draft.prune.minYield}
              onChange={(value) => patch("prune", { minYield: value })}
            />
          </Group>

          <Group title={t("rsi.harnessExploration")}>
            <NumberInput
              label={t("rsi.harnessExplorationColdWindow")}
              value={draft.exploration.coldWindow}
              onChange={(value) => patch("exploration", { coldWindow: value })}
            />
          </Group>

          <Group title={t("rsi.harnessAuthority")}>
            <ConfigField label={t("rsi.harnessAuthorityMode")}>
              <AppSelect
                className="settings-rsi-input"
                aria-label={t("rsi.harnessAuthorityMode")}
                value={draft.authority.mode}
                onValueChange={(value) => patch("authority", { mode: value as HarnessSettings["authority"]["mode"] })}
                options={[
                  { value: "allow", label: t("rsi.harnessAuthorityAllow") },
                  { value: "deny", label: t("rsi.harnessAuthorityDeny") },
                  { value: "review", label: t("rsi.harnessAuthorityReview") },
                ]}
              />
            </ConfigField>
            {draft.authority.mode === "review" && (
              <p className="settings-rsi-muted">{t("rsi.harnessReviewHint")}</p>
            )}
          </Group>

          <Group title={t("rsi.harnessComponents")}>
            <p className="settings-rsi-muted">{t("rsi.harnessComponentsHint")}</p>
            <ul className="settings-rsi-autolearn-list">
              {draft.components.map((component, index) => (
                <li key={`${component.id ?? component.kind ?? "component"}-${index}`} className="settings-rsi-autolearn-row">
                  <LabeledSwitch
                    checked={component.enabled !== false}
                    onChange={(value) => setDraft((current) => ({
                      ...current,
                      components: current.components.map((entry, i) => i === index ? { ...entry, enabled: value } : entry),
                    }))}
                    label={`${component.id ?? component.kind ?? "component"} · ${component.kind ?? "context"} · ${component.mode ?? "managed-block"}`}
                  />
                </li>
              ))}
            </ul>
          </Group>
        </details>
      )}

      <div className="settings-rsi-block settings-rsi-harness-status">
        <h4>{t("rsi.harnessStatusTitle")}</h4>
        {statusError !== "" && (
          <p role="alert" className="settings-general-error">
            {t("rsi.harnessStatusLoadError")} {statusError}
          </p>
        )}
        {status !== null && (
          <>
            <p className={status.harnessRanEver ? "settings-rsi-notice" : "settings-rsi-muted"}>
              {t(status.harnessRanEver ? "rsi.harnessStatusRan" : "rsi.harnessStatusNotRan")}
            </p>
            <ul className="settings-rsi-autolearn-list">
              {status.capabilities.map((capability) => (
                <li key={capability.id} className="settings-rsi-autolearn-row settings-rsi-harness-capability">
                  <span className={capability.enabled ? "settings-rsi-notice" : "settings-rsi-muted"}>
                    [{capability.enabled ? "on" : "off"}] {capability.id}
                  </span>
                  <span className="settings-rsi-muted">{capability.detail}</span>
                </li>
              ))}
            </ul>
            <p className="settings-rsi-muted">
              {t("rsi.harnessStatusEvidence")}: ledger={status.evidence.ledgerEntries} audit={status.evidence.auditEntries}{" "}
              improvements={status.evidence.improvementRuns} approvals={status.evidence.approvals}{" "}
              experiences={status.evidence.experiences} evals={status.evidence.uniqueEvalTasks}{" "}
              verifications={status.evidence.verificationEntries}
              {status.evidence.bestScore !== undefined ? ` best=${status.evidence.bestScore.score.toFixed(3)}` : ""}
            </p>
            {status.refuter?.error !== undefined && (
              <p role="status" className="settings-rsi-muted">
                {t("rsi.harnessStatusRefuterError", { error: status.refuter.error })}
              </p>
            )}
            {status.retryQueue.total > 0 && (
              <div className="settings-rsi-block">
                <p className="settings-rsi-muted">
                  {t("rsi.retryQueueStatus", {
                    pending: status.retryQueue.pending,
                    due: status.retryQueue.due,
                    running: status.retryQueue.running,
                    dead: status.retryQueue.dead,
                    next: status.retryQueue.nextRunAt === undefined
                      ? "—"
                      : status.retryQueue.nextRunAt.slice(11, 16),
                  })}
                </p>
                {status.retryQueue.deadDetails !== undefined && status.retryQueue.deadDetails.length > 0 && (
                  <ul className="settings-rsi-autolearn-list">
                    {status.retryQueue.deadDetails.map((detail) => (
                      <li key={detail.key} className="settings-rsi-autolearn-row">
                        <span className="settings-rsi-muted">
                          {detail.rule} · {detail.remainingRevivals}/{detail.maxRevives}{" "}
                          {t("rsi.retryQueueRevivalsLeft")}
                          {detail.healable
                            ? detail.cooldownActive
                              ? ` · ${t("rsi.retryQueueCooldown")}`
                              : ` · ${t("rsi.retryQueueEligible")}`
                            : ` · ${t("rsi.retryQueueNotHealable")}`}
                        </span>
                        <span className="settings-rsi-muted">{detail.lastError.slice(0, 140)}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="settings-rsi-actions">
                  <ConfigButton size="small" disabled={queueBusy} onClick={() => void queueAction("retry_now")}>
                    {t("rsi.retryQueueRetryNow")}
                  </ConfigButton>
                  <ConfigButton size="small" disabled={queueBusy} onClick={() => void queueAction("clear")}>
                    {t("rsi.retryQueueClear")}
                  </ConfigButton>
                </div>
              </div>
            )}
            <p className="settings-rsi-muted">
              {t("rsi.harnessStatusWritable")}: {status.surface.components.length === 0
                ? "(none)"
                : status.surface.components.map((component) => component.id).join(", ")}
              {status.surface.skipped.length > 0
                ? ` · ${t("rsi.harnessStatusSkipped")}: ${status.surface.skipped.join(", ")}`
                : ""}
            </p>
            {status.lastRun !== undefined && (
              <p className="settings-rsi-muted">
                {t("rsi.harnessStatusLastRun")}: #{status.lastRun.round} {status.lastRun.accepted ? "✓" : "×"} {status.lastRun.reason}
              </p>
            )}
            <div className="settings-rsi-actions">
              <ConfigButton size="small" disabled={busy} onClick={() => void loadStatus()}>
                {t("rsi.harnessStatusRefresh")}
              </ConfigButton>
            </div>
            {status.harness.authority.mode === "review" && (
              <div className="settings-rsi-block">
                <h4>{t("rsi.harnessApprovals")}</h4>
                <p className="settings-rsi-muted">{t("rsi.harnessApprovalsHint")}</p>
                <p className="settings-rsi-muted">
                  {t("rsi.harnessApprovalTokens")}: {status.evidence.approvals}
                  {status.pendingApprovals.length > 0
                    ? ` · ${t("rsi.harnessApprovalsNone")} ${status.pendingApprovals.length}`
                    : ""}
                </p>
                <div className="settings-rsi-actions">
                  <ConfigButton
                    size="small"
                    variant="primary"
                    disabled={approving !== ""}
                    onClick={() => void approve()}
                  >
                    {t("rsi.harnessApprove")}
                  </ConfigButton>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {error !== "" && (
        <p role="alert" className="settings-general-error">
          {t("rsi.errorPrefix")} {error}
        </p>
      )}
      {notice !== "" && <p role="status" className="settings-rsi-notice">{notice}</p>}
      <div className="settings-rsi-actions">
        <ConfigButton variant="primary" size="small" disabled={busy} onClick={() => void save()}>
          {busy ? t("rsi.harnessSaving") : t("rsi.harnessSave")}
        </ConfigButton>
      </div>
    </section>
  );
}
