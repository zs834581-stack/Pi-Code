"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  RsiConfigResponse,
  RsiConsolidateResponse,
  RsiExperienceInfo,
  RsiExperienceKind,
  RsiExperiencePatch,
  RsiImproveResponse,
  RsiJobInfo,
  RsiJobResponse,
  RsiListResponse,
  RsiRetryPendingResponse,
  RsiRollbackResponse,
} from "@/lib/api-types";
import { useI18n } from "@/hooks/useI18n";
import { isTauriDesktop, selectFilesNative } from "@/lib/desktop-native";
import { AppCombobox } from "./AppCombobox";
import { AppSelect } from "./AppSelect";
import { ConfigButton, ConfigField, ConfigSwitch } from "./SettingsUi";

type ModelOption = { id: string; name: string; provider: string };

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

interface EditDraft {
  kind: RsiExperienceKind;
  tags: string;
  trigger: string;
  action: string;
  evidence: string;
  bounds: string;
  weight: string;
}

type BusyState = "" | "refresh" | "save" | "consolidate" | "retry" | "improve" | "rollback" | "delete" | "update";

const KINDS: readonly RsiExperienceKind[] = ["procedure", "failure", "fact"];
const MAX_RENDERED = 100;
const JOB_POLL_MS = 2000;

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

function elapsedSeconds(job: RsiJobInfo): number {
  return Math.max(0, Math.round(job.elapsedMs / 1000));
}

