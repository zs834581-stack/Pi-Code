import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdaptiveResourcesExtension } from "./adaptive-resources-extension.ts";
import { SUPERPOWERS_BOOTSTRAP_MARKER, WEB_TOOL_NAMES } from "./adaptive-resources.ts";

/** Minimal stub that records the handlers the extension registers. */
function makeExtension(tools = []) {
	const handlers = {};
	const pi = {
		getAllTools: () => tools,
		on: (event, handler) => {
			(handlers[event] ??= []).push(handler);
			return () => {};
		},
	};
	const ext = createAdaptiveResourcesExtension();
	ext.factory(pi);
	return { handlers, ext };
}

function systemOptions() {
	return {
		skills: [
			{ name: "mermaid", description: "Draw flowcharts" },
			{ name: "systematic-debugging", description: "Use when encountering any bug" },
			{ name: "officecli-pptx", description: "Create slide decks" },
		],
		selectedTools: ["read", "bash", "edit", ...WEB_TOOL_NAMES],
		sections: {},
	};
}

test("extension registers before_agent_start and context handlers, hidden", () => {
	const { handlers, ext } = makeExtension();
	assert.equal(ext.hidden, true);
	assert.ok(ext.name.length > 0);
	assert.equal(handlers.before_agent_start.length, 1);
	assert.equal(handlers.context.length, 1);
});

test("before_agent_start narrows skills and tools from the user prompt", async () => {
	const { handlers } = makeExtension();
	const opts = systemOptions();
	await handlers.before_agent_start[0](
		{ messageType: "user", prompt: "fix the bug", systemPromptOptions: opts },
		{},
	);
	assert.deepEqual(opts.skills.map((s) => s.name), ["systematic-debugging"]);
	assert.deepEqual(opts.selectedTools, ["read", "bash", "edit"]);
});

test("before_agent_start restores web tools for a research prompt", async () => {
	const { handlers } = makeExtension();
	const opts = systemOptions();
	await handlers.before_agent_start[0](
		{ messageType: "user", prompt: "search the web for the latest news", systemPromptOptions: opts },
		{},
	);
	assert.deepEqual(opts.selectedTools, ["read", "bash", "edit", ...WEB_TOOL_NAMES]);
});

test("a new turn re-broadens skills — previous turn does not leak", async () => {
	const { handlers } = makeExtension();
	const first = systemOptions();
	await handlers.before_agent_start[0](
		{ messageType: "user", prompt: "draw a flowchart", systemPromptOptions: first },
		{},
	);
	assert.deepEqual(first.skills.map((s) => s.name), ["mermaid"]);

	// SDK passes a fresh clone next turn from _baseSystemPromptOptions.
	const second = systemOptions();
	await handlers.before_agent_start[0](
		{ messageType: "user", prompt: "fix the bug", systemPromptOptions: second },
		{},
	);
	assert.deepEqual(second.skills.map((s) => s.name), ["systematic-debugging"]);
});

test("custom/RSI-replay runs are left completely untouched", async () => {
	const { handlers } = makeExtension();
	const opts = systemOptions();
	const before = JSON.stringify(opts);
	await handlers.before_agent_start[0](
		{ messageType: "custom", systemPromptOptions: opts },
		{},
	);
	assert.equal(JSON.stringify(opts), before);
});

test("context strips bootstrap for non-coding turn, keeps it for coding turn", async () => {
	const { handlers } = makeExtension();
	const bootstrap = {
		role: "user",
		content: [{ type: "text", text: `${SUPERPOWERS_BOOTSTRAP_MARKER}\nYou have superpowers.` }],
	};
	const msgs = [bootstrap, { role: "user", content: [{ type: "text", text: "hi" }] }];

	await handlers.before_agent_start[0](
		{ messageType: "user", prompt: "讲个笑话", systemPromptOptions: systemOptions() },
		{},
	);
	const stripped = await handlers.context[0]({ messages: msgs }, {});
	assert.equal(stripped.messages.length, 1);

	await handlers.before_agent_start[0](
		{ messageType: "user", prompt: "debug this function", systemPromptOptions: systemOptions() },
		{},
	);
	const kept = await handlers.context[0]({ messages: msgs }, {});
	assert.equal(kept, undefined);
});

test("package tools are gated through the full handler chain", async () => {
	const packageTool = {
		name: "image_gen",
		description: "Generate images from text",
		sourceInfo: { path: "git:pi-image-gen.ts", origin: "package" },
	};
	const { handlers } = makeExtension([packageTool]);
	const opts = systemOptions();
	opts.selectedTools = ["read", "bash", "image_gen"];
	await handlers.before_agent_start[0](
		{ messageType: "user", prompt: "fix the bug", systemPromptOptions: opts },
		{},
	);
	assert.deepEqual(opts.selectedTools, ["read", "bash"]);
});

test("isEnabled=false disables both handlers", async () => {
	const handlers = {};
	const ext = createAdaptiveResourcesExtension({ isEnabled: () => false });
	ext.factory({ getAllTools: () => [], on: (e, h) => { (handlers[e] ??= []).push(h); } });
	const opts = systemOptions();
	await handlers.before_agent_start[0](
		{ messageType: "user", prompt: "flowchart", systemPromptOptions: opts },
		{},
	);
	assert.equal(opts.skills.length, 3);
	assert.equal(opts.selectedTools.length, 7);
	const result = await handlers.context[0]({ messages: [{ role: "user", content: SUPERPOWERS_BOOTSTRAP_MARKER }] }, {});
	assert.equal(result, undefined);
});
