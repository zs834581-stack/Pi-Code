/**
 * POST /api/group-chat/action — 在群里 @某成员派活 / 追加指令，或手动拉入新成员。
 *
 *  body: { rootId, cwd, targetId?, profile?, message, description?, model? }
 *   - 带 profile、没有 targetId → 新建一个该角色的子 Agent（或以 ext: 启动外部 Agent），
 *     挂到群主 rootId 下，成为群成员并执行 message；model 可覆盖角色默认模型。
 *   - targetId 为群主 / 空 → 交给调用方直接发根会话（此路由不处理，前端走 /api/agent/[id]）。
 *   - targetId 为子 Agent：
 *       * 运行中 → steerSubagent（追加指令，不打断当前回合）；
 *       * 未运行 → 恢复该子会话并 send prompt（续聊 / 新派活）。
 *
 * 只做会话控制，不改派发系统本身；权限用 isCwdAllowed 校验，目标必须属于 rootId 的 family。
 */

import { randomUUID } from "crypto";
import { NextResponse } from "next/server";
import { isCwdAllowed } from "@/lib/file-access";
import { resolveSessionPath } from "@/lib/session-reader";
import { dispatchSubagentFromOrchestrator, getSubagentRun, startRpcSession, steerSubagent } from "@/lib/rpc-manager";
import { startExternalRun } from "@/lib/external-agent-runner";
import { listSessionFamilies } from "@/lib/session-family.ts";
import { listAllSessions } from "@/lib/session-reader.ts";
import type { SubagentSessionStatus } from "@/lib/types.ts";

export const dynamic = "force-dynamic";

const ACTIVE: ReadonlySet<string> = new Set(["running", "queued", "starting"]);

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

  const rootId = typeof body.rootId === "string" ? body.rootId.trim() : "";
  const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
  const profile = typeof body.profile === "string" ? body.profile.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const cwd = typeof body.cwd === "string" ? body.cwd : "";
  if (!rootId || !message || (!targetId && !profile)) {
    return NextResponse.json({ error: "rootId, message and targetId or profile are required" }, { status: 400 });
  }
  if (!cwd || !(await isCwdAllowed(cwd))) {
    return NextResponse.json({ error: "cwd is not an allowed project folder" }, { status: 403 });
  }

  // 手动拉入成员：profile 指定角色，message 是它加入后的第一条任务。
  if (profile) {
    const groupFamilies = listSessionFamilies(await listAllSessions());
    const groupFamily = groupFamilies.find((item) => item.root.id === rootId);
    if (!groupFamily) {
      return NextResponse.json({ error: "Group not found" }, { status: 404 });
    }
    try {
      if (profile.startsWith("ext:")) {
        // 外部 CLI 的 model 由它自己的配置决定；页面上的 Pi 模型引用不适用于外部命令。
        const run = startExternalRun({ profile, task: message, cwd, parentSessionId: rootId });
        return NextResponse.json({ ok: true, mode: "external-join", targetId: run.id, runId: run.id });
      }
      // 控制器要求 parent 已注册且存活；群可能已经空闲被回收，先恢复根会话。
      const rootFile = await resolveSessionPath(rootId);
      if (!rootFile) {
        return NextResponse.json({ error: "Group session not found on disk" }, { status: 404 });
      }
      await startRpcSession(rootId, rootFile, cwd);
      const execution = await dispatchSubagentFromOrchestrator({
        // 与编排根会话同样的最小 parentContext：只要求它能报告 root 会话 id。
        parentContext: { sessionManager: { getSessionId: () => rootId } } as never,
        parentToolCallId: `group-join-${randomUUID()}`,
        profile,
        task: message,
        description: description || message.slice(0, 60),
        runInBackground: true,
        ...(model ? { model } : {}),
      });
      return NextResponse.json({ ok: true, mode: "join", targetId: execution.run.sessionId });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      );
    }
  }

  // 外部 CLI Agent（成员 id 形如 ext:opencode）：直接起一次外部运行，
  // parentSessionId 记为群主，结果会作为群消息回到同一个群。
  if (targetId.startsWith("ext:")) {
    const families = listSessionFamilies(await listAllSessions());
    if (!families.some((item) => item.root.id === rootId)) {
      return NextResponse.json({ error: "Group not found" }, { status: 404 });
    }
    try {
      const run = startExternalRun({ profile: targetId, task: message, cwd, parentSessionId: rootId });
      return NextResponse.json({ ok: true, mode: "external", targetId, runId: run.id });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      );
    }
  }

  // 目标必须属于该 root 的 family，避免给任意会话发消息。
  const families = listSessionFamilies(await listAllSessions());
  const family = families.find((item) => item.root.id === rootId);
  if (!family || !family.subagents.some((sub) => sub.id === targetId)) {
    return NextResponse.json({ error: "Target agent is not a member of this group" }, { status: 404 });
  }

  try {
    const run = await getSubagentRun(targetId);
    const status = (run?.status as SubagentSessionStatus | undefined);

    if (status && ACTIVE.has(status)) {
      try {
        await steerSubagent(targetId, message);
        return NextResponse.json({ ok: true, mode: "steer", targetId });
      } catch (steerError) {
        // 状态显示运行中但其实已停（或触顶）：回退为续聊，而不是把错误抛给用户。
        const detail = steerError instanceof Error ? steerError.message : String(steerError);
        if (!detail.includes("not running") && !detail.includes("turn limit")) throw steerError;
      }
    }

    // 未运行：恢复子会话并追加一轮 prompt（续聊 / 新派活）。
    const filePath = await resolveSessionPath(targetId);
    if (!filePath) {
      return NextResponse.json({ error: "Subagent session not found on disk" }, { status: 404 });
    }
    const { session } = await startRpcSession(targetId, filePath, cwd);
    // 未运行的会话发普通 prompt（不带 streamingBehavior），才会启动新回合。
    await session.send({ type: "prompt", message });
    return NextResponse.json({ ok: true, mode: "resume", targetId });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
