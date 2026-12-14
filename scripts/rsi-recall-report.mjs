/**
 * Recall hit-rate report for the live experience store.
 *
 * Answers one question with numbers instead of opinion: when a real user prompt
 * arrives, does recall actually return the lesson that matches it? Run against
 * the store the app uses (`$PI_RSI_DIR` or `<agentDir>/rsi`):
 *
 *   node --experimental-strip-types scripts/rsi-recall-report.mjs [--dir <rsi>] [--cwd <project>] [--json]
 *
 * Exit code is always 0: this reports, it does not gate.
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { loadExperiences, experienceFilePath } from "../lib/pi-rsi/store.ts";
import { scoreExperience, selectExperiences, tokenize } from "../lib/pi-rsi/score.ts";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
	const at = args.indexOf(name);
	return at === -1 || at + 1 >= args.length ? fallback : args[at + 1];
};
const json = args.includes("--json");

function agentDir() {
	const configured = process.env.PI_CODING_AGENT_DIR?.trim();
	return configured !== undefined && configured.length > 0 ? configured : join(homedir(), ".pi", "agent");
}

const dir = resolve(flag("--dir", process.env.PI_RSI_DIR?.trim() || join(agentDir(), "rsi")));

/** Prompts taken from real sessions, not synthesised: Chinese, English, and terse. */
const QUERIES = [
	{ q: "playwright 测试超时了，怎么排查", why: "中文：测试失败" },
	{ q: "subagent 探索目录失败", why: "中文：subagent 路径" },
	{ q: "请继续执行任务", why: "空信息量指令" },
	{ q: "npm run build 失败", why: "构建失败" },
	{ q: "Turbopack loader path outside configured roots", why: "英文报错原文" },
	{ q: "git push 被拒绝", why: "git 操作" },
	{ q: "怎么给这个项目加测试", why: "中文：工程实践" },
	{ q: "eslint 报 no-unused-vars", why: "lint 报错" },
	{ q: "Next.js 页面白屏", why: "运行时问题" },
	{ q: "把 V4 的 node_modules 复制过来", why: "具体任务" },
	{ q: "postcss tailwind 不生效", why: "样式构建" },
	{ q: "改一下按钮颜色", why: "简单任务" },
];

const list = await loadExperiences(experienceFilePath(dir));
const cwd = resolve(flag("--cwd", process.cwd()));
const limit = 5;

const rows = QUERIES.map(({ q, why }) => {
	const exact = selectExperiences(list, { query: q, cwd, limit });
	const strict = selectExperiences(list, { query: q, cwd, limit, fallback: false });
	const withFallback = selectExperiences(list, { query: q, cwd, limit, fallback: true });
	// Which branch produced the injection: a returned row that scores at or above
	// the cross-project floor was recalled for its content; anything else is the
	// rotation, which ignores the prompt entirely. The two are not interchangeable
	// and must not be summed into one "hit rate".
	const tokens = tokenize(q);
	const relevant = withFallback.filter((exp) => scoreExperience(exp, tokens, []) >= 2).length;
	const source = strict.length > 0 ? "project" : relevant > 0 ? "cross-project" : withFallback.length > 0 ? "rotation" : "none";
	return {
		prompt: q,
		why,
		exact: exact.length,
		strict: strict.length,
		withFallback: withFallback.length,
		relevant,
		rotated: withFallback.length - relevant,
		source,
		top: exact[0]?.trigger ?? withFallback[0]?.trigger ?? "",
		topId: exact[0]?.id ?? withFallback[0]?.id ?? "",
	};
});

const injectedOnce = list.filter((exp) => exp.stats.injected > 0).length;
const adopted = list.filter((exp) => exp.stats.adopted > 0).length;
const succeeded = list.filter((exp) => exp.stats.succeeded > 0).length;
const cjk = list.filter((exp) => /[\u4e00-\u9fa5]/.test(`${exp.trigger} ${exp.action}`)).length;
const origins = new Map();
for (const exp of list) {
	const key = exp.originCwd ?? "(global)";
	origins.set(key, (origins.get(key) ?? 0) + 1);
}
const summary = {
	dir,
	cwd,
	store: { total: list.length, cjk, injectedOnce, adopted, succeeded },
	projectHitRate: `${rows.filter((row) => row.strict > 0).length}/${rows.length}`,
	relevantHitRate: `${rows.filter((row) => row.strict > 0 || row.relevant > 0).length}/${rows.length}`,
	injectionRate: `${rows.filter((row) => row.withFallback > 0).length}/${rows.length}`,
	rotationOnly: `${rows.filter((row) => row.source === "rotation").length}/${rows.length}`,
	avgResults: Number((rows.reduce((sum, row) => sum + row.withFallback, 0) / rows.length).toFixed(1)),
};

if (json) {
	console.log(JSON.stringify({ summary, rows, origins: Object.fromEntries(origins) }, null, 2));
} else {
	const pad = (value, width) => String(value).padEnd(width);
	console.log(`store: ${dir}`);
	console.log(`cwd:   ${cwd}`);
	console.log(
		`records: ${summary.store.total} | chinese: ${cjk} | ever injected: ${injectedOnce} | adopted: ${adopted} | succeeded: ${succeeded}`,
	);
	console.log(`project-only hits: ${summary.projectHitRate} | any relevant hit: ${summary.relevantHitRate}`);
	console.log(`injection rate: ${summary.injectionRate} (rotation-only: ${summary.rotationOnly}) | avg rows: ${summary.avgResults}`);
	console.log("");
	console.log(`${pad("source", 15)}${pad("hits", 6)}${pad("relevant", 10)}${pad("rotated", 9)}prompt`);
	for (const row of rows) {
		console.log(`${pad(row.source, 15)}${pad(row.withFallback, 6)}${pad(row.relevant, 10)}${pad(row.rotated, 9)}${row.prompt}`);
	}
	console.log("");
	console.log("top hit per prompt:");
	for (const row of rows) {
		console.log(`- ${row.prompt} -> ${row.topId === "" ? "(none)" : `${row.topId} ${row.top.slice(0, 70)}`}`);
	}
	console.log("");
	console.log("origins:");
	for (const [key, count] of [...origins].sort((a, b) => b[1] - a[1])) console.log(`  ${count}\t${key}`);
}

// Local store files the report depends on, for when a number looks wrong.
await readFile(experienceFilePath(dir), "utf8").catch(() => {
	console.error(`warning: no experience store at ${experienceFilePath(dir)}`);
});
