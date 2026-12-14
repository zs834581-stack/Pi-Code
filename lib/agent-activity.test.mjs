import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { nextAgentActivity, isActiveActivity } = await jiti.import("./agent-activity.ts");

test("activity: assistant message starts replying", () => {
  assert.deepEqual(nextAgentActivity("thinking", { type: "message_start", message: { role: "assistant" } }), { state: "replying" });
  assert.deepEqual(nextAgentActivity("thinking", { type: "message_update" }), { state: "replying" });
});

test("activity: user message start is ignored", () => {
  assert.deepEqual(nextAgentActivity("thinking", { type: "message_start", message: { role: "user" } }), { state: "thinking" });
});

test("activity: tool start carries the tool name, update keeps previous state", () => {
  const started = nextAgentActivity("replying", { type: "tool_execution_start", toolName: "bash" });
  assert.deepEqual(started, { state: "tool", toolName: "bash" });

  const updated = nextAgentActivity("tool", { type: "tool_execution_update" });
  assert.deepEqual(updated, { state: "tool" });

  const ended = nextAgentActivity("tool", { type: "tool_execution_end", toolName: "bash" });
  assert.deepEqual(ended, { state: "thinking" });
});

test("activity: agent_end goes idle, unknown events keep the state", () => {
  assert.deepEqual(nextAgentActivity("replying", { type: "agent_end" }), { state: "idle" });
  assert.deepEqual(nextAgentActivity("replying", { type: "heartbeat" }), { state: "replying" });
});

test("activity: idle is the only state that hides the bubble", () => {
  assert.equal(isActiveActivity("idle"), false);
  for (const state of ["thinking", "replying", "tool", "awaiting"]) {
    assert.equal(isActiveActivity(state), true);
  }
});
