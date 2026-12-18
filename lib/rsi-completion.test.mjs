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


test("configured model matching tolerates stray whitespace and refuses to silently substitute", async () => {
	const runtime = {
		getAvailable: async () => [
			{ provider: "p", id: "fallback" },
			{ provider: "p", id: "wanted" },
		],
	};
	const exact = await pickRsiModel(runtime, "  p / wanted  ");
	assert.equal(exact?.id, "wanted");
	assert.equal((await pickRsiModel(runtime, undefined))?.id, "fallback", "an empty spec uses the runtime default");
	const warnings = [];
	const original = console.warn;
	console.warn = (...args) => warnings.push(args.join(" "));
	let missing;
	try {
		missing = await pickRsiModel(runtime, "p/missing");
	} finally {
		console.warn = original;
	}
	assert.equal(missing, undefined, "an explicit unavailable model must not run another model");
	assert.match(warnings.join(" "), /unavailable; refusing to substitute another model/);
});


test("a stale provider segment resolves through the unique model id instead of falling back", async () => {
	const runtime = {
		getAvailable: async () => [
			{ provider: "Agnes", id: "unreachable" },
			{ provider: "澜砥大模型", id: "澜砥 N2.6" },
		],
	};
	const warnings = [];
	const original = console.warn;
	console.warn = (...args) => warnings.push(args.join(" "));
	try {
		const found = await pickRsiModel(runtime, "澜砥/澜砥 N2.6");
		assert.equal(found?.provider, "澜砥大模型");
		assert.equal(found?.id, "澜砥 N2.6");
	} finally {
		console.warn = original;
	}
	assert.match(warnings.join(" "), /unique model id/);
});

test("an ambiguous model id across providers is not guessed", async () => {
	const runtime = {
		getAvailable: async () => [
			{ provider: "a", id: "same" },
			{ provider: "b", id: "same" },
		],
	};
	const warnings = [];
	const original = console.warn;
	console.warn = (...args) => warnings.push(args.join(" "));
	let found;
	try {
		found = await pickRsiModel(runtime, "missing/same");
	} finally {
		console.warn = original;
	}
	assert.equal(found, undefined, "an ambiguous spec must not fall back to the first provider");
	assert.match(warnings.join(" "), /ambiguous by id/);
});
