/** Assistant channels: shared inbound/outbound contract for official IM bot APIs. */

export type AssistantChannelId = "wechat" | "dingtalk" | "feishu" | "qq";

export const ASSISTANT_CHANNELS: readonly AssistantChannelId[] = [
  "wechat",
  "dingtalk",
  "feishu",
  "qq",
];

export interface InboundMessage {
  channel: AssistantChannelId;
  /** Stable user/conversation id on this channel, used for allow-list and session mapping. */
  peerId: string;
  text: string;
  /** Send a reply back through the same channel. */
  reply: (text: string) => Promise<void>;
}

export interface ChannelStatus {
  state: "off" | "connecting" | "connected" | "error";
  detail?: string;
}

export interface AssistantAdapter {
  readonly channel: AssistantChannelId;
  start(): Promise<void>;
  stop(): void | Promise<void>;
  status(): ChannelStatus;
}

export interface ChannelConfig {
  enabled: boolean;
  /** Empty means any peer on this computer's bot; non-empty is an exact-match allow list. */
  allowFrom: string[];
  credentials: Record<string, string>;
}

export interface AssistantConfig {
  channels: Record<AssistantChannelId, ChannelConfig>;
  /** `${channel}:${peerId}` -> pi session id */
  sessions: Record<string, string>;
}

export const CREDENTIAL_FIELDS: Record<AssistantChannelId, readonly { key: string; label: string; secret?: boolean }[]> = {
  wechat: [{ key: "botToken", label: "Bot Token", secret: true }],
  dingtalk: [
    { key: "clientId", label: "Client ID (AppKey)" },
    { key: "clientSecret", label: "Client Secret (AppSecret)", secret: true },
  ],
  feishu: [
    { key: "appId", label: "App ID" },
    { key: "appSecret", label: "App Secret", secret: true },
  ],
  qq: [
    { key: "appId", label: "AppID" },
    { key: "clientSecret", label: "AppSecret", secret: true },
    { key: "intents", label: "Intents (optional)" },
  ],
};
