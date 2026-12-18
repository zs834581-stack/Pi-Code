"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
// 同名 fetch：GET 在短窗口内去重，写请求自动失效，调用点保持原样。
import { rsiFetch as fetch } from "@/lib/rsi-client-data";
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
import { RsiImprovementsSection } from "./RsiImprovementsSection";
import { RsiObservationSection } from "./RsiObservationSection";
import { RsiSkillSkeletonSection } from "./RsiSkillSkeletonSection";
import { RsiTransferSection } from "./RsiTransferSection";
import { RsiAutoLearnSection } from "./RsiAutoLearnSection";
import { RsiHarnessSection } from "./RsiHarnessSection";

type ModelOption = { id: string; name: string; provider: string };

interface Draft {
  autoExtract: "off" | "signal" | "always";
  model: string;
  maxActive: string;
  mergeThreshold: string;
  piBin: string;
  runs: string;
  gateMinCases: string;
  gateMinGain: string;
  gateMaxRegressions: string;
  gateMinRuns: string;
  gateMinWinFraction: string;
  autoRetryPending: boolean;
  retryPendingMax: string;
  guardrailEnabled: boolean;
  guardrailAllowOutside: boolean;
  guardrailNovelty: boolean;
  guardrailThreshold: string;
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

/** R13 — frozen sealed evaluator status, returned by GET /api/rsi/evals. */
interface SealedState {
  frozen: boolean;
  count: number;
  lockedCount: number;
  checksum: string;
  recordedChecksum?: string;
  ok: boolean;
  violations: Array<{ type: string; id: string }>;
  unfrozen: string[];
}

type BusyState = "" | "refresh" | "save" | "consolidate" | "retry" | "improve" | "rollback" | "delete" | "update";

const KINDS: readonly RsiExperienceKind[] = ["procedure", "failure", "fact"];
const MAX_RENDERED = 100;
/** Long lists stay collapsed until the user asks for more. */
const DEFAULT_VISIBLE = 3;
const JOB_POLL_MS = 2000;

function draftFromConfig(config: RsiConfigResponse): Draft {
  const guardrail = config.guardrail ?? {};
  return {
    autoExtract: config.config.autoExtract,
    model: config.config.model ?? "",
    maxActive: String(config.config.maxActive),
    mergeThreshold: String(config.config.mergeThreshold),
    piBin: config.improve.piBin,
    runs: String(config.improve.runs),
    gateMinCases: String(config.improve.gate.minCases),
    // Percent in the UI, fraction on disk: "5" → 0.05.
    gateMinGain: String(Math.round(config.improve.gate.minAbsoluteGain * 1000) / 10),
    gateMaxRegressions: String(config.improve.gate.maxRegressions),
    gateMinRuns: String(config.improve.gate.minRuns),
    gateMinWinFraction: String(Math.round(config.improve.gate.minWinFraction * 1000) / 10),
    autoRetryPending: config.maintenance.autoRetryPending,
    retryPendingMax: String(config.maintenance.retryPendingMax),
    guardrailEnabled: guardrail.enabled !== false,
    guardrailAllowOutside: guardrail.surface?.allowOutsideChanges === true,
    guardrailNovelty: guardrail.novelty?.enabled === true,
    guardrailThreshold: String(guardrail.novelty?.threshold ?? 0.95),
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

function shortNodeId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 8)}…${id.slice(-4)}`;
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
  const [improveDryRun, setImproveDryRun] = useState(false);
  const [improveProposalOnly, setImproveProposalOnly] = useState(false);
  const [improveSkill, setImproveSkill] = useState("");
  const [improveRuns, setImproveRuns] = useState("");
  const [improveParentId, setImproveParentId] = useState("");
  const [lineageNodes, setLineageNodes] = useState<Array<{ id: string; version?: number }>>([]);
  const [job, setJob] = useState<RsiJobInfo | null>(null);

  // Regression eval cases (the improvement flywheel's data entry point).
  const [evals, setEvals] = useState<Array<{ id: string; prompt: string; checkType: string; checkCount?: number; cwd?: string; split?: string }>>([]);
  const [evalsExpanded, setEvalsExpanded] = useState(false);
  const [experiencesExpanded, setExperiencesExpanded] = useState(false);
  const [evalsBusy, setEvalsBusy] = useState(false);
  const [evalsError, setEvalsError] = useState("");
  const [evalsNotice, setEvalsNotice] = useState("");
  const [sealed, setSealed] = useState<SealedState | null>(null);
  const [solidifySessionId, setSolidifySessionId] = useState("");
  const [checkType, setCheckType] = useState<"model_rubric" | "regex" | "assert" | "reference">("model_rubric");
  const [evalSplit, setEvalSplit] = useState<"train" | "gate" | "sealed">("train");
  const [checkRubric, setCheckRubric] = useState("");
  const [checkPattern, setCheckPattern] = useState("");
  const [checkFlags, setCheckFlags] = useState("");
  const [checkContains, setCheckContains] = useState("");
  const [checkNotContains, setCheckNotContains] = useState("");
  const [checkExitCode, setCheckExitCode] = useState("");
  const [checkAnswer, setCheckAnswer] = useState("");
  const [autoRubric, setAutoRubric] = useState(false);

  /** String-only draft fields (the numeric gate inputs). */
  const updateDraft = (
    key: "gateMinCases" | "gateMinGain" | "gateMaxRegressions" | "gateMinRuns" | "gateMinWinFraction",
    value: string,
  ) => {
    setDraft((current) => (current === null ? current : { ...current, [key]: value }));
  };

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

  // R11 — feed the improve form's parent selector from the candidate genealogy.
  const loadLineage = useCallback(async () => {
    try {
      const res = await fetch("/api/rsi/lineage", { cache: "no-store" });
      if (!res.ok) return;
      const body = (await res.json()) as { nodes: Array<{ id: string; version?: number }> };
      setLineageNodes(body.nodes.filter((node) => node.version !== undefined));
    } catch {
      // Lineage is optional in the improve form; ignore fetch failures.
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void loadLineage(); }, [loadLineage]);

  // The observation panel fetches its own numbers, so an import has to remount it —
  // otherwise the list refreshes while the health cards keep showing the old store.
  const [dataVersion, setDataVersion] = useState(0);
  const refreshAfterImport = useCallback(() => {
    setDataVersion((value) => value + 1);
    void load();
  }, [load]);

  // The RSI/RRSI model picker is deliberately unrestricted by the chat model
  // scope (`all=1`): validation may use any configured model. It keeps project
  // trust. A failed load leaves the stored value selectable on its own instead
  // of clearing it.
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/models?cwd=${encodeURIComponent(cwd ?? "")}&all=1`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((data: { modelList?: ModelOption[] }) => {
        if (!cancelled) setModels(data.modelList ?? []);
      })
      .catch(() => { /* the picker then offers only the stored value */ });
    return () => { cancelled = true; };
  }, [cwd]);

  const loadEvals = useCallback(async () => {
    setEvalsBusy(true);
    setEvalsError("");
    try {
      const response = await fetch("/api/rsi/evals", { cache: "no-store" });
      if (!response.ok) throw new Error(await readError(response));
      const body = await response.json() as {
        tasks: Array<{ id: string; prompt: string; checkType: string; checkCount?: number; cwd?: string; split?: string }>;
        sealed?: SealedState;
        evalLoadError?: string;
      };
      setEvals(body.tasks);
      setSealed(body.sealed ?? null);
      // The API returns 200 with an empty list when the store cannot be parsed;
      // without this the panel would claim "no eval cases" for a broken file.
      if (typeof body.evalLoadError === "string" && body.evalLoadError.length > 0) {
        setEvalsError(body.evalLoadError);
      }
    } catch (evalsLoadError) {
      setEvalsError(evalsLoadError instanceof Error ? evalsLoadError.message : String(evalsLoadError));
    } finally {
      setEvalsBusy(false);
    }
  }, []);

  useEffect(() => { void loadEvals(); }, [loadEvals]);

  const solidify = async () => {
    setEvalsBusy(true);
    setEvalsError("");
    setEvalsNotice("");
    try {
      const payload: Record<string, unknown> = {
        sessionId: solidifySessionId.trim(),
        checkType,
        autoRubric: autoRubric && checkRubric.trim().length === 0,
      };
      if (checkType === "model_rubric" && checkRubric.trim().length > 0) payload.rubric = checkRubric.trim();
      if (checkType === "regex") {
        payload.pattern = checkPattern.trim();
        if (checkFlags.trim().length > 0) payload.flags = checkFlags.trim();
      }
      if (checkType === "assert") {
        const contains = checkContains.split("\n").map((line) => line.trim()).filter(Boolean);
        const notContains = checkNotContains.split("\n").map((line) => line.trim()).filter(Boolean);
        if (contains.length > 0) payload.contains = contains;
        if (notContains.length > 0) payload.notContains = notContains;
        const exitCode = Number.parseInt(checkExitCode.trim(), 10);
        if (Number.isInteger(exitCode)) payload.exitCode = exitCode;
      }
      if (checkType === "reference") payload.answer = checkAnswer.trim();
      if (evalSplit !== "train") payload.split = evalSplit;
      const response = await fetch("/api/rsi/evals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await readError(response));
      const body = await response.json() as { task: { id: string } };
      setEvalsNotice(t("rsi.evalsCreated", { id: body.task.id }));
      setSolidifySessionId("");
      setCheckRubric("");
      setCheckPattern("");
      setCheckFlags("");
      setCheckContains("");
      setCheckNotContains("");
      setCheckExitCode("");
      setCheckAnswer("");
      setAutoRubric(false);
      await loadEvals();
    } catch (solidifyError) {
      setEvalsError(solidifyError instanceof Error ? solidifyError.message : String(solidifyError));
    } finally {
      setEvalsBusy(false);
    }
  };

  const deleteEval = async (id: string) => {
    setEvalsBusy(true);
    setEvalsError("");
    setEvalsNotice("");
    try {
      const response = await fetch(`/api/rsi/evals?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error(await readError(response));
      setEvalsNotice(t("rsi.evalsDeleted", { id }));
      await loadEvals();
    } catch (deleteError) {
      setEvalsError(deleteError instanceof Error ? deleteError.message : String(deleteError));
    } finally {
      setEvalsBusy(false);
    }
  };

  const freezeSealedSet = async () => {
    setEvalsBusy(true);
    setEvalsError("");
    setEvalsNotice("");
    try {
      const response = await fetch("/api/rsi/evals", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "freeze" }),
      });
      if (!response.ok) throw new Error(await readError(response));
      const body = await response.json() as { sealed: SealedState };
      setSealed(body.sealed);
      setEvalsNotice(t("rsi.sealedFreezeNotice", { count: String(body.sealed.count) }));
    } catch (freezeError) {
      setEvalsError(freezeError instanceof Error ? freezeError.message : String(freezeError));
    } finally {
      setEvalsBusy(false);
    }
  };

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
        // PUT replaces the whole file. Start from the file snapshot so sections
        // this form does not own (autoLearn, harness, ...) survive a save here.
        ...config.file,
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
          // The unattended run auto-calibrates minCases to the eval pool; these
          // values are the ceiling it calibrates from and the lines it keeps.
          gate: {
            minCases: numberValue(draft.gateMinCases, config.improve.gate.minCases),
            minAbsoluteGain: numberValue(draft.gateMinGain, config.improve.gate.minAbsoluteGain * 100) / 100,
            maxRegressions: numberValue(draft.gateMaxRegressions, config.improve.gate.maxRegressions),
            minRuns: numberValue(draft.gateMinRuns, config.improve.gate.minRuns),
            minWinFraction: numberValue(draft.gateMinWinFraction, config.improve.gate.minWinFraction * 100) / 100,
          },
        },
        maintenance: {
          ...config.maintenance,
          autoRetryPending: draft.autoRetryPending,
          retryPendingMax: numberValue(draft.retryPendingMax, config.maintenance.retryPendingMax),
        },
        guardrail: {
          enabled: draft.guardrailEnabled,
          surface: { kind: "managed-block", allowOutsideChanges: draft.guardrailAllowOutside },
          novelty: {
            enabled: draft.guardrailNovelty,
            threshold: numberValue(draft.guardrailThreshold, 0.95),
          },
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
        const parentId = improveParentId.trim();
        if (parentId.length > 0) body.parentImprovementId = parentId;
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

  const visibleEvals = evalsExpanded ? evals : evals.slice(0, DEFAULT_VISIBLE);
  const visibleExperiences = experiencesExpanded ? experiences : experiences.slice(0, DEFAULT_VISIBLE);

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
            <ConfigField label={t("rsi.impParentId")}>
              <AppSelect
                className="settings-rsi-input"
                aria-label={t("rsi.impParentId")}
                value={improveParentId}
                onValueChange={(value) => setImproveParentId(value)}
                options={[
                  { value: "", label: t("rsi.impParentCurrent") },
                  ...lineageNodes.map((node) => ({
                    value: node.id,
                    label: `v${node.version} · ${shortNodeId(node.id)}`,
                  })),
                ]}
              />
            </ConfigField>
          </div>
          <div className="settings-rsi-gate">
            <h4 className="settings-rsi-subheading">{t("rsi.gateTitle")}</h4>
            <p className="settings-rsi-hint">{t("rsi.gateHint")}</p>
            {draft !== null && (
              <div className="settings-rsi-form">
                <ConfigField label={t("rsi.gateMinCases")}>
                  <input
                    className="settings-rsi-input"
                    inputMode="numeric"
                    value={draft.gateMinCases}
                    onChange={(event) => updateDraft("gateMinCases", event.target.value)}
                  />
                </ConfigField>
                <ConfigField label={t("rsi.gateMinGain")}>
                  <input
                    className="settings-rsi-input"
                    inputMode="decimal"
                    value={draft.gateMinGain}
                    onChange={(event) => updateDraft("gateMinGain", event.target.value)}
                  />
                </ConfigField>
                <ConfigField label={t("rsi.gateMaxRegressions")}>
                  <input
                    className="settings-rsi-input"
                    inputMode="numeric"
                    value={draft.gateMaxRegressions}
                    onChange={(event) => updateDraft("gateMaxRegressions", event.target.value)}
                  />
                </ConfigField>
                <ConfigField label={t("rsi.gateMinRuns")}>
                  <input
                    className="settings-rsi-input"
                    inputMode="numeric"
                    value={draft.gateMinRuns}
                    onChange={(event) => updateDraft("gateMinRuns", event.target.value)}
                  />
                </ConfigField>
                <ConfigField label={t("rsi.gateMinWinFraction")}>
                  <input
                    className="settings-rsi-input"
                    inputMode="decimal"
                    value={draft.gateMinWinFraction}
                    onChange={(event) => updateDraft("gateMinWinFraction", event.target.value)}
                  />
                </ConfigField>
              </div>
            )}
          </div>
          <div className="settings-rsi-inline-switch">
            <LabeledSwitch checked={improveDryRun} onChange={setImproveDryRun} label={t("rsi.improveDryRun")} />
            <LabeledSwitch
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

      <RsiObservationSection key={dataVersion} />

      {config !== null && (
        <RsiAutoLearnSection config={config} onSaved={load} />
      )}

      {config !== null && (
        <RsiHarnessSection config={config} onSaved={load} cwd={cwd} />
      )}

      <section className="settings-general-section">
        <h3 className="settings-general-heading">{t("rsi.evalsTitle")}</h3>
        <p className="settings-rsi-hint">{t("rsi.evalsDescription")}</p>

        {sealed !== null && (
          <div className={`settings-rsi-sealed-bar ${sealed.ok ? "settings-rsi-sealed-ok" : "settings-rsi-sealed-alert"}`}>
            <div className="settings-rsi-sealed-bar-head">
              <span className={`settings-rsi-sealed-badge settings-rsi-sealed-badge-${sealed.frozen ? "frozen" : "unfrozen"}`}>
                {t(sealed.frozen ? "rsi.sealedFrozen" : "rsi.sealedNotFrozen")}
              </span>
              <span className="settings-rsi-sealed-count">{t("rsi.sealedCaseCount", { count: String(sealed.count) })}</span>
              <code className="settings-rsi-sealed-checksum" title={sealed.checksum}>{sealed.checksum.slice(0, 12)}…</code>
            </div>
            {sealed.ok ? (
              <p className="settings-rsi-muted">{t("rsi.sealedIntact")}</p>
            ) : (
              <p className="settings-general-error settings-rsi-sealed-problem">
                {t("rsi.sealedCompromised")}
                {sealed.violations.length > 0 && ` — ${sealed.violations.map((v) => `${v.type}: ${v.id}`).join(", ")}`}
                {sealed.unfrozen.length > 0 && ` — ${t("rsi.sealedUnfrozen", { count: String(sealed.unfrozen.length) })}`}
              </p>
            )}
            {!sealed.ok && sealed.violations.length === 0 && (
              <div className="settings-rsi-actions">
                <ConfigButton
                  variant="ghost"
                  size="small"
                  disabled={evalsBusy}
                  onClick={() => { void freezeSealedSet(); }}
                >
                  {t("rsi.sealedFreeze")}
                </ConfigButton>
              </div>
            )}
          </div>
        )}

        {evals.length === 0 ? (
          <p className="settings-rsi-muted">{t("rsi.evalsEmpty")}</p>
        ) : (
          <ul className="settings-rsi-eval-list">
            {visibleEvals.map((evalCase) => (
              <li key={evalCase.id} className="settings-rsi-eval-row">
                <code className="settings-rsi-id">{evalCase.id}</code>
                <span className="settings-rsi-eval-type">
                  {evalCase.checkType}
                  {(evalCase.checkCount ?? 1) > 1
                    ? ` ${t("rsi.evalCheckCount", { count: String(evalCase.checkCount) })}`
                    : ""}
                </span>
                <span className={`settings-rsi-eval-split settings-rsi-eval-split-${evalCase.split ?? "train"}`}>
                  {t(`rsi.evalSplit${(evalCase.split ?? "train").replace(/^\w/, (c) => c.toUpperCase())}`)}
                </span>
                {(evalCase.split ?? "train") === "sealed" && (
                  <span className="settings-rsi-eval-lock" title={t("rsi.sealedProtected")}>{t("rsi.sealedProtected")}</span>
                )}
                <span className="settings-rsi-eval-prompt" title={evalCase.prompt}>{evalCase.prompt}</span>
                <ConfigButton
                  variant="ghost"
                  size="small"
                  disabled={evalsBusy || (evalCase.split ?? "train") === "sealed"}
                  title={(evalCase.split ?? "train") === "sealed" ? t("rsi.sealedDeleteRefused") : undefined}
                  onClick={() => { void deleteEval(evalCase.id); }}
                >
                  {t("rsi.evalsDelete")}
                </ConfigButton>
              </li>
            ))}
          </ul>
        )}
        {evals.length > DEFAULT_VISIBLE && (
          <div className="settings-rsi-actions">
            <ConfigButton variant="ghost" size="small" onClick={() => setEvalsExpanded((value) => !value)}>
              {evalsExpanded ? t("rsi.showLess") : t("rsi.showMore", { count: String(evals.length - DEFAULT_VISIBLE) })}
            </ConfigButton>
          </div>
        )}

        <h4 className="settings-rsi-subheading">{t("rsi.evalsSolidifyTitle")}</h4>
        <div className="settings-rsi-form">
          <ConfigField label={t("rsi.evalsSessionId")}>
            <input
              className="settings-rsi-input"
              value={solidifySessionId}
              placeholder={t("rsi.evalsSessionIdHint")}
              onChange={(event) => setSolidifySessionId(event.target.value)}
            />
          </ConfigField>
          <ConfigField label={t("rsi.evalsCheckType")}>
            <AppSelect
              className="settings-rsi-input"
              aria-label={t("rsi.evalsCheckType")}
              value={checkType}
              onValueChange={(value) => setCheckType(value as typeof checkType)}
              options={[
                { value: "model_rubric", label: "model_rubric" },
                { value: "regex", label: "regex" },
                { value: "assert", label: "assert" },
                { value: "reference", label: "reference" },
              ]}
            />
          </ConfigField>
          <ConfigField label={t("rsi.evalSplit")}>
            <AppSelect
              className="settings-rsi-input"
              aria-label={t("rsi.evalSplit")}
              value={evalSplit}
              onValueChange={(value) => setEvalSplit(value as typeof evalSplit)}
              options={[
                { value: "train", label: t("rsi.evalSplitTrain") },
                { value: "gate", label: t("rsi.evalSplitGate") },
                { value: "sealed", label: t("rsi.evalSplitSealed") },
              ]}
            />
          </ConfigField>
          {checkType === "model_rubric" && (
            <ConfigField label={t("rsi.evalsRubric")}>
              <textarea
                className="settings-rsi-input settings-rsi-textarea"
                value={checkRubric}
                placeholder={t("rsi.evalsRubricHint")}
                onChange={(event) => setCheckRubric(event.target.value)}
              />
            </ConfigField>
          )}
          {checkType === "regex" && (
            <>
              <ConfigField label={t("rsi.evalsPattern")}>
                <input
                  className="settings-rsi-input"
                  value={checkPattern}
                  placeholder={t("rsi.evalsPatternHint")}
                  onChange={(event) => setCheckPattern(event.target.value)}
                />
              </ConfigField>
              <ConfigField label={t("rsi.evalsFlags")}>
                <input
                  className="settings-rsi-input"
                  value={checkFlags}
                  placeholder="i"
                  onChange={(event) => setCheckFlags(event.target.value)}
                />
              </ConfigField>
            </>
          )}
          {checkType === "assert" && (
            <>
              <ConfigField label={t("rsi.evalsContains")}>
                <textarea
                  className="settings-rsi-input settings-rsi-textarea"
                  value={checkContains}
                  placeholder={t("rsi.evalsContainsHint")}
                  onChange={(event) => setCheckContains(event.target.value)}
                />
              </ConfigField>
              <ConfigField label={t("rsi.evalsNotContains")}>
                <textarea
                  className="settings-rsi-input settings-rsi-textarea"
                  value={checkNotContains}
                  placeholder={t("rsi.evalsNotContainsHint")}
                  onChange={(event) => setCheckNotContains(event.target.value)}
                />
              </ConfigField>
              <ConfigField label={t("rsi.evalsExitCode")}>
                <input
                  className="settings-rsi-input"
                  inputMode="numeric"
                  value={checkExitCode}
                  placeholder="0"
                  onChange={(event) => setCheckExitCode(event.target.value)}
                />
              </ConfigField>
            </>
          )}
          {checkType === "reference" && (
            <ConfigField label={t("rsi.evalsAnswer")}>
              <textarea
                className="settings-rsi-input settings-rsi-textarea"
                value={checkAnswer}
                placeholder={t("rsi.evalsAnswerHint")}
                onChange={(event) => setCheckAnswer(event.target.value)}
              />
            </ConfigField>
          )}
        </div>
        {checkType === "model_rubric" && (
          <div className="settings-rsi-inline-switch">
            <LabeledSwitch checked={autoRubric} onChange={setAutoRubric} label={t("rsi.evalsAutoRubric")} />
          </div>
        )}
        {evalsError !== "" && (
          <p role="alert" className="settings-general-error">
            {t("rsi.errorPrefix")} {evalsError}
          </p>
        )}
        {evalsNotice !== "" && <p role="status" className="settings-rsi-notice">{evalsNotice}</p>}
        <div className="settings-rsi-actions">
          <ConfigButton
            variant="primary"
            size="small"
            disabled={evalsBusy || solidifySessionId.trim().length === 0}
            onClick={() => { void solidify(); }}
          >
            {t("rsi.evalsSolidify")}
          </ConfigButton>
        </div>
      </section>

      <RsiSkillSkeletonSection cwd={cwd} />

      <RsiImprovementsSection cwd={cwd} />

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
            <LabeledSwitch
              checked={draft.autoRetryPending}
              onChange={(value) => setDraft({ ...draft, autoRetryPending: value })}
              label={t("rsi.autoRetryPending")}
            />
          </div>
          <div className="settings-rsi-block settings-rsi-guardrail-config">
            <h4 className="settings-rsi-subheading">{t("rsi.configGuardrail")}</h4>
            <p className="settings-rsi-muted">{t("rsi.configGuardrailHint")}</p>
            <div className="settings-rsi-inline-switch">
              <LabeledSwitch
                checked={draft.guardrailEnabled}
                onChange={(value) => setDraft({ ...draft, guardrailEnabled: value })}
                label={t("rsi.configGuardrailEnabled")}
              />
              <LabeledSwitch
                checked={draft.guardrailAllowOutside}
                onChange={(value) => setDraft({ ...draft, guardrailAllowOutside: value })}
                label={t("rsi.configGuardrailAllowOutside")}
              />
              <LabeledSwitch
                checked={draft.guardrailNovelty}
                onChange={(value) => setDraft({ ...draft, guardrailNovelty: value })}
                label={t("rsi.configGuardrailNovelty")}
              />
            </div>
            <div className="settings-rsi-form">
              <ConfigField label={t("rsi.configGuardrailThreshold")}>
                <input
                  className="settings-rsi-input"
                  inputMode="decimal"
                  value={draft.guardrailThreshold}
                  onChange={(event) => setDraft({ ...draft, guardrailThreshold: event.target.value })}
                />
              </ConfigField>
            </div>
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
        <RsiTransferSection onImported={refreshAfterImport} />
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
            {visibleExperiences.map((experience) => (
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
        {experiences.length > DEFAULT_VISIBLE && (
          <div className="settings-rsi-actions">
            <ConfigButton variant="ghost" size="small" onClick={() => setExperiencesExpanded((value) => !value)}>
              {experiencesExpanded ? t("rsi.showLess") : t("rsi.showMore", { count: String(experiences.length - DEFAULT_VISIBLE) })}
            </ConfigButton>
          </div>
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

/**
 * A switch with its name spelled out beside it. `ConfigSwitch` carries the name in
 * `aria-label`/`title` only, so two of them in a row read as one control duplicated:
 * "dry run" and "proposal only" are different things, and the difference has to be
 * readable without hovering.
 */
export function LabeledSwitch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}) {
  return (
    <span className="settings-rsi-switch">
      <ConfigSwitch checked={checked} onChange={onChange} label={label} />
      <span className="settings-rsi-switch-label">{label}</span>
    </span>
  );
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
