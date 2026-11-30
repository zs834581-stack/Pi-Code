/**
 * POST /api/orchestrate/grill — 拆解前先问关键决策。
 * body: { goal: string, cwd: string, model?: string }
 * 返回 { questions: string[] }；模型不可用时返回空数组，不阻塞后续派发。
 */

import { NextResponse } from "next/server";
import { isCwdAllowed } from "@/lib/file-access";
import { grillGoal, productionOrchestratorDeps } from "@/lib/orchestrator-service";

export const dynamic = "force-dynamic";

const MAX_GOAL_CHARS = 8000;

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

  const goal = typeof body.goal === "string" ? body.goal.trim().slice(0, MAX_GOAL_CHARS) : "";
  const cwd = typeof body.cwd === "string" ? body.cwd : "";
  if (!goal) return NextResponse.json({ error: "goal is required" }, { status: 400 });
  if (!cwd) return NextResponse.json({ error: "cwd is required" }, { status: 400 });
  if (!(await isCwdAllowed(cwd))) {
    return NextResponse.json({ error: "cwd is not an allowed project folder" }, { status: 403 });
  }

  try {
    const result = await grillGoal(
      goal,
      cwd,
      typeof body.model === "string" ? body.model : undefined,
      productionOrchestratorDeps(),
    );
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
