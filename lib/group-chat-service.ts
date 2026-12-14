/**
 * 群聊服务层：把一个会话 family（主会话 + 若干子 Agent）组装成
 * "微信群"式的一条对话流。
 *
 * 角色约定（对齐"人只给主 Agent 下任务、主 Agent 自主派发"）：
 *   - 主会话里的 user 消息 → "我"（人）
 *   - 主会话里的 assistant / 工具调用 → 群主（主 Agent，含它自主派发的动作）
 *   - 子 Agent 会话里的 user 消息 → 群主 @该成员（派发任务）
 *   - 子 Agent 会话里的 assistant / 工具 / 命令 → 该成员本人
 */

import { statSync } from "node:fs";
import { buildSessionContext, readSessionTailEntries } from "./session-reader.ts";
import { listExternalRuns } from "./external-agent-runner.ts";
import { listSessionsForPolling } from "./session-list-polling.ts";
import { isGroupRootSession } from "./group-root-meta.ts";
import { listSessionFamilies, type SessionFamily } from "./session-family.ts";
import {
  colorForSpeaker,
  extractChatLines,
  initialsFor,
  mergeChatLines,
  tailChatLines,
  type ChatLine,
  type ChatSpeaker,
} from "./group-chat.ts";
import type { AgentMessage, SessionEntry, SessionInfo, SubagentSessionStatus } from "./types.ts";

export const ME_ID = "me";

export interface ChatGroupSummary {
  rootId: string;
  name: string;
  cwd: string;
  modified: string;
  status: SubagentSessionStatus | "idle";
  /** 主会话正在等用户确认（工具审批/提问）；可与 idle 同时成立。 */
  awaiting: boolean;
  members: ChatSpeaker[];
  messageCount: number;
  /** 群里最后一条可见消息，供会话列表预览。 */
  lastMessage: string;
}

export interface ChatGroupDetail extends ChatGroupSummary {
  lines: ChatLine[];
  generatedAt: string;
}

export interface GroupChatData {
  groups: ChatGroupSummary[];
  generatedAt: string;
}

export interface GroupChatDeps {
  listSessions(): Promise<readonly SessionInfo[]>;
  /** 只读尾部窗口；maxBytes 由列表/详情的 tail 大小决定。 */
  readEntries(path: string, maxBytes?: number): readonly SessionEntry[];
  /** 主会话活动：是否在跑、是否在等用户确认。缺省视为不在跑。 */
  getRootActivity?(rootId: string): { running: boolean; awaiting: boolean };
  /** 由 entries 还原该会话当前分支的消息数组；tail 限制读取条数。 */
  buildMessages(entries: readonly SessionEntry[], sessionId: string, tail?: number): readonly AgentMessage[];
  getLiveStatus?(sessionId: string): SubagentSessionStatus | undefined;
  /** 某群主下启动过的外部 Agent 运行。 */
  listExternalRuns?(rootId: string): ExternalChatRun[];
}

const DEFAULT_TAIL_PER_SESSION = 200;
const DEFAULT_TAIL_TOTAL = 600;

function baseTime(session: Pick<SessionInfo, "created" | "modified">): number {
  const value = Date.parse(session.modified || session.created);
  return Number.isFinite(value) ? value : 0;
}

function memberName(session: SessionInfo): string {
  const relation = session.relation;
  if (relation?.kind === "subagent") {
    return relation.description || session.name || relation.profile;
  }
  return session.name || session.firstMessage || session.id;
}

/** 一次外部 Agent 运行的最小投影（避免把 runner 的 I/O 类型带进纯逻辑）。 */
export interface ExternalChatRun {
  id: string;
  agent: string;
  displayName: string;
  task: string;
  status: string;
  createdAt: string;
  finishedAt?: string;
  output?: string;
  error?: string;
}

