/**
 * stream.ts — Pi 的 streamSimple 实现（纯 HTTP + PoW）
 */
import { type Api, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai/compat";
export declare function createDeepSeekStream(): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream;
