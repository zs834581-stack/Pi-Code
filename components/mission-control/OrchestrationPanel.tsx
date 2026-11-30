"use client";

/** 编排面板：下发总任务 → 自动拆解 → 并行派发 → 回收汇总、结果对比。 */

import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { OrchestrationMission } from "@/lib/orchestrator";
import { mergeGrillAnswers } from "@/lib/orchestrator-grill";

const REFRESH_MS = 3000;

interface Props {
  defaultCwd: string | null;
  onOpenSession: (sessionId: string) => void;
}

function stageColor(stage: string): string {
  if (stage === "done") return "var(--success)";
  if (stage === "failed") return "var(--danger)";
  if (stage === "test" || stage === "fix" || stage === "commit" || stage === "gate") return "var(--accent)";
  return "var(--text-muted)";
}

function commitColor(status?: string): string {
  if (status === "committed") return "var(--success)";
  if (status === "failed") return "var(--danger)";
  if (status === "pending") return "var(--warning)";
  return "var(--text-dim)";
}

function taskStatusColor(status: string): string {
  if (status === "completed") return "var(--success)";
  if (status === "failed" || status === "interrupted") return "var(--danger)";
  if (status === "aborted" || status === "stopped") return "var(--warning)";
  if (status === "running" || status === "queued" || status === "starting") return "var(--accent)";
  return "var(--text-dim)";
}

/** 只有还在推进的 mission 才给控制按钮；已结束的只展示结果。 */
function isActiveMission(mission: OrchestrationMission): boolean {
  return mission.status === "planning" || mission.status === "running";
}

