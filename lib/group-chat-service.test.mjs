import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { assembleGroupChat, buildSpeakers, listGroupChats, productionGroupChatDeps, ME_ID } = await jiti.import("./group-chat-service.ts");

function session(id, overrides = {}) {
  return {
    id,
    name: id,
    cwd: "D:/demo",
    created: "2026-11-21T10:00:00.000Z",
    modified: "2026-11-21T10:05:00.000Z",
    firstMessage: "",
    messageCount: 0,
    path: `D:/demo/${id}.jsonl`,
    ...overrides,
  };
}

const root = session("root", { name: "支付模块重构" });
const sub1 = session("sub1", {
  name: "审查代码",
  relation: { kind: "subagent", parentSessionId: "root", profile: "code-reviewer", description: "审查支付模块", status: "completed" },
});
const sub2 = session("sub2", {
  name: "补测试",
  relation: { kind: "subagent", parentSessionId: "root", profile: "general-purpose", description: "补单元测试", status: "running" },
});
const side = session("side", { relation: { kind: "side", parentSessionId: "root" } });
const family = { root, subagents: [sub1, sub2, side], latestModified: "2026-11-21T10:05:00.000Z" };

test("buildSpeakers: me + commander + subagents only (no side chat)", () => {
  const speakers = buildSpeakers(family);
  assert.deepEqual(speakers.map((s) => s.id), [ME_ID, "root", "sub1", "sub2"]);
  assert.equal(speakers[1].role, "commander");
  assert.equal(speakers[2].role, "member");
  assert.equal(speakers[2].profile, "code-reviewer");
  assert.equal(speakers[2].name, "审查支付模块");
});

test("assembleGroupChat: role attribution for me / commander / members", () => {
  const messages = new Map([
    ["root", [
      { role: "user", content: "审查支付模块并补测试", timestamp: 1000 },
      { role: "assistant", content: [{ type: "text", text: "我来分工" }], timestamp: 2000 },
    ]],
    ["sub1", [
      { role: "user", content: "审查支付模块", timestamp: 3000 },
      { role: "assistant", content: [{ type: "text", text: "发现一个鉴权漏洞" }], timestamp: 4000 },
    ]],
    ["sub2", [
      { role: "user", content: "补单元测试", timestamp: 5000 },
      { role: "assistant", content: [{ type: "text", text: "测试已补齐" }], timestamp: 6000 },
    ]],
    ["side", [{ role: "user", content: "不该出现", timestamp: 7000 }]],
  ]);
  const detail = assembleGroupChat(family, messages, {});
  const texts = detail.lines.map((line) => line.text);
  assert.ok(!texts.includes("不该出现"));
  const byText = (t) => detail.lines.find((line) => line.text === t);

  assert.equal(byText("审查支付模块并补测试").authorId, ME_ID);
  assert.equal(byText("我来分工").authorId, "root");
  assert.equal(byText("审查支付模块").authorId, "root"); // 派发来自群主
  assert.equal(byText("审查支付模块").targetAuthorId, "sub1");
  assert.equal(byText("发现一个鉴权漏洞").authorId, "sub1");
  assert.equal(byText("补单元测试").targetAuthorId, "sub2");
  assert.equal(byText("测试已补齐").authorId, "sub2");
});

test("assembleGroupChat: chronological order across sessions", () => {
  const messages = new Map([
    ["root", [{ role: "user", content: "first", timestamp: 1000 }]],
    ["sub1", [{ role: "assistant", content: [{ type: "text", text: "third" }], timestamp: 3000 }]],
    ["sub2", [{ role: "assistant", content: [{ type: "text", text: "second" }], timestamp: 2000 }]],
  ]);
  const detail = assembleGroupChat(family, messages, {});
  assert.deepEqual(detail.lines.map((line) => line.text), ["first", "second", "third"]);
});

test("assembleGroupChat: live status overrides persisted running", () => {
  const messages = new Map();
  const idle = assembleGroupChat(family, messages, {});
  assert.equal(idle.status, "running"); // sub2 persisted running
  const settled = assembleGroupChat(family, messages, { getLiveStatus: () => "completed" });
  assert.equal(settled.status, "idle");
});

