import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMention } from "./group-chat-mention.ts";

const speaker = (id, name, role = "member") => ({ id, name, role, color: "#000", initials: "x" });
const members = [
  speaker("me", "me", "user"),
  speaker("root", "主 Agent", "commander"),
  speaker("s1", "审查支付模块"),
  speaker("s2", "审查"),
];

test("parseMention: no @ → commander, message unchanged", () => {
  const r = parseMention("帮我审查支付模块", members);
  assert.equal(r.targetId, null);
  assert.equal(r.cleanMessage, "帮我审查支付模块");
  assert.equal(r.mentionedName, null);
});

test("parseMention: @member routes to that agent and strips mention", () => {
  const r = parseMention("@审查支付模块 重点看鉴权", members);
  assert.equal(r.targetId, "s1");
  assert.equal(r.cleanMessage, "重点看鉴权");
  assert.equal(r.mentionedName, "审查支付模块");
});

test("parseMention: longest name wins", () => {
  const r = parseMention("@审查支付模块 看一下", members);
  assert.equal(r.targetId, "s1"); // not "审查"
});

test("parseMention: @commander routes to root", () => {
  const r = parseMention("@主 Agent：重新分工", members);
  assert.equal(r.targetId, "root");
  assert.equal(r.cleanMessage, "重新分工");
});

test("parseMention: separators stripped, colon variants", () => {
  assert.equal(parseMention("@审查: 补测试", members).cleanMessage, "补测试");
  assert.equal(parseMention("@审查，补测试", members).cleanMessage, "补测试");
  assert.equal(parseMention("@审查 补测试", members).cleanMessage, "补测试");
});

test("parseMention: unknown @ falls back to commander keeping text", () => {
  const r = parseMention("@不存在的人 做点事", members);
  assert.equal(r.targetId, null);
  assert.equal(r.cleanMessage, "@不存在的人 做点事");
});

test("parseMention: empty body after mention allowed", () => {
  const r = parseMention("@审查", members); // exact name wins over longer prefix
  assert.equal(r.targetId, "s2");
  assert.equal(r.cleanMessage, "");
});

test("parseMention: leading whitespace trimmed", () => {
  const r = parseMention("   @审查 继续", members);
  assert.equal(r.targetId, "s2");
  assert.equal(r.cleanMessage, "继续");
});
