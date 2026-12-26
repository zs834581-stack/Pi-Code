/** QQ official bot gateway (WebSocket) + OpenAPI message send. */
import WebSocket from "ws";
import { dispatchInbound } from "../dispatch.ts";
import type { AssistantAdapter, ChannelConfig, ChannelStatus } from "../types.ts";
import { splitText } from "./util.ts";

const API_BASE = "https://api.sgroup.qq.com";
const TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
const DEFAULT_INTENTS = (1 << 0) | (1 << 12) | (1 << 30); // GUILDS | DIRECT_MESSAGE | PUBLIC_GUILD_MESSAGES

interface Target {
  peerId: string;
  sendPath: string;
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
  return value && typeof value === "object" ? value as Json : {};
}

function targetOf(data: Json): Target | null {
  const author = asObject(data.author);
  if (author.bot) return null;
  const sender = String(author.user_openid || author.id || "");
  if (!sender) return null;
  const group = typeof data.group_openid === "string" ? data.group_openid : "";
  if (group) {
    return { peerId: `group:${group}:${sender}`, sendPath: `/v2/groups/${group}/messages` };
  }
  const channel = typeof data.channel_id === "string" ? data.channel_id : "";
  if (channel) {
    return { peerId: `channel:${channel}:${sender}`, sendPath: `/v2/channels/${channel}/messages` };
  }
  return { peerId: `user:${sender}`, sendPath: `/v2/users/${sender}/messages` };
}

export class QQAdapter implements AssistantAdapter {
  readonly channel = "qq" as const;
  private config: ChannelConfig;
  private socket: WebSocket | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private accessToken = "";
  private seq: number | null = null;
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

  private async getAccessToken(): Promise<string> {
    const appId = this.config.credentials.appId?.trim();
    const clientSecret = this.config.credentials.clientSecret?.trim();
    if (!appId || !clientSecret) throw new Error("QQ AppID and AppSecret required");
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appId, clientSecret }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json() as { access_token?: string; error?: string };
    if (!response.ok || !data.access_token) throw new Error(data.error || `QQ token HTTP ${response.status}`);
    return data.access_token;
  }

  async start(): Promise<void> {
    if (!this.config.credentials.appId || !this.config.credentials.clientSecret) {
      this.state = { state: "off", detail: "AppID and AppSecret required" };
      return;
    }
    this.stopped = false;
    this.state = { state: "connecting" };
    try {
      this.accessToken = await this.getAccessToken();
    } catch (error) {
      this.state = { state: "error", detail: error instanceof Error ? error.message : String(error) };
      throw error;
    }
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const gatewayResponse = await fetch(`${API_BASE}/gateway`, {
      headers: { Authorization: `QQBot ${this.accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    const gateway = await gatewayResponse.json() as { url?: string };
    const url = gateway.url || "wss://api.sgroup.qq.com/websocket/";
    const socket = new WebSocket(url);
    this.socket = socket;
    const intents = Number(this.config.credentials.intents) || DEFAULT_INTENTS;

    socket.on("open", () => { this.state = { state: "connecting" }; });
    socket.on("message", (raw) => {
      let frame: { op?: number; s?: number; t?: string; d?: Json };
      try { frame = JSON.parse(String(raw)); } catch { return; }
      if (typeof frame.s === "number") this.seq = frame.s;
      if (frame.op === 10) {
        const interval = Number(asObject(frame.d).heartbeat_interval) || 45_000;
        this.heartbeat = setInterval(() => {
          if (this.socket?.readyState === WebSocket.OPEN) {
            this.socket.send(JSON.stringify({ op: 1, d: this.seq }));
          }
        }, interval);
        socket.send(JSON.stringify({
          op: 2,
          d: {
            token: `QQBot ${this.accessToken}`,
            intents,
            shard: [0, 1],
            properties: { $os: process.platform, $browser: "pi-web-assistant", $device: "pi-web-assistant" },
          },
        }));
      } else if (frame.op === 0 && frame.t === "READY") {
        this.state = { state: "connected" };
      } else if (frame.op === 0 && frame.t && this.isMessageEvent(frame.t)) {
        this.onMessage(asObject(frame.d));
      } else if (frame.op === 9) {
        // Invalid session: re-identify on a fresh socket.
        socket.close();
      }
    });
    socket.on("error", (error) => {
      this.state = { state: "error", detail: error.message };
    });
    socket.on("close", () => {
      this.clearSocket();
      if (!this.stopped) this.reconnectTimer = setTimeout(() => { void this.reconnect(); }, 3_000);
    });
  }

  private isMessageEvent(type: string): boolean {
    return type === "DIRECT_MESSAGE_CREATE"
      || type === "AT_MESSAGE_CREATE"
      || type === "MESSAGE_CREATE"
      || type === "GROUP_AT_MESSAGE_CREATE";
  }

  private onMessage(data: Json): void {
    const target = targetOf(data);
    const content = typeof data.content === "string"
      ? data.content.replace(/<@!?\d+>/g, "").trim()
      : "";
    if (!target || !content || !data?.id) return;
    const msgId = String(data.id);
    void dispatchInbound({
      channel: "qq",
      peerId: target.peerId,
      text: content,
      reply: async (replyText) => {
        this.accessToken = await this.getAccessToken();
        for (const chunk of splitText(replyText, 1500)) {
          const response = await fetch(`${API_BASE}${target.sendPath}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `QQBot ${this.accessToken}`,
            },
            body: JSON.stringify({ content: chunk, msg_type: 0, msg_id: msgId }),
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) throw new Error(`QQ send HTTP ${response.status}`);
        }
      },
    });
  }

  private async reconnect(): Promise<void> {
    try {
      this.accessToken = await this.getAccessToken();
      await this.connect();
    } catch (error) {
      this.state = { state: "error", detail: error instanceof Error ? error.message : String(error) };
      if (!this.stopped) this.reconnectTimer = setTimeout(() => { void this.reconnect(); }, 5_000);
    }
  }

  private clearSocket(): void {
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
    if (this.socket) { this.socket.removeAllListeners(); this.socket = null; }
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.clearSocket();
    this.state = { state: "off" };
  }
}
