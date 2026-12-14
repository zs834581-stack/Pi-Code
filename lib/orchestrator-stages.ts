/**
 * 自定义阶段：默认值、UI 文本解析、gate 任务构造。纯逻辑，便于单测。
 *
 * 默认阶段刻意与原有流程等价（develop → test），保证不传 stages 时行为零变化。
 */

import type { MissionStageSpec, OrchestrationMission } from "./orchestrator.ts";

/** 不传自定义阶段时保持原有 develop → test 行为。 */
export const DEFAULT_STAGE_SPECS: readonly MissionStageSpec[] = [
  { id: "develop", name: "develop", kind: "develop" },
  { id: "test", name: "test", kind: "test" },
];

export function resolveStages(stages?: readonly MissionStageSpec[]): MissionStageSpec[] {
  return stages && stages.length > 0 ? [...stages] : [...DEFAULT_STAGE_SPECS];
}

/**
 * 解析 UI 里的阶段文本，每行 `名称 | 类型 | 验收标准 | manual`：
 * - 类型：develop / test / gate（无法识别时按 develop）
 * - 验收标准：仅 gate / test 有意义
 * - 第四列写 manual 表示该 gate 等人工确认
 * 空文本返回 undefined，走默认阶段。
 */
export function parseStageSpecs(text: string): MissionStageSpec[] | undefined {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return undefined;
  return lines.map((line, index) => {
    const parts = line.split("|").map((part) => part.trim());
    const name = parts[0] || `stage-${index + 1}`;
    const kind = parts[1] === "test" || parts[1] === "gate" ? parts[1] : "develop";
    const doneWhen = parts[2] || undefined;
    const spec: MissionStageSpec = { id: `stage-${index + 1}`, name, kind };
    if (doneWhen) spec.doneWhen = doneWhen;
    if (kind === "gate") spec.gate = parts[3] === "manual" ? "manual" : "auto";
    return spec;
  });
}

/** gate 交给验收 Agent 的任务；输出与测试判定同构（JSON passed/summary）。 */
export function buildGateTask(
  mission: OrchestrationMission,
  stage: MissionStageSpec,
  profile: string,
): { id: string; description: string; profile: string; task: string } {
  const criteria = stage.doneWhen?.trim() || `阶段「${stage.name}」的产出已完成且可用`;
  const summary = mission.tasks
    .map((task) => `- [${task.status}] ${task.description}${task.result ? `: ${task.result.slice(0, 400)}` : ""}`)
    .join("\n");
  return {
    id: `${mission.id}-${stage.id}`,
    description: `验收：${stage.name}`,
    profile,
    task: [
      "你是验收员，请判断当前产出是否满足验收标准。不要修改任何文件。",
      `验收标准：${criteria}`,
      "任务产出：",
      summary || "(没有子任务产出)",
      '只回复一个 JSON 对象：{"passed":true|false,"summary":"简短结论"}',
    ].join("\n"),
  };
}
