/**
 * Adaptive skills / plugin-tool visibility.
 *
 * The bundled fork ships 29 skills, a handful of always-on web tools, and a
 * superpowers bootstrap that is injected into every request. All of that sits
 * in the system prompt on every turn whether or not the current task needs it.
 *
 * This module implements "default off, turn it on only when the task calls for
 * it, then let it go" without touching anything on disk:
 *
 *   - Skills: `event.systemPromptOptions.skills` is replaced with the small
 *     subset whose name/description matches the current prompt. The SDK clones
 *     the full list from `_baseSystemPromptOptions` on every `before_agent_start`
 *     (runner.js `emitBeforeAgentStart` -> `normalizeBuildSystemPromptOptions`),
 *     so a filtered turn cannot leak into the next one — "used it, closed it".
 *     Manual `/skill:name` still works: expansion reads the resource loader,
 *     not the visible prompt list.
 *   - Tools: package-contributed tools are removed from `selectedTools` unless
 *     the prompt matches them. Web tools get curated bilingual rules (and
 *     `get_search_content` stays grouped with its producers); every other
 *     built-in or manually installed plugin tool is gated generically via
 *     `sourceInfo.origin === "package"`. Core built-in and host inline tools
 *     are never gated.
 *   - superpowers bootstrap: removed from `context` messages unless the prompt
 *     looks like a coding/planning task. Inline extensions load after package
 *     extensions, so this handler runs after superpowers injects its marker.
 *
 * Provider extensions (pi-provider-all) only register slash commands, not
 * tools, and are never touched — login/model selection must stay available.
 *
 * Everything here is pure and side-effect free so it can be unit-tested.
 */

export const WEB_TOOL_NAMES = [
	"web_search",
	"code_search",
	"fetch_content",
	"get_search_content",
] as const;

const WEB_PRODUCER_TOOLS = ["web_search", "fetch_content"] as const;
const WEB_FOLLOWUP_TOOLS = ["get_search_content"] as const;

/** Marker emitted by bundled superpowers extension to tag its injected message. */
export const SUPERPOWERS_BOOTSTRAP_MARKER = "superpowers:using-superpowers bootstrap for pi";

/** Maximum number of skills surfaced in one turn. Keeps the prompt bounded. */
export const DEFAULT_MAX_SKILLS = 3;

/**
 * Bilingual keyword sets. Matched against the lower-cased prompt using simple
 * substring checks: cheap, deterministic, and predictable in token cost.
 * Chinese and English variants are both listed so the behaviour is symmetric.
 */
const WEB_KEYWORDS = [
	// Chinese
	"搜索", "联网", "上网", "网页", "网址", "链接", "抓取", "爬取", "最新", "新闻",
	"查一下", "查资料", "调研", "检索", "外网", "互联网", "打开这个", "读一下这个网页",
	// English
	"web search", "search the web", "search online", "look up", "lookup", "browse",
	"fetch url", "open url", "open this link", "latest news", "research ",
	"web page", "github repo", "youtube", "perplexity", "exa search",
	"url", "http://", "https://", "打开这个链接", "读一下这个链接",
] as const;

const CODING_KEYWORDS = [
	// Chinese
	"代码", "编程", "调试", "修复", "报错", "bug", "重构", "开发", "实现", "测试",
	"单测", "编译", "构建", "分支", "提交", "代码审查", "评审", "方案", "规划", "计划",
	"头脑风暴", "需求", "写个功能", "加个功能", "改一下", "框架", "接口", "git",
	// English
	"code", "coding", "debug", "fix ", "bug", "refactor", "implement", "feature",
	"test", "build", "compile", "review", "plan", "planning", "design", "brainstorm",
	"worktree", "branch", "commit", "pull request", "merge", "spec", "requirements",
	"tdd", "subagent", "parallel agents",
] as const;

/**
 * Per-skill trigger words. Skills whose name or description contains one of
 * these (case-insensitive substring) are surfaced for the matching prompt.
 * Deliberately conservative: a wrong hit only costs a few description tokens,
 * a miss means the model does not see the skill at all this turn.
 */
