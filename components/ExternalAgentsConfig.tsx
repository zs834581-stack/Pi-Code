"use client";

import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { ExternalAgentsResponse } from "@/lib/api-types";
import { displayPathWithin, shortenPath } from "@/lib/display-path";
import type { ExternalAgentConfig, ExternalAgentEntry, ExternalAgentScope } from "@/lib/external-agents";
import { AppSelect } from "./AppSelect";
import { ConfirmDangerButton } from "./ConfirmDangerButton";
import {
  ConfigButton,
  ConfigDetail,
  ConfigDetailActions,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigDetailStack,
  ConfigEmptyState,
  ConfigField,
  ConfigFooter,
  ConfigListAction,
  ConfigSaveTarget,
  ConfigScopeTag,
  ConfigSidebar,
  ConfigSidebarGroupLabel,
  ConfigSidebarItem,
  ConfigSidebarList,
  ConfigSidebarText,
  ConfigSplitView,
  ConfigStatusDot,
  ConfigSwitch,
} from "./SettingsUi";

type EditorMode = "view" | "edit" | "create";
type WritableEntry = ExternalAgentConfig & { scope: ExternalAgentScope };

const OUTPUT_OPTIONS = [
  { value: "text", label: "text" },
  { value: "json", label: "json (NDJSON)" },
] as const;

/** 一键填入的常见 CLI 模板；deepseek / kimi 走模型参数，不需要独立 CLI。 */
const PRESETS: Array<{ key: string; patch: Partial<ExternalAgentConfig> }> = [
  {
    key: "opencode",
    patch: {
      name: "opencode",
      displayName: "OpenCode",
      command: "opencode",
      args: ["run", "--format", "json", "--auto", "{task}"],
      output: "json",
      timeoutMs: 1800000,
    },
  },
  {
    key: "codex",
    patch: {
      name: "codex",
      displayName: "Codex",
      command: "auto:codex",
      args: ["exec", "--skip-git-repo-check", "{task}"],
      output: "text",
      timeoutMs: 1800000,
    },
  },
  {
    key: "deepseek",
    patch: {
      name: "deepseek",
      displayName: "DeepSeek (via OpenCode)",
      command: "opencode",
      args: ["run", "--format", "json", "--auto", "--model", "deepseek/deepseek-chat", "{task}"],
      output: "json",
      model: "deepseek/deepseek-chat",
      timeoutMs: 1800000,
    },
  },
  {
    key: "kimi",
    patch: {
      name: "kimi",
      displayName: "Kimi (via OpenCode)",
      command: "opencode",
      args: ["run", "--format", "json", "--auto", "--model", "moonshot/kimi-k2", "{task}"],
      output: "json",
      model: "moonshot/kimi-k2",
      timeoutMs: 1800000,
    },
  },
];

const inputStyle: CSSProperties = {
  width: "100%",
  minWidth: 0,
  height: 34,
  padding: "0 9px",
  border: "var(--hairline) solid var(--border)",
  borderRadius: "var(--radius-sm)",
  background: "var(--bg)",
  color: "var(--text)",
  fontSize: "var(--fs-caption)",
  outline: "none",
};

const monoStyle: CSSProperties = { ...inputStyle, fontFamily: "var(--font-mono)", fontSize: "var(--fs-micro)" };
const disabledStyle: CSSProperties = { background: "var(--bg-panel)", color: "var(--text-dim)", cursor: "default" };

function asWritable(entry: ExternalAgentEntry, scope: ExternalAgentScope): WritableEntry {
  return {
    name: entry.name,
    displayName: entry.displayName,
    command: entry.command,
    args: [...entry.args],
    output: entry.output,
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}),
    ...(entry.idleTimeoutMs !== undefined ? { idleTimeoutMs: entry.idleTimeoutMs } : {}),
    enabled: entry.enabled !== false,
    scope,
  };
}

function newAgent(name: string): WritableEntry {
  return {
    name,
    displayName: name,
    command: "opencode",
    args: ["run", "--format", "json", "--auto", "{task}"],
    output: "json",
    timeoutMs: 1800000,
    enabled: true,
    scope: "global",
  };
}

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <ConfigField label={label}>
      {children}
      {hint && <span className="ext-agent-field-hint">{hint}</span>}
    </ConfigField>
  );
}

