/** DingTalk internal-enterprise bot over the official Stream mode SDK. */
import { DWClient, EventAck, TOPIC_ROBOT, type DWClientDownStream, type RobotMessage } from "dingtalk-stream";
import { dispatchInbound } from "../dispatch.ts";
import type { AssistantAdapter, ChannelConfig, ChannelStatus } from "../types.ts";
import { splitText } from "./util.ts";

export class DingtalkAdapter implements AssistantAdapter {
  readonly channel = "dingtalk" as const;
  private config: ChannelConfig;
  private client: DWClient | null = null;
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
    const clientId = this.config.credentials.clientId?.trim();
    const clientSecret = this.config.credentials.clientSecret?.trim();
    if (!clientId || !clientSecret) {
      this.state = { state: "off", detail: "Client ID and Secret required" };
      return;
    }
    this.state = { state: "connecting" };
    const client = new DWClient({ clientId, clientSecret });
    this.client = client;
    client.registerAllEventListener((downstream: DWClientDownStream) => {
      if (downstream.headers.topic === TOPIC_ROBOT) {
        try {
          this.onRobotMessage(JSON.parse(downstream.data) as RobotMessage);
        } catch (error) {
          console.error("[assistant:dingtalk] bad message:", error instanceof Error ? error.message : error);
        }
      }
      return { status: EventAck.SUCCESS };
    });
    try {
      await client.connect();
      this.state = { state: "connected" };
    } catch (error) {
      this.state = { state: "error", detail: error instanceof Error ? error.message : String(error) };
      throw error;
    }
  }

  private onRobotMessage(msg: RobotMessage): void {
    const text = msg.msgtype === "text" ? (msg.text?.content || "").trim() : "";
    const peerId = msg.senderStaffId || msg.senderId || msg.conversationId;
    if (!text || !peerId || !msg.sessionWebhook) return;
    const webhook = msg.sessionWebhook;
    void dispatchInbound({
      channel: "dingtalk",
      peerId,
      text,
      reply: async (replyText) => {
        for (const chunk of splitText(replyText, 1800)) {
          const response = await fetch(webhook, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ msgtype: "text", text: { content: chunk } }),
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) throw new Error(`DingTalk webhook HTTP ${response.status}`);
        }
      },
    });
  }

  stop(): void {
    this.client?.disconnect();
    this.client = null;
    this.state = { state: "off" };
  }
}