/** 群成员：我 + 群主 + 各子 Agent + 外部 Agent。顺序稳定，UI 头像用它取名字。 */
export function buildSpeakers(family: SessionFamily, externalRuns: readonly ExternalChatRun[] = []): ChatSpeaker[] {
  const members: ChatSpeaker[] = [
    {
      id: ME_ID,
      name: "me",
      role: "user",
      color: colorForSpeaker(ME_ID),
      initials: "我",
    },
    {
      // 主 Agent 唯一：就是 pi 主会话。会话标题只作群名，不改变它的身份。
      id: family.root.id,
      name: "pi",
      role: "commander",
      color: colorForSpeaker(family.root.id),
      initials: "π",
    },
  ];
  for (const sub of family.subagents) {
    if (sub.relation?.kind !== "subagent") continue;
    const name = memberName(sub);
    members.push({
      id: sub.id,
      name,
      role: "member",
      profile: sub.relation.profile,
      color: colorForSpeaker(sub.id),
      initials: initialsFor(name),
    });
  }
  // 外部 Agent 按 agent 去重成一个成员（同一次群里的多次运行共用一张名片）。
  const externalNames = new Map<string, string>();
  for (const run of externalRuns) {
    if (!externalNames.has(run.agent)) externalNames.set(run.agent, run.displayName || run.agent);
  }
  for (const [agent, displayName] of externalNames) {
    const id = `ext:${agent}`;
    if (members.some((member) => member.id === id)) continue;
    members.push({
      id,
      name: displayName,
      role: "member",
      profile: `ext:${agent}`,
      color: colorForSpeaker(id),
      initials: initialsFor(displayName),
    });
  }
  return members;
}

/** 从一条会话的消息里提取气泡，authorId 由该会话在群里的角色决定。 */
function linesForSession(
  session: SessionInfo,
  messages: readonly AgentMessage[],
  role: "commander-root" | "subagent",
): ChatLine[][] {
  const groups: ChatLine[][] = [];
  const fallback = baseTime(session);
  messages.forEach((message, index) => {
    const asUser = message.role === "user";
    // 编排根会话的物化提示是技术噪音，不该在群里显示成"我"说的话。
    if (role === "commander-root" && asUser && isOrchestrationRootNotice(message)) return;
    let authorId: string;
    let speakerRole: ChatSpeaker["role"];
    let targetAuthorId: string | undefined;
    if (role === "commander-root") {
      authorId = asUser ? ME_ID : session.id;
      speakerRole = asUser ? "user" : "commander";
    } else {
      // 子会话里的 user 是主 Agent 派发的任务：算群主发言并 @该成员。
      authorId = asUser ? familyCommanderId(session) : session.id;
      speakerRole = asUser ? "commander" : "member";
      if (asUser) targetAuthorId = session.id;
    }
    const lines = extractChatLines(message, {
      sessionId: session.id,
      authorId,
      role: speakerRole,
      time: fallback + index,
      index,
      ...(targetAuthorId ? { targetAuthorId } : {}),
    });
    if (lines.length > 0) groups.push(lines);
  });
  return groups;
}

/** 编排根会话用于落盘的提示文本，不是用户发言。 */
function isOrchestrationRootNotice(message: AgentMessage): boolean {
  const content = (message as { content?: unknown }).content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((block) => (block as { text?: string }).text ?? "").join("")
      : "";
  return text.trimStart().startsWith("[orchestration root]");
}

/** 子会话的父 id（群主）：从 relation 取，缺失时回退到 parentSessionId。 */
function familyCommanderId(session: SessionInfo): string {
  const relation = session.relation;
  if (relation?.kind === "subagent") return relation.parentSessionId;
  return session.parentSessionId || session.id;
}

function groupStatus(
  family: SessionFamily,
  deps: Pick<GroupChatDeps, "getLiveStatus" | "getRootActivity">,
  externalRuns: readonly { status: string }[] = [],
): ChatGroupSummary["status"] {
  // 主会话自己在生成回复时也必须算 running：否则群聊看不到主 Agent 在工作。
  if (deps.getRootActivity?.(family.root.id)?.running) return "running";
  for (const sub of family.subagents) {
    if (sub.relation?.kind !== "subagent") continue;
    const status = deps.getLiveStatus?.(sub.id) ?? sub.relation.status;
    if (status === "running" || status === "queued" || status === "starting") return "running";
  }
  // 外部 Agent 运行时，群也处于忙碌状态。
  if (externalRuns.some((run) => run.status === "running" || run.status === "queued")) return "running";
  return "idle";
}

/**
 * 纯组装：由 family + 各会话消息映射生成群详情。可单测，无 I/O。
 */
