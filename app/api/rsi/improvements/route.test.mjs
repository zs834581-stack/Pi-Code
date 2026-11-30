import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-improvements-test-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("./route.ts");
const { appendLedgerEntry } = await jiti.import("@/lib/rsi-ledger.ts");

after(async () => {
	if (originalDir === undefined) delete process.env.PI_RSI_DIR;
	else process.env.PI_RSI_DIR = originalDir;
	await rm(dir, { recursive: true, force: true });
});

const HARNESS = "harness-202611270318-iqy8q7";

async function seedHarnessRound() {
	const root = join(dir, "improvements", HARNESS);
	await mkdir(root, { recursive: true });
	await writeFile(join(root, "baseline.md"), "# baseline\n\nold\n", "utf8");
	await writeFile(join(root, "candidate.md"), "# candidate\n\nnew\n", "utf8");
	await appendLedgerEntry(dir, {
		id: HARNESS,
		createdAt: "2026-11-27T03:18:00.000Z",
		round: 1,
		components: ["recall-prompt"],
		hypothesis: "tighten recall",
		score: 0,
		deltaS: 0,
		deltaC: 12,
		accepted: false,
		reason: "no measurable gain (+0.0%)",
	});
}

test("a harness round without report.json is listed from its ledger entry", async () => {
	await seedHarnessRound();
	const body = await (await GET(new Request("http://localhost/api/rsi/improvements"))).json();
	const item = body.items.find((entry) => entry.id === HARNESS);
	assert.ok(item, "the harness dir is no longer skipped by the imp_* gate");
	assert.equal(item.status, "rejected");
	assert.equal(item.skill, "recall-prompt");
	assert.match(item.gate.reason, /no measurable gain/);
});

test("a harness round detail falls back to baseline/candidate plus ledger", async () => {
	await seedHarnessRound();
	const res = await GET(new Request(`http://localhost/api/rsi/improvements?id=${HARNESS}`));
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body.id, HARNESS);
	assert.equal(body.ledgerOnly, true);
	assert.equal(body.applied, null);
	assert.match(body.baseline, /old/);
	assert.match(body.candidate, /new/);
	assert.ok(Array.isArray(body.diff) && body.diff.length > 0);
});

test("a harness round with report.json is listed with its summary", async () => {
	const id = "harness-202611270400-abc123";
	const root = join(dir, "improvements", id);
	await mkdir(root, { recursive: true });
	await writeFile(join(root, "baseline.md"), "b\n", "utf8");
	await writeFile(join(root, "candidate.md"), "c\n", "utf8");
	await writeFile(
		join(root, "report.json"),
		JSON.stringify({
			id,
			status: "rejected",
			skill: "harness",
			skillPath: "",
			createdAt: "2026-11-27T04:00:00.000Z",
			summary: { tasks: 5, runs: 3, baselinePassRate: 0.6, candidatePassRate: 0.6, wins: 0, regressions: 0, complete: true, missingRuns: 0 },
			gate: { promote: false, reason: "insufficient gain" },
		}),
		"utf8",
	);
	const body = await (await GET(new Request("http://localhost/api/rsi/improvements"))).json();
	const item = body.items.find((entry) => entry.id === id);
	assert.ok(item);
	assert.equal(item.summary.tasks, 5);
	assert.equal(item.summary.complete, true);
	assert.equal(item.gate.reason, "insufficient gain");
});
