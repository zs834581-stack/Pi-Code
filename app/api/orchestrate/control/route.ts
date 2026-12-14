/**
 * POST /api/orchestrate/control — 暂停 / 继续 / 停止 / 改目标。
 * body: { id: string, action: "pause" | "resume" | "stop" | "revise", goal?: string }
 *
 * 暂停只冻结后续阶段推进，不中断已派发的子 Agent；停止只拒绝新派发。
 */

import { NextResponse } from "next/server";
import {
  productionOrchestratorDeps,
  reviseMission,
  setMissionControl,
} from "@/lib/orchestrator-service";
import type { OrchestrationMission } from "@/lib/orchestrator";

export const dynamic = "force-dynamic";

const ACTIONS = new Set(["pause", "resume", "stop", "revise"]);

const ERROR_STATUS: Record<string, number> = {
  mission_not_found: 404,
  goal_required: 400,
  mission_already_finished: 409,
  not_running: 409,
  not_paused: 409,
  already_stopping: 409,
  revise_needs_pause: 409,
  revise_needs_develop: 409,
  revise_needs_idle: 409,
};

type ControlResult = { mission: OrchestrationMission } | { error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!isRecord(body)) return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });

  const id = typeof body.id === "string" ? body.id.trim() : "";
  const action = typeof body.action === "string" ? body.action : "";
  if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });
  if (!ACTIONS.has(action)) {
    return NextResponse.json({ error: "action must be pause, resume, stop or revise" }, { status: 400 });
  }

  let result: ControlResult;
  if (action === "revise") {
    result = await reviseMission(id, typeof body.goal === "string" ? body.goal : "", productionOrchestratorDeps());
  } else {
    result = setMissionControl(id, action as "pause" | "resume" | "stop");
  }

  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: ERROR_STATUS[result.error] ?? 400 });
  }
  return NextResponse.json({ mission: result.mission });
}
