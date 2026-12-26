"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import qrcode from "qrcode-generator";
import { createDedupedFetch } from "@/lib/deduped-fetch";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton, ConfigSwitch } from "./SettingsUi";

const fetch = createDedupedFetch(2_000);

const CHANNELS = [
  { id: "wechat", title: "WeChat ClawBot" },
  { id: "dingtalk", title: "DingTalk" },
  { id: "feishu", title: "Feishu" },
  { id: "qq", title: "QQ Bot" },
] as const;

type ChannelId = (typeof CHANNELS)[number]["id"];

const FIELDS: Record<ChannelId, readonly { key: string; label: string; secret?: boolean; intents?: boolean }[]> = {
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
    { key: "intents", label: "Intents", intents: true },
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
 * Settings › Assistant › chat channels: official IM bots (WeChat ClawBot,
 * DingTalk, Feishu, QQ) connected to this computer's pi agent. Credentials
 * stay in assistant.json (mode 0600) and are never returned by the API.
 */
export function AssistantSection() {
  const { t } = useI18n();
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

  const titleOf = (id: ChannelId): string => {
    if (id === "wechat") return t("assistant.wechatTitle");
    if (id === "dingtalk") return t("assistant.dingtalkTitle");
    if (id === "feishu") return t("assistant.feishuTitle");
    return t("assistant.qqTitle");
  };

  const hintOf = (id: ChannelId): string => {
    if (id === "wechat") return t("assistant.wechatHint");
    if (id === "dingtalk") return t("assistant.dingtalkHint");
    if (id === "feishu") return t("assistant.feishuHint");
    return t("assistant.qqHint");
  };

  const stateText = (state: string): string => {
    if (state === "off") return t("assistant.stateOff");
    if (state === "connecting") return t("assistant.stateConnecting");
    if (state === "connected") return t("assistant.stateConnected");
    if (state === "error") return t("assistant.stateError");
    return state;
  };

  const qrStatusText = (status: string | null): string => {
    if (!status || status === "wait" || status === "waiting") return t("assistant.qrWaiting");
    if (status === "scaned" || status === "scanned") return t("assistant.qrScanned");
    if (status === "expired") return t("assistant.qrExpired");
    return status;
  };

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
        } else if (data.status !== "expired" && data.status !== "waiting" && data.status !== "wait") {
          setQrStatus(data.status ?? "wait");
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
    setError(null);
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
      setNotice(t("assistant.saved"));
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
      if (!response.ok || !data.qrcode || !data.qrcodeUrl) throw new Error(data.error || t("assistant.qrFailed"));
      setQrUrl(data.qrcodeUrl);
      setQrKey(data.qrcode);
      setQrStatus("wait");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const reconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reconnect" }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setSnapshot(await response.json() as Snapshot);
      setNotice(t("assistant.reconnected"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (snapshot && !snapshot.local) {
    return <section className="settings-general-section"><p className="settings-general-error">{t("assistant.localOnly")}</p></section>;
  }

  return (
    <section className="settings-general-section" aria-label={t("assistant.channelsTitle")}>
      <h3 className="settings-general-heading">{t("assistant.channelsTitle")}</h3>
      <p className="settings-general-description">{t("assistant.channelsHint")}</p>

      <div className="settings-option-list">
        <div className="settings-option">
          <span className="settings-option-text">
            <span className="settings-option-title">{t("assistant.manageTitle")}</span>
            <span className="settings-option-hint">{t("assistant.manageHint")}</span>
          </span>
          <div className="settings-option-action" style={{ display: "flex", gap: 8 }}>
            <ConfigButton variant="secondary" disabled={busy} onClick={() => void reconnect()}>{t("assistant.reconnect")}</ConfigButton>
            <ConfigButton variant="primary" disabled={busy} onClick={() => void save()}>{busy ? t("assistant.saving") : t("assistant.save")}</ConfigButton>
          </div>
        </div>
      </div>

      {error && <p role="alert" className="settings-general-error">{error}</p>}
      {notice && <p role="status" className="settings-general-hint">{notice}</p>}

      {qrUrl && (
        <div className="relay-qr-box">
          <QrCode text={qrUrl} />
          <p>{t("assistant.qrHint")} {qrStatusText(qrStatus)}</p>
          <ConfigButton variant="secondary" onClick={() => { setQrUrl(null); setQrKey(null); setQrStatus(null); }}>{t("i18n.cancel")}</ConfigButton>
        </div>
      )}

      <div className="settings-option-list">
        {CHANNELS.map(({ id }) => {
          const draft = drafts[id];
          const title = titleOf(id);
          const status = snapshot?.status[id];
          const fields = snapshot?.config.channels[id]?.fields ?? {};
          return (
            <div key={id} className="settings-option" style={{ display: "block" }}>
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
                <span className="settings-option-text">
                  <span className="settings-option-title">{title}</span>
                  <span className="settings-option-hint">{hintOf(id)}</span>
                  <span className="settings-option-hint">
                    {t("assistant.statusLabel")}: {stateText(status?.state ?? "off")}{status?.detail ? ` · ${status.detail}` : ""}
                  </span>
                </span>
                <ConfigSwitch
                  checked={draft.enabled}
                  label={t("assistant.enableLabel") + " " + title}
                  onChange={(enabled) => updateDraft(id, { enabled })}
                />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10, marginTop: 10 }}>
                {FIELDS[id].map((field) => {
                  const fieldLabel = field.intents ? t("assistant.intentsLabel") : field.label;
                  return (
                    <label key={field.key} className="remote-access-step">
                      <span className="settings-option-hint">{fieldLabel}{fields[field.key] ? ` · ${t("assistant.configuredTag")}` : ""}</span>
                      <input
                        className="mcp-add-input"
                        type={field.secret ? "password" : "text"}
                        placeholder={fieldLabel}
                        autoComplete="off"
                        spellCheck={false}
                        aria-label={`${title} ${fieldLabel}`}
                        value={draft.credentials[field.key] ?? ""}
                        onChange={(event) => updateDraft(id, {
                          credentials: { ...draft.credentials, [field.key]: event.target.value },
                        })}
                      />
                    </label>
                  );
                })}
              </div>
              <label className="remote-access-step" style={{ marginTop: 10 }}>
                <span className="settings-option-hint">{t("assistant.allowFromLabel")}</span>
                <input
                  className="mcp-add-input"
                  type="text"
                  placeholder={t("assistant.allowFromLabel")}
                  spellCheck={false}
                  aria-label={`${title} ${t("assistant.allowFromLabel")}`}
                  value={draft.allowFrom}
                  onChange={(event) => updateDraft(id, { allowFrom: event.target.value })}
                />
              </label>
              {id === "wechat" && (
                <div style={{ marginTop: 10 }}>
                  <ConfigButton variant="secondary" disabled={busy} onClick={() => void startWechatQr()}>
                    {t("assistant.bindWechat")}
                  </ConfigButton>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
