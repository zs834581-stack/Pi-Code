/**
 * stream.ts — Pi 的 streamSimple 实现（纯 HTTP + PoW）
 */
import { type Api, type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai/compat";
/** Bug2：done 事件必须携带完整文本，否则 Pi 会话历史里 assistant 消息为空 */
export declare function finalMessage(model: Model<Api>, text: string, stopReason?: "stop" | "error" | "aborted"): AssistantMessage;
/**
 * Bug4：从 Pi context 构造 prompt。
 * 网页版无法真正支持工具调用（toolResult 无法回传给网页），
 * 但至少保留 system prompt，不让系统指令静默丢失。
 */
export declare function buildPromptFromContext(context: TranscriptContext, includeSystem?: boolean): string;
export declare function createDeepSeekStream(): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream;
