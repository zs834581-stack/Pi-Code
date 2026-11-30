"use client";

import { useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime } from "@/lib/i18n/format";
import { formatAggregatedReport, type AggregatedReport } from "@/lib/subagent-aggregation";
import type { MissionControlData, MissionFamily, MissionSubagent } from "@/lib/mission-control";
import { SessionChatPanel } from "@/components/SessionChatPanel";
import { ChatConfirmDialog } from "@/components/ChatConfirmDialog";
import { ConsoleRowMenu, ConsoleRowMenuItem } from "@/components/console/ConsoleRowMenu";
import { useFamilyDelete } from "@/hooks/useFamilyDelete";
import { OrchestrationPanel } from "./OrchestrationPanel";

const REFRESH_MS = 4000;

/** Chat props forwarded to the embedded SessionChatPanel (everything but the session id / running flag). */
type EmbeddedChatProps = Omit<ComponentProps<typeof SessionChatPanel>, "sessionId" | "running">;

interface Props extends EmbeddedChatProps {
  /** Open a subagent/parent session in the main conversation view. */
  onOpenSession: (sessionId: string) => void;
  /** Running sessions, so an embedded chat shows live state. */
  runningSessionIds?: ReadonlySet<string>;
  /** Current project folder, used as the default cwd for orchestration. */
  defaultCwd?: string | null;
}

/** A single open embedded conversation; only one at a time to avoid duplicate chat instances. */
interface OpenConversation {
  sessionId: string;
  label: string;
}

type CardFilter = "all" | "in-progress" | "complete" | "partial";

function statusVar(status: string): string {
  if (status === "completed") return "var(--success)";
  if (status === "failed" || status === "interrupted") return "var(--danger)";
  if (status === "aborted") return "var(--warning)";
  if (status === "running" || status === "queued" || status === "starting") return "var(--accent)";
  return "var(--text-dim)";
}

function StatusDot({ status }: { status: string }) {
  const spinning = status === "running" || status === "starting";
  return (
    <span
      className={spinning ? "mc-dot mc-dot-live" : "mc-dot"}
      style={{ background: statusVar(status) }}
      aria-label={status}
      title={status}
    />
  );
}

