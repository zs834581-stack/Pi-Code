"use client";

/**
 * 微信式群聊视图：主 Agent 是群主，人只发一条总任务，群主用自带 Agent
 * 工具自主派发；这里把主会话 + 所有子 Agent 的消息合并成一条时间线，
 * 按发言人显示头像与气泡。所有会话读写都走现有 API，不重写派发逻辑。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import type { ChatGroupDetail, ChatGroupSummary } from "@/lib/group-chat-service.ts";
import type { ChatLine, ChatSpeaker } from "@/lib/group-chat.ts";
import type { MissionPlan } from "@/lib/orchestrator-service.ts";
import { mergeGrillAnswers } from "@/lib/orchestrator-grill";
import { formatSessionQuote } from "@/lib/session-quote";
import { parseMention } from "@/lib/group-chat-mention.ts";
import { AppSelect } from "../AppSelect";
import { DispatchPlanCard } from "./DispatchPlanCard.tsx";
import { AgentAvatar } from "./AgentAvatar.tsx";
import { useAgentActivity } from "@/hooks/useAgentActivity";
import { isActiveActivity, type AgentActivity } from "@/lib/agent-activity";
import { ChatConfirmDialog } from "@/components/ChatConfirmDialog";
import { ConsoleRowMenu, ConsoleRowMenuItem } from "@/components/console/ConsoleRowMenu";
import { useFamilyDelete } from "@/hooks/useFamilyDelete";
import { createDedupedFetch } from "@/lib/deduped-fetch";

// 列表与详情在挂载/3 秒轮询时会被多处同时触发；短窗口内合并同一个 URL。
const fetch = createDedupedFetch(1_500);

const REFRESH_MS = 3000;

interface MemberProfileRow {
  name?: string;
  displayName?: string;
  enabled?: boolean;
}

interface MemberProfilesResponse {
  profiles?: MemberProfileRow[];
}

interface MemberAgentsResponse {
  agents?: MemberProfileRow[];
}

interface MemberModelRow {
  provider?: string;
  id?: string;
  name?: string;
  providerName?: string;
}

interface MemberModelsResponse {
  modelList?: MemberModelRow[];
}

interface Props {
  /** 打开某个源会话（主会话或子 Agent）。 */
  onOpenSession: (sessionId: string) => void;
  /** 当前项目目录，用于新建群。 */
  defaultCwd?: string | null;
  /** 打开设置 › Agents 配置角色。 */
  onOpenAgents?: () => void;
}

