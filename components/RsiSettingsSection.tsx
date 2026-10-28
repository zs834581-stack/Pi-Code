"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  RsiConfigResponse,
  RsiConsolidateResponse,
  RsiExperienceInfo,
  RsiExperienceKind,
  RsiImproveResponse,
  RsiListResponse,
  RsiRetryPendingResponse,
  RsiRollbackResponse,
} from "@/lib/api-types";
import { useI18n } from "@/hooks/useI18n";
import { AppSelect } from "./AppSelect";
import { ConfigButton, ConfigField, ConfigSwitch } from "./SettingsUi";

interface Draft {
  autoExtract: "off" | "signal" | "always";
  model: string;
  maxActive: string;
  mergeThreshold: string;
  piBin: string;
  runs: string;
  autoRetryPending: boolean;
  retryPendingMax: string;
}

type BusyState = "" | "refresh" | "save" | "consolidate" | "retry" | "improve" | "rollback" | "delete";

const KINDS: readonly RsiExperienceKind[] = ["procedure", "failure", "fact"];
const MAX_RENDERED = 100;

function draftFromConfig(config: RsiConfigResponse): Draft {
  return {
    autoExtract: config.config.autoExtract,
    model: config.config.model ?? "",
    maxActive: String(config.config.maxActive),
    mergeThreshold: String(config.config.mergeThreshold),
    piBin: config.improve.piBin,
    runs: String(config.improve.runs),
    autoRetryPending: config.maintenance.autoRetryPending,
    retryPendingMax: String(config.maintenance.retryPendingMax),
  };
}

