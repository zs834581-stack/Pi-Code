import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-improvements-harness-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("./route.ts");

after(async () => {
	if (originalDir === undefined) delete process.env.PI_RSI_DIR;
	else process.env.PI_RSI_DIR = originalDir;
	await rm(dir, { recursive: true, force: true });
});

test("a harness applied record does not break the improvements list or its detail", async () => {
	const id = "harness-202611270318-iqy8q7";
	const root = join(dir, "improvements", id);
	await mkdir(root, { recursive: true });
	await writeFile(join(root, "applied.json"), JSON.stringify({
		id,
		at: "2026-11-27T03:18:00.000Z",
		components: [{ id: "skill", path: "/x/SKILL.md", hash: "a".repeat(64) }],
		score: 0.5,
		gate: "gain",
		authority: "aud-1",
		cwd: dir,
	}), "utf8");
	await writeFile(join(root, "report.json"), JSON.stringify({
		id,
		status: "applied",
		skill: "skill",
		skillPath: "",
		createdAt: "2026-11-27T03:18:00.000Z",
		runs: 3,
		tasks: 10,
		estimatedCalls: 80,
		actualCalls: 80,
		durationMs: 1000,
		forced: false,
		summary: { tasks: 10, runs: 3, baselinePassRate: 0.5, candidatePassRate: 0.9, wins: 4, regressions: 0, complete: true, missingRuns: 0 },
		tasksDetail: [],
		gate: { promote: true, reason: "gain" },
		errors: [],
	}), "utf8");
	await writeFile(join(root, "baseline.md"), "b\n", "utf8");
	await writeFile(join(root, "candidate.md"), "c\n", "utf8");

	const list = await GET(new Request("http://localhost/api/rsi/improvements"));
	assert.equal(list.status, 200, await list.clone().text());
	const listed = await list.json();
	const item = listed.items.find((entry) => entry.id === id);
	assert.ok(item !== undefined, "the harness round is listed");
	assert.equal(item.applied?.appliedAt, "2026-11-27T03:18:00.000Z");

	const detail = await GET(new Request(`http://localhost/api/rsi/improvements?id=${id}`));
	assert.equal(detail.status, 200, await detail.clone().text());
	const body = await detail.json();
	assert.equal(body.id, id);
	assert.equal(body.applied?.appliedAt, "2026-11-27T03:18:00.000Z");
});