export function MissionControlView({ onOpenSession, runningSessionIds, defaultCwd, ...chatProps }: Props) {
  const { t, locale } = useI18n();
  const [data, setData] = useState<MissionControlData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<CardFilter>("all");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [conversation, setConversation] = useState<OpenConversation | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MissionFamily | null>(null);
  const { removeFamily, runningNotice, busyId: deletingId, error: deleteError, setError: setDeleteError } = useFamilyDelete();
  const rootRef = useRef<HTMLElement>(null);

  useEffect(() => { rootRef.current?.focus({ preventScroll: true }); }, []);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/mission-control", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData(await res.json() as MissionControlData);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const control = useCallback(async (id: string, action: "abort" | "steer", message?: string) => {
    setBusy(id);
    try {
      await fetch(`/api/subagents/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "steer" ? { action, message } : { action }),
      });
      await refresh();
    } finally {
      setBusy(null);
    }
  }, [refresh]);

  const copyReport = useCallback(async (family: MissionFamily) => {
    try {
      await navigator.clipboard.writeText(formatAggregatedReport(family.summary));
    } catch { /* clipboard unavailable */ }
  }, []);

  const deleteFamily = useCallback(async (family: MissionFamily) => {
    const result = await removeFamily(family.rootId);
    if (!result) return;
    const notice = runningNotice(result);
    if (notice) { setDeleteError(notice); return; }
    // The root and all its subagents are gone: close any embedded chat that
    // belonged to this family before the next poll can resurrect its state.
    setConversation((prev) => prev && (
      prev.sessionId === family.rootId || family.subagents.some((agent) => agent.sessionId === prev.sessionId)
    ) ? null : prev);
    setDeleteTarget(null);
    await refresh();
  }, [removeFamily, runningNotice, setDeleteError, refresh]);

  const families = (data?.families ?? []).filter((f) => filter === "all" || f.summary.status === filter);

  return (
    <>
    <section
      ref={rootRef}
      className="mc-root"
      tabIndex={-1}
      aria-label={t("missionControl.title")}
    >
      <header className="mc-header">
        <div>
          <h2 className="mc-title">{t("missionControl.title")}</h2>
          <p className="mc-subtitle">
            {t("missionControl.subtitle")}
          </p>
        </div>
        <div className="mc-totals">
          <Stat label={t("missionControl.sessions")} value={data?.totals.families ?? 0} />
          <Stat label={t("missionControl.agents")} value={data?.totals.subagents ?? 0} />
          <Stat label={t("missionControl.running")} value={data?.totals.running ?? 0} tone="var(--accent)" />
          <Stat label={t("missionControl.completed")} value={data?.totals.completed ?? 0} tone="var(--success)" />
          <Stat label={t("missionControl.failed")} value={data?.totals.failed ?? 0} tone="var(--danger)" />
        </div>
      </header>

      <OrchestrationPanel defaultCwd={defaultCwd ?? null} onOpenSession={onOpenSession} />

      <div className="mc-toolbar">
        <div className="mc-filters">
          {(["all", "in-progress", "complete", "partial"] as CardFilter[]).map((value) => (
            <button
              key={value}
              type="button"
              className={filter === value ? "mc-filter mc-filter-active" : "mc-filter"}
              onClick={() => setFilter(value)}
            >
              {t(`missionControl.filter.${value}`)}
            </button>
          ))}
        </div>
        <button type="button" className="mc-refresh" onClick={() => void refresh()}>
          {t("missionControl.refresh")}
        </button>
      </div>

      {(error || deleteError) && (
        <div className="mc-error">{(error ? `${t("missionControl.loadError")}: ${error}` : deleteError)}</div>
      )}
      {!data && !error && <div className="mc-empty">{t("missionControl.loading")}</div>}
      {data && families.length === 0 && (
        <div className="mc-empty">
          {t("missionControl.noFamilies")}
        </div>
      )}

      <div className="mc-grid">
        {families.map((family) => (
          <article key={family.rootId} className="mc-card">
            <div className="mc-card-head">
              <div className="mc-card-title-wrap">
                <button type="button" className="mc-card-title" onClick={() => onOpenSession(family.rootId)} title={family.rootId}>
                  {family.rootName}
                </button>
                <span className="mc-card-meta">
                  {formatRelativeTime(family.modified, locale)} · {family.cwd}
                </span>
              </div>
              <span className="mc-badge" style={{ color: summaryColor(family.summary.status) }}>
                {t(`missionControl.status.${family.summary.status}`)}
              </span>
            </div>

            {/* 主会话对话：指挥对话 + 工具/Agent 调用记录 + 可继续发消息 */}
            <div className="mc-conversation">
              <button
                type="button"
                className="mc-conversation-toggle"
                aria-expanded={conversation?.sessionId === family.rootId}
                onClick={() => setConversation((prev) =>
                  prev?.sessionId === family.rootId ? null : { sessionId: family.rootId, label: family.rootName })}
              >
                <span className="mc-conversation-caret">{conversation?.sessionId === family.rootId ? "▾" : "▸"}</span>
                {t("missionControl.commanderConversation")}
              </button>
              {conversation?.sessionId === family.rootId && (
                <EmbeddedConversation sessionId={family.rootId} running={runningSessionIds?.has(family.rootId) ?? false} chatProps={chatProps} />
              )}
            </div>

            <div className="mc-progress">
              <ProgressBar summary={family.summary} />
              <span className="mc-progress-label">
                {family.summary.counts.completed}/{family.summary.total} {t("missionControl.done")}
              </span>
            </div>

            <ul className="mc-agents">
              {family.subagents.map((agent) => (
                <AgentRow
                  key={agent.sessionId}
                  agent={agent}
                  expanded={expanded[agent.sessionId] ?? false}
                  busy={busy === agent.sessionId}
                  onToggle={() => setExpanded((prev) => ({ ...prev, [agent.sessionId]: !prev[agent.sessionId] }))}
                  onOpen={() => onOpenSession(agent.sessionId)}
                  onAbort={() => void control(agent.sessionId, "abort")}
                  chatOpen={conversation?.sessionId === agent.sessionId}
                  onToggleChat={() => setConversation((prev) =>
                    prev?.sessionId === agent.sessionId
                      ? null
                      : { sessionId: agent.sessionId, label: agent.description || agent.profile })}
                  chatRunning={runningSessionIds?.has(agent.sessionId) ?? false}
                  chatProps={chatProps}
                  externalLabel={t("missionControl.external")}
                />
              ))}
            </ul>

            <div className="mc-card-actions">
              <button type="button" className="mc-link" onClick={() => void copyReport(family)}>
                {t("missionControl.copyReport")}
              </button>
              <ConsoleRowMenu label={t("consoleDelete.moreActions")}>
                <ConsoleRowMenuItem
                  label={t("consoleDelete.delete")}
                  danger
                  disabled={deletingId === family.rootId}
                  onSelect={() => {
                    setDeleteError(null);
                    setDeleteTarget(family);
                  }}
                />
              </ConsoleRowMenu>
            </div>
          </article>
        ))}
      </div>
    </section>
    {deleteTarget && createPortal(
      <ChatConfirmDialog
        title={t("consoleDelete.familyTitle")}
        subject={deleteTarget.rootName}
        body={t("consoleDelete.familyBody")}
        confirmLabel={t("sidebar.delete")}
        cancelLabel={t("sidebar.cancel")}
        danger
        busy={deletingId === deleteTarget.rootId}
        error={deleteError}
        onCancel={() => {
          if (deletingId) return;
          setDeleteTarget(null);
          setDeleteError(null);
        }}
        onConfirm={() => { void deleteFamily(deleteTarget); }}
      />,
      document.body,
    )}
    </>
  );
}

function summaryColor(status: AggregatedReport["status"]): string {
  if (status === "complete") return "var(--success)";
  if (status === "partial") return "var(--warning)";
  if (status === "in-progress") return "var(--accent)";
  return "var(--text-dim)";
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="mc-stat">
      <span className="mc-stat-value" style={tone ? { color: tone } : undefined}>{value}</span>
      <span className="mc-stat-label">{label}</span>
    </div>
  );
}

function ProgressBar({ summary }: { summary: AggregatedReport }) {
  const pct = summary.total === 0 ? 0 : Math.round((summary.finished.length / summary.total) * 100);
  return (
    <span className="mc-progress-track" aria-hidden="true">
      <span className="mc-progress-fill" style={{ width: `${pct}%` }} />
    </span>
  );
}

function AgentRow({ agent, expanded, busy, onToggle, onOpen, onAbort, chatOpen, onToggleChat, chatRunning, chatProps, externalLabel }: {
  agent: MissionSubagent;
  expanded: boolean;
  busy: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onAbort: () => void;
  chatOpen: boolean;
  onToggleChat: () => void;
  chatRunning: boolean;
  chatProps: EmbeddedChatProps;
  externalLabel: string;
}) {
  const canAbort = !agent.external && (agent.displayStatus === "running" || agent.displayStatus === "queued" || agent.displayStatus === "starting");
  return (
    <li className="mc-agent">
      <div className="mc-agent-line">
        <StatusDot status={agent.displayStatus} />
        <button type="button" className="mc-agent-name" onClick={onToggle}>
          {agent.description || agent.profile}
        </button>
        <span className="mc-agent-profile">{agent.profile}</span>
        {agent.external && <span className="mc-agent-external">{externalLabel}</span>}
        <span className="mc-agent-time">{formatRelativeTime(agent.createdAt, "en")}</span>
      </div>
      {expanded && (
        <div className="mc-agent-detail">
          <div className="mc-agent-task">{agent.task || "—"}</div>
          {agent.result && <pre className="mc-agent-result">{agent.result}</pre>}
          {agent.error && <pre className="mc-agent-error">{agent.error}</pre>}
          {!agent.external && (
            <div className="mc-agent-actions">
              <button type="button" className="mc-link" onClick={onToggleChat} aria-expanded={chatOpen}>
                {chatOpen ? "▾" : "▸"} {chatOpen ? "Hide chat" : "Chat"}
              </button>
              <button type="button" className="mc-link" onClick={onOpen}>Open session</button>
              {canAbort && (
                <button type="button" className="mc-link mc-link-danger" onClick={onAbort} disabled={busy}>
                  {busy ? "…" : "Stop"}
                </button>
              )}
            </div>
          )}
          {chatOpen && !agent.external && (
            <EmbeddedConversation sessionId={agent.sessionId} running={chatRunning} chatProps={chatProps} />
          )}
        </div>
      )}
    </li>
  );
}

/** Embedded, interactive chat for a commander or subagent session. */
function EmbeddedConversation({ sessionId, running, chatProps }: {
  sessionId: string;
  running: boolean;
  chatProps: EmbeddedChatProps;
}) {
  return (
    <div className="mc-embedded-chat">
      <SessionChatPanel
        {...chatProps}
        sessionId={sessionId}
        running={running}
        onOpenSession={chatProps.onOpenSession}
      />
    </div>
  );
}