const SKILL_TRIGGERS: Record<string, readonly string[]> = {
	"mermaid": ["mermaid", "流程图", "时序图", "架构图", "甘特图", "flowchart", "sequence diagram", "diagram", "图表", "画图"],
	"morph-ppt": ["morph", "平滑过渡", "动画", "keynote", "跨页"],
	"officecli": ["office", "docx", "xlsx", "pptx", "word 文档", "excel", "ppt"],
	"officecli-academic-paper": ["论文", "学术", "thesis", "apa", "mla", "chicago", "ieee", "bibliography", "参考文献", "期刊"],
	"officecli-data-dashboard": ["dashboard", "仪表盘", "数据看板", "kpi", "sparkline", "数据可视化"],
	"officecli-docx": ["docx", "word", "word 文档", "报告", "letter", "memo", "文档"],
	"officecli-financial-model": ["financial model", "财务模型", "dcf", "lbo", "irr", "npv", "估值", "三张表", "财务预测"],
	"officecli-pitch-deck": ["pitch deck", "融资", "投资人", "series a", "series b", "vc deck", "路演", "商业计划书"],
	"officecli-pptx": ["pptx", "ppt", "幻灯片", "演示文稿", "deck", "slides", "presentation"],
	"officecli-word-form": ["fillable form", "可填写", "表单", "content controls", "mail merge", "sdt"],
	"officecli-xlsx": ["xlsx", "excel", "表格", "spreadsheet", "workbook", "tracker", "csv"],
	"pdf-io": ["pdf", "pdf 转", "读取 pdf", "生成 pdf"],
	"pi-web-access": ["web search", "联网", "搜索", "网页", "url", "fetch_content", "web_search"],
	"librarian": ["开源库", "library internals", "github", "源码", "permalinks", "库实现"],
	"brainstorming": ["头脑风暴", "brainstorm", "构思", "创意", "想个方案"],
	"diagnosing-superpowers": ["superpowers 诊断", "为什么这么慢", "太贵", "诊断 superpowers"],
	"dispatching-parallel-agents": ["并行", "parallel", "多个独立任务", "subagent"],
	"executing-plans": ["执行计划", "implement plan", "按计划实现"],
	"finishing-a-development-branch": ["完成分支", "合并", "merge", "集成工作"],
	"receiving-code-review": ["收到 review", "审查意见", "code review 反馈"],
	"requesting-code-review": ["code review", "代码审查", "评审代码", "合并前检查"],
	"subagent-driven-development": ["subagent", "子代理", "并行实现"],
	"systematic-debugging": ["debug", "调试", "bug", "报错", "测试失败", "修 bug"],
	"test-driven-development": ["tdd", "测试驱动", "先写测试", "单测", "unit test"],
	"using-git-worktrees": ["worktree", "git 工作树", "隔离工作区", "隔离"],
	"using-superpowers": ["superpowers", "使用技能"],
	"verification-before-completion": ["验证", "跑测试", "确认通过", "verify", "提交前"],
	"writing-plans": ["写计划", "规划", "plan", "多步骤", "spec"],
	"writing-skills": ["写技能", "创建 skill", "编辑技能", "skill.md"],
};

function normalize(text: string): string {
	return text.toLowerCase();
}

/** True when any keyword appears in the prompt. */
export function matchesAny(text: string, keywords: readonly string[]): boolean {
	const lower = normalize(text);
	return keywords.some((keyword) => lower.includes(keyword));
}

/** Does the prompt look like a web-research task? */
export function wantsWebTools(prompt: string): boolean {
	return matchesAny(prompt, WEB_KEYWORDS);
}

/** Does the prompt look like a coding / planning task needing superpowers? */
export function wantsSuperpowers(prompt: string): boolean {
	return matchesAny(prompt, CODING_KEYWORDS);
}

export interface SkillLike {
	name: string;
	description?: string;
	disableModelInvocation?: boolean;
}

export interface SelectSkillsOptions {
	maxSkills?: number;
	/** Extra keywords to force-match by skill name (e.g. the prompt itself). */
	prompt: string;
}

/**
 * Pick the skills worth surfacing for this turn.
 *
 * Order: the loader's original order (stable), capped at `maxSkills`.
 * A skill whose `disableModelInvocation` is already true is never surfaced —
 * that flag is a user's explicit "hide it" choice in the settings UI.
 */
export function selectSkillsForPrompt<T extends SkillLike>(
	skills: readonly T[],
	options: SelectSkillsOptions,
): T[] {
	const limit = options.maxSkills ?? DEFAULT_MAX_SKILLS;
	if (limit <= 0) return [];
	const prompt = normalize(options.prompt);
	if (prompt.length === 0) return [];
	const selected: T[] = [];
	for (const skill of skills) {
		if (skill.disableModelInvocation) continue;
		const keywords = SKILL_TRIGGERS[skill.name] ?? deriveKeywords(skill);
		if (!keywords.some((keyword) => prompt.includes(normalize(keyword)))) continue;
		selected.push(skill);
		if (selected.length >= limit) break;
	}
	return selected;
}

