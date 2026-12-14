/**
 * POST /api/orchestrate — 下发总任务，自动拆解、并行派发给多个子 Agent、回收汇总。
 * GET  /api/orchestrate            — 列出所有编排任务。
 * GET  /api/orchestrate?id=<id>    — 查询单个编排任务进度/结果。
 *
 * 长任务模式照 rsi/route.ts 的 job：POST 立即返回 202 + mission，UI 轮询 GET。
 */

import { NextResponse } from "next/server";
import { isCwdAllowed } from "@/lib/file-access";
import { isBuiltInSubagentsEnabled } from "@/lib/subagent-settings";
import { listExternalAgents } from "@/lib/external-agent-runner";
import {
  getMission,
  listMissions,
  productionOrchestratorDeps,
  startMission,
  type StartMissionRequest,
} from "@/lib/orchestrator-service";
import { parseStageSpecs } from "@/lib/orchestrator-stages";

export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 数值参数必须夹到安全区间：否则一个 maxTasks=1000 就会同时拉起上百个 Agent。 */
function clampInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

const MAX_GOAL_CHARS = 8000;
const MAX_TASKS_LIMIT = 12;
const MAX_TEST_ROUNDS_LIMIT = 10;

export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  const deps = id ? productionOrchestratorDeps() : undefined;
  const mission = id ? await getMission(id, deps) : null;
  if (id && !mission) return NextResponse.json({ error: "Mission not found" }, { status: 404 });
  return NextResponse.json(id ? { mission } : { missions: listMissions() });
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!isRecord(body)) return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });

  const goal = typeof body.goal === "string" ? body.goal.trim().slice(0, MAX_GOAL_CHARS) : "";
  const cwd = typeof body.cwd === "string" ? body.cwd : "";
  if (!goal) return NextResponse.json({ error: "goal is required" }, { status: 400 });
  if (!cwd) return NextResponse.json({ error: "cwd is required" }, { status: 400 });
  if (!(await isCwdAllowed(cwd))) {
    return NextResponse.json({ error: "cwd is not an allowed project folder" }, { status: 403 });
  }

  // 没有任何可执行的 Agent 时，提前给出可读提示，而不是让每个任务都失败。
  const hasExternal = listExternalAgents(cwd).some((agent) => agent.found);
  if (!isBuiltInSubagentsEnabled() && !hasExternal) {
    return NextResponse.json({
      error: "子 Agent 派发已禁用：请在 设置 › Agents 开启内置子 Agent，或配置外部 Agent（external-agents.json）。",
      code: "subagents_disabled",
    }, { status: 409 });
  }

  // 可选：用户显式子任务列表。
  let tasks: StartMissionRequest["tasks"];
  if (Array.isArray(body.tasks)) {
    tasks = [];
    for (const raw of body.tasks) {
      if (!isRecord(raw) || typeof raw.task !== "string" || raw.task.trim().length === 0) {
        return NextResponse.json({ error: "Each task needs a non-empty 'task' string" }, { status: 400 });
      }
      tasks.push({
        task: raw.task,
        ...(typeof raw.description === "string" ? { description: raw.description } : {}),
        ...(typeof raw.profile === "string" ? { profile: raw.profile } : {}),
      });
    }
  }

  const maxTasks = clampInt(body.maxTasks, 1, MAX_TASKS_LIMIT);
  const maxTestRounds = clampInt(body.maxTestRounds, 1, MAX_TEST_ROUNDS_LIMIT);
  // 自定义阶段：UI 传文本（每行 名称 | 类型 | 验收标准 | manual），后端解析成结构化阶段。
  const stages = parseStageSpecs(typeof body.stageText === "string" ? body.stageText : "");

  const request: StartMissionRequest = {
    goal,
    cwd,
    ...(tasks && tasks.length > 0 ? { tasks } : {}),
    ...(typeof body.model === "string" ? { model: body.model } : {}),
    ...(maxTasks !== undefined ? { maxTasks } : {}),
    ...(typeof body.testProfile === "string" ? { testProfile: body.testProfile } : {}),
    ...(maxTestRounds !== undefined ? { maxTestRounds } : {}),
    ...(typeof body.autoCommit === "boolean" ? { autoCommit: body.autoCommit } : {}),
    ...(stages ? { stages } : {}),
    ...(typeof body.groupId === "string" && body.groupId ? { groupId: body.groupId } : {}),
  };

  try {
    const mission = await startMission(request, productionOrchestratorDeps());
    return NextResponse.json({ mission }, { status: 202 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