export function ExternalAgentsConfig({ cwd }: { cwd: string }) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const [agents, setAgents] = useState<ExternalAgentEntry[]>([]);
  const [paths, setPaths] = useState<Record<ExternalAgentScope, string>>({ global: "", project: "" });
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [draft, setDraft] = useState<WritableEntry>(newAgent("custom-agent"));
  const [mode, setMode] = useState<EditorMode>("view");
  const [targetScope, setTargetScope] = useState<ExternalAgentScope>("global");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedOk, setSavedOk] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (preferred?: string) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/external-agents?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" });
      const data = await response.json() as Partial<ExternalAgentsResponse> & { error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      const next = data.agents ?? [];
      setAgents(next);
      if (data.paths) setPaths(data.paths);
      const chosen = next.find((item) => item.name === preferred)
        ?? next.find((item) => item.source === "project")
        ?? next.find((item) => item.source === "global")
        ?? next[0]
        ?? null;
      setSelectedName(chosen?.name ?? null);
      if (chosen) {
        setDraft(asWritable(chosen, chosen.source === "builtin" ? "global" : chosen.source));
        setTargetScope(chosen.source === "builtin" ? "global" : chosen.source);
        setMode("edit");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    void load();
  }, [load]);

  const selected = useMemo(
    () => agents.find((item) => item.name === selectedName) ?? null,
    [agents, selectedName],
  );

  const select = (entry: ExternalAgentEntry) => {
    setSelectedName(entry.name);
    const scope = entry.source === "builtin" ? "global" : entry.source;
    setDraft(asWritable(entry, scope));
    setTargetScope(scope);
    setMode("edit");
    setError(null);
  };

  const update = <K extends keyof WritableEntry>(key: K, value: WritableEntry[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const applyPreset = (key: string) => {
    const preset = PRESETS.find((item) => item.key === key);
    if (!preset) return;
    setDraft((current) => ({ ...current, ...preset.patch, scope: targetScope }));
    setMode("create");
    setError(null);
  };

  const beginCreate = () => {
    let name = "custom-agent";
    let suffix = 2;
    while (agents.some((item) => item.name === name)) name = `custom-agent-${suffix++}`;
    setSelectedName(null);
    setDraft({ ...newAgent(name), scope: targetScope });
    setMode("create");
    setError(null);
  };

  const mutation = async (method: "PUT" | "PATCH" | "DELETE", body: Record<string, unknown>) => {
    setSaving(true);
    setError(null);
    setSavedOk(false);
    try {
      const response = await fetch("/api/external-agents", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, ...body }),
      });
      const data = await response.json() as Partial<ExternalAgentsResponse> & { error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      setAgents(data.agents ?? agents);
      setSavedOk(true);
      setTimeout(() => setSavedOk(false), 2000);
      if (method === "DELETE") {
        setSelectedName(null);
        setMode("view");
      } else {
        const name = String(body.name ?? draft.name);
        const fresh = (data.agents ?? []).find((item) => item.name === name);
        if (fresh) {
          setSelectedName(fresh.name);
          setDraft(asWritable(fresh, String(body.scope ?? targetScope) as ExternalAgentScope));
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const save = () => {
    const { scope: _scope, ...agent } = draft;
    void mutation("PUT", { scope: targetScope, agent });
  };

  const toggleEnabled = (enabled: boolean) => {
    if (mode === "create" || !selected) {
      update("enabled", enabled);
      return;
    }
    void mutation("PATCH", { scope: targetScope, name: selected.name, enabled });
  };

  const remove = () => {
    if (!selected) return;
    void mutation("DELETE", { scope: targetScope, name: selected.name });
  };

  const editing = mode !== "view";
  const disabled = !editing || saving;
  const controlStyle = disabled ? { ...inputStyle, ...disabledStyle } : inputStyle;
  const displayedPath = targetScope === "global"
    ? shortenPath(paths.global || "~/.pi/agent/external-agents.json")
    : displayPathWithin(paths.project || `${cwd}/.pi/external-agents.json`, cwd);
  const builtIn = selected?.source === "builtin";

  return (
    <div className="ext-agent-root">
      <div className="agents-feature-setting">
        <div className="agents-feature-copy">
          <strong>{t("extAgents.title")}</strong>
          <span>{t("extAgents.description")}</span>
        </div>
      </div>

      <div className="ext-agent-guide">
        <div className="ext-agent-guide-title">{t("extAgents.guideTitle")}</div>
        <ol className="ext-agent-guide-list">
          <li>{t("extAgents.guide1")}</li>
          <li>{t("extAgents.guide2")}</li>
          <li>{t("extAgents.guide3")}</li>
          <li>{t("extAgents.guide4")}</li>
        </ol>
        <div className="ext-agent-presets">
          <span className="ext-agent-presets-label">{t("extAgents.presets")}</span>
          {PRESETS.map((preset) => (
            <ConfigButton key={preset.key} size="small" onClick={() => applyPreset(preset.key)} disabled={saving}>
              {preset.key}
            </ConfigButton>
          ))}
        </div>
      </div>

      <ConfigSplitView>
        <ConfigSidebar>
          <ConfigSidebarList>
            {loading ? (
              <div style={{ padding: 10, color: "var(--text-dim)", fontSize: "var(--fs-caption)" }}>{t("extAgents.loading")}</div>
            ) : (["project", "global", "builtin"] as const).map((scope) => {
              const entries = agents.filter((item) => item.source === scope);
              if (entries.length === 0) return null;
              return (
                <div key={scope} className="config-sidebar-group">
                  <ConfigSidebarGroupLabel>{t(scope === "builtin" ? "agents.scope.builtin" : `agents.scope.${scope}`)}</ConfigSidebarGroupLabel>
                  {entries.map((entry) => (
                    <ConfigSidebarItem key={entry.name} active={selectedName === entry.name && mode !== "create"} onClick={() => select(entry)}>
                      <ConfigStatusDot active={entry.enabled !== false} color={entry.found ? undefined : "var(--danger)"} />
                      <ConfigSidebarText className={`is-grow${entry.enabled === false ? " is-muted" : ""}`}>{entry.displayName}</ConfigSidebarText>
                    </ConfigSidebarItem>
                  ))}
                </div>
              );
            })}
          </ConfigSidebarList>
          <ConfigListAction active={mode === "create"} onClick={beginCreate}>{t("extAgents.new")}</ConfigListAction>
        </ConfigSidebar>

        <ConfigDetail>
          <ConfigDetailStack className="is-fill">
            {!selected && mode !== "create" ? (
              <ConfigEmptyState>{t("extAgents.empty")}</ConfigEmptyState>
            ) : (
              <ConfigDetailStack>
                <ConfigDetailHeader>
                  <ConfigDetailHeaderInfo>
                    {mode === "create" ? (
                      <ConfigSaveTarget
                        value={targetScope}
                        label={t("config.saveTo")}
                        options={(["global", "project"] as const).map((scope) => ({
                          value: scope,
                          label: t(`agents.scope.${scope}`),
                          disabled: saving,
                        }))}
                        path={displayedPath}
                        onChange={setTargetScope}
                      />
                    ) : (
                      <>
                        {selected && <ConfigScopeTag scope={selected.source}>{t(`agents.scope.${selected.source}`)}</ConfigScopeTag>}
                        <span className="config-detail-path" title={selected?.filePath || t("extAgents.builtinPath")}>
                          {selected?.filePath ? shortenPath(selected.filePath) : t("extAgents.builtinPath")}
                        </span>
                      </>
                    )}
                  </ConfigDetailHeaderInfo>
                  <ConfigDetailActions>
                    {mode === "create" && (
                      <ConfigButton size="small" onClick={() => setMode("view")} disabled={saving}>{t("extAgents.cancel")}</ConfigButton>
                    )}
                    {selected && !builtIn && mode !== "create" && (
                      <ConfirmDangerButton
                        label={t("agents.delete")}
                        busyLabel={t("agents.saving")}
                        busy={saving}
                        onConfirm={remove}
                        className="config-button config-button-danger config-button-small"
                      />
                    )}
                    <ConfigSwitch
                      checked={draft.enabled !== false}
                      disabled={saving || (mode !== "create" && builtIn)}
                      label={draft.enabled !== false ? t("extAgents.disable") : t("extAgents.enable")}
                      onChange={toggleEnabled}
                    />
                  </ConfigDetailActions>
                </ConfigDetailHeader>

                {builtIn && mode !== "create" && (
                  <div className="ext-agent-notice">{t("extAgents.builtinNotice")}</div>
                )}

                {selected && mode !== "create" && (
                  <div className={`ext-agent-found${selected.found ? " is-ok" : ""}`}>
                    {selected.found ? t("extAgents.found", { path: selected.resolvedCommand ?? "" }) : t("extAgents.notFound", { command: selected.command })}
                  </div>
                )}

                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "minmax(0, 1fr) minmax(0, 1fr)", gap: 12 }}>
                  <Field label={t("extAgents.name")} hint={t("extAgents.nameHint")}>
                    <input aria-label={t("extAgents.name")} value={draft.name} disabled={!editing || saving || mode !== "create"} onChange={(event) => update("name", event.target.value)} style={controlStyle} />
                  </Field>
                  <Field label={t("agents.displayName")}>
                    <input aria-label={t("agents.displayName")} value={draft.displayName} disabled={disabled} onChange={(event) => update("displayName", event.target.value)} style={controlStyle} />
                  </Field>
                </div>

                <Field label={t("extAgents.command")} hint={t("extAgents.commandHint")}>
                  <input aria-label={t("extAgents.command")} value={draft.command} disabled={disabled} onChange={(event) => update("command", event.target.value)} style={monoStyle} />
                </Field>

                <Field label={t("extAgents.args")} hint={t("extAgents.argsHint")}>
                  <textarea
                    aria-label={t("extAgents.args")}
                    className="ext-agent-args"
                    value={draft.args.join("\n")}
                    disabled={disabled}
                    onChange={(event) => update("args", event.target.value.split(/\r?\n/))}
                    style={{ ...controlStyle, height: 96, padding: 8, resize: "vertical", lineHeight: 1.5 }}
                  />
                </Field>

                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(3, minmax(0, 1fr))", gap: 12 }}>
                  <Field label={t("extAgents.output")} hint={t("extAgents.outputHint")}>
                    <AppSelect
                      aria-label={t("extAgents.output")}
                      value={draft.output}
                      disabled={disabled}
                      onValueChange={(value) => update("output", value as ExternalAgentConfig["output"])}
                      options={OUTPUT_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
                      style={controlStyle}
                    />
                  </Field>
                  <Field label={t("extAgents.model")} hint={t("extAgents.modelHint")}>
                    <input aria-label={t("extAgents.model")} value={draft.model ?? ""} disabled={disabled} onChange={(event) => update("model", event.target.value)} style={monoStyle} placeholder={t("extAgents.modelPlaceholder")} />
                  </Field>
                  <Field label={t("extAgents.timeout")} hint={t("extAgents.timeoutHint")}>
                    <input aria-label={t("extAgents.timeout")} type="number" min={1000} step={1000} value={draft.timeoutMs ?? ""} disabled={disabled} onChange={(event) => update("timeoutMs", event.target.value ? Number(event.target.value) : undefined)} style={controlStyle} />
                  </Field>
                </div>
              </ConfigDetailStack>
            )}
          </ConfigDetailStack>
        </ConfigDetail>
      </ConfigSplitView>

      <ConfigFooter status={(error || savedOk) && (
        <span role="status" style={{ color: error ? "var(--danger)" : "var(--success)" }}>{error || t("i18n.saved")}</span>
      )}>
        {editing && (
          <ConfigButton variant="primary" onClick={save} disabled={saving || !draft.name.trim() || !draft.displayName.trim() || !draft.command.trim()}>
            {saving ? t("agents.saving") : t("agents.save")}
          </ConfigButton>
        )}
      </ConfigFooter>
    </div>
  );
}