test("assembleGroupChat: external run becomes task + result bubbles", () => {
  const detail = assembleGroupChat(family, new Map(), {}, {}, [{
    id: "ext-1", agent: "opencode", displayName: "OpenCode", task: "重构支付模块",
    status: "completed", createdAt: "2026-11-21T10:00:00.000Z",
    finishedAt: "2026-11-21T10:05:00.000Z", output: "重构完成",
  }]);
  const member = detail.members.find((m) => m.id === "ext:opencode");
  assert.equal(member.role, "member");
  assert.equal(member.profile, "ext:opencode");
  const task = detail.lines.find((line) => line.text === "重构支付模块");
  assert.equal(task.authorId, "root");
  assert.equal(task.targetAuthorId, "ext:opencode");
  const result = detail.lines.find((line) => line.text === "重构完成");
  assert.equal(result.authorId, "ext:opencode");
  assert.equal(result.external, true);
});

test("assembleGroupChat: failed external run marks error", () => {
  const detail = assembleGroupChat(family, new Map(), {}, {}, [{
    id: "ext-2", agent: "codex", displayName: "Codex", task: "do it",
    status: "failed", createdAt: "2026-11-21T10:00:00.000Z",
    finishedAt: "2026-11-21T10:01:00.000Z", error: "auth missing",
  }]);
  const result = detail.lines.find((line) => line.text === "auth missing");
  assert.equal(result.isError, true);
  assert.equal(result.external, true);
});

test("assembleGroupChat: lastMessage preview and counts use session metadata", () => {
  const messages = new Map([
    ["root", [{ role: "user", content: "hello", timestamp: 1000 }]],
    ["sub1", [{ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 2000 }]],
  ]);
  const counted = {
    ...family,
    root: { ...root, messageCount: 1 },
    subagents: family.subagents.map((s) => (s.id === "sub1" ? { ...s, messageCount: 1 } : s)),
  };
  const detail = assembleGroupChat(counted, messages, {});
  assert.equal(detail.lastMessage, "done");
  // 计数来自会话元数据，与本次实际读取的条数无关（列表只读最近少量）。
  assert.equal(detail.messageCount, 2);
});

test("assembleGroupChat: main session running counts as running", () => {
  // 子 Agent 全部完成时，主会话自己在跑也必须算 running（否则群聊看不到主 Agent 在工作）。
  const detail = assembleGroupChat(family, new Map(), {
    getLiveStatus: () => "completed",
    getRootActivity: () => ({ running: true, awaiting: false }),
  });
  assert.equal(detail.status, "running");
  assert.equal(detail.awaiting, false);
});

test("assembleGroupChat: awaiting is reported independently of running", () => {
  const detail = assembleGroupChat(family, new Map(), {
    getLiveStatus: () => "completed",
    getRootActivity: () => ({ running: false, awaiting: true }),
  });
  assert.equal(detail.status, "idle");
  assert.equal(detail.awaiting, true);

  const plain = assembleGroupChat(family, new Map(), { getLiveStatus: () => "completed" });
  assert.equal(plain.awaiting, false);
});

test("listGroupChats: a group root is listed before its first subagent", async () => {
  const room = session("room", { name: "测试群", groupRoot: true, firstMessage: "测试群", messageCount: 1 });
  const plain = session("plain", { name: "普通会话" });
  const chats = await listGroupChats({
    listSessions: async () => [room, plain],
    readEntries: () => [],
    buildMessages: () => [],
  });
  assert.deepEqual(chats.groups.map((group) => group.rootId), ["room"]);
});

test("production deps read only the bounded tail window of a session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-group-"));
  const path = join(dir, "room.jsonl");
  const row = (id, text) => JSON.stringify({ type: "message", id, parentId: id === "m1" ? null : "m0", message: { role: "user", content: [{ type: "text", text }] } });
  await writeFile(path, [row("m0", "ancient"), "x".repeat(600 * 1024), row("m1", "latest")].join("\n"), "utf8");

  try {
    const { readEntries } = productionGroupChatDeps();
    const entries = readEntries(path, 256 * 1024);
    assert.equal(entries.length, 1, "600KB 中间段不应被解析");
    assert.equal(entries[0].id, "m1");
    assert.equal(readEntries(path, 256 * 1024).length, 1, "第二次命中指纹缓存");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
