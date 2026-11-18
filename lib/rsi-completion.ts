import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

export type RsiModel = Model<Api>;

export interface RsiCompletionRequest {
  systemPrompt: string;
  prompt: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

/** Resolve `provider/model`, a bare model id, or the first available model. */
export async function pickRsiModel(runtime: ModelRuntime, spec?: string): Promise<RsiModel | undefined> {
  const available = await runtime.getAvailable();
  if (spec !== undefined && spec.trim().length > 0) {
    const wanted = spec.trim();
    const slash = wanted.indexOf("/");
    const found = slash > 0
      ? available.find((model) => model.provider === wanted.slice(0, slash) && model.id === wanted.slice(slash + 1))
      : available.find((model) => model.id === wanted);
    if (found !== undefined) return found;
  }
  return available[0];
}

export async function completeRsiText(
  runtime: ModelRuntime,
  model: RsiModel,
  request: RsiCompletionRequest,
): Promise<string> {
  const result = await runtime.complete(
    model,
    {
      systemPrompt: request.systemPrompt,
      messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
    },
    {
      maxTokens: request.maxTokens ?? 800,
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    },
  );
  if (result.stopReason === "error" || result.stopReason === "aborted") {
    throw new Error(result.errorMessage ?? `model stopped with ${result.stopReason}`);
  }
  return result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}
