import assert from "node:assert/strict";
import { test } from "node:test";
import { completeRsiText, pickRsiModel } from "./rsi-completion.ts";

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


test("a transient transport failure is retried like a rate limit", async () => {
	let calls = 0;
	const runtime = {
		complete: async () => {
			calls += 1;
			return calls === 1 ? failure("Connection error.: getaddrinfo ENOTFOUND apihub.example.com") : reply("ok");
		},
	};
	const text = await completeRsiText(runtime, model, { systemPrompt: "s", prompt: "p" });
	assert.equal(text, "ok");
	assert.equal(calls, 2, "a DNS/connect failure is gone in seconds, not a reason to drop the round");
});


test("configured model matching tolerates stray whitespace and warns before falling back", async () => {
	const runtime = {
		getAvailable: async () => [
			{ provider: "p", id: "fallback" },
			{ provider: "p", id: "wanted" },
		],
	};
	const exact = await pickRsiModel(runtime, "  p / wanted  ");
	assert.equal(exact?.id, "wanted");
	const warnings = [];
	const original = console.warn;
	console.warn = (...args) => warnings.push(args.join(" "));
	try {
		const fallback = await pickRsiModel(runtime, "p/missing");
		assert.equal(fallback?.id, "fallback");
	} finally {
		console.warn = original;
	}
	assert.match(warnings.join(" "), /unavailable; falling back to p\/fallback/);
});
