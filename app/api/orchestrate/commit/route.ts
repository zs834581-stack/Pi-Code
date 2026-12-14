/**
 * POST /api/orchestrate/commit — 人工确认后执行待提交的编排任务。
 *
 * body: { id }
 * 只处理 commit.status === "pending" 的任务；已提交/已跳过直接返回当前状态。
 */

import { NextResponse } from "next/server";
import { confirmMissionCommit, productionOrchestratorDeps } from "@/lib/orchestrator-service.ts";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const id = typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>).id
    : undefined;
  if (typeof id !== "string" || !id.trim()) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }

  try {
    const mission = await confirmMissionCommit(id.trim(), productionOrchestratorDeps());
    if (!mission) return NextResponse.json({ error: "Mission not found" }, { status: 404 });
    return NextResponse.json({ mission });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