function numberValue(raw: string, fallback: number): number {
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : fallback;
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

export function RsiSettingsSection({ cwd }: { cwd?: string | null }) {
  const { t } = useI18n();
  const [list, setList] = useState<RsiListResponse | null>(null);
  const [config, setConfig] = useState<RsiConfigResponse | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<BusyState>("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<RsiExperienceKind | "all">("all");
  const [improveDryRun, setImproveDryRun] = useState(true);

  const load = useCallback(async () => {
    setBusy("refresh");
    setError("");
    try {
      const [listResponse, configResponse] = await Promise.all([
        fetch(`/api/rsi?limit=${MAX_RENDERED}`),
        fetch("/api/rsi/config"),
      ]);
      if (!listResponse.ok) throw new Error(await readError(listResponse));
      if (!configResponse.ok) throw new Error(await readError(configResponse));
      const nextList = await listResponse.json() as RsiListResponse;
      const nextConfig = await configResponse.json() as RsiConfigResponse;
      setList(nextList);
      setConfig(nextConfig);
      setDraft(draftFromConfig(nextConfig));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setBusy("");
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    if (config === null || draft === null) return;
    setBusy("save");
    setError("");
    setNotice("");
    try {
      const payload = {
        config: {
          ...config.config,
          autoExtract: draft.autoExtract,
          model: draft.model.trim(),
          maxActive: numberValue(draft.maxActive, config.config.maxActive),
          mergeThreshold: numberValue(draft.mergeThreshold, config.config.mergeThreshold),
        },
        improve: {
          ...config.improve,
          piBin: draft.piBin.trim(),
          runs: numberValue(draft.runs, config.improve.runs),
        },
        maintenance: {
          ...config.maintenance,
          autoRetryPending: draft.autoRetryPending,
          retryPendingMax: numberValue(draft.retryPendingMax, config.maintenance.retryPendingMax),
        },
      };
      const response = await fetch("/api/rsi/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await readError(response));
      const next = await response.json() as RsiConfigResponse;
      setConfig(next);
      setDraft(draftFromConfig(next));
      setNotice(t("rsi.saved"));
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy("");
    }
  };

  const runAction = async (action: "consolidate" | "retryPending" | "improve" | "rollback") => {
    setBusy(action === "retryPending" ? "retry" : action);
    setError("");
    setNotice("");
    try {
      const body: Record<string, unknown> = { action };
      if (action === "improve" || action === "rollback") {
        if (!cwd) throw new Error(t("rsi.requiresProject"));
        body.cwd = cwd;
      }
      if (action === "improve") body.dryRun = improveDryRun;
      const response = await fetch("/api/rsi", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(await readError(response));
      if (action === "consolidate") {
        const result = await response.json() as RsiConsolidateResponse;
        setNotice(t("rsi.consolidateResult", {
          processed: result.pending.processed,
          kept: result.pending.kept,
          merges: result.plan.merges,
          archived: result.plan.archivedIds.length,
          active: result.plan.active,
        }));
      } else if (action === "retryPending") {
        const result = await response.json() as RsiRetryPendingResponse;
        setNotice(t("rsi.retryResult", {
          processed: result.result.processed,
          kept: result.result.kept,
        }));
      } else if (action === "improve") {
        const result = await response.json() as RsiImproveResponse;
        setNotice(result.message);
      } else {
        const result = await response.json() as RsiRollbackResponse;
        setNotice(t("rsi.rollbackDone", { id: result.id }));
      }
      await load();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setBusy("");
    }
  };

  const remove = async (id: string) => {
    setBusy("delete");
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/rsi", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "delete", id }),
      });
      if (!response.ok) throw new Error(await readError(response));
      await load();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : String(deleteError));
    } finally {
      setBusy("");
    }
  };

  const experiences = useMemo(() => {
    const wanted = search.trim().toLowerCase();
    return (list?.experiences ?? []).filter((experience) => {
      if (kind !== "all" && experience.kind !== kind) return false;
      if (wanted.length === 0) return true;
      return [experience.trigger, experience.action, experience.evidence, experience.bounds, ...experience.tags]
        .join("\n")
        .toLowerCase()
        .includes(wanted);
    });
  }, [kind, list, search]);

  const busyAction = busy !== "" && busy !== "refresh";
  const report = list?.report;

  return (
    <div className="settings-rsi settings-general">
      <h2 className="settings-general-title">{t("settings.rsi")}</h2>
      <p className="settings-rsi-description">{t("rsi.description")}</p>
      {list !== null && (
        <p className="settings-rsi-path">
          <span>{t("rsi.path")}</span>
          <code>{list.path}</code>
        </p>
      )}

      {error !== "" && (
        <p role="alert" className="settings-general-error">
          {t("rsi.errorPrefix")} {error}
        </p>
      )}
      {notice !== "" && <p role="status" className="settings-rsi-notice">{notice}</p>}
      {busy === "refresh" && list === null && <p className="settings-rsi-muted">{t("rsi.loading")}</p>}

      {list !== null && (
        <section className="settings-general-section">
          <div className="settings-rsi-stats">
            <div className="settings-rsi-stat">
              <span className="settings-rsi-stat-value">{list.status.active}</span>
              <span className="settings-rsi-stat-label">{t("rsi.statusActive")}</span>
            </div>
            <div className="settings-rsi-stat">
              <span className="settings-rsi-stat-value">{list.status.total}</span>
              <span className="settings-rsi-stat-label">{t("rsi.statusTotal")}</span>
            </div>
            <div className="settings-rsi-stat">
              <span className="settings-rsi-stat-value">{list.status.pending}</span>
              <span className="settings-rsi-stat-label">{t("rsi.statusPending")}</span>
            </div>
            <div className="settings-rsi-stat">
              <span className="settings-rsi-stat-value">{list.status.archived}</span>
              <span className="settings-rsi-stat-label">{t("rsi.statusArchived")}</span>
            </div>
          </div>
          {report !== undefined && (
            <p className={`settings-rsi-report${report.error === undefined ? "" : " is-error"}`}>
              {report.error === undefined
                ? t("rsi.report", { processed: report.processed, kept: report.kept })
                : t("rsi.reportError", { error: report.error })}
            </p>
          )}
          <div className="settings-rsi-actions">
            <ConfigButton variant="secondary" size="small" disabled={busyAction} onClick={() => void runAction("consolidate")}>
              {t("rsi.consolidate")}
            </ConfigButton>
            <ConfigButton variant="secondary" size="small" disabled={busyAction} onClick={() => void runAction("retryPending")}>
              {t("rsi.retryPending")}
            </ConfigButton>
            <ConfigButton
              variant="secondary"
              size="small"
              disabled={busyAction || !cwd}
              title={cwd ? undefined : t("rsi.requiresProject")}
              onClick={() => void runAction("improve")}
            >
              {t("rsi.improve")}
            </ConfigButton>
            <ConfigButton
              variant="ghost"
              size="small"
              disabled={busyAction || !cwd}
              title={cwd ? undefined : t("rsi.requiresProject")}
              onClick={() => void runAction("rollback")}
            >
              {t("rsi.rollback")}
            </ConfigButton>
          </div>
          <div className="settings-rsi-inline-switch">
            <ConfigSwitch
              checked={improveDryRun}
              onChange={setImproveDryRun}
              label={t("rsi.improveDryRun")}
            />
            {!cwd && <span className="settings-rsi-muted">{t("rsi.requiresProject")}</span>}
          </div>
        </section>
      )}

      {config !== null && draft !== null && (
        <section className="settings-general-section">
          <h3 className="settings-general-heading">{t("rsi.configTitle")}</h3>
          <p className="settings-rsi-hint">{t("rsi.configDescription")}</p>
          <div className="settings-rsi-form">
            <ConfigField label={t("rsi.autoExtract")}>
              <AppSelect
                className="settings-rsi-input"
                aria-label={t("rsi.autoExtract")}
                value={draft.autoExtract}
                onValueChange={(value) => setDraft({ ...draft, autoExtract: value as Draft["autoExtract"] })}
                options={[
                  { value: "off", label: t("rsi.autoExtractOff") },
                  { value: "signal", label: t("rsi.autoExtractSignal") },
                  { value: "always", label: t("rsi.autoExtractAlways") },
                ]}
              />
            </ConfigField>
            <ConfigField label={t("rsi.model")}>
              <input
                className="settings-rsi-input"
                value={draft.model}
                placeholder={t("rsi.modelHint")}
                onChange={(event) => setDraft({ ...draft, model: event.target.value })}
              />
            </ConfigField>
            <ConfigField label={t("rsi.maxActive")}>
              <input
                className="settings-rsi-input"
                inputMode="numeric"
                value={draft.maxActive}
                onChange={(event) => setDraft({ ...draft, maxActive: event.target.value })}
              />
            </ConfigField>
            <ConfigField label={t("rsi.mergeThreshold")}>
              <input
                className="settings-rsi-input"
                inputMode="decimal"
                value={draft.mergeThreshold}
                onChange={(event) => setDraft({ ...draft, mergeThreshold: event.target.value })}
              />
            </ConfigField>
            <ConfigField label={t("rsi.piBin")}>
              <input
                className="settings-rsi-input"
                value={draft.piBin}
                placeholder={t("rsi.piBinHint")}
                onChange={(event) => setDraft({ ...draft, piBin: event.target.value })}
              />
            </ConfigField>
            <ConfigField label={t("rsi.runs")}>
              <input
                className="settings-rsi-input"
                inputMode="numeric"
                value={draft.runs}
                onChange={(event) => setDraft({ ...draft, runs: event.target.value })}
              />
            </ConfigField>
            <ConfigField label={t("rsi.retryPendingMax")}>
              <input
                className="settings-rsi-input"
                inputMode="numeric"
                value={draft.retryPendingMax}
                onChange={(event) => setDraft({ ...draft, retryPendingMax: event.target.value })}
              />
            </ConfigField>
          </div>
          <div className="settings-rsi-inline-switch">
            <ConfigSwitch
              checked={draft.autoRetryPending}
              onChange={(value) => setDraft({ ...draft, autoRetryPending: value })}
              label={t("rsi.autoRetryPending")}
            />
          </div>
          <div className="settings-rsi-actions">
            <ConfigButton variant="primary" size="small" disabled={busyAction} onClick={() => void save()}>
              {busy === "save" ? t("rsi.saving") : t("rsi.save")}
            </ConfigButton>
          </div>
        </section>
      )}

      <section className="settings-general-section">
        <h3 className="settings-general-heading">{t("rsi.experiences")}</h3>
        <div className="settings-rsi-filters">
          <input
            className="settings-rsi-input"
            value={search}
            placeholder={t("rsi.search")}
            onChange={(event) => setSearch(event.target.value)}
          />
          <AppSelect
            className="settings-rsi-input settings-rsi-kind-filter"
            aria-label={t("rsi.filterKind")}
            value={kind}
            onValueChange={(value) => setKind(value as RsiExperienceKind | "all")}
            options={[
              { value: "all", label: t("rsi.filterAll") },
              ...KINDS.map((value) => ({ value, label: t(`rsi.kind.${value}`) })),
            ]}
          />
        </div>
        {experiences.length === 0 ? (
          <p className="settings-rsi-muted">{t("rsi.empty")}</p>
        ) : (
          <ul className="settings-rsi-list">
            {experiences.map((experience) => (
              <RsiExperienceRow
                key={experience.id}
                experience={experience}
                deleting={busy === "delete"}
                onDelete={() => void remove(experience.id)}
                labels={{
                  weight: t("rsi.weight", { value: experience.weight.toFixed(2) }),
                  delete: t("rsi.delete"),
                  kind: t(`rsi.kind.${experience.kind}`),
                }}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function RsiExperienceRow({
  experience,
  deleting,
  onDelete,
  labels,
}: {
  experience: RsiExperienceInfo;
  deleting: boolean;
  onDelete: () => void;
  labels: { weight: string; delete: string; kind: string };
}) {
  return (
    <li className="settings-rsi-row">
      <div className="settings-rsi-row-main">
        <span className={`settings-rsi-kind is-${experience.kind}`}>{labels.kind}</span>
        <span className="settings-rsi-trigger">{experience.trigger}</span>
        <span className="settings-rsi-weight">{labels.weight}</span>
      </div>
      <p className="settings-rsi-action-text">{experience.action}</p>
      {experience.tags.length > 0 && (
        <p className="settings-rsi-tags">{experience.tags.map((tag) => `#${tag}`).join(" ")}</p>
      )}
      <div className="settings-rsi-row-footer">
        <code className="settings-rsi-id">{experience.id}</code>
        <ConfigButton variant="ghost" size="small" disabled={deleting} onClick={onDelete}>
          {labels.delete}
        </ConfigButton>
      </div>
    </li>
  );
}
