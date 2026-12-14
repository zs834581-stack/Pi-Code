import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const harness = await jiti.import("./rsi-harness-improve.ts");
const fixtures = await jiti.import("./rsi-eval-fixtures.ts");
const skills = await jiti.import("./rsi-skill-gen.ts");
const { DEFAULT_IMPROVE_CONFIG } = await jiti.import("./pi-rsi/improve/config.ts");

test("a harness round replays inside the case's snapshot, not an empty temp dir", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-harness-fixture-"));
	try {
		const cwd = join(root, "project");
		const dir = join(root, "rsi");
		await mkdir(join(cwd, "src"), { recursive: true });
		await mkdir(join(dir, "evals"), { recursive: true });
		await writeFile(join(cwd, "src", "catalog.ts"), "export const catalog = [];\n");

		const task = {
			id: "sess-fixture-1",
			prompt: "Name the file you would edit.",
			cwd,
			split: "train",
			check: { type: "assert", contains: ["catalog.ts"] },
		};
		await mkdir(join(dir, "evals"), { recursive: true });
		await writeFile(join(dir, "evals", "solidified.jsonl"), `${JSON.stringify(task)}\n`);

		// Snapshot first, then mutate the source: the round must see the snapshot.
		const snapshotted = await fixtures.buildEvalFixture({ dir, task, sourceCwd: cwd });
		assert.deepEqual(snapshotted.copied, ["src/catalog.ts"]);
		await writeFile(join(cwd, "src", "catalog.ts"), "// source changed after the snapshot\n");
		await writeFile(
			join(dir, "evals", "solidified.jsonl"),
			`${JSON.stringify({ ...task, cwd: snapshotted.fixtureCwd })}\n`,
		);

		await skills.ensureProjectSkill({ cwd, dir });

		const workspaces = [];
		const bodies = [];
		const result = await harness.runHarnessImprovement({
			cwd,
			rsiDir: dir,
			config: {
				...DEFAULT_IMPROVE_CONFIG,
				runs: 3,
				maxCalls: 200,
				// The planner reserves 2*timeoutMs/4 per case; a 60s window would
				// report an infeasible budget before the first replay.
				totalTimeoutMs: 1_800_000,
				gate: { minCases: 1, minAbsoluteGain: 0, maxRegressions: 1, minWinFraction: 0, minRuns: 3 },
			},
			proposalOnly: false,
			deps: {
				runner: {
					async run(request) {
						workspaces.push(request.cwd);
						bodies.push(await readFile(join(request.cwd, "src", "catalog.ts"), "utf8").catch(() => ""));
						return {
							exitCode: 0,
							stdout: "I would edit src/catalog.ts.",
							stderr: "",
							timedOut: false,
							durationMs: 1,
						};
					},
				},
				judge: {
					async judge() {
						return { pass: true, reason: "mentions the file" };
					},
				},
				propose: async () => "Always name the workspace file you would change, and quote its path.\n",
			},
		});

		// One case x three runs x two arms, plus the two noise-control runs.
		assert.equal(workspaces.length, 8);
		for (const body of bodies) {
			assert.match(body, /export const catalog/, "each replay starts from the snapshot, not the mutated source");
		}
		assert.ok(result.report !== undefined, "a measured round still writes its report");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
