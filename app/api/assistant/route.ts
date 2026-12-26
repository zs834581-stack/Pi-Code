import { NextResponse } from "next/server";
import { isLocalRequest } from "@/lib/remote-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { assistantStatus, restartAssistantFromConfig } from "@/lib/assistant/runtime";
import { publicAssistantConfig, readAssistantConfig, writeAssistantConfig } from "@/lib/assistant/store";
import { wechatQrStart, wechatQrStatus } from "@/lib/assistant/adapters/wechat";
import { ASSISTANT_CHANNELS, CREDENTIAL_FIELDS, type AssistantChannelId } from "@/lib/assistant/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function snapshot(local: boolean) {
  return {
    local,
    config: publicAssistantConfig(readAssistantConfig()),
    status: assistantStatus(),
  };
}

// GET /api/assistant - settings snapshot; never includes credentials or tokens.
export async function GET(req: Request) {
  return NextResponse.json(snapshot(isLocalRequest(req)), { headers: { "Cache-Control": "no-store" } });
}

// PUT /api/assistant - update channels from this computer only.
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return NextResponse.json({ error: "Assistant channels can only be changed on this computer." }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  try {
    const body = await req.json() as {
      channels?: Partial<Record<AssistantChannelId, {
        enabled?: unknown;
        allowFrom?: unknown;
        credentials?: Record<string, unknown>;
      }>>;
    };
    const config = readAssistantConfig();
    for (const channel of ASSISTANT_CHANNELS) {
      const input = body.channels?.[channel];
      if (!input) continue;
      const target = config.channels[channel];
      if (typeof input.enabled === "boolean") target.enabled = input.enabled;
      if (Array.isArray(input.allowFrom)) {
        target.allowFrom = input.allowFrom
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim())
          .filter(Boolean);
      }
      if (input.credentials && typeof input.credentials === "object") {
        const allowed = new Set(CREDENTIAL_FIELDS[channel].map((field) => field.key));
        for (const [key, value] of Object.entries(input.credentials)) {
          if (!allowed.has(key) || typeof value !== "string") continue;
          if (value.trim()) target.credentials[key] = value.trim();
          else delete target.credentials[key];
        }
      }
    }
    writeAssistantConfig(config);
    await restartAssistantFromConfig();
    return NextResponse.json(snapshot(true));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

// POST /api/assistant - QR login for WeChat ClawBot, or reconnect all channels.
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return NextResponse.json({ error: "Only allowed on this computer." }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  try {
    const body = await req.json() as { action?: string; qrcode?: string };
    if (body.action === "wechat_qr") {
      return NextResponse.json(await wechatQrStart());
    }
    if (body.action === "wechat_status") {
      if (typeof body.qrcode !== "string" || !body.qrcode) {
        return NextResponse.json({ error: "qrcode is required" }, { status: 400 });
      }
      const { botToken, ...status } = await wechatQrStatus(body.qrcode);
      if (status.bound && botToken) {
        const config = readAssistantConfig();
        config.channels.wechat.credentials.botToken = botToken;
        writeAssistantConfig(config);
        await restartAssistantFromConfig();
        return NextResponse.json({ ...status, snapshot: snapshot(true) });
      }
      return NextResponse.json(status);
    }
    if (body.action === "reconnect") {
      await restartAssistantFromConfig();
      return NextResponse.json(snapshot(true));
    }
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
