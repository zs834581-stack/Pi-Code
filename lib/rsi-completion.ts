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
  // Configs are hand-written and often carry stray whitespace ("provider/ id N2.6");
  // matching on the raw string silently missed and fell back to unrelated model.
  const wanted = spec?.replace(/\s+/g, " ").trim() ?? "";
  if (wanted.length > 0) {
    const slash = wanted.indexOf("/");
    const provider = slash > 0 ? wanted.slice(0, slash).trim() : undefined;
    const id = (slash > 0 ? wanted.slice(slash + 1) : wanted).trim();
    const found = available.find(
      (model) =>
        (provider === undefined || model.provider === provider) &&
        (model.id === id || `${model.provider}/${model.id}` === wanted),
    );
    if (found !== undefined) return found;
    // A slash-separated spec with a stale/aliased provider segment ("澜砥/澜砥 N2.6"
    // while models.json calls the provider "澜砥大模型") used to fall through to
    // available[0] — an unrelated model that may not even be reachable. When the
    // model id itself is unique across providers, resolve it and say what happened.
    if (provider !== undefined) {
      const byId = available.filter((model) => model.id === id);
      if (byId.length === 1) {
        const matched = byId[0] as RsiModel;
        console.warn(
          `[rsi] provider segment "${provider}" of configured model "${wanted}" does not match; using the unique model id "${matched.provider}/${matched.id}"`,
        );
        return matched;
      }
      if (byId.length > 1) {
        console.warn(
          `[rsi] configured model "${wanted}" is ambiguous by id across providers (${byId.map((model) => `${model.provider}/${model.id}`).join(", ")}); configure a provider name that matches models.json`,
        );
      }
    }
    // Keep the documented fallback (a missing model must not kill every RSI
    // action) but say so: a silent swap made rounds look like they ran the
    // configured model when they ran another one.
    const names = available.map((model) => `${model.provider}/${model.id}`);
    const listed = names.length === 0 ? "no models available" : `available: ${names.slice(0, 8).join(", ")}${names.length > 8 ? ", …" : ""}`;
    console.warn(
      `[rsi] configured model "${wanted}" is unavailable; falling back to ${available[0] === undefined ? "no model" : `${available[0].provider}/${available[0].id}`} (${listed})`,
    );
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
  // later; a transport failure (DNS, connect timeout, reset socket, proxy) is
  // the same class of "gone in seconds" — half the recorded rounds died on it
  // before any replay happened. Credentials and configuration errors are not
  // transient, so only these two classes are retried, and only twice.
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
    const retryable = result.stopReason === "error"
      && (/429|rate.?limit/i.test(message) || isTransientTransportError(message));
    if (!failed) {
      return result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
    }
    if (!retryable || attempt >= backoff.length) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, backoff[attempt]));
  }
}

/**
 * Network-level failures that say nothing about the model or the request:
 * DNS, connect/request timeouts, reset or closed sockets, proxy tunnel errors.
 * Matching on the message is what the provider layer leaves us; keep the list
 * to unmistakable transport phrases so an auth or quota fault still fails fast.
 */
export function isTransientTransportError(message: string): boolean {
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_|socket hang up|fetch failed|network error|connection error|connect timeout|request timed out|timed out\b|other side closed/i.test(
    message,
  );
}
