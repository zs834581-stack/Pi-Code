/**
 * 群聊合并纯逻辑（无 I/O）：把多个会话里的 AgentMessage 转成统一的
 * "聊天气泡行"，再按时间合并成一条时间线。
 *
 * 用途：微信式群聊视图里，主 Agent（群主）、用户（我）和多个子 Agent
 * 各司其职发言，全部收敛到一条对话流。本模块只做确定性转换与排序，
 * 会话读取 / 角色归属在 group-chat-service.ts 里注入。
 */

import type { AgentMessage } from "./types.ts";

/** 发言人在群里的身份。 */
export type ChatSpeakerRole = "user" | "commander" | "member" | "system";

/** 一行气泡的类型。 */
export type ChatLineKind = "message" | "tool" | "system" | "event";

/** 群成员（头像 + 身份）。 */
export interface ChatSpeaker {
  id: string;
  name: string;
  role: ChatSpeakerRole;
  profile?: string;
  color: string;
  initials: string;
}

/** 一条合并后的聊天气泡。 */
export interface ChatLine {
  id: string;
  /** 来源会话 id，点击可跳到原会话。 */
  sessionId: string;
  /** 发言人 id（= ChatSpeaker.id）。 */
  authorId: string;
  /** 毫秒时间戳，用于排序。 */
  time: number;
  kind: ChatLineKind;
  text: string;
  toolName?: string;
  isError?: boolean;
  /** @某人：子 Agent 收到的派发任务会标记目标成员。 */
  targetAuthorId?: string;
  /** 来自外部 CLI Agent（无 pi 会话，不能"打开会话"）。 */
  external?: boolean;
}

/** 提取时的上下文：由 service 决定角色归属与时间兜底。 */
export interface ExtractOptions {
  sessionId: string;
  authorId: string;
  role: ChatSpeakerRole;
  /** 该消息的时间戳（毫秒）；消息自带 timestamp 缺失时用它兜底。 */
  time: number;
  /** 消息在会话里的序号，保证 id 稳定唯一。 */
  index: number;
  targetAuthorId?: string;
}

const MAX_TEXT = 6000;
const MAX_TOOL_INPUT = 200;

const COLOR_PALETTE: readonly string[] = [
  "#5b8def", "#e06c75", "#61afef", "#98c379",
  "#c678dd", "#e5c07b", "#56b6c2", "#d19a66",
];

const INTERNAL_CUSTOM_TYPES: readonly string[] = ["rsi", "usage", "subagent", "pi-web:subagent"];

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** content（字符串或 block 数组）→ 纯文本。图片以占位符表示。 */
export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const record = block as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
      else if (record.type === "image") parts.push("[图片]");
    }
    return parts.join("\n");
  }
  return "";
}

/** toolCall.input → 单行摘要，避免群聊被大段 JSON 淹没。 */
export function toolInputSummary(input: unknown): string {
  if (input === undefined || input === null) return "";
  try {
    return truncate(JSON.stringify(input), MAX_TOOL_INPUT);
  } catch {
    return "";
  }
}

/** 稳定配色：同一 sessionId 永远同一颜色。 */
export function colorForSpeaker(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) | 0;
  return COLOR_PALETTE[Math.abs(hash) % COLOR_PALETTE.length];
}

/** 群名片里的头像文字：中文取首字，英文取首字母（最多两位）。 */
export function initialsFor(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = trimmed[0];
  if (/[a-zA-Z]/.test(first)) {
    const words = trimmed.split(/[\s_-]+/).filter(Boolean);
    return words.length > 1
      ? `${words[0][0]}${words[1][0]}`.toUpperCase()
      : first.toUpperCase();
  }
  return first;
}

/** 内部事件（自定义 meta / 状态 / usage）不进入群聊。 */
export function isInternalMessage(message: AgentMessage): boolean {
  if (message.role !== "custom") return false;
  const custom = message as { customType?: string; display?: boolean };
  if (custom.display === false) return true;
  const type = (custom.customType ?? "").toLowerCase();
  return INTERNAL_CUSTOM_TYPES.some((prefix) => type.includes(prefix));
}

