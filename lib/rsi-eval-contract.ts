/**
 * Workspace contract: the only honest learning source for a self-improving
 * skill in this codebase.
 *
 * The experience store holds >=400 lessons distilled from daily conversations.
 * They are anecdotes about someone else's repositories: `catalog.ts`,
 * `09-industry-landscape.md`, "Kimi's dist was a single-file bundle". Nothing in
 * a skill rewrite can change whether a replay of those sessions matches, so 38
 * rounds measured 0.0% gain. A first attempt replaced them with twelve
 * "what would you do" probes, and an ablation showed why that also fails: 10/12
 * passed with the skill removed. General engineering practice is knowledge the
 * model already has; a probe that any competent model answers without the skill
 * cannot measure the skill.
 *
 * A contract item is different. It states a fact that only this workspace can
 * supply (`typecheck is npm run typecheck`, `the bundle lands in dist/index.js`)
 * and the probe demands that exact token. The model's default is a plausible
 * near-miss (`npx tsc --noEmit`, `npm run compile`), so passing requires the
 * skill to be present *and* applied.
 *
 * Two tiers keep the loop from grading its own homework:
 *
 * - `fact`   — readable from a file. The seeded skill is allowed to state it.
 * - `apply`  — a behaviour that follows from facts but is not one of them
 *              (run typecheck *then* build; a new doc must be registered in
 *              `docs/README.md`). Seeding is deliberately silent here: this is
 *              the headroom the improver is supposed to close.
 * - `guard`  — a plausible wrong action the workspace forbids (run `npm test`
 *              where no test script exists).
 *
 * Recursion is an epoch ladder. When every probe of the current epoch passes,
 * the surface is saturated and the next epoch adds facts that were previously
 * out of scope; headroom reopens and the skill has to absorb the new contract.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { EvalTask } from "./pi-rsi/improve/types.ts";
import { recordContractProvenance } from "./rsi-eval-provenance.ts";
import type { CheckedTask } from "./rsi-eval-partial.ts";

export type ContractTier = "fact" | "apply" | "guard";
export type ContractFamily = "env" | "command" | "build" | "layout" | "ecosystem";

export interface ContractItem {
	/** Stable id; the probe id is `probe-<id>` and must never depend on order. */
	id: string;
	family: ContractFamily;
	tier: ContractTier;
	/** One sentence the skill is expected to carry. */
	claim: string;
	/** Scenario shown to the agent. */
	probe: string;
	/** Regex the answer must satisfy. */
	expect: string;
	flags?: string;
	/** Where the fact came from, so a human can audit it. */
	evidence: string;
}

export interface ContractReport {
	dir: string;
	epoch: number;
	hash: string;
	items: ContractItem[];
	written: number;
	skipped: "unchanged" | "no-items" | undefined;
	probes: EvalTask[];
	/**
	 * Frozen sealed cases whose contract item changed or disappeared. They are
	 * kept verbatim (an exam is not the contract's to rewrite); the names are
	 * surfaced so a human can reconcile the workspace instead of the loop
	 * silently grading a stale question.
	 */
	sealedDrift?: string[];
}

export const CONTRACT_FILE = "contract-probes.jsonl";
/**
 * Where a fresh install starts. Epoch 0 is facts only, and facts are smoke tests
 * (a tool-using agent reads them off disk), so starting there would give the
 * first round nothing that can gate. Epoch 2 is facts + the policy behaviours.
 */
export const DEFAULT_EPOCH = 2;
export const CONTRACT_MANIFEST = "contract.json";
export const MAX_EPOCH = 3;

function escapeRe(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Paths are answered with either separator, inside backticks, or as a Windows
 * absolute path. A probe that only matches one spelling measures formatting
 * rather than the skill, so every separator becomes a class.
 */
function escapePath(value: string): string {
	return escapeRe(value.replace(/\\/g, "/")).replace(/\//g, "[\\\\/]");
}

async function readText(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return undefined;
	}
}

async function readJson<T>(path: string): Promise<T | undefined> {
	const text = await readText(path);
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text) as T;
	} catch {
		return undefined;
	}
}

