/**
 * GET /api/external-agents?cwd=<dir>
 *   — 列出外部 Agent 配置及本机是否找到可执行文件（含来源作用域）。
 * GET /api/external-agents?cwd=<dir>&runs=1&root=<sessionId>
 *   — 列出（某个群主下的）外部运行记录。
 * PUT /api/external-agents   { cwd, scope, agent }   — 新增或修改配置
 * PATCH /api/external-agents { cwd, scope, name, enabled } — 启用/停用
 * DELETE /api/external-agents { cwd, scope, name }   — 删除配置
 */

import { NextResponse } from "next/server";
import { isCwdAllowed } from "@/lib/file-access";
import {
  EXTERNAL_AGENT_SCOPES,
  validateExternalAgentConfig,
  type ExternalAgentConfig,
  type ExternalAgentScope,
} from "@/lib/external-agents.ts";
import {
  externalConfigPathForScope,
  listExternalAgentEntries,
  listExternalRuns,
  removeExternalAgentEntry,
  saveExternalAgentEntry,
  setExternalAgentEnabled,
} from "@/lib/external-agent-runner.ts";

export const dynamic = "force-dynamic";

async function readCwd(value: unknown): Promise<string> {
  if (typeof value !== "string" || !value) throw new Error("cwd is required");
  if (!(await isCwdAllowed(value))) throw new Error("cwd is not an allowed project folder");
  return value;
}

function readScope(value: unknown): ExternalAgentScope {
  if (typeof value !== "string" || !EXTERNAL_AGENT_SCOPES.includes(value as ExternalAgentScope)) {
    throw new Error("scope must be global or project");
  }
  return value as ExternalAgentScope;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const body = await req.json() as unknown;
  if (!body || typeof body !== "object") throw new Error("invalid request body");
  return body as Record<string, unknown>;
}

function failure(error: unknown): NextResponse {
  const message = error instanceof Error ? error.message : String(error);
  const status = message.includes("allowed project folder") ? 403 : 400;
  return NextResponse.json({ error: message }, { status });
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const cwd = url.searchParams.get("cwd") ?? "";
  if (!cwd) return NextResponse.json({ error: "cwd is required" }, { status: 400 });
  try {
    await readCwd(cwd);
    if (url.searchParams.has("runs")) {
      const root = url.searchParams.get("root") ?? undefined;
      return NextResponse.json({ runs: listExternalRuns(root) });
    }
    return NextResponse.json({
      agents: listExternalAgentEntries(cwd),
      paths: {
        global: externalConfigPathForScope(cwd, "global"),
        project: externalConfigPathForScope(cwd, "project"),
      },
    });
  } catch (error) {
    return failure(error);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await readBody(req);
    const cwd = await readCwd(body.cwd);
    const scope = readScope(body.scope);
    const raw = body.agent;
    if (!raw || typeof raw !== "object") throw new Error("agent is required");
    const record = raw as Record<string, unknown>;
    const agent: ExternalAgentConfig = {
      name: String(record.name ?? ""),
      displayName: String(record.displayName ?? ""),
      command: String(record.command ?? ""),
      args: Array.isArray(record.args) ? record.args.map((arg) => String(arg)) : [],
      output: record.output === "json" ? "json" : "text",
      ...(typeof record.model === "string" && record.model.trim() ? { model: record.model.trim() } : {}),
      ...(typeof record.timeoutMs === "number" ? { timeoutMs: record.timeoutMs } : {}),
      ...(typeof record.idleTimeoutMs === "number" ? { idleTimeoutMs: record.idleTimeoutMs } : {}),
      enabled: record.enabled !== false,
    };
    const invalid = validateExternalAgentConfig(agent);
    if (invalid) throw new Error(invalid);
    return NextResponse.json({ agents: saveExternalAgentEntry(cwd, scope, agent) });
  } catch (error) {
    return failure(error);
  }
}

export async function PATCH(req: Request) {
  try {
    const body = await readBody(req);
    const cwd = await readCwd(body.cwd);
    const scope = readScope(body.scope);
    if (typeof body.name !== "string" || !body.name.trim()) throw new Error("name is required");
    if (typeof body.enabled !== "boolean") throw new Error("enabled must be a boolean");
    return NextResponse.json({ agents: setExternalAgentEnabled(cwd, scope, body.name, body.enabled) });
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(req: Request) {
  try {
    const body = await readBody(req);
    const cwd = await readCwd(body.cwd);
    const scope = readScope(body.scope);
    if (typeof body.name !== "string" || !body.name.trim()) throw new Error("name is required");
    return NextResponse.json({ agents: removeExternalAgentEntry(cwd, scope, body.name) });
  } catch (error) {
    return failure(error);
  }
}
