/** Persistent configuration and WeChat iLink state under ~/.pi/agent/assistant/. */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultAgentDir } from "../agent-dir.ts";
import { ASSISTANT_CHANNELS, type AssistantChannelId, type AssistantConfig, type ChannelConfig } from "./types.ts";

export interface WechatState {
  botToken: string;
  baseUrl: string;
  cursor: string;
  /** context_token per peer; iLink replies require the token from an inbound message. */
  contextTokens: Record<string, string>;
}

export function assistantDir(): string {
  return join(defaultAgentDir(), "assistant");
}

function emptyChannel(): ChannelConfig {
  return { enabled: false, allowFrom: [], credentials: {} };
}

export function emptyAssistantConfig(): AssistantConfig {
  const channels = {} as Record<AssistantChannelId, ChannelConfig>;
  for (const id of ASSISTANT_CHANNELS) channels[id] = emptyChannel();
  return { channels, sessions: {} };
}

function readJson<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJsonPrivate(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") chmodSync(temp, 0o600);
  renameSync(temp, path);
}

export function readAssistantConfig(): AssistantConfig {
  const raw = readJson<Partial<AssistantConfig>>(join(assistantDir(), "assistant.json"));
  const config = emptyAssistantConfig();
  if (!raw) return config;
  for (const id of ASSISTANT_CHANNELS) {
    const channel = raw.channels?.[id];
    if (!channel) continue;
    config.channels[id] = {
      enabled: channel.enabled === true,
      allowFrom: Array.isArray(channel.allowFrom) ? channel.allowFrom.filter((v): v is string => typeof v === "string") : [],
      credentials: channel.credentials && typeof channel.credentials === "object"
        ? Object.fromEntries(Object.entries(channel.credentials).filter(([, v]) => typeof v === "string"))
        : {},
    };
  }
  if (raw.sessions && typeof raw.sessions === "object") {
    for (const [key, value] of Object.entries(raw.sessions)) {
      if (typeof value === "string" && value) config.sessions[key] = value;
    }
  }
  return config;
}

export function writeAssistantConfig(config: AssistantConfig): void {
  writeJsonPrivate(join(assistantDir(), "assistant.json"), config);
}

export function readWechatState(): WechatState | null {
  const raw = readJson<Partial<WechatState>>(join(assistantDir(), "wechat-state.json"));
  if (!raw?.botToken) return null;
  return {
    botToken: raw.botToken,
    baseUrl: typeof raw.baseUrl === "string" && raw.baseUrl ? raw.baseUrl : "https://ilinkai.weixin.qq.com",
    cursor: typeof raw.cursor === "string" ? raw.cursor : "",
    contextTokens: raw.contextTokens && typeof raw.contextTokens === "object"
      ? Object.fromEntries(Object.entries(raw.contextTokens).filter(([, v]) => typeof v === "string"))
      : {},
  };
}

export function writeWechatState(state: WechatState | null): void {
  if (!state) return;
  writeJsonPrivate(join(assistantDir(), "wechat-state.json"), state);
}

/** Never expose credentials or tokens to the settings page. */
export function publicAssistantConfig(config: AssistantConfig) {
  return {
    channels: Object.fromEntries(ASSISTANT_CHANNELS.map((id) => {
      const channel = config.channels[id];
      return [id, {
        enabled: channel.enabled,
        allowFrom: channel.allowFrom,
        fields: Object.fromEntries(Object.keys(channel.credentials).map((key) => [key, true])),
      }];
    })),
    sessionCount: Object.keys(config.sessions).length,
  };
}