export function assembleGroupChat(
  family: SessionFamily,
  messagesBySession: ReadonlyMap<string, readonly AgentMessage[]>,
  deps: Pick<GroupChatDeps, "getLiveStatus" | "getRootActivity"> = {},
  limits: { tailPerSession?: number; tailTotal?: number } = {},
  externalRuns: readonly ExternalChatRun[] = [],
): ChatGroupDetail {
  const perSession = limits.tailPerSession ?? DEFAULT_TAIL_PER_SESSION;
  const total = limits.tailTotal ?? DEFAULT_TAIL_TOTAL;
  const groups: ChatLine[][] = [];

  const rootMessages = messagesBySession.get(family.root.id) ?? [];
  groups.push(...linesForSession(family.root, tailMessages(rootMessages, perSession), "commander-root"));

  for (const sub of family.subagents) {
    if (sub.relation?.kind !== "subagent") continue;
    const messages = messagesBySession.get(sub.id) ?? [];
    groups.push(...linesForSession(sub, tailMessages(messages, perSession), "subagent"));
  }

  // 外部 Agent 运行：群主派发任务 + Agent 产出结果，各成一条气泡。
  for (const run of externalRuns) {
    const agentId = `ext:${run.agent}`;
    const start = Date.parse(run.createdAt) || 0;
    groups.push([{
      id: `${run.id}:task`,
      sessionId: run.id,
      authorId: family.root.id,
      time: start,
      kind: "message",
      text: run.task,
      targetAuthorId: agentId,
    }]);
    const resultText = run.output?.trim() || run.error?.trim();
    if (resultText) {
      groups.push([{
        id: `${run.id}:result`,
        sessionId: run.id,
        authorId: agentId,
        time: (Date.parse(run.finishedAt ?? run.createdAt) || start) + 1,
        kind: "message",
        text: resultText,
        ...(run.status === "failed" ? { isError: true } : {}),
        external: true,
      }]);
    }
  }

  const lines = tailChatLines(mergeChatLines(groups), total);
  const speakers = buildSpeakers(family, externalRuns);
  const speakerIds = new Set(speakers.map((speaker) => speaker.id));
  const visible = lines.filter((line) => speakerIds.has(line.authorId));
  const last = visible.at(-1);
  // 外部 run 在群里是一条"派发"气泡 + 一条"结果"气泡（有输出时），计数要与气泡数一致。
  const externalLineCount = externalRuns.reduce(
    (sum, run) => sum + 1 + (run.output?.trim() || run.error?.trim() ? 1 : 0),
    0,
  );
  const messageCount = family.root.messageCount
    + family.subagents.reduce((sum, sub) => sum + (sub.messageCount ?? 0), 0)
    + externalLineCount;

  return {
    rootId: family.root.id,
    name: memberName(family.root) || family.root.id,
    cwd: family.root.cwd,
    modified: family.latestModified,
    status: groupStatus(family, deps, externalRuns),
    awaiting: deps.getRootActivity?.(family.root.id)?.awaiting ?? false,
    members: speakers,
    messageCount,
    lastMessage: last ? (last.text.length > 80 ? `${last.text.slice(0, 79)}…` : last.text) : "",
    lines,
    generatedAt: new Date().toISOString(),
  };
}

function tailMessages(messages: readonly AgentMessage[], limit: number): readonly AgentMessage[] {
  return messages.length > limit ? messages.slice(messages.length - limit) : messages;
}

/**
 * 群聊列表/详情每 3 秒轮询一次；消息只取尾部，整份 JSONL 反序列化没有必要。
 * 按 size+mtime 缓存窗口内的解析结果，文件被 Agent 写过后自动失效。
 */
const GROUP_TAIL_CACHE_LIMIT = 128;
const groupTailCache = new Map<string, { fingerprint: string; entries: readonly SessionEntry[] }>();