/** Fallback for skills not in the curated table: tokenize name + description. */
function deriveKeywords(skill: SkillLike): string[] {
	const text = `${skill.name} ${skill.description ?? ""}`.toLowerCase();
	return text
		.split(/[^a-z0-9\u4e00-\u9fff]+/)
		.filter((token) => token.length >= 4);
}

/**
 * Filter the active tool list for this turn.
 *
 * Web tools are added back only when the prompt asks for web research. When
 * enabled, the two producers and the follow-up reader travel together so the
 * model can complete a search -> fetch -> read sequence in one turn.
 */
export function selectToolsForPrompt<T extends string>(
	selectedTools: readonly T[],
	prompt: string,
): T[] {
	const keepWeb = wantsWebTools(prompt);
	return selectedTools.filter((name) => {
		if ((WEB_TOOL_NAMES as readonly string[]).includes(name)) return keepWeb;
		return true;
	});
}

/** Web tools are a group: if any producer/follow-up is enabled, enable all. */
export function webToolsForPrompt(prompt: string): string[] {
	if (!wantsWebTools(prompt)) return [];
	return [...WEB_PRODUCER_TOOLS, ...WEB_FOLLOWUP_TOOLS];
}

/**
 * Generic gate for tools contributed by installed packages — both the bundled
 * ones and packages the user installs by hand. This is what makes the
 * "default off, on demand, auto-close" policy apply to *every* plugin, not
 * just the curated web tools above.
 *
 * Never gated:
 *   - core built-in tools (path `builtin:read`, `builtin:bash`, …);
 *   - host inline tools from RSI / subagents / MCP (`<inline:…>` paths);
 *   - web tools, which are handled by the richer bilingual curated rules in
 *     `selectToolsForPrompt` (so generic keyword hits cannot bypass them).
 *
 * A tool is restored only when a token from its own name/description matches
 * the current prompt. Tools with no metadata are passed through untouched, so
 * an unknown/new tool can never be accidentally disabled.
 */
export interface PluginToolLike {
	name: string;
	description?: string;
	sourceInfo?: { path: string; origin: string };
}

export function isPluginTool(tool: PluginToolLike): boolean {
	const source = tool.sourceInfo;
	if (!source) return false;
	if (source.path.startsWith("builtin:")) return false;
	if (source.path.startsWith("<")) return false;
	return source.origin === "package";
}

export function gatePluginTools<T extends string>(
	selectedTools: readonly T[],
	prompt: string,
	pluginTools: readonly PluginToolLike[],
): T[] {
	if (selectedTools.length === 0 || pluginTools.length === 0 || prompt.length === 0) {
		return [...selectedTools];
	}
	const byName = new Map<string, PluginToolLike>();
	for (const tool of pluginTools) {
		if (!isPluginTool(tool)) continue;
		if ((WEB_TOOL_NAMES as readonly string[]).includes(tool.name)) continue;
		byName.set(tool.name, tool);
	}
	if (byName.size === 0) return [...selectedTools];

	const lower = normalize(prompt);
	return selectedTools.filter((name) => {
		const tool = byName.get(name);
		if (!tool) return true; // not a package tool — keep it
		return toolTextMatches(tool, lower);
	});
}

function toolTextMatches(tool: PluginToolLike, lowerPrompt: string): boolean {
	const text = `${tool.name} ${tool.description ?? ""}`.toLowerCase();
	const tokens = text
		.split(/[^a-z0-9\u4e00-\u9fff]+/)
		.filter((token) => token.length >= 4);
	return tokens.some((token) => lowerPrompt.includes(token));
}

/**
 * Drop the superpowers bootstrap from a request's visible messages when the
 * task is not a coding/planning one. The marker is unique to that injection,
 * so unrelated user text is never removed.
 */
export function filterSuperpowersBootstrap<T extends { role?: string; content?: unknown }>(
	messages: readonly T[],
	prompt: string,
): T[] {
	if (wantsSuperpowers(prompt)) return [...messages];
	return messages.filter((message) => !messageHasSuperpowersBootstrap(message));
}

function messageHasSuperpowersBootstrap(message: { role?: string; content?: unknown }): boolean {
	if (message.role !== "user") return false;
	const content = message.content;
	if (typeof content === "string") return content.includes(SUPERPOWERS_BOOTSTRAP_MARKER);
	if (!Array.isArray(content)) return false;
	return content.some((part) => {
		if (!part || typeof part !== "object") return false;
		const text = (part as { text?: unknown }).text;
		return typeof text === "string" && text.includes(SUPERPOWERS_BOOTSTRAP_MARKER);
	});
}
