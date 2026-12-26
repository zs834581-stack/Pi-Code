import assert from "node:assert/strict";
import test from "node:test";
import { splitText } from "./adapters/util.ts";
import { emptyAssistantConfig, publicAssistantConfig } from "./store.ts";
import { ASSISTANT_CHANNELS } from "./types.ts";

test("splitText keeps every character and respects the limit", () => {
  const text = Array.from({ length: 40 }, (_, i) => `line ${i} ${"x".repeat(60)}`).join("\n");
  const chunks = splitText(text, 500);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 500);
  assert.ok(chunks.join("\n").includes("line 39"));
});

test("emptyAssistantConfig covers all four official channels", () => {
  const config = emptyAssistantConfig();
  assert.deepEqual(Object.keys(config.channels), [...ASSISTANT_CHANNELS]);
  for (const id of ASSISTANT_CHANNELS) {
    assert.equal(config.channels[id].enabled, false);
    assert.deepEqual(config.channels[id].credentials, {});
  }
});

test("publicAssistantConfig never leaks credential values", () => {
  const config = emptyAssistantConfig();
  config.channels.wechat.enabled = true;
  config.channels.wechat.credentials.botToken = "super-secret-token";
  config.channels.feishu.credentials.appSecret = "another-secret";
  const publicView = publicAssistantConfig(config);
  const serialized = JSON.stringify(publicView);
  assert.ok(!serialized.includes("super-secret-token"));
  assert.ok(!serialized.includes("another-secret"));
  assert.equal(publicView.channels.wechat.fields.botToken, true);
});
