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
  // A provider hiccup must not cost a whole scored round. `429 rate_limited`
  // arrives within the first second of a burst (the proposer now makes up to
  // two calls: a draft and one bounded rewrite), and it is gone a few seconds
  // later; a transport or auth error is not, so only the rate-limit case is
  // retried, and only twice.
  const backoff = [1_500, 4_000];
  for (let attempt = 0; ; attempt += 1) {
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
    const failed = result.stopReason === "error" || result.stopReason === "aborted";
    const message = result.errorMessage ?? `model stopped with ${result.stopReason}`;
    const rateLimited = result.stopReason === "error" && /429|rate.?limit/i.test(message);
    if (!failed) {
      return result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
    }
    if (!rateLimited || attempt >= backoff.length) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, backoff[attempt]));
  }
}
