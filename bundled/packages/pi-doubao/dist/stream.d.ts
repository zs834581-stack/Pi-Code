/**
 * stream.ts — 豆包 LLM 流式（Pi 的 streamSimple）
 *
 * 与 Kimi 不同：豆包不能用 openai-completions 直接打上游（要 a_bogus 签名）。
 * 这里用 createAssistantMessageEventStream 手动构造事件流：
 *   - 起 Playwright 浏览器（已登录）
 *   - 浏览器内 bdms.frontierSign 算签名 + fetch /chat/completion
 *   - SSE 块经 expose_function 回传 → 转成 OpenAI 增量事件
 *   - 401/错误 → 映射为精准提示
 */
import { type Api, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai/compat";
export declare function createDoubaoStream(): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream;
