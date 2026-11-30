/**
 * 主 Agent 活动状态：把 SSE 事件映射成群聊里显示的一行状态。
 *
 * 纯函数，便于单测；EventSource 生命周期在 hooks/useAgentActivity 里。
 * 只关心"看起来在做什么"，不参与消息渲染，因此不与 3 秒轮询的消息流冲突。
 */

export type AgentActivity = "idle" | "thinking" | "replying" | "tool" | "awaiting";

export interface ActivityEventLike {
  type?: unknown;
  toolName?: unknown;
  message?: unknown;
}

/**
 * 状态迁移：
 * - message_start(assistant) / message_update → 正在回复
 * - tool_execution_start → 正在调用工具（带工具名）
 * - tool_execution_end / message_end → 回到思考（模型接着处理）
 * - agent_end → 空闲
 * 其他事件（heartbeat、用户消息 start 等）保持原状态。
 */
export function nextAgentActivity(
  current: AgentActivity,
  event: ActivityEventLike,
): { state: AgentActivity; toolName?: string } {
  const type = typeof event.type === "string" ? event.type : "";

  switch (type) {
    case "message_start": {
      const role = (event.message as { role?: unknown } | undefined)?.role;
      // wire 里非 assistant 的 message_start 只带 role，那是用户消息，不算回复。
      if (role !== undefined && role !== "assistant") return { state: current };
      return { state: "replying" };
    }
    case "message_update":
      return { state: "replying" };
    case "tool_execution_start":
      return {
        state: "tool",
        toolName: typeof event.toolName === "string" ? event.toolName : undefined,
      };
    case "tool_execution_update":
      return { state: "tool" };
    case "tool_execution_end":
    case "message_end":
      return { state: "thinking" };
    case "agent_end":
      return { state: "idle" };
    default:
      return { state: current };
  }
}

/** 状态是否需要在时间线末尾显示气泡。 */
export function isActiveActivity(state: AgentActivity): boolean {
  return state !== "idle";
}
