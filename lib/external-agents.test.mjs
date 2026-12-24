import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_EXTERNAL_AGENTS,
  describeExternalAgents,
  externalAgentName,
  externalProfileName,
  extractTextOutput,
  isExternalProfile,
  isValidExternalAgentName,
  mergeExternalAgentLayers,
  parseExternalAgentDocument,
  removeExternalAgent,
  serializeExternalAgentDocument,
  upsertExternalAgent,
  validateExternalAgentConfig,
  parseJsonOutput,
  renderArgs,
  resolveExternalCommand,
} from "./external-agents.ts";

test("profile prefix helpers", () => {
  assert.equal(externalProfileName("opencode"), "ext:opencode");
  assert.equal(isExternalProfile("ext:codex"), true);
  assert.equal(isExternalProfile("general-purpose"), false);
  assert.equal(externalAgentName("ext:codex"), "codex");
  // 非外部前缀原样返回，避免误伤
  assert.equal(externalAgentName("explore"), "explore");
});

test("renderArgs: substitutes task/cwd/model", () => {
  const args = renderArgs(["run", "--cwd", "{cwd}", "--model", "{model}", "{task}"], {
    task: "review payment", cwd: "D:/demo", model: "openai/gpt-5",
  });
  assert.deepEqual(args, ["run", "--cwd", "D:/demo", "--model", "openai/gpt-5", "review payment"]);
});

test("renderArgs: appends task when template omits it", () => {
  const args = renderArgs(["exec", "-m", "gpt-5"], { task: "do work", cwd: "D:/demo" });
  assert.deepEqual(args, ["exec", "-m", "gpt-5", "do work"]);
});

test("renderArgs: embedded placeholder inside one arg", () => {
  const args = renderArgs(["run", "task={task}"], { task: "abc", cwd: "." });
  assert.deepEqual(args, ["run", "task=abc"]);
});

test("parseJsonOutput: NDJSON events, text only", () => {
  const stdout = [
    '{"type":"step_start","step":1}',
    '{"type":"text","text":"我先看一下文件"}',
    '{"type":"tool","tool":"read"}',
    '{"type":"text","text":"发现一个漏洞"}',
  ].join("\n");
  assert.equal(parseJsonOutput(stdout), "我先看一下文件\n发现一个漏洞");
});

test("parseJsonOutput: nested content array", () => {
  const stdout = '{"message":{"content":[{"type":"text","text":"done"}]}}';
  assert.equal(parseJsonOutput(stdout), "done");
});

test("parseJsonOutput: opencode event stream keeps only text, drops metadata", () => {
  const stdout = [
    '{"type":"step_start","timestamp":1,"sessionID":"ses_1","part":{"type":"step-start"}}',
    '{"type":"text","timestamp":2,"sessionID":"ses_1","part":{"type":"text","text":"已创建文件 oc.txt"}}',
    '{"type":"tool_use","timestamp":3,"sessionID":"ses_1","part":{"type":"tool","tool":"write"}}',
    '{"type":"step_finish","timestamp":4,"sessionID":"ses_1","part":{"type":"step-finish"}}',
  ].join("\n");
  const out = parseJsonOutput(stdout);
  assert.equal(out, "已创建文件 oc.txt");
  assert.ok(!out.includes("ses_1"));
  assert.ok(!out.includes("tool_use"));
  assert.ok(!out.includes("step_start"));
});

test("parseJsonOutput: non-json falls back to raw text", () => {
  assert.equal(parseJsonOutput("plain output"), "plain output");
});

test("parseJsonOutput: multi-line single JSON object", () => {
  const stdout = '{\n  "type": "result",\n  "text": "finished"\n}';
  assert.equal(parseJsonOutput(stdout), "finished");
});

test("extractTextOutput: text mode trims", () => {
  assert.equal(extractTextOutput("  hello  ", "text"), "hello");
});

test("resolveExternalCommand: auto picks first candidate", () => {
  const cmd = resolveExternalCommand("auto:codex", () => null, (name) => name === "codex" ? ["C:/x/codex.exe"] : []);
  assert.equal(cmd, "C:/x/codex.exe");
});

test("resolveExternalCommand: auto missing returns null", () => {
  assert.equal(resolveExternalCommand("auto:nope", () => null, () => []), null);
});

test("resolveExternalCommand: path passthrough and PATH lookup", () => {
  assert.equal(resolveExternalCommand("C:/tools/agent.exe", () => null, () => []), "C:/tools/agent.exe");
  assert.equal(resolveExternalCommand("opencode", (n) => n === "opencode" ? "/usr/bin/opencode" : null, () => []), "/usr/bin/opencode");
});

test("DEFAULT_EXTERNAL_AGENTS: no built-in CLI entries are shipped", () => {
  assert.deepEqual(DEFAULT_EXTERNAL_AGENTS, []);
});

test("describeExternalAgents: marks found", () => {
  const list = describeExternalAgents([
    { name: "opencode", displayName: "OpenCode", command: "opencode", args: ["{task}"], output: "json" },
    { name: "codex", displayName: "Codex", command: "auto:codex", args: ["{task}"], output: "text" },
  ], (config) => config.name === "opencode" ? "/usr/bin/opencode" : null);
  assert.equal(list[0].found, true);
  assert.equal(list[1].found, false);
});

const sampleAgent = {
  name: "codex",
  displayName: "Codex",
  command: "auto:codex",
  args: ["exec", "{task}"],
  output: "text",
};

test("isValidExternalAgentName: safe identifiers only", () => {
  assert.equal(isValidExternalAgentName("opencode"), true);
  assert.equal(isValidExternalAgentName("deepseek-v3"), true);
  assert.equal(isValidExternalAgentName("ext:bad"), false);
  assert.equal(isValidExternalAgentName("has space"), false);
  assert.equal(isValidExternalAgentName(""), false);
});

test("validateExternalAgentConfig: rejects bad fields, accepts good", () => {
  assert.equal(validateExternalAgentConfig(sampleAgent), null);
  assert.match(validateExternalAgentConfig({ ...sampleAgent, name: "bad:name" }) ?? "", /name/);
  assert.match(validateExternalAgentConfig({ ...sampleAgent, displayName: "" }) ?? "", /displayName/);
  assert.match(validateExternalAgentConfig({ ...sampleAgent, output: "xml" }) ?? "", /output/);
  assert.match(validateExternalAgentConfig({ ...sampleAgent, args: [1] }) ?? "", /args/);
});

test("upsert/remove external agent: by name, case-insensitive", () => {
  const list = upsertExternalAgent([sampleAgent], { ...sampleAgent, displayName: "Renamed" });
  assert.equal(list.length, 1);
  assert.equal(list[0].displayName, "Renamed");
  assert.equal(removeExternalAgent(list, "CODEX").length, 0);
});

test("parse/serialize external agent document round-trips", () => {
  const doc = serializeExternalAgentDocument([sampleAgent]);
  assert.deepEqual(parseExternalAgentDocument(doc), [sampleAgent]);
  assert.deepEqual(parseExternalAgentDocument(JSON.stringify([sampleAgent])), [sampleAgent]);
  assert.deepEqual(parseExternalAgentDocument("{ broken"), []);
});

test("mergeExternalAgentLayers: project overrides global overrides builtin", () => {
  const merged = mergeExternalAgentLayers(
    [{ ...sampleAgent, displayName: "Builtin" }],
    [{ ...sampleAgent, displayName: "Global" }],
    [{ ...sampleAgent, displayName: "Project" }],
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].displayName, "Project");
});
