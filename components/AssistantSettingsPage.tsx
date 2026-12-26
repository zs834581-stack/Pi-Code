"use client";

import { useI18n } from "@/hooks/useI18n";
import { AssistantSection } from "./AssistantSection";

/**
 * Settings › Assistant: official IM assistant channels (WeChat ClawBot,
 * DingTalk, Feishu, QQ) bound to this computer's Pi agent. Phone relay and
 * Tailscale remote access stay in Settings › General as in V9.
 */
export function AssistantSettingsPage() {
  const { t } = useI18n();
  return (
    <div className="settings-general">
      <h2 className="settings-general-title">{t("settings.assistant")}</h2>
      <p className="settings-general-description">{t("assistant.pageDescription")}</p>
      <AssistantSection />
    </div>
  );
}
