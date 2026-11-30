/**
 * 为一次编排创建「根会话」——一个真实、registry 可见、已落盘的 pi 会话，
 * 作为所有派发子 Agent 的 parent。子任务结果会通过 relation.kind==="subagent"
 * 挂到它下面，指挥台与 collectSubagentRuns 据此回收。
 */

import { randomUUID } from "node:crypto";

export interface OrchestrationRoot {
  sessionId: string;
  /** 最小的 parentContext；subagent runtime 只读取 sessionManager.getSessionId()。 */
  parentContext: {
    sessionManager: { getSessionId(): string };
  };
}

/**
 * 创建编排根会话。注意：
 * - 用唯一临时 key，避免与真实 session id / 其他并发编排冲突；
 * - 直接写一条用户消息让会话落盘（subagent start 要求 parent.sessionFile 存在）；
 * - **不发 prompt**：发 prompt 会唤醒主 Agent，它会自己再拆解并派发一套子 Agent，
 *   造成重复开发、额度浪费、群聊里成员翻倍。写消息不触发模型 turn。
 */
export async function createOrchestrationRoot(goal: string, cwd: string): Promise<OrchestrationRoot> {
  // Next webpack 下 `require("./x.ts")` 拿不到命名导出，动态 import 才可靠。
  const { startRpcSession } = await import("./rpc-manager.ts");

  const tempKey = `__orch__${randomUUID()}`;
  const { session, realSessionId } = await startRpcSession(tempKey, "", cwd);

  // 目标写进会话：落盘 + 群聊里显示为用户下达的需求，但不唤起主 Agent。
  try {
    session.markOrchestrationRoot();
  } catch {
    // 标记失败只是让容器在侧边栏露出，不影响编排。
  }
  try {
    session.seedUserMessage(goal);
  } catch {
    // 落盘失败不应导致整个编排崩溃；后续 start 会在缺少 sessionFile 时给出明确错误。
  }

  return {
    sessionId: realSessionId,
    parentContext: {
      sessionManager: { getSessionId: () => realSessionId },
    },
  };
}