function readGroupEntries(path: string, maxBytes: number): readonly SessionEntry[] {
  // 列表(preview) 与详情用不同的窗口大小，必须分开缓存。
  const key = `${path}\u0000${maxBytes}`;
  let fingerprint = "";
  try {
    const stats = statSync(path);
    fingerprint = `${stats.size}:${stats.mtimeMs}`;
  } catch {
    groupTailCache.delete(key);
    return [];
  }
  const cached = groupTailCache.get(key);
  if (cached?.fingerprint === fingerprint) return cached.entries;
  try {
    const entries = readSessionTailEntries(path, maxBytes);
    groupTailCache.set(key, { fingerprint, entries });
    if (groupTailCache.size > GROUP_TAIL_CACHE_LIMIT) {
      const oldest = groupTailCache.keys().next().value;
      if (oldest !== undefined) groupTailCache.delete(oldest);
    }
    return entries;
  } catch {
    groupTailCache.delete(key);
    return [];
  }
}

/** 生产依赖：磁盘会话 + 服务端上下文还原。 */
export function productionGroupChatDeps(): GroupChatDeps {
  return {
    listSessions: () => listSessionsForPolling(),
    readEntries: (path, maxBytes) => readGroupEntries(path, maxBytes ?? 2 * 1024 * 1024),
    buildMessages: (entries, sessionId, tail = DEFAULT_TAIL_PER_SESSION) => buildSessionContext(entries as never, undefined, {
      tail,
      wholeTurns: true,
      sessionId,
    }).messages,
    listExternalRuns: (rootId) => {
      return listExternalRuns(rootId).map((run) => ({
        id: run.id,
        agent: run.agent,
        displayName: run.displayName,
        task: run.task,
        status: run.status,
        createdAt: run.createdAt,
        ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
        ...(run.output ? { output: run.output } : {}),
        ...(run.error ? { error: run.error } : {}),
      }));
    },
  };
}

/** 列出所有可作为"群"的家庭：有子 Agent，或由群聊 UI 创建、还没成员的根会话。 */
export async function listGroupChats(deps: GroupChatDeps): Promise<GroupChatData> {
  const families = listSessionFamilies(await deps.listSessions());
  const groups: ChatGroupSummary[] = [];
  for (const family of families) {
    const hasSubagent = family.subagents.some((sub) => sub.relation?.kind === "subagent");
    if (!hasSubagent && !isGroupRootSession(family.root)) continue;
    // 列表只需要预览：每个会话只读最近 3 条，总保留 3 条。
    const detail = await loadGroupChat(family.root.id, deps, families, { tailPerSession: 3, tailTotal: 3 });
    if (!detail) continue;
    groups.push({
      rootId: detail.rootId,
      name: detail.name,
      cwd: detail.cwd,
      modified: detail.modified,
      status: detail.status,
      awaiting: detail.awaiting,
      members: detail.members,
      messageCount: detail.messageCount,
      lastMessage: detail.lastMessage,
    });
  }
  return { groups, generatedAt: new Date().toISOString() };
}

/** 按 rootId 读一个群；families 可选，避免与 list 重复扫描。 */
export async function loadGroupChat(
  rootId: string,
  deps: GroupChatDeps,
  families?: readonly SessionFamily[],
  limits: { tailPerSession?: number; tailTotal?: number } = {},
): Promise<ChatGroupDetail | null> {
  const resolved = families ?? listSessionFamilies(await deps.listSessions());
  const family = resolved.find((item) => item.root.id === rootId);
  if (!family) return null;

  const messagesBySession = new Map<string, readonly AgentMessage[]>();
  const sessionIds = [family.root.id, ...family.subagents
    .filter((sub) => sub.relation?.kind === "subagent")
    .map((sub) => sub.id)];
  // 只保留群成员会话的消息：side chat 从不进入群聊，没必要为它读磁盘。
  const allowed = new Set(sessionIds);
  // 列表预览只要 3 条，详情默认 200 条；尾部窗口跟着 tail 走。
  const tailBytes = (limits.tailPerSession ?? DEFAULT_TAIL_PER_SESSION) <= 3
    ? 256 * 1024
    : 2 * 1024 * 1024;
  for (const session of [family.root, ...family.subagents]) {
    if (!allowed.has(session.id)) continue;
    const entries = deps.readEntries(session.path, tailBytes);
    messagesBySession.set(session.id, deps.buildMessages(entries, session.id, limits.tailPerSession));
  }
  const externalRuns = deps.listExternalRuns?.(rootId) ?? [];
  return assembleGroupChat(family, messagesBySession, deps, limits, externalRuns);
}
