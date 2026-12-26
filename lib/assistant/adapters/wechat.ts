/** The official WeChat ClawBot / iLink HTTP JSON protocol (ilinkai.weixin.qq.com). */
import { randomBytes, randomUUID } from "node:crypto";
import { readWechatState, writeWechatState } from "../store.ts";
import { dispatchInbound } from "../dispatch.ts";
import type { AssistantAdapter, ChannelConfig, ChannelStatus } from "../types.ts";
import { splitText } from "./util.ts";

const DEFAULT_BASE = "https://ilinkai.weixin.qq.com";
const CHANNEL_VERSION = "1.0.2";
const CHUNK_LIMIT = 1500;

export interface WechatQr {
  qrcode: string;
  qrcodeUrl: string;
}

export interface WechatQrStatus {
  status: string;
  bound?: boolean;
  userId?: string;
  /** Internal only: stripped before the API response reaches the browser. */
  botToken?: string;
}

function headers(token?: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    Authorization: token ? `Bearer ${token}` : "",
    "X-WECHAT-UIN": Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString("base64"),
    "iLink-App-ClientVersion": "1",
  };
}

type Json = Record<string, unknown>;

async function post(base: string, path: string, body: unknown, token: string, timeoutMs = 45_000): Promise<Json> {
  const response = await fetch(`${base}/${path}`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({ ...body as object, base_info: { channel_version: CHANNEL_VERSION } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`iLink ${path} HTTP ${response.status}`);
  return await response.json() as Json;
}

/** Step 1 of QR pairing: returns the URL to render as a QR code. */
export async function wechatQrStart(): Promise<WechatQr> {
  const response = await fetch(`${DEFAULT_BASE}/ilink/bot/get_bot_qrcode?bot_type=3`, {
    headers: headers(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`iLink QR HTTP ${response.status}`);
  const data = await response.json() as { qrcode?: string; qrcode_img_content?: string };
  if (!data.qrcode || !data.qrcode_img_content) throw new Error("iLink returned no QR code");
  return { qrcode: data.qrcode, qrcodeUrl: data.qrcode_img_content };
}

/** Step 2 of QR pairing: poll with the qrcode key until confirmed/expired. */
export async function wechatQrStatus(qrcode: string): Promise<WechatQrStatus> {
  const response = await fetch(`${DEFAULT_BASE}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`, {
    headers: headers(),
    signal: AbortSignal.timeout(40_000),
  });
  if (!response.ok) throw new Error(`iLink QR status HTTP ${response.status}`);
  const data = await response.json() as {
    status?: string;
    bot_token?: string;
    baseurl?: string;
    ilink_user_id?: string;
  };
  if (data.status === "confirmed" && data.bot_token) {
    const state = readWechatState() ?? { cursor: "", contextTokens: {} };
    writeWechatState({
      ...state,
      botToken: data.bot_token,
      baseUrl: data.baseurl || DEFAULT_BASE,
    });
    return { status: "confirmed", bound: true, userId: data.ilink_user_id, botToken: data.bot_token };
  }
  return { status: data.status || "waiting" };
}

export class WechatAdapter implements AssistantAdapter {
  readonly channel = "wechat" as const;
  private config: ChannelConfig;
  private state: ChannelStatus = { state: "off", detail: "Scan QR in Settings" };
  private stopped = true;
  private cursor = "";
  private token = "";
  private baseUrl = DEFAULT_BASE;
  private contextTokens = new Map<string, string>();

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
    const saved = readWechatState();
    this.token = saved?.botToken || this.config.credentials.botToken || "";
    this.baseUrl = saved?.baseUrl || DEFAULT_BASE;
    this.cursor = saved?.cursor || "";
    this.contextTokens = new Map(Object.entries(saved?.contextTokens || {}));
    if (!this.token) {
      this.state = { state: "off", detail: "Scan QR in Settings" };
      return;
    }
    this.stopped = false;
    this.state = { state: "connecting" };
    void this.pollLoop();
  }

  stop(): void {
    this.stopped = true;
    this.state = { state: "off" };
  }

  private saveState(): void {
    if (!this.token) return;
    writeWechatState({
      botToken: this.token,
      baseUrl: this.baseUrl,
      cursor: this.cursor,
      contextTokens: Object.fromEntries(this.contextTokens),
    });
  }

  private async pollLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        const data = await post(this.baseUrl, "ilink/bot/getupdates", {
          get_updates_buf: this.cursor,
        }, this.token);
        if (typeof data.get_updates_buf === "string" && data.get_updates_buf) {
          this.cursor = data.get_updates_buf;
          this.saveState();
        }
        this.state = { state: "connected" };
        const msgs = Array.isArray(data.msgs) ? data.msgs as Json[] : [];
        for (const msg of msgs) {
          if (this.stopped) break;
          if (msg.message_type !== 1) continue;
          const peerId = String(msg.from_user_id || "");
          const items = Array.isArray(msg.item_list) ? msg.item_list as Json[] : [];
          const text = items
            .filter((item) => item?.type === 1 && typeof (item.text_item as Json | undefined)?.text === "string")
            .map((item) => String((item.text_item as Json).text))
            .join("\n").trim();
          if (!peerId || !text || !msg.context_token) continue;
          const contextToken = String(msg.context_token);
          this.contextTokens.set(peerId, contextToken);
          this.saveState();
          void dispatchInbound({
            channel: "wechat",
            peerId,
            text,
            reply: async (replyText) => {
              for (const chunk of splitText(replyText, CHUNK_LIMIT)) {
                await post(this.baseUrl, "ilink/bot/sendmessage", {
                  msg: {
                    from_user_id: "",
                    client_id: randomUUID(),
                    to_user_id: peerId,
                    message_type: 2,
                    message_state: 2,
                    context_token: contextToken,
                    item_list: [{ type: 1, text_item: { text: chunk } }],
                  },
                }, this.token, 20_000);
              }
            },
          });
        }
      } catch (error) {
        if (this.stopped) return;
        this.state = { state: "error", detail: error instanceof Error ? error.message : String(error) };
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
    }
  }
}