export function RsiSettingsSection({ cwd }: { cwd?: string | null }) {
  const { t } = useI18n();
  const [list, setList] = useState<RsiListResponse | null>(null);
  const [config, setConfig] = useState<RsiConfigResponse | null>(null);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<BusyState>("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<RsiExperienceKind | "all">("all");
  const [improveDryRun, setImproveDryRun] = useState(true);
  const [improveProposalOnly, setImproveProposalOnly] = useState(false);
  const [improveSkill, setImproveSkill] = useState("");
  const [improveRuns, setImproveRuns] = useState("");
  const [job, setJob] = useState<RsiJobInfo | null>(null);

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

  // The model list is the same one a chat can pick from: it honors the enabled
  // models setting and project trust. A failed load leaves the stored value
  // selectable on its own instead of clearing it.
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/models?cwd=${encodeURIComponent(cwd ?? "")}`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((data: { modelList?: ModelOption[] }) => {
        if (!cancelled) setModels(data.modelList ?? []);
      })
      .catch(() => { /* the picker then offers only the stored value */ });
    return () => { cancelled = true; };
  }, [cwd]);

  const pollJob = useCallback(async (id: string) => {
    try {
      const response = await fetch(`/api/rsi?job=${encodeURIComponent(id)}`);
      if (!response.ok) throw new Error(await readError(response));
      const body = await response.json() as RsiJobResponse;
      setJob(body.job);
      if (body.job.status === "running") return;
      const result: RsiImproveResponse | undefined = body.job.result;
      if (body.job.status === "done" && result !== undefined) setNotice(result.message);
      else setError(result?.message ?? t("rsi.improveFailed"));
      await load();
    } catch (pollError) {
      setJob(null);
      setError(pollError instanceof Error ? pollError.message : String(pollError));
    }
  }, [load, t]);

  useEffect(() => {
    if (job === null || job.status !== "running") return;
    const timer = window.setTimeout(() => { void pollJob(job.id); }, JOB_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [job, pollJob]);

  const browsePiBin = async () => {
    try {
      const [path] = await selectFilesNative({ multiple: false, title: t("rsi.piBinBrowse") });
      if (path !== undefined) setDraft((current) => current === null ? current : { ...current, piBin: path });
    } catch (browseError) {
      setError(browseError instanceof Error ? browseError.message : String(browseError));
    }
  };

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
      if (action === "improve") {
        body.dryRun = improveDryRun;
        body.proposalOnly = improveProposalOnly;
        body.background = true;
        const skill = improveSkill.trim();
        if (skill.length > 0) body.skill = skill;
        const runs = Number.parseInt(improveRuns, 10);
        if (Number.isInteger(runs) && runs > 0) body.runs = runs;
      }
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
        const result = await response.json() as RsiJobResponse;
        setJob(result.job);
        setNotice(t("rsi.improveStarted"));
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

  const update = async (id: string, patch: RsiExperiencePatch) => {
    setBusy("update");
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/rsi", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "update", id, patch }),
      });
      if (!response.ok) throw new Error(await readError(response));
      setNotice(t("rsi.updated"));
      await load();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : String(updateError));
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

  const modelOptions = useMemo(() => {
    const wanted = draft?.model.trim() ?? "";
    const known = models.some((model) => (
      `${model.provider}/${model.id}` === wanted || model.id === wanted
    ));
    return [
      { value: "", label: t("rsi.modelDefault") },
      // Keep a value that the current filters hide: saving must not silently
      // rewrite the model the user configured earlier.
      ...(wanted.length > 0 && !known
        ? [{ value: wanted, label: t("rsi.modelUnknown", { model: wanted }) }]
        : []),
      ...models.map((model) => ({
        value: `${model.provider}/${model.id}`,
        label: `${model.name || model.id} · ${model.provider}`,
      })),
    ];
  }, [draft?.model, models, t]);

  const jobRunning = job?.status === "running";
  const busyAction = (busy !== "" && busy !== "refresh") || jobRunning;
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
          {list.status.top.length > 0 && (
            <div className="settings-rsi-top">
              <h4 className="settings-rsi-subheading">{t("rsi.topTitle")}</h4>
              <ol className="settings-rsi-top-list">
                {list.status.top.map((experience) => (
                  <li key={experience.id}>
                    <span className="settings-rsi-top-trigger">{experience.trigger}</span>
                    <span className="settings-rsi-weight">{t("rsi.weight", { value: experience.weight.toFixed(2) })}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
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
          <div className="settings-rsi-form settings-rsi-improve">
            <ConfigField label={t("rsi.improveSkill")}>
              <input
                className="settings-rsi-input"
                value={improveSkill}
                placeholder={t("rsi.improveSkillHint")}
                onChange={(event) => setImproveSkill(event.target.value)}
              />
            </ConfigField>
            <ConfigField label={t("rsi.improveRuns")}>
              <input
                className="settings-rsi-input"
                inputMode="numeric"
                value={improveRuns}
                placeholder={config === null ? "" : String(config.improve.runs)}
                onChange={(event) => setImproveRuns(event.target.value)}
              />
            </ConfigField>
          </div>
          <div className="settings-rsi-inline-switch">
            <ConfigSwitch
              checked={improveDryRun}
              onChange={setImproveDryRun}
              label={t("rsi.improveDryRun")}
            />
            <ConfigSwitch
              checked={improveProposalOnly}
              onChange={setImproveProposalOnly}
              label={t("rsi.improveProposalOnly")}
            />
            {!cwd && <span className="settings-rsi-muted">{t("rsi.requiresProject")}</span>}
          </div>
          {job !== null && (
            <p className={`settings-rsi-progress${job.status === "error" ? " is-error" : ""}`} role="status">
              {job.status === "running"
                ? t("rsi.improveRunning", { seconds: elapsedSeconds(job) })
                : job.status === "done"
                  ? t("rsi.improveFinished", { seconds: elapsedSeconds(job) })
                  : t("rsi.improveFailed")}
            </p>
          )}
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
              <AppSelect
                className="settings-rsi-input"
                aria-label={t("rsi.model")}
                title={t("rsi.modelHint")}
                value={draft.model}
                onValueChange={(value) => setDraft({ ...draft, model: value })}
                options={modelOptions}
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
              <div className="settings-rsi-combobox-row">
                <AppCombobox
                  className="settings-rsi-input"
                  aria-label={t("rsi.piBin")}
                  title={t("rsi.piBinHint")}
                  value={draft.piBin}
                  onValueChange={(value) => setDraft({ ...draft, piBin: value })}
                  options={config.piBinCandidates}
                />
                {isTauriDesktop() && (
                  <ConfigButton
                    variant="secondary"
                    size="small"
                    disabled={busyAction}
                    onClick={() => void browsePiBin()}
                  >
                    {t("rsi.piBinBrowse")}
                  </ConfigButton>
                )}
              </div>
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
                busy={busyAction}
                onDelete={() => void remove(experience.id)}
                onSave={(patch) => void update(experience.id, patch)}
                onPin={() => void update(experience.id, { weight: 1 })}
                labels={{
                  weight: t("rsi.weight", { value: experience.weight.toFixed(2) }),
                  delete: t("rsi.delete"),
                  edit: t("rsi.edit"),
                  pin: t("rsi.pin"),
                  pinHint: t("rsi.pinHint"),
                  save: t("rsi.saveEdit"),
                  cancel: t("i18n.cancel"),
                  kind: t(`rsi.kind.${experience.kind}`),
                  kindLabel: t("rsi.filterKind"),
                  kindOptions: KINDS.map((value) => ({ value, label: t(`rsi.kind.${value}`) })),
                  trigger: t("rsi.trigger"),
                  action: t("rsi.action"),
                  evidence: t("rsi.evidence"),
                  bounds: t("rsi.bounds"),
                  tags: t("rsi.tags"),
                  weightLabel: t("rsi.weightLabel"),
                  stats: t("rsi.experienceStats", {
                    injected: experience.stats.injected,
                    adopted: experience.stats.adopted,
                    succeeded: experience.stats.succeeded,
                    failed: experience.stats.failed,
                  }),
                }}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

interface RsiExperienceRowLabels {
  weight: string;
  delete: string;
  edit: string;
  pin: string;
  pinHint: string;
  save: string;
  cancel: string;
  kind: string;
  kindLabel: string;
  kindOptions: readonly { value: RsiExperienceKind; label: string }[];
  trigger: string;
  action: string;
  evidence: string;
  bounds: string;
  tags: string;
  weightLabel: string;
  stats: string;
}

function draftFromExperience(experience: RsiExperienceInfo): EditDraft {
  return {
    kind: experience.kind,
    tags: experience.tags.join(", "),
    trigger: experience.trigger,
    action: experience.action,
    evidence: experience.evidence,
    bounds: experience.bounds,
    weight: experience.weight.toFixed(2),
  };
}

function patchFromDraft(draft: EditDraft): RsiExperiencePatch {
  const weight = Number.parseFloat(draft.weight);
  return {
    kind: draft.kind,
    tags: draft.tags.split(",").map((tag) => tag.trim()).filter((tag) => tag.length > 0),
    trigger: draft.trigger,
    action: draft.action,
    evidence: draft.evidence,
    bounds: draft.bounds,
    ...(Number.isFinite(weight) ? { weight } : {}),
  };
}

function RsiExperienceRow({
  experience,
  busy,
  onDelete,
  onSave,
  onPin,
  labels,
}: {
  experience: RsiExperienceInfo;
  busy: boolean;
  onDelete: () => void;
  onSave: (patch: RsiExperiencePatch) => void;
  onPin: () => void;
  labels: RsiExperienceRowLabels;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<EditDraft>(() => draftFromExperience(experience));

  if (editing) {
    return (
      <li className="settings-rsi-row is-editing">
        <div className="settings-rsi-form settings-rsi-edit">
          <ConfigField label={labels.kindLabel}>
            <AppSelect
              className="settings-rsi-input"
              aria-label={labels.kindLabel}
              value={draft.kind}
              onValueChange={(value) => setDraft({ ...draft, kind: value as RsiExperienceKind })}
              options={labels.kindOptions}
            />
          </ConfigField>
          <ConfigField label={labels.trigger}>
            <input
              className="settings-rsi-input"
              value={draft.trigger}
              onChange={(event) => setDraft({ ...draft, trigger: event.target.value })}
            />
          </ConfigField>
          <ConfigField label={labels.action}>
            <textarea
              className="settings-rsi-input settings-rsi-textarea"
              value={draft.action}
              onChange={(event) => setDraft({ ...draft, action: event.target.value })}
            />
          </ConfigField>
          <ConfigField label={labels.evidence}>
            <textarea
              className="settings-rsi-input settings-rsi-textarea"
              value={draft.evidence}
              onChange={(event) => setDraft({ ...draft, evidence: event.target.value })}
            />
          </ConfigField>
          <ConfigField label={labels.bounds}>
            <input
              className="settings-rsi-input"
              value={draft.bounds}
              onChange={(event) => setDraft({ ...draft, bounds: event.target.value })}
            />
          </ConfigField>
          <ConfigField label={labels.tags}>
            <input
              className="settings-rsi-input"
              value={draft.tags}
              onChange={(event) => setDraft({ ...draft, tags: event.target.value })}
            />
          </ConfigField>
          <ConfigField label={labels.weightLabel}>
            <input
              className="settings-rsi-input"
              inputMode="decimal"
              value={draft.weight}
              onChange={(event) => setDraft({ ...draft, weight: event.target.value })}
            />
          </ConfigField>
        </div>
        <div className="settings-rsi-actions">
          <ConfigButton
            variant="primary"
            size="small"
            disabled={busy}
            onClick={() => {
              onSave(patchFromDraft(draft));
              setEditing(false);
            }}
          >
            {labels.save}
          </ConfigButton>
          <ConfigButton
            variant="ghost"
            size="small"
            disabled={busy}
            onClick={() => {
              setDraft(draftFromExperience(experience));
              setEditing(false);
            }}
          >
            {labels.cancel}
          </ConfigButton>
        </div>
      </li>
    );
  }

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
      <p className="settings-rsi-stats-line">{labels.stats}</p>
      <div className="settings-rsi-row-footer">
        <code className="settings-rsi-id">{experience.id}</code>
        <ConfigButton
          variant="ghost"
          size="small"
          disabled={busy}
          title={labels.pinHint}
          onClick={onPin}
        >
          {labels.pin}
        </ConfigButton>
        <ConfigButton
          variant="ghost"
          size="small"
          disabled={busy}
          onClick={() => {
            setDraft(draftFromExperience(experience));
            setEditing(true);
          }}
        >
          {labels.edit}
        </ConfigButton>
        <ConfigButton variant="ghost" size="small" disabled={busy} onClick={onDelete}>
          {labels.delete}
        </ConfigButton>
      </div>
    </li>
  );
}
