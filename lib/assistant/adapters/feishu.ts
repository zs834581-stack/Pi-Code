/** Feishu (Lark) self-built bot over the official long-connection Channel SDK. */
import { createLarkChannel, type LarkChannel } from "@larksuiteoapi/node-sdk";
import { dispatchInbound } from "../dispatch.ts";
import type { AssistantAdapter, ChannelConfig, ChannelStatus } from "../types.ts";

export class FeishuAdapter implements AssistantAdapter {
  readonly channel = "feishu" as const;
  private config: ChannelConfig;
  private instance: LarkChannel | null = null;
  private state: ChannelStatus = { state: "off" };

  constructor(config: ChannelConfig) {
    this.config = config;
  }

  status(): ChannelStatus {
    return { ...this.state };
  }

  updateConfig(config: ChannelConfig): void {
    this.config = config;
  }

  async start(): Promise<void> {
    const appId = this.config.credentials.appId?.trim();
    const appSecret = this.config.credentials.appSecret?.trim();
    if (!appId || !appSecret) {
      this.state = { state: "off", detail: "App ID and Secret required" };
      return;
    }
    this.state = { state: "connecting" };
    const channel = createLarkChannel({ appId, appSecret });
    this.instance = channel;
    channel.on("error", (error) => {
      this.state = { state: "error", detail: error instanceof Error ? error.message : String(error) };
    });
    channel.on("reconnected", () => { this.state = { state: "connected" }; });
    channel.on("message", (msg) => {
      const text = (msg.content || "").trim();
      const peerId = msg.senderId || msg.chatId;
      if (!text || !peerId) return;
      const chatId = msg.chatId;
      const replyTo = msg.messageId;
      void dispatchInbound({
        channel: "feishu",
        peerId,
        text,
        reply: async (replyText) => {
          await channel.send(chatId, { text: replyText }, { replyTo });
        },
      });
    });
    try {
      await channel.connect();
      this.state = { state: "connected" };
    } catch (error) {
      this.state = { state: "error", detail: error instanceof Error ? error.message : String(error) };
      throw error;
    }
  }

  async stop(): Promise<void> {
    await this.instance?.disconnect();
    this.instance = null;
    this.state = { state: "off" };
  }
}