export function GroupChatView({ onOpenSession, defaultCwd, onOpenAgents }: Props) {
  const { t, locale } = useI18n();
  const [groups, setGroups] = useState<ChatGroupSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ChatGroupDetail | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [plan, setPlan] = useState<MissionPlan | null>(null);
  const [planSeq, setPlanSeq] = useState(0);
  const [planning, setPlanning] = useState(false);
  const [grillQuestions, setGrillQuestions] = useState<string[]>([]);
  const [grillAnswers, setGrillAnswers] = useState("");
  const [grillGoal, setGrillGoal] = useState("");
  const [quote, setQuote] = useState<{ rootId: string; name: string } | null>(null);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [newCwd, setNewCwd] = useState(defaultCwd ?? "");
  const [newGoal, setNewGoal] = useState("");
  const [showAddMember, setShowAddMember] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  const [memberProfiles, setMemberProfiles] = useState<Array<{ value: string; label: string }>>([]);
  const [memberProfile, setMemberProfile] = useState("");
  const [memberModels, setMemberModels] = useState<Array<{ value: string; label: string }>>([]);
  const [memberModel, setMemberModel] = useState("");
  const [memberTask, setMemberTask] = useState("");
  const [memberLoading, setMemberLoading] = useState(false);
  const [memberModelsLoading, setMemberModelsLoading] = useState(false);
  const [addingMember, setAddingMember] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ChatGroupSummary | null>(null);
  const { removeFamily, runningNotice, busyId: deletingId, error: deleteError, setError: setDeleteError } = useFamilyDelete();
  const bottomRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // 记录当前选中的群，丢弃切换后迟到的响应，避免串群。
  const activeIdRef = useRef<string | null>(null);

  useEffect(() => { if (defaultCwd && !newCwd) setNewCwd(defaultCwd); }, [defaultCwd, newCwd]);

  const loadGroups = useCallback(async () => {
    try {
      const res = await fetch("/api/group-chat", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { groups?: ChatGroupSummary[] };
      const list = data.groups ?? [];
      setGroups(list);
      setActiveId((current) => current && list.some((g) => g.rootId === current) ? current : (list[0]?.rootId ?? null));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/group-chat?id=${encodeURIComponent(id)}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { chat?: ChatGroupDetail };
      if (!data.chat || activeIdRef.current !== id) return;
      setDetail((prev) => prev && prev.rootId === id && prev.lines.length > data.chat!.lines.length ? prev : data.chat!);
    } catch { /* 轮询失败保留上一帧 */ }
  }, []);

  const loadMemberProfiles = useCallback(async (cwd: string) => {
    if (!cwd) return;
    setMemberLoading(true);
    try {
      const [profilesRes, agentsRes] = await Promise.all([
        fetch(`/api/subagents/profiles?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" }),
        fetch(`/api/external-agents?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" }),
      ]);
      const profilesData = await profilesRes.json().catch(() => ({})) as MemberProfilesResponse;
      const agentsData = await agentsRes.json().catch(() => ({})) as MemberAgentsResponse;
      const internal = (profilesData.profiles ?? [])
        .filter((profile) => profile.enabled !== false && typeof profile.name === "string" && profile.name)
        .map((profile) => ({ value: profile.name!, label: profile.displayName || profile.name! }));
      const external = (agentsData.agents ?? [])
        .filter((agent) => agent.enabled !== false && typeof agent.name === "string" && agent.name)
        .map((agent) => ({
          value: `ext:${agent.name}`,
          label: `${agent.displayName || agent.name} · ${t("groupChat.externalRole")}`,
        }));
      const options = [...internal, ...external];
      setMemberProfiles(options);
      setMemberProfile((current) => options.some((option) => option.value === current) ? current : (options[0]?.value ?? ""));
      setMemberLoading(false);

      // 模型列表要初始化 SDK services，明显慢于角色列表；单独加载，别阻塞角色选择。
      setMemberModelsLoading(true);
      try {
        const modelsRes = await fetch(`/api/models?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" });
        const modelsData = await modelsRes.json().catch(() => ({})) as MemberModelsResponse;
        const modelOptions = [
          { value: "", label: t("groupChat.addMemberDefaultModel") },
          ...(modelsData.modelList ?? [])
            .filter((model) => typeof model.provider === "string" && typeof model.id === "string")
            .map((model) => ({
              value: `${model.provider}/${model.id}`,
              label: `${model.name || model.id} · ${model.providerName || model.provider}`,
            })),
        ];
        setMemberModels(modelOptions);
        setMemberModel((current) => modelOptions.some((option) => option.value === current) ? current : "");
      } finally {
        setMemberModelsLoading(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMemberLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (showAddMember && detail?.cwd) void loadMemberProfiles(detail.cwd);
  }, [showAddMember, detail?.cwd, loadMemberProfiles]);

  useEffect(() => {
    if (memberProfile.startsWith("ext:")) setMemberModel("");
  }, [memberProfile]);

  useEffect(() => {
    setShowAddMember(false);
    setShowMembers(false);
    setMemberTask("");
    setMentionOpen(false);
    setMentionIndex(0);
  }, [activeId]);

  // 这个 effect 不能再依赖 activeId：loadGroups() 会设置 activeId，导致挂载时
  // 列表请求发两遍、计时器反复重建。轮询时从 ref 读当前群即可。
  useEffect(() => {
    void loadGroups();
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void loadGroups();
      const current = activeIdRef.current;
      if (current) void loadDetail(current);
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [loadGroups, loadDetail]);

  useEffect(() => {
    activeIdRef.current = activeId;
    if (activeId) void loadDetail(activeId);
  }, [activeId, loadDetail]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ block: "end" }); }, [detail?.lines.length, activeId]);

  const speakers = useMemo(() => new Map((detail?.members ?? []).map((m) => [m.id, m])), [detail]);
  const mentionQuery = (() => {
    const match = /^@([^\s@]*)$/.exec(draft.trimStart());
    return match ? match[1] : null;
  })();
  const mentionMatches = useMemo(() => {
    if (mentionQuery === null) return [];
    const query = mentionQuery.toLowerCase();
    return (detail?.members ?? [])
      .filter((member) => member.id !== "me" && member.name && member.name.toLowerCase().includes(query))
      .slice(0, 8);
  }, [detail?.members, mentionQuery]);
  const showMentionMenu = mentionOpen && mentionQuery !== null && mentionMatches.length > 0;
  const chooseMention = useCallback((member: ChatSpeaker) => {
    if (mentionQuery === null) return;
    const rest = draft.trimStart().slice(1 + mentionQuery.length).replace(/^\s*/, "");
    setDraft(`@${member.name}${rest ? ` ${rest}` : " "}`);
    setMentionOpen(false);
    setMentionIndex(0);
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [draft, mentionQuery]);
  // 主 Agent 唯一（pi 主会话）；其余内部子 Agent 与外部 CLI 都只是成员。
  const commander = detail?.members.find((member) => member.role === "commander");
  const memberCount = detail?.members.filter((member) => member.role === "member").length ?? 0;
  // 主会话 running 时才连 SSE；主 Agent 在生成回复但没派子任务时，status 也为 running。
  const activity = useAgentActivity(activeId, detail?.status === "running", detail?.awaiting ?? false);

  const send = useCallback(async (event?: FormEvent) => {
    event?.preventDefault();
    const raw = draft.trim();
    if (!raw || !activeId || sending) return;
    setMentionOpen(false);
    const mention = parseMention(raw, detail?.members ?? []);
    // @了子成员且解析到目标 → 派活/追加指令；否则（含@群主、无@）发给主会话。
    const isSubagentTarget = mention.targetId
      && mention.targetId !== activeId
      && (detail?.members.some((m) => m.id === mention.targetId && m.role === "member") ?? false);
    let message = isSubagentTarget ? mention.cleanMessage : raw;
    if (!message) {
      setError(t("groupChat.emptyMention"));
      return;
    }
    // 引用另一段对话：把它的最近几条附在消息前，让接收方有上下文。
    if (quote) {
      try {
        const res = await fetch(`/api/group-chat?id=${encodeURIComponent(quote.rootId)}`, { cache: "no-store" });
        const data = await res.json().catch(() => ({})) as {
          chat?: { name?: string; lines?: Array<{ authorId: string; text: string; kind: string }> };
        };
        const lines = (data.chat?.lines ?? [])
          .filter((line) => line.kind === "message")
          .map((line) => ({ author: line.authorId, text: line.text }));
        const prefix = formatSessionQuote(data.chat?.name ?? quote.name, lines);
        if (prefix) message = prefix + message;
      } catch {
        // 引用失败不阻断发送。
      }
    }
    setSending(true);
    setError(null);
    try {
      const url = isSubagentTarget ? "/api/group-chat/action" : `/api/agent/${encodeURIComponent(activeId)}`;
      const payload = isSubagentTarget
        ? { rootId: activeId, targetId: mention.targetId, message, cwd: detail?.cwd ?? "" }
        : { type: "prompt", message, streamingBehavior: "followUp" };
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({})) as { error?: string };
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setDraft("");
      setMentionOpen(false);
      setMentionIndex(0);
      setQuote(null);
      await loadDetail(activeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }, [draft, activeId, sending, detail, loadDetail, t, quote]);

  const makePlan = useCallback(async () => {
    const lastMine = (detail?.lines ?? [])
      .filter((line) => line.authorId === "me" && line.kind === "message")
      .at(-1)?.text;
    const baseGoal = grillGoal || draft.trim() || lastMine || "";
    if (!baseGoal) {
      setError(t("groupChat.planNeedGoal"));
      return;
    }
    // 有澄清问题时说明这是"用户补充后继续"，不再重复追问。
    const answering = grillQuestions.length > 0;
    const goal = answering ? mergeGrillAnswers(baseGoal, grillAnswers) : baseGoal;
    setPlanning(true);
    setError(null);
    try {
      const res = await fetch("/api/group-chat/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal, cwd: detail?.cwd ?? "", ...(answering ? {} : { grill: true }) }),
      });
      const data = await res.json().catch(() => ({})) as { plan?: MissionPlan; questions?: string[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (Array.isArray(data.questions) && data.questions.length > 0) {
        // 先对齐再拆解：把问题摆出来，用户补充后再生成计划。
        setGrillQuestions(data.questions);
        setGrillGoal(baseGoal);
        return;
      }
      if (!data.plan) throw new Error(data.error ?? `HTTP ${res.status}`);
      setGrillQuestions([]);
      setGrillAnswers("");
      setGrillGoal("");
      setPlan(data.plan);
      // 每次生成新计划都递增：卡片用它做 key，避免复用上一次的本地编辑状态。
      setPlanSeq((seq) => seq + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPlanning(false);
    }
  }, [draft, detail, t, grillGoal, grillQuestions, grillAnswers]);

  const createGroup = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    const goal = newGoal.trim();
    if (!goal || !newCwd.trim()) {
      setError(t("groupChat.createRequired"));
      return;
    }
    setSending(true);
    setError(null);
    try {
      const res = await fetch("/api/agent/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: newCwd.trim(), type: "prompt", message: goal, groupChat: true }),
      });
      const data = await res.json() as { sessionId?: string; error?: string };
      if (!res.ok || !data.sessionId) throw new Error(data.error ?? `HTTP ${res.status}`);
      setNewGoal("");
      setShowCreate(false);
      setActiveId(data.sessionId);
      activeIdRef.current = data.sessionId;
      await loadGroups();
      // loadGroups 可能先把选中项落到已有群；新建群还没进缓存时也要保持选中。
      setActiveId(data.sessionId);
      activeIdRef.current = data.sessionId;
      await loadDetail(data.sessionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }, [newGoal, newCwd, loadGroups, loadDetail, t]);

  const addMember = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    const task = memberTask.trim();
    if (!activeId || !memberProfile || !task) return;
    setAddingMember(true);
    setError(null);
    try {
      const res = await fetch("/api/group-chat/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rootId: activeId,
          cwd: detail?.cwd ?? "",
          profile: memberProfile,
          message: task,
          description: task.slice(0, 60),
          ...(memberModel && !memberProfile.startsWith("ext:") ? { model: memberModel } : {}),
        }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string };
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setMemberTask("");
      setShowAddMember(false);
      await loadGroups();
      await loadDetail(activeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingMember(false);
    }
  }, [activeId, memberProfile, memberModel, memberTask, detail?.cwd, loadGroups, loadDetail]);

  const deleteGroup = useCallback(async (group: ChatGroupSummary) => {
    const result = await removeFamily(group.rootId);
    if (!result) return;
    const notice = runningNotice(result);
    if (notice) { setDeleteError(notice); return; }
    if (activeId === group.rootId) {
      setActiveId(null);
      setDetail(null);
      setPlan(null);
      activeIdRef.current = null;
    }
    setDeleteTarget(null);
    await loadGroups();
  }, [removeFamily, runningNotice, setDeleteError, activeId, loadGroups]);

  const activeGroup = groups.find((g) => g.rootId === activeId) ?? null;

  return (
    <>
    <section className="gc-root" aria-label={t("groupChat.title")}>
      <div className="gc-sidebar">
        <div className="gc-sidebar-head">
          <h3 className="gc-sidebar-title">{t("groupChat.title")}</h3>
          <div className="gc-sidebar-actions">
            {onOpenAgents && (
              <button type="button" className="gc-config-btn" onClick={onOpenAgents} title={t("groupChat.configAgents")}>
                {t("groupChat.configAgentsShort")}
              </button>
            )}
            <button type="button" className="gc-new-btn" onClick={() => setShowCreate((v) => !v)} title={t("groupChat.newGroup")}>
              {showCreate ? "×" : "+"}
            </button>
          </div>
        </div>
        <p className="gc-sidebar-hint">{t("groupChat.hint")}</p>

        {showCreate && (
          <form className="gc-create" onSubmit={(e) => void createGroup(e)}>
            <input
              className="gc-input"
              value={newCwd}
              onChange={(e) => setNewCwd(e.target.value)}
              placeholder={t("groupChat.cwdPlaceholder")}
            />
            <textarea
              className="gc-input gc-create-goal"
              value={newGoal}
              onChange={(e) => setNewGoal(e.target.value)}
              placeholder={t("groupChat.goalPlaceholder")}
              rows={3}
            />
            <button type="submit" className="gc-primary" disabled={sending}>{t("groupChat.create")}</button>
          </form>
        )}

        <div className="gc-group-list">
          {loading && <div className="gc-muted">{t("groupChat.loading")}</div>}
          {!loading && groups.length === 0 && (
            <div className="gc-muted">{t("groupChat.noGroups")}</div>
          )}
          {groups.map((group) => (
            <div
              key={group.rootId}
              className={group.rootId === activeId ? "gc-group-item is-active" : "gc-group-item"}
            >
              <button
                type="button"
                className="gc-group-select"
                onClick={() => setActiveId(group.rootId)}
                title={group.name}
              >
                <AgentAvatar
                  speaker={group.members.find((member) => member.role === "commander")}
                  size={40}
                  className="gc-group-avatar"
                />
                <span className="gc-group-text">
                  <span className="gc-group-name">{group.name}</span>
                  <span className="gc-group-preview">{group.lastMessage || t("groupChat.noMessages")}</span>
                </span>
                <span className="gc-group-meta">
                  <span>{group.members.length}</span>
                  {group.status === "running" && <span className="gc-live-dot" title={t("groupChat.running")} />}
                </span>
              </button>
              <ConsoleRowMenu label={t("consoleDelete.moreActions")} className="gc-group-menu">
                <ConsoleRowMenuItem
                  label={t("consoleDelete.delete")}
                  danger
                  disabled={deletingId === group.rootId}
                  onSelect={() => {
                    setDeleteError(null);
                    setDeleteTarget(group);
                  }}
                />
              </ConsoleRowMenu>
            </div>
          ))}
        </div>
      </div>

      <div className="gc-main">
        {!activeId || !detail ? (
          <div className="gc-empty">{t("groupChat.selectGroup")}</div>
        ) : (
          <>
            <header className="gc-chat-head">
              <div>
                <button type="button" className="gc-chat-title" onClick={() => onOpenSession(activeId)} title={activeId}>
                  {activeGroup?.name ?? detail.name}
                </button>
                <div className="gc-chat-sub">
                  <span className="gc-main-agent-tag">{t("groupChat.mainAgent")}</span>
                  {commander ? displayName(commander, t) : "pi"} · {memberCount} {t("groupChat.members")} · {detail.messageCount} {t("groupChat.messages")}
                </div>
              </div>
              <div className="gc-chat-head-actions">
                <div className="gc-member-avatars">
                  {detail.members.map((member) => (
                    <AgentAvatar
                      key={member.id}
                      speaker={member}
                      size={28}
                      className={member.role === "commander" ? "gc-member-avatar is-commander" : "gc-member-avatar"}
                      title={`${displayName(member, t)} · ${roleLabel(member.role, t)}`}
                    />
                  ))}
                </div>
                <ConsoleRowMenu label={t("groupChat.menu")} className="gc-chat-menu">
                  <ConsoleRowMenuItem
                    label={t("groupChat.membersTitle")}
                    onSelect={() => {
                      setShowAddMember(false);
                      setShowMembers(true);
                    }}
                  />
                  <ConsoleRowMenuItem
                    label={t("groupChat.addMember")}
                    onSelect={() => {
                      setShowMembers(false);
                      setShowAddMember(true);
                    }}
                  />
                  {onOpenAgents && (
                    <ConsoleRowMenuItem label={t("groupChat.configAgents")} onSelect={onOpenAgents} />
                  )}
                </ConsoleRowMenu>
              </div>
            </header>

            {showMembers && (
              <section className="gc-members-panel" aria-label={t("groupChat.membersTitle")}>
                <div className="gc-members-panel-head">
                  <div>
                    <div className="gc-members-panel-title">{t("groupChat.membersTitle")}</div>
                    <div className="gc-muted">{t("groupChat.membersHint")}</div>
                  </div>
                  <button
                    type="button"
                    className="gc-members-close"
                    onClick={() => setShowMembers(false)}
                    aria-label={t("groupChat.membersClose")}
                  >
                    ×
                  </button>
                </div>
                <div className="gc-members-list">
                  {detail.members.filter((member) => member.role !== "user").map((member) => (
                    <button
                      key={member.id}
                      type="button"
                      className="gc-member-row"
                      disabled={member.id.startsWith("ext:")}
                      onClick={() => onOpenSession(member.id)}
                      title={member.id.startsWith("ext:") ? displayName(member, t) : t("groupChat.memberOpen")}
                    >
                      <AgentAvatar speaker={member} size={28} />
                      <span className="gc-member-copy">
                        <span className="gc-member-name">{displayName(member, t)}</span>
                        <span className="gc-member-role">
                          {member.profile ? `${roleLabel(member.role, t)} · ${member.profile}` : roleLabel(member.role, t)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="gc-add-member-btn"
                  onClick={() => {
                    setShowMembers(false);
                    setShowAddMember(true);
                  }}
                >
                  + {t("groupChat.addMember")}
                </button>
              </section>
            )}

            {showAddMember && (
              <form className="gc-add-member" onSubmit={(event) => void addMember(event)}>
                <div className="gc-add-member-head">
                  <div className="gc-add-member-head-copy">
                    <span className="gc-add-member-title">{t("groupChat.addMemberTitle")}</span>
                    <span className="gc-muted">{t("groupChat.addMemberHint")}</span>
                  </div>
                  <button
                    type="button"
                    className="gc-members-close"
                    onClick={() => {
                      setShowAddMember(false);
                      setMemberTask("");
                    }}
                    aria-label={t("groupChat.addMemberClose")}
                  >
                    ×
                  </button>
                </div>
                <div className="gc-add-member-row">
                  <AppSelect
                    className="gc-add-member-profile"
                    value={memberProfile}
                    onValueChange={setMemberProfile}
                    aria-label={t("groupChat.addMemberProfile")}
                    disabled={memberLoading || memberProfiles.length === 0}
                    placeholder={memberLoading ? "…" : t("groupChat.addMemberEmpty")}
                    options={memberProfiles}
                  />
                  <AppSelect
                    className="gc-add-member-profile gc-add-member-model"
                    value={memberModel}
                    onValueChange={setMemberModel}
                    aria-label={t("groupChat.addMemberModel")}
                    disabled={memberModelsLoading || memberModels.length === 0 || memberProfile.startsWith("ext:")}
                    placeholder={t("groupChat.addMemberDefaultModel")}
                    options={memberModels}
                  />
                  <textarea
                    className="gc-plan-tasktext gc-add-member-task"
                    value={memberTask}
                    onChange={(event) => setMemberTask(event.target.value)}
                    placeholder={t("groupChat.addMemberTaskPlaceholder")}
                    rows={2}
                  />
                  <button
                    type="submit"
                    className="gc-primary"
                    disabled={addingMember || memberLoading || !memberProfile || !memberTask.trim()}
                  >
                    {addingMember ? "…" : t("groupChat.addMemberSubmit")}
                  </button>
                  <button
                    type="button"
                    className="gc-plan-cancel"
                    onClick={() => {
                      setShowAddMember(false);
                      setMemberTask("");
                    }}
                  >
                    {t("groupChat.addMemberCancel")}
                  </button>
                </div>
              </form>
            )}

            <div className="gc-timeline" role="log" aria-live="polite">
              <div className="gc-day-divider"><span>{t("groupChat.today")}</span></div>
              {detail.lines.length === 0 && <div className="gc-muted gc-timeline-empty">{t("groupChat.noMessages")}</div>}
              {detail.lines.map((line) => (
                <MessageBubble
                  key={line.id}
                  line={line}
                  speaker={speakers.get(line.authorId)}
                  target={line.targetAuthorId ? speakers.get(line.targetAuthorId) : undefined}
                  locale={locale}
                  t={t}
                  onOpenSession={onOpenSession}
                />
              ))}
              {isActiveActivity(activity.state) && (
                <ActivityBubble activity={activity} speaker={commander} t={t} />
              )}
              <div ref={bottomRef} />
            </div>

            {grillQuestions.length > 0 && (
              <div className="gc-plan-host">
                <div className="orch-grill">
                  <div className="orch-grill-title">{t("groupChat.grillTitle")}</div>
                  <ul className="orch-grill-questions">
                    {grillQuestions.map((question, index) => <li key={index}>{question}</li>)}
                  </ul>
                  <textarea
                    className="orch-stages"
                    value={grillAnswers}
                    onChange={(e) => setGrillAnswers(e.target.value)}
                    placeholder={t("groupChat.grillPlaceholder")}
                    rows={3}
                  />
                  <div className="orch-grill-actions">
                    <button type="button" className="gc-plan-btn" onClick={() => void makePlan()} disabled={planning}>
                      {planning ? "…" : t("groupChat.grillContinue")}
                    </button>
                    <button
                      type="button"
                      className="gc-plan-cancel"
                      onClick={() => {
                        setGrillQuestions([]);
                        setGrillAnswers("");
                        setGrillGoal("");
                      }}
                    >
                      {t("groupChat.grillCancel")}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {plan && (
              <div className="gc-plan-host">
                <DispatchPlanCard
                  key={planSeq}
                  plan={plan}
                  groupId={activeId ?? undefined}
                  onDone={() => {
                    setPlan(null);
                    void loadDetail(activeId);
                    void loadGroups();
                  }}
                />
              </div>
            )}

            {quote && (
              <div className="gc-quote-chip">
                <span>{t("groupChat.quoteChip")}: {quote.name}</span>
                <button type="button" className="gc-quote-remove" onClick={() => setQuote(null)} title={t("groupChat.quoteRemove")}>×</button>
              </div>
            )}
            {quoteOpen && (
              <div className="gc-quote-picker">
                {groups
                  .filter((group) => group.rootId !== activeId)
                  .slice(0, 8)
                  .map((group) => (
                    <button
                      key={group.rootId}
                      type="button"
                      className="gc-quote-option"
                      onClick={() => {
                        setQuote({ rootId: group.rootId, name: group.name });
                        setQuoteOpen(false);
                      }}
                    >
                      {group.name}
                    </button>
                  ))}
                {groups.filter((group) => group.rootId !== activeId).length === 0 && (
                  <div className="gc-muted">{t("groupChat.quoteEmpty")}</div>
                )}
              </div>
            )}
            <div className="gc-mention-hint">{t("groupChat.mentionHint")}</div>
            {(error || deleteError) && <div className="gc-error">{error || deleteError}</div>}
            <form className="gc-composer" onSubmit={(e) => void send(e)}>
              <div className="gc-composer-tools">
                <button
                  type="button"
                  className="gc-plan-btn"
                  onClick={() => setQuoteOpen((v) => !v)}
                  title={t("groupChat.quoteHint")}
                >
                  {t("groupChat.quote")}
                </button>
                <button
                  type="button"
                  className="gc-plan-btn"
                  onClick={() => void makePlan()}
                  disabled={planning || sending}
                  title={t("groupChat.planButtonHint")}
                >
                  {planning ? "…" : t("groupChat.planButton")}
                </button>
              </div>
              <div className="gc-composer-row">
              <textarea
                ref={composerRef}
                className="gc-composer-input"
                value={draft}
                onChange={(e) => {
                  const next = e.target.value;
                  setDraft(next);
                  const query = /^@([^\s@]*)$/.exec(next.trimStart());
                  setMentionOpen(query !== null);
                  setMentionIndex(0);
                }}
                onBlur={() => setMentionOpen(false)}
                onKeyDown={(e) => {
                  if (showMentionMenu) {
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      setMentionIndex((index) => {
                        const step = e.key === "ArrowDown" ? 1 : -1;
                        return (index + step + mentionMatches.length) % mentionMatches.length;
                      });
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setMentionOpen(false);
                      return;
                    }
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      const member = mentionMatches[mentionIndex] ?? mentionMatches[0];
                      if (member) chooseMention(member);
                      return;
                    }
                  }
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
                placeholder={t("groupChat.composerPlaceholder")}
                rows={2}
                role="combobox"
                aria-expanded={showMentionMenu}
                aria-controls={showMentionMenu ? "group-chat-mention-menu" : undefined}
                aria-autocomplete="list"
              />
              {showMentionMenu && (
                <div id="group-chat-mention-menu" className="gc-mention-menu" role="listbox" aria-label={t("groupChat.mentionPick")}>
                  {mentionMatches.map((member, index) => (
                    <button
                      key={member.id}
                      type="button"
                      role="option"
                      aria-selected={index === mentionIndex}
                      className={`gc-mention-option${index === mentionIndex ? " is-active" : ""}`}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        chooseMention(member);
                      }}
                      onMouseEnter={() => setMentionIndex(index)}
                    >
                      <AgentAvatar speaker={member} size={24} />
                      <span className="gc-mention-copy">
                        <span className="gc-mention-name">@{displayName(member, t)}</span>
                        <span className="gc-mention-role">
                          {member.profile ? `${roleLabel(member.role, t)} · ${member.profile}` : roleLabel(member.role, t)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
                <button type="submit" className="gc-primary gc-send" disabled={sending || !draft.trim()}>
                  {sending ? "…" : t("groupChat.send")}
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </section>
    {deleteTarget && createPortal(
      <ChatConfirmDialog
        title={t("consoleDelete.groupTitle")}
        subject={deleteTarget.name}
        body={t("consoleDelete.groupBody")}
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
        onConfirm={() => { void deleteGroup(deleteTarget); }}
      />,
      document.body,
    )}
    </>
  );
}

type Translator = (key: string) => string;

function displayName(speaker: ChatSpeaker | undefined, t: Translator): string {
  if (!speaker) return "?";
  if (speaker.id === "me") return t("groupChat.me");
  if (speaker.role === "commander") return "pi";
  return speaker.name;
}

function roleLabel(role: ChatSpeaker["role"], t: Translator): string {
  if (role === "commander") return t("groupChat.roleCommander");
  if (role === "member") return t("groupChat.roleMember");
  if (role === "user") return t("groupChat.me");
  return t("groupChat.roleSystem");
}

function formatTime(ms: number, locale: string): string {
  try {
    return new Date(ms).toLocaleTimeString(locale === "zh-CN" ? "zh-CN" : locale === "zh-TW" ? "zh-TW" : "en-US", {
      hour: "2-digit", minute: "2-digit",
    });
  } catch {
    return "";
  }
}

/** 时间线末尾的状态气泡：像微信「对方正在输入」，只显示当前在做什么。 */
function ActivityBubble({ activity, speaker, t }: {
  activity: { state: AgentActivity; toolName?: string };
  speaker: ChatSpeaker | undefined;
  t: Translator;
}) {
  const label = activity.state === "awaiting"
    ? t("groupChat.activity.awaiting")
    : activity.state === "replying"
      ? t("groupChat.activity.replying")
      : activity.state === "tool"
        ? `${t("groupChat.activity.tool")}${activity.toolName ? ` ${activity.toolName}` : ""}…`
        : t("groupChat.activity.thinking");
  return (
    <div className="gc-activity" role="status" aria-live="polite">
      <AgentAvatar speaker={speaker} size={26} className="gc-bubble-avatar" />
      <div className={activity.state === "awaiting" ? "gc-activity-bubble is-awaiting" : "gc-activity-bubble"}>
        <span className="gc-activity-text">{label}</span>
        {activity.state !== "awaiting" && (
          <span className="gc-activity-dots" aria-hidden="true"><i /><i /><i /></span>
        )}
      </div>
    </div>
  );
}

function MessageBubble({ line, speaker, target, locale, t, onOpenSession }: {
  line: ChatLine;
  speaker: ChatSpeaker | undefined;
  target: ChatSpeaker | undefined;
  locale: string;
  t: Translator;
  onOpenSession: (sessionId: string) => void;
}) {
  const mine = line.authorId === "me";
  const system = line.kind === "system" || line.kind === "event";
  const tool = line.kind === "tool";
  const name = displayName(speaker, t);
  const color = speaker?.color ?? "var(--text-dim)";

  if (system) {
    return (
      <div className="gc-system-line">
        <span>{line.text}</span>
      </div>
    );
  }

  return (
    <div className={mine ? "gc-row gc-row-mine" : "gc-row"}>
      {!mine && (
        <AgentAvatar
          speaker={speaker}
          size={34}
          className="gc-bubble-avatar"
          onClick={speaker && speaker.id !== "me" && !speaker.id.startsWith("ext:")
            ? () => onOpenSession(speaker.id)
            : undefined}
          title={name}
        />
      )}
      <div className="gc-bubble-wrap">
        <div className="gc-bubble-meta">
          <span className="gc-bubble-name" style={{ color }}>
            {name}
            {speaker?.role === "commander" && <span className="gc-role-tag">{t("groupChat.roleCommander")}</span>}
          </span>
          <span className="gc-bubble-time">{formatTime(line.time, locale)}</span>
        </div>
        <div className={mine ? "gc-bubble is-mine" : tool ? "gc-bubble is-tool" : "gc-bubble"}>
          {line.targetAuthorId && target && (
            <span className="gc-mention" style={{ color: target.color }}>@{displayName(target, t)} </span>
          )}
          {tool && <span className="gc-tool-mark" title={line.toolName}>⚙</span>}
          <span className="gc-bubble-text">{line.text}</span>
          {line.isError && <span className="gc-error-mark" title={t("groupChat.toolError")}>!</span>}
        </div>
        {line.external ? (
          <span className="gc-external-tag">{t("groupChat.externalAgent")}</span>
        ) : !mine && speaker?.role === "member" ? (
          <button type="button" className="gc-open-source" onClick={() => onOpenSession(line.sessionId)}>
            {t("groupChat.openSource")}
          </button>
        ) : null}
      </div>
      {mine && <AgentAvatar speaker={speaker} size={34} className="gc-bubble-avatar" />}
    </div>
  );
}
