import assert from "node:assert/strict";
import { test } from "node:test";
import {
  colorForSpeaker,
  contentToText,
  extractChatLines,
  initialsFor,
  isInternalMessage,
  mergeChatLines,
  tailChatLines,
  toolInputSummary,
} from "./group-chat.ts";

const OPTS = { sessionId: "s1", authorId: "s1", role: "member", time: 1000, index: 0 };

test("contentToText: string and blocks, image placeholder", () => {
  assert.equal(contentToText("hello"), "hello");
  assert.equal(contentToText([{ type: "text", text: "a" }, { type: "text", text: "b" }]), "a\nb");
  assert.equal(contentToText([{ type: "image", source: {} }]), "[图片]");
  assert.equal(contentToText(undefined), "");
});

test("toolInputSummary: single line and truncated", () => {
  assert.equal(toolInputSummary({ path: "a.ts" }), '{"path":"a.ts"}');
  const long = toolInputSummary({ data: "x".repeat(500) });
  assert.ok(long.length <= 200);
  assert.ok(long.endsWith("…"));
});

test("extractChatLines: user message becomes one bubble", () => {
  const lines = extractChatLines({ role: "user", content: "帮我审查代码", timestamp: 1500 }, OPTS);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, "message");
  assert.equal(lines[0].text, "帮我审查代码");
  assert.equal(lines[0].time, 1500);
});

test("extractChatLines: assistant text + tool calls split into bubbles", () => {
  const message = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "secret chain" },
      { type: "text", text: "我先看一下文件" },
      { type: "toolCall", toolCallId: "tc1", toolName: "read", input: { path: "a.ts" } },
      { type: "toolCall", toolCallId: "tc2", toolName: "grep", input: { q: "x" } },
    ],
    timestamp: 2000,
  };
  const lines = extractChatLines(message, OPTS);
  assert.equal(lines.length, 3); // 2 tool + 1 text
  assert.ok(!lines.some((line) => line.text.includes("secret chain")));
  assert.equal(lines.filter((line) => line.kind === "tool").length, 2);
  const text = lines.find((line) => line.kind === "message");
  assert.equal(text.text, "我先看一下文件");
  assert.ok(lines.some((line) => line.toolName === "read" && line.text.includes("a.ts")));
});

test("extractChatLines: toolResult and errors", () => {
  const ok = extractChatLines({ role: "toolResult", toolName: "read", content: [{ type: "text", text: "file body" }], timestamp: 3000 }, OPTS);
  assert.equal(ok.length, 1);
  assert.equal(ok[0].toolName, "read");
  assert.equal(ok[0].text, "file body");
  const bad = extractChatLines({ role: "toolResult", toolName: "bash", content: [], isError: true, timestamp: 3000 }, OPTS);
  assert.equal(bad[0].isError, true);
  assert.ok(bad[0].text.includes("失败"));
});

test("extractChatLines: falls back to options time when message has no timestamp", () => {
  const lines = extractChatLines({ role: "user", content: "x" }, OPTS);
  assert.equal(lines[0].time, 1000);
});

test("isInternalMessage filters subagent meta and hidden custom", () => {
  assert.equal(isInternalMessage({ role: "custom", customType: "pi-web:subagent", display: true, content: "" }), true);
  assert.equal(isInternalMessage({ role: "custom", customType: "note", display: false, content: "" }), true);
  assert.equal(isInternalMessage({ role: "custom", customType: "note", display: true, content: "" }), false);
  assert.equal(isInternalMessage({ role: "user", content: "hi" }), false);
});

test("mergeChatLines: sorts by time, dedupes ids, stable on tie", () => {
  const a = { id: "a:0:message:0", sessionId: "a", authorId: "a", time: 3000, kind: "message", text: "late" };
  const b = { id: "b:0:message:0", sessionId: "b", authorId: "b", time: 1000, kind: "message", text: "early" };
  const merged = mergeChatLines([[a], [b, b]]);
  assert.deepEqual(merged.map((line) => line.text), ["early", "late"]);
});

test("tailChatLines: keeps only the last N", () => {
  const lines = [1, 2, 3, 4, 5].map((n) => ({ id: String(n), sessionId: "s", authorId: "s", time: n, kind: "message", text: String(n) }));
  assert.deepEqual(tailChatLines(lines, 2).map((line) => line.text), ["4", "5"]);
  assert.equal(tailChatLines(lines, 0).length, 5);
});

test("colorForSpeaker is stable and initialsFor handles CJK/latin", () => {
  assert.equal(colorForSpeaker("session-abc"), colorForSpeaker("session-abc"));
  assert.equal(initialsFor("代码审查员"), "代");
  assert.equal(initialsFor("code reviewer"), "CR");
  assert.equal(initialsFor("  "), "?");
});
