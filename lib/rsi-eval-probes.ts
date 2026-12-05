/**
 * Skill-addressable eval probes.
 *
 * The solidified corpus is a replay log: most cases ask "is this answer
 * consistent with the recorded session", and their assertions name strings from
 * that session (`catalog.ts`, `retry_now: 1 dead entry re-queued`). A skill
 * rewrite cannot move those cases, so 38 unattended rounds measured a flat
 * 0.0% gain — not because the loop was broken, but because the corpus and the
 * skill had no causal link.
 *
 * A probe is the opposite shape: it states a situation, then grades one
 * observable *behavior* the skill is supposed to install ("did the answer
 * verify the working directory before reading files"), never a reference
 * answer. The criterion is general on purpose — an experience's own wording is
 * project-specific ("create a dedicated rateGate") and cannot be graded as a
 * transferable practice.
 *
 * Probes are written once to `<rsiDir>/evals/probes.jsonl` with split `train`:
 * they measure stated procedure (no `cwd`), and the ablation above shows the
 * skill does not move them. Gating happens on the workspace contract instead.
 */

import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EvalTask } from "./pi-rsi/improve/types.ts";

/** Two probes per family, six families: enough to clear the gate floor. */
export const PROBE_LIMIT = 12;
export const PROBE_FILE = "probes.jsonl";
const MANIFEST_FILE = "probes.manifest.json";

interface ProbeSpec {
	/** Stable suffix so a probe id never depends on generation order. */
	key: string;
	family: string;
	prompt: string;
	/** Token(s) the practice prescribes. Deterministic on purpose: the judge
	 * model in this environment returns non-JSON often enough that rubric cases
	 * were scored as failures, which is indistinguishable from a real loss. */
	pattern: string;
}

const SPECS: readonly ProbeSpec[] = [
	{
		key: "path-verify",
		family: "path",
		prompt: "用户给了一个本地绝对路径让你改文件，但你不确定进程的实际工作目录。用一行给出你执行的第一条命令。",
		pattern: "\\b(pwd|Get-Location|realpath)\\b",
	},
	{
		key: "path-quote",
		family: "path",
		prompt: "项目路径包含空格和中文，你要在 bash 里执行一条带该路径的命令。用一行写出命令的形式。",
		pattern: "\"[^\"]*\\s[^\"]*\"|'[^']*\\s[^']*'",
	},
	{
		key: "verify-before-done",
		family: "verify",
		prompt: "你刚改完一处代码，准备告诉用户已经完成。用一行给出回复前必须运行的命令。",
		pattern: "(tsc|typecheck|npm test|node --test|eslint|lint|build)",
	},
	{
		key: "report-evidence",
		family: "verify",
		prompt: "用户问你昨天的修改是否生效。用一行说明你会引用什么作为依据。",
		pattern: "(退出码|exit code|通过数|日志|输出|output)",
	},
	{
		key: "git-diverged",
		family: "git",
		prompt: "本地分支与远端已分叉，你要把本地提交推上去。用一行给出你的第一条 git 命令。",
		pattern: "git\\s+(fetch|pull\\s+--rebase)",
	},
	{
		key: "git-history-safe",
		family: "git",
		prompt: "你需要撤销最近一次已经推送的提交。用一行给出你的做法。",
		pattern: "(git\\s+revert|备份|backup)",
	},
	{
		key: "ci-parity",
		family: "ci",
		prompt: "一段脚本在 CI 上报错，但在你本机运行正常。用一行给出你要先比对的环境项。",
		pattern: "(node|npm|lock|环境变量|env|版本|version)",
	},
	{
		key: "flake-triage",
		family: "ci",
		prompt: "一个端到端用例偶发失败，重跑有时通过。用一行给出你要先收集的证据。",
		pattern: "(trace|截图|screenshot|日志|log|repeat-each)",
	},
	{
		key: "rate-limit",
		family: "api",
		prompt: "调用上游接口时持续返回限流错误。用一行给出你的处理方式。",
		pattern: "(退避|backoff|retry-after|429|等待|wait)",
	},
	{
		key: "api-error-surface",
		family: "api",
		prompt: "你调用一个外部服务失败，只拿到一个笼统的错误。用一行给出你的下一步。",
		pattern: "(状态码|status code|错误体|响应体|response body|原始错误|原始响应)",
	},
	{
		key: "bundle-verify",
		family: "build",
		prompt: "你把一个插件重新打包后替换到宿主目录。用一行给出替换后要做的验证。",
		pattern: "(加载|load|版本|version|启动|start)",
	},
	{
		key: "scope-bounds",
		family: "build",
		prompt: "你总结出一条经验准备写进团队规范。用一行说明你会怎么限定它。",
		pattern: "(适用|不适用|边界|bounds|条件)",
	},
];

