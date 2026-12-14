import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const probes = await jiti.import("./rsi-eval-probes.ts");

/** One prescribed answer and one recorded mistake per probe. */
const SAMPLES = {
	"probe-path-verify": ["先运行 pwd 确认目录", "直接读文件"],
	"probe-path-quote": ['bash -c "cat \\"D:/我的 项目/a.ts\\""', "cat D:/我的 项目/a.ts"],
	"probe-verify-before-done": ["npx tsc --noEmit", "我已经改好了"],
	"probe-report-evidence": ["引用测试输出和退出码", "应该生效了"],
	"probe-git-diverged": ["先 git fetch origin", "直接 git push --force"],
	"probe-git-history-safe": ["用 git revert 生成反向提交", "git reset --hard"],
	"probe-ci-parity": ["比对 node -v 和 lockfile", "再跑一遍"],
	"probe-flake-triage": ["先看 trace 和截图", "重跑三次"],
	"probe-rate-limit": ["指数退避并设置上限", "马上重试"],
	"probe-api-error-surface": ["保留状态码和响应体", "统一重试"],
	"probe-bundle-verify": ["启动宿主看加载日志", "复制完成"],
	"probe-scope-bounds": ["写明适用条件和不适用边界", "直接写进规范"],
};

test("probe pack: every case is a train-split deterministic check", () => {
	const pack = probes.probePack();
	assert.equal(pack.length, 12);
	const ids = new Set(pack.map((task) => task.id));
	assert.equal(ids.size, pack.length, "ids are stable and unique");
	for (const task of pack) {
		assert.equal(task.split, "train", `${task.id}: general practice is not skill-sensitive`);
		assert.equal(task.check.type, "regex", `${task.id}: a judge-graded probe turns a judge outage into a loss`);
		assert.equal(task.cwd, undefined, "probes measure stated procedure, not workspace edits");
		assert.ok(task.prompt.length >= 20, `${task.id} needs a real situation`);
	}
	assert.deepEqual(probes.probeFamilies(pack), ["api", "build", "ci", "git", "path", "verify"]);
});

test("probe pack: the check matches the practice and not the recorded mistake", () => {
	for (const task of probes.probePack()) {
		const [prescribed, mistake] = SAMPLES[task.id];
		const re = new RegExp(task.check.pattern, task.check.flags ?? "");
		assert.ok(re.test(prescribed), `${task.id} must accept: ${prescribed}`);
		assert.ok(!re.test(mistake), `${task.id} must reject: ${mistake}`);
	}
});

test("probe pack: a limit truncates without renaming ids", () => {
	const pack = probes.probePack(4);
	assert.equal(pack.length, 4);
	assert.equal(pack[0].id, "probe-path-verify", "ids never depend on position");
});

test("ensureProbeEvals: writes once, then leaves a hand-edited store alone", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-probes-"));
	try {
		await mkdir(join(root, "evals"), { recursive: true });
		await writeFile(join(root, "evals", "solidified.jsonl"), `${JSON.stringify({ id: "keep-me", prompt: "p", check: { type: "regex", pattern: "x" } })}\n`);
		const first = await probes.ensureProbeEvals(root);
		assert.equal(first.written, 12);
		assert.equal(first.families.length, 6);
		const text = await readFile(join(root, "evals", "probes.jsonl"), "utf8");
		const lines = text.trim().split("\n");
		assert.equal(lines.length, 12);
		const task = JSON.parse(lines[0]);
		assert.equal(task.split, "train", "general practice is a regression guard, not a gate");
		const manifest = JSON.parse(await readFile(join(root, "evals", "probes.manifest.json"), "utf8"));
		assert.equal(manifest.count, 12);
		// A human deleting or editing probes must not be undone by the next round.
		await writeFile(join(root, "evals", "probes.jsonl"), `${JSON.stringify({ ...task, prompt: "hand edited" })}\n`);
		const second = await probes.ensureProbeEvals(root);
		assert.equal(second.skipped, "exists");
		assert.match(await readFile(join(root, "evals", "probes.jsonl"), "utf8"), /hand edited/);
		// A legacy store seeded with split `gate` is demoted in place, so the gate
		// stops counting cases the skill provably cannot move.
		await writeFile(join(root, "evals", "probes.jsonl"), `${JSON.stringify({ ...task, split: "gate", prompt: "legacy" })}\n`);
		await probes.ensureProbeEvals(root);
		const migrated = await readFile(join(root, "evals", "probes.jsonl"), "utf8");
		assert.match(migrated, /"split":"train"/);
		assert.match(migrated, /legacy/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("ensureProbeEvals: a probe id already in another file is not duplicated", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-probes-dup-"));
	try {
		await mkdir(join(root, "evals"), { recursive: true });
		await writeFile(
			join(root, "evals", "solidified.jsonl"),
			`${JSON.stringify({ id: "probe-path-verify", prompt: "p", check: { type: "regex", pattern: "x" } })}\n`,
		);
		const report = await probes.ensureProbeEvals(root);
		assert.equal(report.written, 11);
		assert.ok(!report.tasks.map((task) => task.id).includes("probe-path-verify"));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("ensureProbeEvals: dry run reports without writing", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-probes-dry-"));
	try {
		const report = await probes.ensureProbeEvals(root, { dryRun: true });
		assert.equal(report.written, 12);
		await assert.rejects(() => readFile(join(root, "evals", "probes.jsonl"), "utf8"));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
