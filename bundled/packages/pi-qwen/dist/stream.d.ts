/**
 * stream.ts — Pi 的 streamSimple 实现（UI 驱动）
 *
 * 千问网页版必须由页面自己发请求（bx-ua 签名），所以这里：
 *   1. 取最后一条 user 文本
 *   2. 驱动真实页面输入 + 发送
 *   3. 监听 SSE，把文本增量转成 Pi 的 text_delta 事件
 */
import { type Api, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai/compat";
export declare function createQwenStream(): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream;
