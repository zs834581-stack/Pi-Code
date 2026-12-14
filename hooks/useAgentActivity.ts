"use client";

/**
 * 主 Agent 活动状态（群聊用）：只在会话确实在跑时连 SSE，避免为 idle 会话
 * 唤醒进程（/api/agent/[id]/events 对未启动会话会 startRpcSession）。
 */

import { useEffect, useState } from "react";
import { nextAgentActivity, type AgentActivity } from "@/lib/agent-activity";

export interface AgentActivityState {
  state: AgentActivity;
  toolName?: string;
}

export function useAgentActivity(
  sessionId: string | null,
  active: boolean,
  awaiting: boolean,
): AgentActivityState {
  const [activity, setActivity] = useState<AgentActivityState>({ state: "idle" });

  useEffect(() => {
    if (!sessionId || (!active && !awaiting)) {
      setActivity((prev) => (prev.state === "idle" ? prev : { state: "idle" }));
      return;
    }
    if (awaiting) {
      setActivity((prev) => (prev.state === "awaiting" ? prev : { state: "awaiting" }));
      return;
    }

    setActivity((prev) => (prev.state === "thinking" ? prev : { state: "thinking" }));
    const source = new EventSource(`/api/agent/${encodeURIComponent(sessionId)}/events`);

    source.onmessage = (message) => {
      let event: unknown;
      try {
        event = JSON.parse(message.data);
      } catch {
        return;
      }
      if (!event || typeof event !== "object") return;
      setActivity((prev) => {
        const next = nextAgentActivity(prev.state, event as never);
        if (next.state === "tool") {
          // update 事件不带工具名，沿用 start 时的名字，避免气泡闪成"正在调用"。
          const toolName = next.toolName ?? prev.toolName;
          return prev.state === "tool" && prev.toolName === toolName ? prev : { state: "tool", toolName };
        }
        return next.state === prev.state && next.toolName === prev.toolName ? prev : next;
      });
    };
    // 断线由浏览器自动重连；期间保留最后状态，不闪回 idle。

    return () => {
      source.close();
    };
  }, [sessionId, active, awaiting]);

  return activity;
}
