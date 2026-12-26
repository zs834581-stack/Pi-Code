/** Process-wide runtime for enabled assistant channel adapters. */
import { DingtalkAdapter } from "./adapters/dingtalk.ts";
import { FeishuAdapter } from "./adapters/feishu.ts";
import { QQAdapter } from "./adapters/qq.ts";
import { WechatAdapter } from "./adapters/wechat.ts";
import { readAssistantConfig } from "./store.ts";
import { ASSISTANT_CHANNELS, type AssistantAdapter, type AssistantChannelId, type ChannelConfig, type ChannelStatus } from "./types.ts";

type AssistantGlobal = typeof globalThis & {
  __piAssistantAdapters?: Map<AssistantChannelId, { adapter: AssistantAdapter; signature: string }>;
  __piAssistantStarting?: Promise<void>;
};
const assistantGlobal = globalThis as AssistantGlobal;

function adapters(): Map<AssistantChannelId, { adapter: AssistantAdapter; signature: string }> {
  assistantGlobal.__piAssistantAdapters ??= new Map();
  return assistantGlobal.__piAssistantAdapters;
}

function signature(config: ChannelConfig): string {
  return JSON.stringify({ credentials: config.credentials });
}

function createAdapter(channel: AssistantChannelId, config: ChannelConfig): AssistantAdapter {
  switch (channel) {
    case "wechat": return new WechatAdapter(config);
    case "dingtalk": return new DingtalkAdapter(config);
    case "feishu": return new FeishuAdapter(config);
    case "qq": return new QQAdapter(config);
  }
}

/** Apply assistant.json: start enabled channels, stop disabled or reconfigured ones. */
export function restartAssistantFromConfig(): Promise<void> {
  const previous = assistantGlobal.__piAssistantStarting ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const config = readAssistantConfig();
    const running = adapters();
    for (const channel of ASSISTANT_CHANNELS) {
      const channelConfig = config.channels[channel];
      const existing = running.get(channel);
      const sig = signature(channelConfig);
      if (!channelConfig.enabled || (existing && existing.signature !== sig)) {
        if (existing) {
          try { await existing.adapter.stop(); } catch { /* stop is best effort */ }
          running.delete(channel);
        }
      }
    }
    for (const channel of ASSISTANT_CHANNELS) {
      const channelConfig = config.channels[channel];
      if (!channelConfig.enabled || running.has(channel)) continue;
      const adapter = createAdapter(channel, channelConfig);
      running.set(channel, { adapter, signature: signature(channelConfig) });
      try {
        await adapter.start();
      } catch (error) {
        console.error(`[assistant:${channel}] could not start:`, error instanceof Error ? error.message : error);
      }
    }
  });
  assistantGlobal.__piAssistantStarting = next;
  return next;
}

export async function stopAssistant(): Promise<void> {
  const running = adapters();
  for (const [, entry] of running) {
    try { await entry.adapter.stop(); } catch { /* best effort */ }
  }
  running.clear();
}

export function assistantStatus(): Record<AssistantChannelId, ChannelStatus> {
  const running = adapters();
  const result = {} as Record<AssistantChannelId, ChannelStatus>;
  for (const channel of ASSISTANT_CHANNELS) {
    result[channel] = running.get(channel)?.adapter.status() ?? { state: "off" };
  }
  return result;
}