export function OrchestrationPanel({ defaultCwd, onOpenSession }: Props) {
  const { t } = useI18n();
  const [goal, setGoal] = useState("");
  const [cwd, setCwd] = useState(defaultCwd ?? "");
  const [profileText, setProfileText] = useState("");
  const [stageText, setStageText] = useState("");
  const [autoCommit, setAutoCommit] = useState(true);
  const [missions, setMissions] = useState<OrchestrationMission[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [grillEnabled, setGrillEnabled] = useState(false);
  const [grilling, setGrilling] = useState(false);
  const [grillQuestions, setGrillQuestions] = useState<string[]>([]);
  const [grillAnswers, setGrillAnswers] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [busyControl, setBusyControl] = useState<string | null>(null);

  useEffect(() => {
    if (defaultCwd && !cwd) setCwd(defaultCwd);
  }, [defaultCwd, cwd]);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/orchestrate", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json() as { missions?: OrchestrationMission[] };
      setMissions(data.missions ?? []);
    } catch { /* 轮询失败保留旧数据 */ }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const submit = useCallback(async () => {
    const trimmed = goal.trim();
    if (!trimmed || !cwd.trim()) {
      setError(t("orchestrator.fillRequired"));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      // 先澄清：勾选且尚未拿到问题时先问一轮；有问题就停下来等用户补充。
      if (grillEnabled && grillQuestions.length === 0) {
        setGrilling(true);
        let questions: string[] = [];
        try {
          const grillRes = await fetch("/api/orchestrate/grill", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ goal: trimmed, cwd: cwd.trim() }),
          });
          const grillData = await grillRes.json() as { questions?: string[] };
          questions = Array.isArray(grillData.questions) ? grillData.questions : [];
        } catch {
          // 澄清失败不阻塞派发：按原目标继续。
          questions = [];
        } finally {
          setGrilling(false);
        }
        if (questions.length > 0) {
          setGrillQuestions(questions);
          setSubmitting(false);
          return;
        }
      }

      const finalGoal = grillQuestions.length > 0 ? mergeGrillAnswers(trimmed, grillAnswers) : trimmed;
      // 默认只传 goal，让后端 LLM/降级自动拆解；填了高级里的行则走显式子任务。
      const body: Record<string, unknown> = { goal: finalGoal, cwd: cwd.trim(), autoCommit };
      if (profileText.trim()) {
        // 用户可用每行 "任务 || profile" 的形式显式指定子任务，跳过自动拆解。
        const lines = profileText.split("\n").map((line) => line.trim()).filter(Boolean);
        if (lines.length > 0) {
          body.tasks = lines.map((line) => {
            const [task, profile] = line.split("||").map((part) => part?.trim());
            return profile ? { task, profile } : { task };
          });
        }
      }
      if (stageText.trim()) body.stageText = stageText.trim();
      const res = await fetch("/api/orchestrate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json() as { mission?: OrchestrationMission; error?: string };
      if (!res.ok || !data.mission) throw new Error(data.error ?? `HTTP ${res.status}`);
      setGoal("");
      setProfileText("");
      setStageText("");
      setGrillQuestions([]);
      setGrillAnswers("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }, [goal, cwd, profileText, stageText, autoCommit, grillEnabled, grillQuestions, grillAnswers, load, t]);

  const copySummary = useCallback(async (mission: OrchestrationMission) => {
    try { await navigator.clipboard.writeText(mission.summary || mission.goal); } catch { /* noop */ }
  }, []);

  const confirmCommit = useCallback(async (id: string) => {
    setConfirming(id);
    try {
      await fetch("/api/orchestrate/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      await load();
    } finally {
      setConfirming(null);
    }
  }, [load]);

  const controlAction = useCallback(async (id: string, action: "pause" | "resume" | "stop" | "revise") => {
    let goal: string | undefined;
    if (action === "revise") {
      const input = window.prompt(t("orchestrator.control.revisePrompt"), "");
      if (input === null || !input.trim()) return;
      goal = input.trim();
    }
    setBusyControl(id);
    setError(null);
    try {
      const res = await fetch("/api/orchestrate/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, action, ...(goal ? { goal } : {}) }),
      });
      const data = await res.json() as { mission?: OrchestrationMission; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      await load();
    } catch (err) {
      setError(`${t("orchestrator.control.failed")}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyControl(null);
    }
  }, [load, t]);

  return (
    <section className="orch-panel" aria-label={t("orchestrator.title")}>
      <div className="orch-head">
        <div>
          <h3 className="orch-title">{t("orchestrator.title")}</h3>
          <p className="orch-subtitle">{t("orchestrator.subtitle")}</p>
        </div>
      </div>

      <div className="orch-form">
        <textarea
          className="orch-goal"
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          placeholder={t("orchestrator.goalPlaceholder")}
          rows={2}
        />
        <div className="orch-form-row">
          <input
            className="orch-cwd"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder={t("orchestrator.cwdPlaceholder")}
          />
          <button type="button" className="orch-submit" onClick={() => void submit()} disabled={submitting}>
            {submitting || grilling ? "…" : t("orchestrator.submit")}
          </button>
        </div>
        <label className="orch-auto-commit">
          <input type="checkbox" checked={autoCommit} onChange={(e) => setAutoCommit(e.target.checked)} />
          <span className="orch-auto-commit-label">{t("orchestrator.autoCommit")}</span>
          <span className="orch-auto-commit-hint">{t("orchestrator.autoCommitHint")}</span>
        </label>
        <label className="orch-auto-commit">
          <input type="checkbox" checked={grillEnabled} onChange={(e) => setGrillEnabled(e.target.checked)} />
          <span className="orch-auto-commit-label">{t("orchestrator.grill.enable")}</span>
        </label>
        <details className="orch-advanced">
          <summary>{t("orchestrator.advanced")}</summary>
          <textarea
            className="orch-tasks"
            value={profileText}
            onChange={(e) => setProfileText(e.target.value)}
            placeholder={t("orchestrator.tasksPlaceholder")}
            rows={3}
          />
          <label className="orch-stages-label" htmlFor="orch-stages">{t("orchestrator.stagesLabel")}</label>
          <textarea
            id="orch-stages"
            className="orch-stages"
            value={stageText}
            onChange={(e) => setStageText(e.target.value)}
            placeholder={t("orchestrator.stagesPlaceholder")}
            rows={3}
          />
        </details>
        {grillQuestions.length > 0 && (
          <div className="orch-grill">
            <div className="orch-grill-title">{t("orchestrator.grill.title")}</div>
            <ul className="orch-grill-questions">
              {grillQuestions.map((question, index) => <li key={index}>{question}</li>)}
            </ul>
            <textarea
              className="orch-stages"
              value={grillAnswers}
              onChange={(e) => setGrillAnswers(e.target.value)}
              placeholder={t("orchestrator.grill.placeholder")}
              rows={3}
            />
            <div className="orch-grill-actions">
              <button type="button" className="orch-submit" onClick={() => void submit()} disabled={submitting}>
                {submitting ? "…" : t("orchestrator.grill.continue")}
              </button>
              <button
                type="button"
                className="mc-link"
                onClick={() => {
                  setGrillQuestions([]);
                  setGrillAnswers("");
                }}
              >
                {t("orchestrator.grill.cancel")}
              </button>
            </div>
          </div>
        )}
        {error && <div className="orch-error">{error}</div>}
      </div>

      {missions.length === 0 ? (
        <div className="orch-empty">{t("orchestrator.noMissions")}</div>
      ) : (
        <div className="orch-missions">
          {missions.map((mission) => (
            <article key={mission.id} className="orch-mission">
              <div className="orch-mission-head">
                <div className="orch-mission-title">{mission.goal}</div>
                <span className="orch-mission-status" style={{ color: taskStatusColor(mission.status) }}>
                  {t(`orchestrator.status.${mission.status}`)}
                </span>
              </div>
              <div className="orch-mission-meta">
                {mission.decomposition} · {mission.tasks.length} tasks · {new Date(mission.createdAt).toLocaleString()}
              </div>

              <div className="orch-stage-row">
                <span className="orch-stage" style={{ color: stageColor(mission.stage) }}>
                  {mission.stages && mission.stages.length > 0 && typeof mission.stageIndex === "number"
                    ? `${mission.stageIndex + 1}/${mission.stages.length} · ${mission.stages[mission.stageIndex]?.name ?? mission.stage}`
                    : t(`orchestrator.stage.${mission.stage}`)}
                </span>
                {mission.testRounds > 0 && (
                  <span className="orch-test-rounds">
                    {t("orchestrator.testRounds")} {mission.testRounds}/{mission.maxTestRounds}
                  </span>
                )}
                <span className="orch-commit-badge" style={{ color: commitColor(mission.commit?.status) }}>
                  {t(`orchestrator.commitStatus.${mission.commit?.status ?? "none"}`)}
                </span>
              </div>
              {mission.stalledAt && (
                <div className="orch-stalled">{t("orchestrator.control.stalled")}</div>
              )}
              {isActiveMission(mission) && (
                <div className="orch-control-row">
                  {mission.control?.state === "paused" && (
                    <span className="orch-paused-badge">
                      {mission.waitingGate
                        ? `${t("orchestrator.control.waitingGate")}: ${mission.waitingGate}`
                        : t("orchestrator.control.pausedBadge")}
                    </span>
                  )}
                  {mission.control?.state === "paused" ? (
                    <>
                      <button
                        type="button"
                        className="orch-ctl"
                        disabled={busyControl === mission.id}
                        onClick={() => void controlAction(mission.id, "resume")}
                      >
                        {t("orchestrator.control.resume")}
                      </button>
                      <button
                        type="button"
                        className="orch-ctl"
                        disabled={busyControl === mission.id}
                        onClick={() => void controlAction(mission.id, "revise")}
                      >
                        {t("orchestrator.control.revise")}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="orch-ctl"
                      disabled={busyControl === mission.id || mission.control?.state === "stopping"}
                      onClick={() => void controlAction(mission.id, "pause")}
                    >
                      {t("orchestrator.control.pause")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="orch-ctl is-danger"
                    disabled={busyControl === mission.id || mission.control?.state === "stopping"}
                    onClick={() => void controlAction(mission.id, "stop")}
                  >
                    {t("orchestrator.control.stop")}
                  </button>
                </div>
              )}
              <div className="orch-tasks">
                {mission.tasks.map((task) => (
                  <div key={task.id} className="orch-task">
                    <span className="mc-dot" style={{ background: taskStatusColor(task.status) }} />
                    <span className="orch-task-desc">{task.description}</span>
                    <span className="orch-task-profile">{task.profile}</span>
                    {task.sessionId && !task.sessionId.startsWith("ext-") && (
                      <button type="button" className="mc-link" onClick={() => onOpenSession(task.sessionId!)}>
                        {t("orchestrator.openAgent")}
                      </button>
                    )}
                  </div>
                ))}
              </div>
              {mission.testReport && (
                <div className={
                  mission.testReport.passed
                    ? "orch-test is-pass"
                    : mission.testReport.unavailable ? "orch-test is-warn" : "orch-test is-fail"
                }>
                  <div className="orch-test-head">
                    {mission.testReport.unavailable
                      ? t("orchestrator.testUnavailable")
                      : mission.testReport.passed ? t("orchestrator.testPassed") : t("orchestrator.testFailed")}
                  </div>
                  {mission.testReport.summary && (
                    <div className="orch-test-summary">{mission.testReport.summary}</div>
                  )}
                  {mission.testReport.issues.length > 0 && (
                    <ul className="orch-test-issues">
                      {mission.testReport.issues.map((issue, index) => (
                        <li key={index}>{issue.description}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {mission.commit && mission.commit.status !== "none" && (
                <div className="orch-commit">
                  <span>{t(`orchestrator.commitStatus.${mission.commit.status}`)}</span>
                  {mission.commit.sha && <code className="orch-sha">{mission.commit.sha.slice(0, 8)}</code>}
                  {mission.commit.error && <span className="orch-commit-error">{mission.commit.error}</span>}
                  {mission.commit.status === "pending" && (
                    <button
                      type="button"
                      className="orch-confirm"
                      disabled={confirming === mission.id}
                      onClick={() => void confirmCommit(mission.id)}
                    >
                      {confirming === mission.id ? "…" : t("orchestrator.confirmCommit")}
                    </button>
                  )}
                </div>
              )}

              <div className="orch-mission-actions">
                <button type="button" className="mc-link" onClick={() => setExpanded((p) => ({ ...p, [mission.id]: !p[mission.id] }))}>
                  {expanded[mission.id] ? t("orchestrator.hideReport") : t("orchestrator.showReport")}
                </button>
                {mission.summary && (
                  <button type="button" className="mc-link" onClick={() => void copySummary(mission)}>
                    {t("orchestrator.copyReport")}
                  </button>
                )}
              </div>
              {expanded[mission.id] && (
                <pre className="orch-report">{mission.summary || mission.error || t("orchestrator.noReport")}</pre>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
