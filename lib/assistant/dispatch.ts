/** Route inbound IM messages into the local pi agent and send the reply back. */
import { defaultAgentDir } from "../agent-dir.ts";
import { chatWorkspaceDir } from "../chat-workspace.ts";
import { readAssistantConfig, writeAssistantConfig } from "./store.ts";
import type { AssistantChannelId, InboundMessage } from "./types.ts";

const REPLY_TIMEOUT_MS = 15 * 60 * 1000;
const queued = new Map<string, Promise<void>>();

function localOrigin(): string {
  return `http://127.0.0.1:${process.env.PORT || "30141"}`;
}

function sessionKey(channel: AssistantChannelId, peerId: string): string {
  return `${channel}:${peerId}`;
}

function isAllowed(allowFrom: string[], peerId: string): boolean {
  return allowFrom.length === 0 || allowFrom.includes(peerId);
}

/** pi's AssistantMessage.content is either a string or an array of content blocks. */
function messageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: string; text: string } =>
      Boolean(block) && typeof block === "object"
      && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/**
 * Consume the local SSE event stream until `agent_end`, returning the last
 * assistant text from this run. A reply is only sent once the agent is done,
 * which avoids flooding IM with tool-call fragments.
 */
async function collectReply(sessionId: string, signal: AbortSignal): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${localOrigin()}/api/agent/${encodeURIComponent(sessionId)}/events?holder=assistant`, {
      signal,
      headers: { Accept: "text/event-stream" },
    });
  } catch (error) {
    if (signal.aborted) return "";
    throw error;
  }
  if (!response.ok || !response.body) {
    throw Object.assign(new Error(`Event stream HTTP ${response.status}`), { status: response.status });
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let lastAssistant = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split: number;
      while ((split = buffer.indexOf("\n\n")) >= 0) {
        const chunk = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        const data = chunk.split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n");
        if (!data) continue;
        let event: { type?: string; message?: unknown };
        try { event = JSON.parse(data); } catch { continue; }
        if (event.type === "message_end"
          && event.message && typeof event.message === "object"
          && (event.message as { role?: unknown }).role === "assistant") {
          const text = messageText(event.message);
          if (text) lastAssistant = text;
        }
        if (event.type === "agent_end") return lastAssistant;
      }
    }
  } catch (error) {
    if (signal.aborted) return lastAssistant;
    throw error;
  } finally {
    reader.releaseLock();
  }
  return lastAssistant;
}

async function postCommand(path: string, body: Record<string, unknown>): Promise<{ sessionId?: string }> {
  const response = await fetch(`${localOrigin()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({})) as { error?: string; sessionId?: string };
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

async function handleInbound(msg: InboundMessage): Promise<void> {
  const config = readAssistantConfig();
  const channel = config.channels[msg.channel];
  if (!channel?.enabled) return;
  if (!isAllowed(channel.allowFrom, msg.peerId)) return;
  const text = msg.text.trim();
  if (!text) return;

  const key = sessionKey(msg.channel, msg.peerId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPLY_TIMEOUT_MS);
  try {
    let sessionId: string | undefined = config.sessions[key];
    let replyPromise: Promise<string> | null = null;
    if (sessionId) {
      try {
        replyPromise = collectReply(sessionId, controller.signal);
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
        delete config.sessions[key];
        sessionId = undefined;
      }
    }
    if (sessionId && replyPromise) {
      await postCommand(`/api/agent/${encodeURIComponent(sessionId)}`, { type: "prompt", message: text });
    } else {
      // Start the stream after creating the session would race with the first
      // prompt; create a bare session first, then attach the stream.
      const created = await postCommand("/api/agent/new", {
        cwd: chatWorkspaceDir(defaultAgentDir()),
        type: "ensure_session",
      });
      if (!created.sessionId) throw new Error("Session creation returned no id");
      sessionId = created.sessionId;
      replyPromise = collectReply(sessionId, controller.signal);
      await postCommand(`/api/agent/${encodeURIComponent(sessionId)}`, { type: "prompt", message: text });
    }
    const reply = await replyPromise;
    if (reply) {
      config.sessions[key] = sessionId;
      writeAssistantConfig(config);
      await msg.reply(reply);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[assistant:${msg.channel}] dispatch failed:`, detail);
    try { await msg.reply(`处理失败：${detail.slice(0, 300)}`); } catch { /* channel may be gone */ }
  } finally {
    clearTimeout(timer);
  }
}

/** Serialize messages from the same peer so concurrent prompts cannot interleave replies. */
export function dispatchInbound(msg: InboundMessage): Promise<void> {
  const key = sessionKey(msg.channel, msg.peerId);
  const previous = queued.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => handleInbound(msg));
  queued.set(key, next);
  void next.finally(() => {
    if (queued.get(key) === next) queued.delete(key);
  });
  return next;
}