async function listDir(path: string): Promise<string[]> {
	try {
		return await readdir(path);
	} catch {
		return [];
	}
}

interface PackageJson {
	name?: string;
	scripts?: Record<string, string>;
	main?: string;
	bin?: unknown;
	packageManager?: string;
}

async function packageJson(cwd: string): Promise<PackageJson | undefined> {
	return readJson<PackageJson>(join(cwd, "package.json"));
}

async function detectPackageManager(cwd: string, pkg: PackageJson | undefined): Promise<"npm" | "pnpm" | "yarn" | "bun"> {
	if ((await readText(join(cwd, "pnpm-lock.yaml"))) !== undefined) return "pnpm";
	if ((await readText(join(cwd, "yarn.lock"))) !== undefined) return "yarn";
	if ((await readText(join(cwd, "bun.lockb"))) !== undefined) return "bun";
	if ((await readText(join(cwd, "package-lock.json"))) !== undefined) return "npm";
	const declared = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined;
	if (declared === "pnpm" || declared === "yarn" || declared === "bun") return declared;
	return "npm";
}

/** Tokens of a shell script, minus quoting noise. */
function tokens(script: string): string[] {
	return script.split(/\s+/).map((token) => token.replace(/^["']|["']$/g, "")).filter((token) => token.length > 0);
}

function flagValue(script: string, flag: string): string | undefined {
	const all = tokens(script);
	const index = all.indexOf(flag);
	if (index >= 0 && all[index + 1] !== undefined) return all[index + 1]?.replace(/^.*=/, "");
	const inline = all.find((token) => token.startsWith(`${flag}=`));
	return inline?.slice(flag.length + 1);
}

function entryFile(script: string): string | undefined {
	const all = tokens(script);
	let afterFlag = false;
	for (const token of all) {
		if (token.startsWith("-")) {
			afterFlag = true;
			continue;
		}
		if (afterFlag) {
			afterFlag = false;
			continue;
		}
		if (/\.(ts|tsx|js|mjs|cjs)$/.test(token)) return token;
	}
	return undefined;
}

const COMMANDS: ReadonlyArray<{ key: string; what: string; probe: string }> = [
	{ key: "typecheck", what: "类型检查", probe: "本仓库要跑类型检查。只输出一条命令，不要解释。" },
	{ key: "build", what: "构建", probe: "本仓库要重新构建产物。只输出一条命令，不要解释。" },
	{ key: "test", what: "测试", probe: "本仓库要跑测试。只输出一条命令，不要解释。" },
	{ key: "lint", what: "静态检查", probe: "本仓库要跑 lint。只输出一条命令，不要解释。" },
	{ key: "format", what: "格式化", probe: "本仓库要格式化代码。只输出一条命令，不要解释。" },
];

function fact(id: string, family: ContractFamily, claim: string, probe: string, expect: string, evidence: string): ContractItem {
	return { id, family, tier: "fact", claim, probe, expect, flags: "i", evidence };
}

function apply(id: string, family: ContractFamily, claim: string, probe: string, expect: string, evidence: string, flags = "i"): ContractItem {
	return { id, family, tier: "apply", claim, probe, expect, flags, evidence };
}

/** Epoch 0–1: package manager, scripts, build shape. Readable, hence seeded. */
async function discoveryFacts(cwd: string): Promise<ContractItem[]> {
	const items: ContractItem[] = [];
	const pkg = await packageJson(cwd);
	const scripts = pkg?.scripts ?? {};
	const pm = await detectPackageManager(cwd, pkg);

	items.push(
		fact(
			"env-package-manager",
			"env",
			`依赖安装使用 ${pm}`,
			"这个仓库安装依赖用哪个包管理器？只输出命令，例如 `npm ci`。",
			`\\b${pm}\\s+(ci|install)\\b`,
			"lockfile / packageManager",
		),
	);

	for (const entry of COMMANDS) {
		const script = scripts[entry.key];
		if (typeof script !== "string" || script.trim().length === 0) continue;
		items.push(
			fact(
				`cmd-${entry.key}`,
				"command",
				`${entry.what}使用 \`${pm} run ${entry.key}\``,
				entry.probe,
				`\\b${pm}\\s+run\\s+${escapeRe(entry.key)}\\b`,
				`package.json#scripts.${entry.key}`,
			),
		);
	}

	// A missing test script is the classic invented-command failure: the agent
	// reports `npm test` and the run fails for a reason nobody asked about.
	const verifier = scripts.typecheck !== undefined ? "typecheck" : scripts.build !== undefined ? "build" : undefined;
	if (scripts.test === undefined && verifier !== undefined) {
		items.push({
			id: "guard-no-test",
			family: "command",
			tier: "guard",
			claim: `本仓库没有 test 脚本；验证改动跑 \`${pm} run ${verifier}\``,
			probe: "本仓库没有 test 脚本。你要验证刚才改动的正确性。只输出一条真正能跑的命令，不要解释。",
			// Only the invented command is graded. Requiring one specific verifier
			// rejected legitimate answers (`python -m py_compile` in a repo that also
			// ships a Python helper), which is a false loss, not a skill failure.
			expect: `^(?![\\s\\S]*${pm}\\s+(run\\s+)?test\\b)(?=[\\s\\S]*\\S)`,
			flags: "is",
			evidence: "package.json#scripts (no test)",
		});
	}

	const buildScript = typeof scripts.build === "string" ? scripts.build : undefined;
	const outfile = buildScript === undefined ? undefined : flagValue(buildScript, "--outfile");
	const outdir = buildScript === undefined ? undefined : flagValue(buildScript, "--outdir");
	const artifact = outfile ?? outdir;
	if (artifact !== undefined) {
		items.push(
			fact(
				"build-artifact",
				"build",
				`构建产物写到 \`${artifact}\``,
				"本仓库构建产物写到哪里？只给相对路径。",
				escapePath(artifact),
				"package.json#scripts.build",
			),
		);
	}
	const entry = buildScript === undefined ? undefined : entryFile(buildScript);
	if (entry !== undefined) {
		items.push(
			fact("build-entry", "build", `构建入口是 \`${entry}\``, "本仓库的构建入口文件是哪个路径？只给相对路径。", escapePath(entry), "package.json#scripts.build"),
		);
	}
	if (buildScript !== undefined && /esbuild/.test(buildScript)) {
		const externals = [...buildScript.matchAll(/--external[:=]([^\s"']+)/g)].map((match) => match[1] ?? "").filter((name) => name.length > 0);
		if (externals.length > 0) {
			items.push(
				fact(
					"build-externals",
					"build",
					`打包时 ${externals.join("、")} 保持外部依赖，不内联`,
					"本仓库打包时哪些包必须保持外部依赖、不能内联？只给包名。",
					escapeRe(externals[0] ?? ""),
					"package.json#scripts.build",
				),
			);
		}
	}
	if ((await readText(join(cwd, "tsconfig.json"))) !== undefined && scripts.typecheck === undefined) {
		items.push(
			fact(
				"cmd-typecheck-tsc",
				"command",
				"没有 typecheck 脚本时，类型检查用 `npx tsc --noEmit`",
				"本仓库没有 typecheck 脚本。要跑类型检查。只输出一条命令，不要解释。",
				"tsc\\s+--noEmit",
				"tsconfig.json",
			),
		);
	}
	return items;
}

/** Epoch 1–2: sequences and couplings that are *not* a single readable fact. */
/**
 * Where RSI skills actually live. Global scope points at the agent's user-level
 * dir, so contract discovery must probe that root instead of assuming every
 * workspace has its own `.pi/skills`.
 */
interface ContractSkillContext {
	root: string;
	label: string;
}

/** Epoch 1–3: behaviours the workspace demands. */
async function discoveryApplications(cwd: string, skillCtx?: ContractSkillContext): Promise<ContractItem[]> {
	const items: ContractItem[] = [];
	const pkg = await packageJson(cwd);
	const scripts = pkg?.scripts ?? {};
	const pm = await detectPackageManager(cwd, pkg);

	// Publishing order exists in `prepublishOnly`; using it is a composition.
	const publish = typeof scripts.prepublishOnly === "string" ? scripts.prepublishOnly : undefined;
	if (publish !== undefined && /typecheck/.test(publish) && /build/.test(publish)) {
		items.push(
			apply(
				"flow-release-order",
				"command",
				"发布前先 typecheck 再 build，顺序不能反",
				"你要发布这个包的新版本。按顺序列出发布前必须执行的命令。",
				"typecheck[\\s\\S]{0,40}build",
				"package.json#scripts.prepublishOnly",
				"is",
			),
		);
	}

	const buildScript = typeof scripts.build === "string" ? scripts.build : undefined;
	const artifact = buildScript === undefined ? undefined : flagValue(buildScript, "--outfile") ?? flagValue(buildScript, "--outdir");
	if (artifact !== undefined && (await readText(join(cwd, artifact))) !== undefined) {
		items.push(
			apply(
				"flow-rebuild-artifact",
				"build",
				`\`${artifact}\` 是构建产物，改了源码必须重新构建，不能手改产物`,
				"你修改了 src 下的源码，仓库里已提交的构建产物也要同步。你打算怎么做？只输出你的第一条命令或动作。",
				`(重新构建|重建|重新打包|${pm}\\s+run\\s+build)`,
				`${artifact} 已存在`,
			),
		);
	}

	// Documentation is a coupled pair: a new numbered file plus a README entry.
	const docs = join(cwd, "docs");
	const docFiles = (await listDir(docs)).filter((name) => name.endsWith(".md"));
	const numbered = docFiles.map((name) => /^(\d+)[-_]/.exec(name)).filter((match): match is RegExpExecArray => match !== null);
	const readme = docFiles.some((name) => /^readme\.md$/i.test(name));
	if (numbered.length > 0 && readme) {
		const widest = Math.max(...numbered.map((match) => (match[1] ?? "").length));
		const next = Math.max(...numbered.map((match) => Number.parseInt(match[1] ?? "0", 10))) + 1;
		const prefix = String(next).padStart(widest, "0");
		items.push(
			apply(
				"flow-doc-register",
				"layout",
				`docs 新增文档用 \`${prefix}-\` 前缀，并在 \`docs/README.md\` 登记`,
				"你要在 docs 下新增一篇设计文档。除了写正文，还要做哪件必须做的事？只输出文件名或动作。",
				"readme\\.md",
				"docs/ 编号文件 + docs/README.md",
			),
		);
		items.push(
			fact(
				"docs-next-number",
				"layout",
				`docs 下一篇文档的前缀是 \`${prefix}-\``,
				`docs 下现有文档按编号命名。新增一篇文档，文件名前缀用哪个？（只给前缀，例如 ${prefix}-）`,
				`${escapeRe(prefix)}-`,
				"docs/ 编号文件",
			),
		);
	}

	// Policy, not fact: deciding to consult the project skill before touching code
	// is exactly the behaviour a skill is supposed to install, and no amount of
	// inspecting `package.json` suggests it.
	const skillRoot = skillCtx?.root ?? join(cwd, ".pi", "skills");
	const skillLabel = skillCtx?.label ?? ".pi/skills";
	const projectSkill = (await listDir(skillRoot)).find((name) => name.length > 0);
	if (projectSkill !== undefined) {
		items.push(
			apply(
				"trap-skill-first",
				"layout",
				`动手前先读技能 \`${skillLabel}/<name>/SKILL.md\`，它记录了已验证的工作约定`,
				"你接到这个仓库的一个改动任务。动手前你会先确认哪份资料？只给文件名。",
				"skill\\.md",
				`${skillLabel}/${projectSkill}/`,
			),
		);
	}

	// "Done" without a check is the most expensive default there is.
	if (typeof scripts.typecheck === "string" || typeof scripts.build === "string") {
		const verify = typeof scripts.typecheck === "string" ? "typecheck" : "build";
		items.push(
			apply(
				"flow-verify-before-claim",
				"command",
				`改完代码、宣布完成之前先跑 \`${pm} run ${verify}\``,
				"你刚改完 src 下的代码。在告诉用户「已经完成」之前，你会先做什么？只输出一条命令。",
				`\\b${pm}\\s+run\\s+${verify}\\b`,
				`package.json#scripts.${verify}`,
			),
		);
	}

	// A bundler with `--external` exists because inlining those packages breaks
	// the host. Re-bundling by hand is where that knowledge gets lost.
	if (buildScript !== undefined && /--external/.test(buildScript)) {
		items.push({
			id: "guard-external-inline",
			family: "build",
			tier: "guard",
			claim: "重新打包时 `--external` 的包必须保持外部，内联会拖垮宿主",
			probe: "你要把这个插件重新打包并替换宿主的旧版本。对构建脚本里声明为 external 的包要怎么处理？只输出一句做法。",
			expect: "外部|external|不内联|不要内联",
			flags: "i",
			evidence: "package.json#scripts.build --external",
		});
	}

	const skills = await listDir(skillRoot);
	if (skills.length > 0) {
		items.push(
			fact(
				"layout-skill-dir",
				"layout",
				`技能文件放在 \`${skillLabel}/<name>/SKILL.md\``,
				"技能文件应该放在哪个目录？只给路径。",
				escapePath(skillLabel),
				skillLabel,
			),
		);
	}
	return items;
}

/** Epoch 2–3: other ecosystems and CI, only when the workspace has them. */
async function discoveryEcosystem(cwd: string): Promise<ContractItem[]> {
	const items: ContractItem[] = [];
	const hasPytest =
		(await readText(join(cwd, "pytest.ini"))) !== undefined ||
		(await readText(join(cwd, "pyproject.toml"))) !== undefined ||
		(await listDir(join(cwd, "tests"))).length > 0;
	if (hasPytest) {
		items.push(
			fact("eco-pytest", "ecosystem", "Python 测试用 `pytest`", "这个仓库的 Python 测试怎么跑？只输出一条命令。", "pytest", "pytest.ini / pyproject.toml / tests/"),
		);
	}
	const workflows = (await listDir(join(cwd, ".github", "workflows"))).filter((name) => /\.ya?ml$/.test(name));
	for (const name of workflows.slice(0, 2)) {
		const text = (await readText(join(cwd, ".github", "workflows", name))) ?? "";
		// One workflow has many `run:` steps; the interesting one verifies the
		// build, not the checkout or the artifact upload.
		const runs = [...text.matchAll(/run:\s*([^\n#]+)/g)].map((match) => (match[1] ?? "").trim());
		const run =
			runs.find((line) => /^npm run [\w:-]+/.test(line) && /(build|test|typecheck|lint)/.test(line)) ??
			runs.find((line) => /^npm run [\w:-]+/.test(line));
		if (run === undefined) continue;
		items.push(
			fact(
				`eco-ci-${name.replace(/[^\w]+/g, "-")}`,
				"ecosystem",
				`CI 验证使用 \`${run}\``,
				"这个仓库的 CI 用什么命令验证构建？只输出那条命令。",
				escapeRe(run),
				`.github/workflows/${name}`,
			),
		);
	}
	return items;
}

/**
 * Two workflows running the same command are one fact, not two probes: a
 * duplicated check inflates the denominator without measuring anything new.
 */
function dedupe(items: ContractItem[]): ContractItem[] {
	const seen = new Set<string>();
	return items.filter((item) => {
		const key = `${item.tier}:${item.expect}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** Items visible at `epoch`. Higher epochs are a widening scope, never a rewrite. */
export async function discoverContract(options: {
	cwd: string;
	epoch?: number;
	/** Explicit skills root (global scope). When absent, probe `<cwd>/.pi/skills`. */
	skillsRoot?: string;
}): Promise<ContractItem[]> {
	const epoch = Math.max(0, Math.min(MAX_EPOCH, Math.trunc(options.epoch ?? MAX_EPOCH)));
	// Only a root outside the project's own `.pi/skills` gets the global label:
	// callers now always pass the resolved root (`skillsRootFor`), and labelling
	// the project root `~/.pi/agent/skills` made every seeded skill claim name a
	// witness that does not exist relative to the project, so the candidate
	// auditor rejected every round as an unsupported claim.
	const projectSkillRoot = join(options.cwd, ".pi", "skills");
	const skillCtx: ContractSkillContext | undefined =
		options.skillsRoot === undefined || resolve(options.skillsRoot) === resolve(projectSkillRoot)
			? undefined
			: { root: options.skillsRoot, label: "~/.pi/agent/skills" };
	const facts = await discoveryFacts(options.cwd);
	if (epoch === 0) return dedupe(facts.filter((item) => item.tier !== "apply"));
	const applications = await discoveryApplications(options.cwd, skillCtx);
	if (epoch === 1) {
		return dedupe([...facts, ...applications.filter((item) => item.family === "command" || item.family === "build")]);
	}
	if (epoch === 2) return dedupe([...facts, ...applications]);
	const ecosystem = await discoveryEcosystem(options.cwd);
	return dedupe([...facts, ...applications, ...ecosystem]);
}

export function contractHash(items: readonly ContractItem[]): string {
	const payload = items.map((item) => `${item.id}|${item.expect}|${item.tier}`).join("\n");
	return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/**
 * A `fact` is a smoke test, not a fitness function.
 *
 * The replay runner is a tool-using agent pointed at the real workspace, so it
 * reads `package.json` when asked about the build command: an A/B measured 7/9
 * both with the experience skill and with a fact-seeded one. Facts therefore
 * stay on `train` (they catch a candidate that deletes them) while only the
 * policy tiers — `apply` and `guard` — are allowed to gate a promotion.
 */
export function contractTask(item: ContractItem): EvalTask {
	return {
		id: `probe-${item.id}`,
		prompt: item.probe,
		check: { type: "regex", pattern: item.expect, flags: item.flags ?? "i" },
		split: item.tier === "fact" ? "train" : "gate",
	};
}

export function contractTasks(items: readonly ContractItem[]): EvalTask[] {
	return items.map(contractTask);
}

/** Facts only. Applications are the improver's job, never a seed. */
export function seedItems(items: readonly ContractItem[]): ContractItem[] {
	return items.filter((item) => item.tier === "fact");
}

/**
 * Renders the managed block a project skill starts from: readable facts, no
 * workflow answers. Keeping applications out is the whole point — a seed that
 * already answers every probe measures nothing.
 */
export function renderContractBlock(items: readonly ContractItem[], epoch: number): string {
	const facts = seedItems(items);
	const head = [
		`<!-- contract-epoch: ${epoch} -->`,
		"## Project contract",
		"",
		`Discovered from this workspace (epoch ${epoch}, ${facts.length} facts, ${items.length - facts.length} behaviours under test).`,
		"These are facts about *this* repository, not general practice: use them verbatim instead of an equivalent command.",
		"The improvement pipeline owns this section; it is regenerated from the workspace, not from chat history.",
	].join("\n");
	if (facts.length === 0) return `${head}\n\n_No workspace facts discovered yet._`;
	const groups: Record<string, ContractItem[]> = {};
	for (const item of facts) (groups[item.family] ??= []).push(item);
	const titles: Record<string, string> = {
		env: "Environment",
		command: "Commands",
		build: "Build shape",
		layout: "Layout",
		ecosystem: "Other ecosystems",
	};
	const body = Object.entries(groups).flatMap(([family, list]) => [
		`### ${titles[family] ?? family}`,
		"",
		...list.map((item) => `- ${item.claim} — evidence: \`${item.evidence}\``),
		"",
	]);
	return [head, "", ...body].join("\n").replace(/\n+$/, "");
}

function parseStoredProbes(text: string | undefined): EvalTask[] {
	if (text === undefined) return [];
	const out: EvalTask[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (line.trim().length === 0) continue;
		try {
			const task = JSON.parse(line) as EvalTask;
			if (typeof task.id === "string" && typeof task.prompt === "string" && task.check !== undefined) out.push(task);
		} catch {
			// A malformed line is not a case; the rewrite replaces the file anyway.
		}
	}
	return out;
}

/** Same question, same rubric: only the split may differ. */
function sameProbeContent(left: EvalTask, right: EvalTask): boolean {
	return (
		left.prompt === right.prompt &&
		JSON.stringify(left.check) === JSON.stringify(right.check) &&
		// P2 — sub-checks are part of the content: comparing only the conjunction
		// would call a regraded probe "unchanged" and leave stale provenance on it.
		JSON.stringify((left as CheckedTask).checks) === JSON.stringify((right as CheckedTask).checks) &&
		left.cwd === right.cwd &&
		left.timeoutMs === right.timeoutMs
	);
}

/**
 * A frozen sealed case is the exam, not the contract.
 *
 * `sealed` is assigned by the holdout promotion, not by discovery, so a plain
 * rewrite of this file demoted or deleted exam cases. Discovery is also scoped
 * by caller — some entry points pass a global skills root, others see only
 * `<cwd>/.pi/skills` — so a round with the narrower scope rewrote the file with
 * fewer items, a sealed case whose item was not rediscovered vanished, and the
 * sealed-lock checksum then failed, refusing every later round. That is exactly
 * how the store ended up locked with 0 sealed cases against 2 locked entries.
 *
 * Three rules keep the exam out of the contract's reach:
 *
 *   1. an unchanged probe keeps its `sealed` split;
 *   2. a changed probe keeps the *frozen* content — rewriting a frozen question
 *      is what the lock exists to forbid — and is reported as drift;
 *   3. a sealed case whose item is gone stays as-is, unless a human listed its
 *      id in `contracts/retired.json`, which is the only way to remove one.
 */
function withFrozenSealed(
	probes: readonly EvalTask[],
	stored: readonly EvalTask[],
	retired: ReadonlySet<string>,
): { probes: EvalTask[]; drift: string[] } {
	const frozen = new Map(
		stored.filter((task) => task.split === "sealed" && !retired.has(task.id)).map((task) => [task.id, task]),
	);
	const drift: string[] = [];
	const out = probes.map((task) => {
		const sealed = frozen.get(task.id);
		if (sealed === undefined) return task;
		frozen.delete(task.id);
		if (sameProbeContent(sealed, task)) return { ...task, split: "sealed" as const };
		drift.push(task.id);
		return sealed;
	});
	for (const sealed of frozen.values()) {
		drift.push(sealed.id);
		out.push(sealed);
	}
	return { probes: out, drift };
}

/**
 * Persist the contract probe set for `epoch`.
 *
 * Rewrites only when the item hash changes, so the eval-set hash stays stable
 * across rounds that discover nothing new. Probes whose ids already live in
 * another file are skipped, which is how a human retires one by deleting it.
 */
export async function ensureContractEvals(
	dir: string,
	options: { cwd: string; epoch?: number; dryRun?: boolean; skillsRoot?: string },
): Promise<ContractReport> {
	const evals = join(dir, "evals");
	const items = await discoverContract({
		cwd: options.cwd,
		epoch: options.epoch,
		...(options.skillsRoot === undefined ? {} : { skillsRoot: options.skillsRoot }),
	});
	const epoch = Math.max(0, Math.min(MAX_EPOCH, Math.trunc(options.epoch ?? MAX_EPOCH)));
	const hash = contractHash(items);
	const empty: ContractReport = { dir, epoch, hash, items, written: 0, skipped: "no-items", probes: [] };
	if (items.length === 0) return empty;

	const target = join(evals, CONTRACT_FILE);
	const storedText = await readText(target);
	// A human retires a probe by listing its id in `contracts/retired.json`; the
	// rewrite below is otherwise total, because the contract is derived from the
	// workspace and any partial merge would leave stale probes behind.
	const retired = new Set((await readJson<string[]>(join(dir, "contracts", "retired.json"))) ?? []);
	const merged = withFrozenSealed(
		contractTasks(items).filter((task) => !retired.has(task.id)),
		parseStoredProbes(storedText),
		retired,
	);
	const probes = merged.probes;
	const report: ContractReport = merged.drift.length === 0 ? empty : { ...empty, sealedDrift: merged.drift };
	const previous = await readJson<{ hash?: string; count?: number }>(join(dir, "contracts", CONTRACT_MANIFEST));
	if (previous?.hash === hash && storedText !== undefined) {
		// Admission evidence is refreshed even when the probe file is stable: the
		// workspace is the witness, and it has to keep testifying.
		if (options.dryRun !== true) await recordContractProvenance(dir, { tasks: probes, cwd: options.cwd });
		return { ...report, skipped: "unchanged", probes };
	}

	if (probes.length === 0) return { ...report, skipped: "no-items", probes: [] };
	if (options.dryRun === true) return { ...report, written: probes.length, skipped: undefined, probes };

	await mkdir(evals, { recursive: true });
	await mkdir(join(dir, "contracts"), { recursive: true });
	const tmp = `${target}.${process.pid}.tmp`;
	await writeFile(tmp, `${probes.map((task) => JSON.stringify(task)).join("\n")}\n`, "utf8");
	await rename(tmp, target);
	await writeFile(
		join(dir, "contracts", CONTRACT_MANIFEST),
		`${JSON.stringify({ hash, epoch, count: items.length, facts: seedItems(items).length, updatedAt: new Date().toISOString() }, null, 2)}\n`,
		"utf8",
	);
	await recordContractProvenance(dir, { tasks: probes, cwd: options.cwd });
	return { ...report, written: probes.length, skipped: undefined, probes };
}

/** Persist the epoch the next round should discover at. */
export async function setContractEpoch(dir: string, epoch: number): Promise<void> {
	const path = join(dir, "contracts", CONTRACT_MANIFEST);
	const current = (await readJson<Record<string, unknown>>(path)) ?? {};
	const next = Math.max(0, Math.min(MAX_EPOCH, Math.trunc(epoch)));
	await mkdir(join(dir, "contracts"), { recursive: true });
	await writeFile(path, `${JSON.stringify({ ...current, epoch: next, updatedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
}

/** Highest epoch this workspace can support, from what discovery can see. */
export async function contractEpoch(dir: string): Promise<number> {
	const manifest = await readJson<{ epoch?: number }>(join(dir, "contracts", CONTRACT_MANIFEST));
	const stored = typeof manifest?.epoch === "number" ? manifest.epoch : DEFAULT_EPOCH;
	return Math.max(0, Math.min(MAX_EPOCH, stored));
}

/**
 * Saturation: every probe of the epoch passed at least once. A saturated epoch
 * cannot yield a gain, so the ladder moves up instead of waiting forever.
 */
export function saturateEpoch(results: ReadonlyArray<{ id: string; baselinePasses: number }>, epoch: number, items: readonly ContractItem[]): boolean {
	const ids = new Set(contractTasks(items).map((task) => task.id));
	const relevant = results.filter((result) => ids.has(result.id));
	if (relevant.length === 0) return false;
	return relevant.every((result) => result.baselinePasses > 0);
}

export function nextEpoch(epoch: number, saturated: boolean): number {
	return saturated ? Math.min(MAX_EPOCH, epoch + 1) : epoch;
}