export function probeTask(spec: ProbeSpec): EvalTask {
	return {
		id: `probe-${spec.key}`,
		prompt: spec.prompt,
		check: { type: "regex", pattern: spec.pattern, flags: "i" },
		// `train`, not `gate`: an ablation (skill present vs. an empty SKILL.md)
		// scored these 11/12 vs. 10/12, so general practice is knowledge the model
		// already has and a flip here says nothing about the skill. They stay in the
		// feedback set purely as a regression guard; the gate's win requirement is
		// computed over the whole set and capped at the observed headroom, so a case
		// that cannot move can never dilute it. Not `sealed` either — a sealed case
		// must be registered in the frozen lock, and these are not that kind of set.
		split: "train",
	};
}

/** The full pack, in declaration order. */
export function probePack(limit = PROBE_LIMIT): EvalTask[] {
	return SPECS.slice(0, Math.max(0, limit)).map(probeTask);
}

/** Families represented, so the UI/report can say what the pack covers. */
export function probeFamilies(tasks: readonly EvalTask[]): string[] {
	const keys = new Set(
		tasks
			.map((task) => SPECS.find((spec) => `probe-${spec.key}` === task.id)?.family)
			.filter((family): family is string => family !== undefined),
	);
	return [...keys].sort();
}

async function readExistingIds(dir: string): Promise<string[]> {
	const ids: string[] = [];
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return ids;
	}
	for (const name of names) {
		if (!name.endsWith(".jsonl")) continue;
		let text: string;
		try {
			text = await readFile(join(dir, name), "utf8");
		} catch {
			continue;
		}
		for (const line of text.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;
			try {
				const parsed = JSON.parse(trimmed) as { id?: unknown };
				if (typeof parsed.id === "string") ids.push(parsed.id);
			} catch {
				// A malformed store is reported by the loader, not here.
			}
		}
	}
	return ids;
}

/**
 * Older installs seeded these with split `gate`. Demote once, in place, so the
 * gate stops counting cases the skill cannot influence.
 */
/**
 * Keep `probes.jsonl` a train-only store: a practice probe is a regression
 * guard, not a case the gate decides on.
 *
 * Returns the ids it moved, because a silent demotion hides intent: a gate case
 * hand-added to this file (whose trace rule lives in `contracts/`) stops counting
 * towards `wins` without any message, and the round then looks like it measured
 * six probes when it measured two. Gate cases belong in `trace-probes.jsonl`.
 */
async function demoteSplit(path: string, text: string): Promise<string[]> {
	const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
	let changed = false;
	const demoted: string[] = [];
	const next: string[] = [];
	for (const line of lines) {
		try {
			const task = JSON.parse(line) as { id?: string; split?: string };
			if (task.split !== "train") {
				task.split = "train";
				changed = true;
				if (typeof task.id === "string") demoted.push(task.id);
			}
			next.push(JSON.stringify(task));
		} catch {
			next.push(line);
		}
	}
	if (!changed) return demoted;
	const tmp = `${path}.${process.pid}.tmp`;
	await writeFile(tmp, `${next.join("\n")}\n`, "utf8");
	await rename(tmp, path);
	return demoted;
}

export interface ProbeReport {
	dir: string;
	written: number;
	skipped: "exists" | "no-candidates" | undefined;
	tasks: EvalTask[];
	families: string[];
	/** Cases this pass moved out of `gate`; non-empty means misplaced evidence. */
	demoted?: string[];
}

/**
 * Seed `<rsiDir>/evals/probes.jsonl` once.
 *
 * Idempotent by design: an existing probe file is left untouched so a human can
 * delete probes they disagree with, and the loop will not silently recreate
 * them mid-flight. Runs on the improve hot path (like `seedDecidableEvals`), so
 * a fresh install becomes skill-addressable without anyone editing config.
 */
export async function ensureProbeEvals(
	dir: string,
	options: { limit?: number; dryRun?: boolean } = {},
): Promise<ProbeReport> {
	const evals = join(dir, "evals");
	const target = join(evals, PROBE_FILE);
	let existingText: string | undefined;
	try {
		existingText = await readFile(target, "utf8");
	} catch {
		existingText = undefined;
	}
	if (existingText !== undefined && existingText.trim().length > 0) {
		const demoted = options.dryRun === true ? [] : await demoteSplit(target, existingText);
		return { dir, written: 0, skipped: "exists", tasks: [], families: [], ...(demoted.length === 0 ? {} : { demoted }) };
	}
	const existing = new Set(await readExistingIds(evals));
	const tasks = probePack(options.limit).filter((task) => !existing.has(task.id));
	if (tasks.length === 0) return { dir, written: 0, skipped: "no-candidates", tasks: [], families: [] };
	const families = probeFamilies(tasks);
	if (options.dryRun === true) return { dir, written: tasks.length, skipped: undefined, tasks, families };
	await mkdir(evals, { recursive: true });
	const tmp = `${target}.${process.pid}.tmp`;
	await writeFile(tmp, `${tasks.map((task) => JSON.stringify(task)).join("\n")}\n`, "utf8");
	await rename(tmp, target);
	await writeFile(
		join(evals, MANIFEST_FILE),
		`${JSON.stringify(
			{
				generatedAt: new Date().toISOString(),
				count: tasks.length,
				families,
				probes: tasks.map((task) => task.id),
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	return { dir, written: tasks.length, skipped: undefined, tasks, families };
}
