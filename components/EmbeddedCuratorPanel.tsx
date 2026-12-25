"use client";

import { useI18n } from "@/hooks/useI18n";
import { isLocalCuratorUrl } from "@/lib/curator-panel";

/** Embedded curator approval surface, shown between the transcript and the composer. */
export function EmbeddedCuratorPanel({ url, onDismiss }: { url: string; onDismiss?: () => void }) {
  const { t } = useI18n();
  if (!isLocalCuratorUrl(url)) return null;

  return (
    <div
      className="embedded-curator-panel"
      style={{
        maxWidth: "var(--chat-content-max-width, 820px)",
        margin: "0 auto 8px",
        border: "var(--hairline) solid var(--border)",
        borderRadius: "var(--radius-md)",
        overflow: "hidden",
        background: "var(--bg)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "6px 12px",
          borderBottom: "var(--hairline) solid var(--border)",
          color: "var(--text-muted)",
          fontSize: "var(--fs-caption, 12px)",
        }}
      >
        <span style={{ fontWeight: "var(--fw-semibold, 600)", color: "var(--text)" }}>
          {t("chat.curatorPanelTitle")}
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            onClick={() => window.open(url, "_blank", "noopener,noreferrer")}
            style={{
              border: "none",
              background: "none",
              color: "var(--accent)",
              cursor: "pointer",
              fontSize: "inherit",
              padding: 0,
            }}
          >
            {t("chat.curatorOpenInBrowser")}
          </button>
          {onDismiss && (
            <button
              type="button"
              aria-label={t("chat.extensionCollapse")}
              title={t("chat.extensionCollapse")}
              onClick={onDismiss}
              style={{
                border: "none",
                background: "none",
                color: "var(--text-muted)",
                cursor: "pointer",
                fontSize: "inherit",
                padding: 0,
              }}
            >
              ✕
            </button>
          )}
        </span>
      </div>
      <iframe
        src={url}
        title={t("chat.curatorPanelTitle")}
        allow="clipboard-write"
        style={{
          display: "block",
          width: "100%",
          height: "min(560px, 62dvh)",
          border: 0,
          background: "#fff",
        }}
      />
    </div>
  );
}
