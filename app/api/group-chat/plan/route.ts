/**
 * POST /api/group-chat/plan — 只把总任务拆解成可调整的派发计划，不派发。
 *
 * body: { goal, cwd }
 * 返回 { plan: MissionPlan }。用户在群聊里确认/改派/增删后，把
 * plan.tasks 交给 POST /api/orchestrate 的显式 tasks 路径去执行。
 */

import { NextResponse } from "next/server";
import { isCwdAllowed } from "@/lib/file-access";
import { grillGoal, planMission, productionOrchestratorDeps } from "@/lib/orchestrator-service.ts";
import { parseStageSpecs } from "@/lib/orchestrator-stages.ts";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
  }
  const record = body as Record<string, unknown>;
  const goal = typeof record.goal === "string" ? record.goal.trim().slice(0, 8000) : "";
  const cwd = typeof record.cwd === "string" ? record.cwd : "";
  if (!goal) return NextResponse.json({ error: "goal is required" }, { status: 400 });
  if (!cwd || !(await isCwdAllowed(cwd))) {
    return NextResponse.json({ error: "cwd is not an allowed project folder" }, { status: 403 });
  }
  // 拆解也想指定模型：不传就沿用系统默认，传了就用（避免默认模型限流时只能降级拆解）。
  const maxTasks = typeof record.maxTasks === "number" && Number.isFinite(record.maxTasks)
    ? Math.min(12, Math.max(1, Math.floor(record.maxTasks)))
    : undefined;

  const deps = productionOrchestratorDeps();
  const model = typeof record.model === "string" && record.model.trim() ? record.model.trim() : undefined;

  try {
    // 澄清优先：有问题先不拆解，返回问题让用户在群里补充后再生成计划。
    if (record.grill === true) {
      const { questions } = await grillGoal(goal, cwd, model, deps);
      if (questions.length > 0) return NextResponse.json({ questions });
    }

    const stages = parseStageSpecs(typeof record.stageText === "string" ? record.stageText : "");
    const plan = await planMission({
      goal,
      cwd,
      ...(model ? { model } : {}),
      ...(maxTasks !== undefined ? { maxTasks } : {}),
      ...(stages ? { stages } : {}),
    }, deps);
    return NextResponse.json({ plan });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
