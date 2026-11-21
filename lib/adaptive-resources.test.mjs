import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEFAULT_MAX_SKILLS,
	SUPERPOWERS_BOOTSTRAP_MARKER,
	WEB_TOOL_NAMES,
	filterSuperpowersBootstrap,
	gatePluginTools,
	isPluginTool,
	matchesAny,
	selectSkillsForPrompt,
	selectToolsForPrompt,
	wantsSuperpowers,
	wantsWebTools,
	webToolsForPrompt,
} from "./adaptive-resources.ts";

const ALL_SKILLS = [
	{ name: "mermaid", description: "Draw flowcharts" },
	{ name: "officecli-pptx", description: "Create slide decks" },
	{ name: "officecli-xlsx", description: "Create spreadsheets" },
	{ name: "pdf-io", description: "Work with PDF files" },
	{ name: "systematic-debugging", description: "Use when encountering any bug" },
	{ name: "pi-web-access", description: "Research and web content retrieval" },
	{ name: "writing-skills", description: "Creating new skills" },
	{ name: "some-user-skill", description: "A custom skill about quantum foams" },
];

test("empty prompt surfaces no skills (default off)", () => {
	assert.deepEqual(selectSkillsForPrompt(ALL_SKILLS, { prompt: "" }), []);
	assert.deepEqual(selectSkillsForPrompt(ALL_SKILLS, { prompt: "   " }), []);
});

test("skills are matched by bilingual keywords from name and description", () => {
	const flowchart = selectSkillsForPrompt(ALL_SKILLS, { prompt: "帮我画一个 flowchart" });
	assert.deepEqual(flowchart.map((s) => s.name), ["mermaid"]);

	const chinese = selectSkillsForPrompt(ALL_SKILLS, { prompt: "画个流程图" });
	assert.deepEqual(chinese.map((s) => s.name), ["mermaid"]);

	const deck = selectSkillsForPrompt(ALL_SKILLS, { prompt: "make a pptx deck" });
	assert.ok(deck.some((s) => s.name === "officecli-pptx"));
});

test("unknown skills fall back to name/description substring matching", () => {
	const hit = selectSkillsForPrompt(ALL_SKILLS, { prompt: "tell me about quantum foams" });
	assert.deepEqual(hit.map((s) => s.name), ["some-user-skill"]);
});

test("maxSkills caps the surfaced list", () => {
	assert.equal(DEFAULT_MAX_SKILLS, 3);
	const capped = selectSkillsForPrompt(ALL_SKILLS, {
		prompt: "pptx xlsx pdf flowchart bug debug web skill",
		maxSkills: 2,
	});
	assert.equal(capped.length, 2);
});

test("skills already hidden by the user are never surfaced", () => {
	const skills = [{ name: "mermaid", description: "Draw flowcharts", disableModelInvocation: true }];
	assert.deepEqual(selectSkillsForPrompt(skills, { prompt: "flowchart" }), []);
});

test("zero maxSkills disables skill surfacing entirely", () => {
	assert.deepEqual(selectSkillsForPrompt(ALL_SKILLS, { prompt: "flowchart", maxSkills: 0 }), []);
});

test("matchesAny is case-insensitive", () => {
	assert.equal(matchesAny("Make a PPTX Deck", ["pptx"]), true);
	assert.equal(matchesAny("Make a slide", ["pptx"]), false);
});

test("web tools are stripped by default and restored for research prompts", () => {
	const baseTools = ["read", "bash", "edit", ...WEB_TOOL_NAMES];
	assert.deepEqual(selectToolsForPrompt(baseTools, "fix the bug in src/index.ts"), ["read", "bash", "edit"]);

	const research = selectToolsForPrompt(baseTools, "search the web for the latest news");
	assert.deepEqual(research, baseTools);

	const chinese = selectToolsForPrompt(baseTools, "联网查一下这个库的用法");
	assert.deepEqual(chinese, baseTools);
});

test("non-web tools are never touched", () => {
	const tools = ["read", "bash", "edit", "write", "grep", "subagent"];
	assert.deepEqual(selectToolsForPrompt(tools, "search the web"), tools);
});

test("web producers and follow-up reader travel as a group", () => {
	assert.deepEqual(webToolsForPrompt("fix the bug"), []);
	assert.deepEqual(webToolsForPrompt("open url https://example.com"), [
		"web_search", "fetch_content", "get_search_content",
	]);
});

test("wantsWebTools / wantsSuperpowers classify by task type", () => {
	assert.equal(wantsWebTools("联网搜索"), true);
	assert.equal(wantsWebTools("http://example.com 这个链接"), true);
	assert.equal(wantsWebTools("read the local file"), false);

	assert.equal(wantsSuperpowers("修一下这个 bug"), true);
	assert.equal(wantsSuperpowers("implement a new feature"), true);
	assert.equal(wantsSuperpowers("讲个笑话"), false);
});

