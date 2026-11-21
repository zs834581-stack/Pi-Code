/**
 * GET /api/external-agents?cwd=<dir>
 *   — 列出外部 Agent 配置及本机是否找到可执行文件。
 * GET /api/external-agents?cwd=<dir>&runs=1&root=<sessionId>
 *   — 列出（某个群主下的）外部运行记录。
 */

import { NextResponse } from "next/server";
import { isCwdAllowed } from "@/lib/file-access";
import { listExternalAgents, listExternalRuns } from "@/lib/external-agent-runner.ts";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const cwd = url.searchParams.get("cwd") ?? "";
  if (!cwd) return NextResponse.json({ error: "cwd is required" }, { status: 400 });
  if (!(await isCwdAllowed(cwd))) {
    return NextResponse.json({ error: "cwd is not an allowed project folder" }, { status: 403 });
  }
  try {
    if (url.searchParams.has("runs")) {
      const root = url.searchParams.get("root") ?? undefined;
      return NextResponse.json({ runs: listExternalRuns(root) });
    }
    return NextResponse.json({ agents: listExternalAgents(cwd) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