function makeLine(opts: ExtractOptions, out: ChatLine[], kind: ChatLineKind, text: string, extra?: Partial<ChatLine>): void {
  const clean = truncate(text.trim(), MAX_TEXT);
  if (!clean) return;
  out.push({
    id: `${opts.sessionId}:${opts.index}:${kind}:${out.length}`,
    sessionId: opts.sessionId,
    authorId: opts.authorId,
    time: opts.time,
    kind,
    text: clean,
    ...(extra ?? {}),
  });
}

/** 一条 AgentMessage → 零到多条气泡行（assistant 可能含文本 + 多次工具调用）。 */
export function extractChatLines(message: AgentMessage, opts: ExtractOptions): ChatLine[] {
  if (isInternalMessage(message)) return [];
  const out: ChatLine[] = [];
  const time = typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
    ? message.timestamp
    : opts.time;

  switch (message.role) {
    case "user": {
      const text = contentToText((message as { content?: unknown }).content);
      makeLine({ ...opts, time }, out, "message", text, opts.targetAuthorId ? { targetAuthorId: opts.targetAuthorId } : undefined);
      break;
    }
    case "assistant": {
      const assistant = message as unknown as {
        content?: Array<Record<string, unknown>>;
        errorMessage?: string;
      };
      const texts: string[] = [];
      for (const block of assistant.content ?? []) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
        else if (block.type === "image") texts.push("[图片]");
        else if (block.type === "toolCall") {
          const toolName = typeof block.toolName === "string" ? block.toolName : "tool";
          const summary = toolInputSummary(block.input);
          makeLine({ ...opts, time }, out, "tool", summary ? `${toolName} ${summary}` : toolName, { toolName });
        }
        // thinking 不进入群聊：群成员看的是结论，不是彼此的思考链。
      }
      const body = texts.join("\n").trim() || (assistant.errorMessage ? `⚠ ${assistant.errorMessage}` : "");
      makeLine({ ...opts, time }, out, "message", body);
      break;
    }
    case "toolResult": {
      const result = message as { toolName?: string; content?: unknown; isError?: boolean };
      const text = contentToText(result.content) || (result.isError ? "工具执行失败" : "工具返回为空");
      makeLine({ ...opts, time }, out, "tool", text, {
        ...(result.toolName ? { toolName: result.toolName } : {}),
        ...(result.isError ? { isError: true } : {}),
      });
      break;
    }
    case "bashExecution": {
      const bash = message as { command?: string; output?: string; exitCode?: number };
      const text = `$ ${bash.command ?? ""}${bash.output ? `\n${bash.output}` : ""}`;
      makeLine({ ...opts, time }, out, "tool", text, {
        toolName: "bash",
        isError: typeof bash.exitCode === "number" && bash.exitCode !== 0,
      });
      break;
    }
    case "custom": {
      // display !== false 的 custom 是给用户看的事件，用系统气泡承载。
      const custom = message as { content?: unknown };
      const text = contentToText(custom.content);
      makeLine({ ...opts, time }, out, "system", text);
      break;
    }
    default:
      break;
  }
  return out;
}

/** 多会话气泡按时间合并；时间相同用 id 保证顺序确定、可复现。 */
export function mergeChatLines(groups: readonly (readonly ChatLine[])[]): ChatLine[] {
  const seen = new Set<string>();
  const all: ChatLine[] = [];
  for (const group of groups) {
    for (const line of group) {
      if (seen.has(line.id)) continue;
      seen.add(line.id);
      all.push(line);
    }
  }
  return all.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
}

/** 群里只保留最近 N 条，避免一次请求把整个历史拉爆。 */
export function tailChatLines(lines: readonly ChatLine[], limit: number): ChatLine[] {
  if (limit <= 0) return [...lines];
  return lines.slice(Math.max(0, lines.length - limit));
}