test("superpowers bootstrap is removed for non-coding tasks", () => {
	const bootstrap = {
		role: "user",
		content: [{ type: "text", text: `<EXTREMELY_IMPORTANT>\n${SUPERPOWERS_BOOTSTRAP_MARKER}\nYou have superpowers.\n</EXTREMELY_IMPORTANT>` }],
	};
	const userMessage = { role: "user", content: [{ type: "text", text: "讲个笑话" }] };
	const assistant = { role: "assistant", content: [{ type: "text", text: "为什么不..." }] };
	const messages = [bootstrap, userMessage, assistant];

	const filtered = filterSuperpowersBootstrap(messages, "讲个笑话");
	assert.equal(filtered.length, 2);
	assert.ok(!filtered.includes(bootstrap));
	assert.ok(filtered.includes(userMessage));
	assert.ok(filtered.includes(assistant));
});

test("superpowers bootstrap stays for coding tasks", () => {
	const bootstrap = { role: "user", content: `marker ${SUPERPOWERS_BOOTSTRAP_MARKER}` };
	const filtered = filterSuperpowersBootstrap([bootstrap], "帮我 debug 这个函数");
	assert.equal(filtered.length, 1);
	assert.ok(filtered.includes(bootstrap));
});

test("bootstrap filter only matches the unique marker, never ordinary text", () => {
	const ordinary = { role: "user", content: [{ type: "text", text: "请解释 superpowers 插件" }] };
	const filtered = filterSuperpowersBootstrap([ordinary], "讲讲历史");
	assert.deepEqual(filtered, [ordinary]);
});

test("bootstrap filter handles string and array content", () => {
	const stringContent = { role: "user", content: `x ${SUPERPOWERS_BOOTSTRAP_MARKER} y` };
	const arrayContent = { role: "user", content: [{ type: "text", text: SUPERPOWERS_BOOTSTRAP_MARKER }] };
	assert.deepEqual(filterSuperpowersBootstrap([stringContent], "hi"), []);
	assert.deepEqual(filterSuperpowersBootstrap([arrayContent], "hi"), []);
});

// --- Generic package-tool gate: applies the policy to every plugin ---

const PKG = (name, description) => ({ name, description, sourceInfo: { path: `git:pkg/${name}.ts`, origin: "package" } });
const BUILTIN = (name) => ({ name, sourceInfo: { path: `builtin:${name}`, origin: "top-level" } });
const INLINE = (name) => ({ name, sourceInfo: { path: `<inline:${name}>`, origin: "top-level" } });

test("isPluginTool distinguishes package tools from core/inline tools", () => {
	assert.equal(isPluginTool(PKG("image_gen", "Generate images")), true);
	assert.equal(isPluginTool(BUILTIN("read")), false);
	assert.equal(isPluginTool(INLINE("subagent")), false);
	assert.equal(isPluginTool({ name: "mystery" }), false);
});

test("package tools are hidden by default, restored when the prompt matches", () => {
	const allTools = [PKG("image_gen", "Generate images from text"), PKG("translate", "Translate documents")];
	const selected = ["read", "bash", "image_gen", "translate"];
	assert.deepEqual(gatePluginTools(selected, "fix the bug", allTools), ["read", "bash"]);
	assert.deepEqual(gatePluginTools(selected, "generate an image for me", allTools), ["read", "bash", "image_gen"]);
});

test("generic gate never touches core built-in or inline tools", () => {
	const allTools = [BUILTIN("read"), BUILTIN("bash"), INLINE("subagent")];
	const selected = ["read", "bash", "subagent"];
	assert.deepEqual(gatePluginTools(selected, "unrelated chit chat", allTools), selected);
});

test("tools with no source metadata pass through untouched", () => {
	assert.deepEqual(gatePluginTools(["read", "future_tool"], "chit chat", [{ name: "future_tool" }]), ["read", "future_tool"]);
});

test("web tools are excluded from the generic gate (curated rules own them)", () => {
	const webPkg = PKG("web_search", "search the web");
	assert.deepEqual(gatePluginTools(["web_search", "read"], "fix the bug", [webPkg]), ["web_search", "read"]);
});

test("generic gate matches Chinese prompts against tool descriptions", () => {
	const allTools = [PKG("image_gen", "Generate images 生成图片")];
	assert.deepEqual(gatePluginTools(["read", "image_gen"], "帮我生成图片", allTools), ["read", "image_gen"]);
});
