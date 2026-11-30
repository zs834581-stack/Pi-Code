"use client";

/**
 * 派发计划卡片：主 Agent 拆解后的子任务草稿，在这里可视化确认。
 * 支持改描述、改派角色、增删任务；确认后用显式 tasks 走 /api/orchestrate 派发。
 */

import { useCallback, useState, type FormEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { MissionPlan } from "@/lib/orchestrator-service.ts";
import type { MissionStageSpec } from "@/lib/orchestrator.ts";
import { ensureDeveloperProfile, type OrchestratedTask } from "@/lib/orchestrator.ts";
import { externalAgentName, isExternalProfile } from "@/lib/external-agents.ts";
import { AppSelect } from "../AppSelect";

interface Props {
  plan: MissionPlan;
  onDone: () => void;
  /** 所属群（root 会话 id）：用于群级记忆的读写。 */
  groupId?: string;
}

/** 阶段配置的可编辑文本，格式与后端 parseStageSpecs 一致。 */
function stageSpecsToText(stages?: MissionStageSpec[]): string {
  if (!stages?.length) return "";
  return stages
    .map((stage) => [stage.name, stage.kind, stage.doneWhen ?? "", stage.gate === "manual" ? "manual" : ""].join(" | "))
    .join("\n");
}

export function DispatchPlanCard({ plan, onDone, groupId }: Props) {
  const { t } = useI18n();
  const [tasks, setTasks] = useState<OrchestratedTask[]>(plan.tasks.map((task) => ({ ...task })));
  // 群聊里"确认派发"不该默认等于"直接提交"：提交是另一个有副作用的动作，默认转人工确认。
  const [autoCommit, setAutoCommit] = useState(false);
  const [stageText, setStageText] = useState(() => stageSpecsToText(plan.stages));
  const [dispatching, setDispatching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const update = (index: number, patch: Partial<OrchestratedTask>) => {
    setTasks((current) => current.map((task, i) => i === index ? { ...task, ...patch } : task));
  };
  const remove = (index: number) => setTasks((current) => current.filter((_, i) => i !== index));
  const add = () => {
    // 新任务默认落到可写角色：只读角色（explore/plan/reviewer）加了也改不了文件。
    const profile = ensureDeveloperProfile(
      plan.availableProfiles[0] ?? "general-purpose",
      plan.availableProfiles,
      "创建任务",
    );
    setTasks((current) => [...current, { description: "", task: "", profile }]);
  };

  const dispatch = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    const clean = tasks
      .map((task) => ({ ...task, description: task.description.trim(), task: task.task.trim() }))
      .filter((task) => task.task.length > 0);
    if (clean.length === 0) {
      setError(t("groupChat.planNoTasks"));
      return;
    }
    setDispatching(true);
    setError(null);
    try {
      const res = await fetch("/api/orchestrate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: plan.goal,
          cwd: plan.cwd,
          tasks: clean.map((task) => ({
            description: task.description || task.task.slice(0, 60),
            task: task.task,
            profile: task.profile,
          })),
          autoCommit,
          ...(stageText.trim() ? { stageText: stageText.trim() } : {}),
          ...(groupId ? { groupId } : {}),
        }),
      });
      const data = await res.json() as { error?: string };
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDispatching(false);
    }
  }, [tasks, autoCommit, stageText, groupId, plan.goal, plan.cwd, onDone, t]);

  return (
    <form className="gc-plan" onSubmit={(e) => void dispatch(e)}>
      <div className="gc-plan-head">
        <div className="gc-plan-title">{t("groupChat.planTitle")}</div>
        <div className="gc-plan-sub">{t("groupChat.planSub", { count: tasks.length })}</div>
      </div>
      <div className="gc-plan-tasks">
        {tasks.map((task, index) => (
          <div key={index} className="gc-plan-task">
            <div className="gc-plan-task-top">
              <span className="gc-plan-num">#{index + 1}</span>
              <input
                className="gc-plan-desc"
                value={task.description}
                onChange={(e) => update(index, { description: e.target.value })}
                placeholder={t("groupChat.planDescPlaceholder")}
              />
              <AppSelect
                className="gc-plan-profile"
                value={task.profile}
                onValueChange={(profile) => update(index, { profile })}
                aria-label={t("groupChat.planProfileLabel")}
                options={[
                  ...(!plan.availableProfiles.includes(task.profile)
                    ? [{ value: task.profile, label: task.profile }]
                    : []),
                  ...plan.availableProfiles.map((profile) => ({
                    value: profile,
                    label: isExternalProfile(profile)
                      ? `${externalAgentName(profile)} · ${t("groupChat.externalRole")}`
                      : profile,
                  })),
                ]}
              />
              <button type="button" className="gc-plan-remove" onClick={() => remove(index)} title={t("groupChat.planRemove")}>×</button>
            </div>
            <textarea
              className="gc-plan-tasktext"
              value={task.task}
              onChange={(e) => update(index, { task: e.target.value })}
              placeholder={t("groupChat.planTaskPlaceholder")}
              rows={2}
            />
          </div>
        ))}
        {tasks.length === 0 && <div className="gc-muted">{t("groupChat.planNoTasks")}</div>}
      </div>
      <button type="button" className="gc-plan-add" onClick={add}>+ {t("groupChat.planAdd")}</button>
      <label className="gc-plan-autocommit">
        <input type="checkbox" checked={autoCommit} onChange={(e) => setAutoCommit(e.target.checked)} />
        <span>{t("groupChat.planAutoCommit")}</span>
      </label>
      <details className="gc-plan-stages">
        <summary>{t("groupChat.planStages")}</summary>
        <textarea
          className="orch-stages"
          value={stageText}
          onChange={(e) => setStageText(e.target.value)}
          placeholder={t("groupChat.planStagesPlaceholder")}
          rows={3}
        />
      </details>
      {error && <div className="gc-error">{error}</div>}
      <div className="gc-plan-actions">
        <button type="button" className="gc-plan-cancel" onClick={onDone}>{t("groupChat.planCancel")}</button>
        <button type="submit" className="gc-primary" disabled={dispatching || tasks.length === 0}>
          {dispatching ? "…" : t("groupChat.planConfirm")}
        </button>
      </div>
    </form>
  );
}
