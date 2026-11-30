/**
 * GET /api/group-chat            — 列出所有群（会话 family）。
 * GET /api/group-chat?id=<rootId>— 读取某个群的合并消息流。
 *
 * 群聊视图只读聚合，不重写任何会话/派发逻辑。发消息复用现有
 * /api/agent/[id]（已有群主）与 /api/agent/new（新建群主会话）。
 */

import { NextResponse } from "next/server";
import { getAwaitingInputRpcSessionIds, getRunningRpcSessionIds } from "@/lib/rpc-manager";
import { getLiveSubagentStatus } from "@/lib/subagent-runtime";
import {
  listGroupChats,
  loadGroupChat,
  productionGroupChatDeps,
} from "@/lib/group-chat-service.ts";

export const dynamic = "force-dynamic";

function deps() {
  // 每个请求只取一次快照：主会话是否在跑、是否在等用户确认。
  const running = new Set(getRunningRpcSessionIds());
  const awaiting = new Set(getAwaitingInputRpcSessionIds());
  return {
    ...productionGroupChatDeps(),
    getLiveStatus: getLiveSubagentStatus,
    getRootActivity: (rootId: string) => ({
      running: running.has(rootId),
      awaiting: awaiting.has(rootId),
    }),
  };
}

export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  try {
    if (id) {
      const chat = await loadGroupChat(id, deps());
      if (!chat) return NextResponse.json({ error: "Group not found" }, { status: 404 });
      return NextResponse.json({ chat });
    }
    return NextResponse.json(await listGroupChats(deps()));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
