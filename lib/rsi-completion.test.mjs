import assert from "node:assert/strict";
import { test } from "node:test";
import { completeRsiText } from "./rsi-completion.ts";

const model = { provider: "p", id: "m" };
const reply = (text) => ({ stopReason: "stop", content: [{ type: "text", text }] });
const failure = (message) => ({ stopReason: "error", errorMessage: message, content: [] });

test("a 429 is retried once instead of costing the round", async () => {
	let calls = 0;
	const runtime = {
		complete: async () => {
			calls += 1;
			return calls === 1 ? failure("429: rate_limited") : reply("draft text");
		},
	};
	const text = await completeRsiText(runtime, model, { systemPrompt: "s", prompt: "p" });
	assert.equal(text, "draft text");
	assert.equal(calls, 2);
});

test("a non-rate-limit error still fails on the first call", async () => {
	let calls = 0;
	const runtime = {
		complete: async () => {
			calls += 1;
			return failure("403: forbidden");
		},
	};
	await assert.rejects(
		() => completeRsiText(runtime, model, { systemPrompt: "s", prompt: "p" }),
		/403: forbidden/,
	);
	assert.equal(calls, 1);
});
