"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import qrcode from "qrcode-generator";
import { createDedupedFetch } from "@/lib/deduped-fetch";
import { ConfigButton, ConfigSwitch } from "./SettingsUi";

const fetch = createDedupedFetch(2_000);

const CHANNELS = [
  { id: "wechat", title: "WeChat ClawBot", hint: "Official iLink channel. Scan QR to bind, then enable." },
  { id: "dingtalk", title: "DingTalk", hint: "Enterprise bot in Stream mode (Client ID + Secret)." },
  { id: "feishu", title: "Feishu", hint: "Self-built app with long connection (App ID + Secret)." },
  { id: "qq", title: "QQ Bot", hint: "Official bot gateway (AppID + AppSecret)." },
] as const;

type ChannelId = (typeof CHANNELS)[number]["id"];

const FIELDS: Record<ChannelId, readonly { key: string; label: string; secret?: boolean }[]> = {
  wechat: [{ key: "botToken", label: "Bot Token", secret: true }],
  dingtalk: [
    { key: "clientId", label: "Client ID" },
    { key: "clientSecret", label: "Client Secret", secret: true },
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

interface Snapshot {
  local: boolean;
  config: {
    channels: Record<ChannelId, { enabled: boolean; allowFrom: string[]; fields: Record<string, boolean> }>;
    sessionCount: number;
  };
  status: Record<ChannelId, { state: string; detail?: string }>;
}

interface Draft {
  enabled: boolean;
  allowFrom: string;
  credentials: Record<string, string>;
}

function emptyDraft(): Draft {
  return { enabled: false, allowFrom: "", credentials: {} };
}

function QrCode({ text }: { text: string }) {
  const svg = useMemo(() => {
    const code = qrcode(0, "M");
    code.addData(text);
    code.make();
    return code.createSvgTag({ cellSize: 4, margin: 3, scalable: true });
  }, [text]);
  return <div className="relay-qr" dangerouslySetInnerHTML={{ __html: svg }} />;
}

/**
 * Settings › General › Assistant channels: official IM bots (WeChat ClawBot,
 * DingTalk, Feishu, QQ) connected to this computer's pi agent. Credentials
 * stay in assistant.json (mode 0600) and are never returned by the API.
 */
export function AssistantSection() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [drafts, setDrafts] = useState<Record<ChannelId, Draft>>({
    wechat: emptyDraft(), dingtalk: emptyDraft(), feishu: emptyDraft(), qq: emptyDraft(),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [qrKey, setQrKey] = useState<string | null>(null);
  const [qrStatus, setQrStatus] = useState<string | null>(null);

  const load = useCallback(async (initial = false) => {
    try {
      const response = await fetch("/api/assistant", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const next = await response.json() as Snapshot;
      setSnapshot(next);
      if (initial) {
        setDrafts(Object.fromEntries(CHANNELS.map(({ id }) => {
          const channel = next.config.channels[id];
          return [id, {
            enabled: channel.enabled,
            allowFrom: channel.allowFrom.join(", "),
            credentials: {},
          }];
        })) as Record<ChannelId, Draft>);
      }
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => { void load(true); }, [load]);

  useEffect(() => {
    if (!qrKey) return;
    let active = true;
    const poll = async () => {
      try {
        const response = await fetch("/api/assistant", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "wechat_status", qrcode: qrKey }),
        });
        const data = await response.json() as { status?: string; bound?: boolean; error?: string; snapshot?: Snapshot };
        if (!active) return;
        if (data.error) { setQrStatus(data.error); return; }
        setQrStatus(data.status ?? null);
        if (data.snapshot) {
          setSnapshot(data.snapshot);
          setDrafts((current) => ({
            ...current,
            wechat: { ...current.wechat, enabled: true },
          }));
          setQrUrl(null);
          setQrKey(null);
        } else if (data.status !== "expired" && data.status !== "waiting") {
          setQrStatus(data.status ?? "waiting");
        }
      } catch (cause) {
        if (active) setQrStatus(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void poll();
    const timer = setInterval(() => { void poll(); }, 2_500);
    return () => { active = false; clearInterval(timer); };
  }, [qrKey]);

  const updateDraft = (id: ChannelId, patch: Partial<Draft>) => {
    setDrafts((current) => ({ ...current, [id]: { ...current[id], ...patch } }));
  };

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch("/api/assistant", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channels: Object.fromEntries(CHANNELS.map(({ id }) => {
            const draft = drafts[id];
            return [id, {
              enabled: draft.enabled,
              allowFrom: draft.allowFrom.split(",").map((v) => v.trim()).filter(Boolean),
              credentials: Object.fromEntries(Object.entries(draft.credentials).filter(([, v]) => v !== "")),
            }];
          })),
        }),
      });
      const data = await response.json() as Snapshot & { error?: string };
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      setSnapshot(data);
      setDrafts((current) => Object.fromEntries(CHANNELS.map(({ id }) => [
        id, { ...current[id], credentials: {} },
      ])) as Record<ChannelId, Draft>);
      setNotice("Saved and reconnected.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const startWechatQr = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "wechat_qr" }),
      });
      const data = await response.json() as { qrcode?: string; qrcodeUrl?: string; error?: string };
      if (!response.ok || !data.qrcode || !data.qrcodeUrl) throw new Error(data.error || "QR failed");
      setQrUrl(data.qrcodeUrl);
      setQrKey(data.qrcode);
      setQrStatus("Waiting for scan…");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const reconnect = async () => {
    setBusy(true);
    try {
      const response = await fetch("/api/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reconnect" }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setSnapshot(await response.json() as Snapshot);
      setNotice("Reconnected.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (snapshot && !snapshot.local) {
    return <section className="settings-general-section"><p className="settings-general-error">Assistant channels can only be configured on this computer.</p></section>;
  }

  return (
    <section className="settings-general-section" aria-label="Assistant channels">
      <div className="settings-general-head">
        <div>
          <h2>Assistant channels</h2>
          <p>Control this computer&apos;s Pi agent from WeChat, DingTalk, Feishu, or QQ. Messages go only to the peers you allow.</p>
        </div>
        <div className="settings-general-actions">
          <ConfigButton variant="secondary" disabled={busy} onClick={() => void reconnect()}>Reconnect</ConfigButton>
          <ConfigButton variant="primary" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</ConfigButton>
        </div>
      </div>

      {error && <p role="alert" className="settings-general-error">{error}</p>}
      {notice && <p role="status" className="settings-general-hint">{notice}</p>}

      {qrUrl && (
        <div className="relay-qr-box">
          <QrCode text={qrUrl} />
          <p>Scan with WeChat ClawBot → Connect a new OpenClaw / bot. {qrStatus}</p>
          <ConfigButton variant="secondary" onClick={() => { setQrUrl(null); setQrKey(null); setQrStatus(null); }}>Cancel</ConfigButton>
        </div>
      )}

      {CHANNELS.map(({ id, title, hint }) => {
        const draft = drafts[id];
        const status = snapshot?.status[id];
        const fields = snapshot?.config.channels[id]?.fields ?? {};
        return (
          <div key={id} className="settings-general-row" style={{ display: "flex", flexDirection: "column", gap: 8, paddingBlock: 12 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <div>
                <strong>{title}</strong>
                <div className="settings-general-hint">{hint}</div>
                <div className="settings-general-hint">Status: {status?.state ?? "off"}{status?.detail ? ` · ${status.detail}` : ""}</div>
              </div>
              <ConfigSwitch
                checked={draft.enabled}
                label={`Enable ${title}`}
                onChange={(enabled) => updateDraft(id, { enabled })}
              />
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {FIELDS[id].map((field) => (
                <input
                  key={field.key}
                  type={field.secret ? "password" : "text"}
                  placeholder={fields[field.key] ? `${field.label} (configured)` : field.label}
                  aria-label={`${title} ${field.label}`}
                  value={draft.credentials[field.key] ?? ""}
                  onChange={(event) => updateDraft(id, {
                    credentials: { ...draft.credentials, [field.key]: event.target.value },
                  })}
                  style={{ flex: "1 1 160px", font: "inherit", padding: "7px 9px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)", color: "var(--text)" }}
                />
              ))}
            </div>
            <input
              type="text"
              placeholder="Allowed user IDs (comma-separated; empty = any peer)"
              aria-label={`${title} allowed user IDs`}
              value={draft.allowFrom}
              onChange={(event) => updateDraft(id, { allowFrom: event.target.value })}
              style={{ font: "inherit", padding: "7px 9px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--panel)", color: "var(--text)" }}
            />
            {id === "wechat" && (
              <div>
                <ConfigButton variant="secondary" disabled={busy} onClick={() => void startWechatQr()}>
                  Scan QR to bind WeChat
                </ConfigButton>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
