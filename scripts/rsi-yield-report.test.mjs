import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("./rsi-yield-report.mjs", import.meta.url));

async function withDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), "rsi-yield-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function writeRound(dir, name, fields, folder = "improvements") {
	const target = join(dir, folder, name);
	await mkdir(target, { recursive: true });
	await writeFile(join(target, "report.json"), JSON.stringify({ id: name, status: "rejected", ...fields }), "utf8");
}

test("a round is only decisive when the held-out set clears its floor", async () => {
	await withDir(async (dir) => {
		await writeRound(dir, "r-decisive", {
			createdAt: "2026-12-02T00:00:00.000Z",
			score: 0.7,
			baselineScore: 0.4,
			sealedScore: 0.5,
			holdout: { sealed: 8, floor: 8 },
			status: "applied",
			gate: { promote: true },
			identity: { evalSetHash: "eval-a", gateConfigHash: "gate-a", judgeModel: "m" },
		});
		// Two held-out cases is a coin flip, not an exam: reported as undecided
		// even though the number itself is present.
		await writeRound(dir, "r-undecided", {
			createdAt: "2026-12-01T00:00:00.000Z",
			score: 0.4,
			baselineScore: 0.4,
			sealedScore: -0.5,
			holdout: { sealed: 2, floor: 8, shortfall: "no eligible train case" },
			gate: { promote: false },
			identity: { evalSetHash: "eval-a", gateConfigHash: "gate-a", judgeModel: "m" },
		});

		await writeFile(
			join(dir, "ledger.jsonl"),
			[
				{ id: "r-decisive", createdAt: "2026-12-02T00:00:00.000Z", score: 0.7, deltaS: 0.3, deltaC: 40, accepted: true },
				{ id: "r-undecided", createdAt: "2026-12-01T00:00:00.000Z", score: 0.4, deltaS: 0, deltaC: 20, accepted: false },
				// An observation row is audit evidence, not a measured round.
				{ id: "r-dry", createdAt: "2026-12-03T00:00:00.000Z", score: 0.9, deltaS: 0.5, deltaC: 999, accepted: false, observation: true },
			].map((row) => JSON.stringify(row)).join("\n") + "\n",
			"utf8",
		);

		const { stdout } = await run(process.execPath, [SCRIPT, "--dir", dir, "--json"]);
		const payload = JSON.parse(stdout);

		assert.equal(payload.rounds.total, 2);
		assert.equal(payload.rounds.applied, 1);
		assert.equal(payload.sealed.decisiveRounds, 1);
		assert.equal(payload.sealed.undecidedRounds, 1);
		assert.equal(payload.sealed.points[0].decisive, true);
		assert.equal(payload.sealed.points[1].shortfall, "no eligible train case");

		// Both rounds carry the same identity, so they are comparable.
		assert.equal(payload.identity.groups.length, 1);
		assert.equal(payload.identity.unidentified, 0);

		assert.equal(payload.cost.rounds, 2);
		assert.equal(payload.cost.accepted, 1);
		assert.equal(payload.cost.deltaC, 60);
		assert.ok(Math.abs(payload.cost.measuredDeltaS - 0.3) < 1e-9);
	});
});

test("observation previews are not counted as measured rounds", async () => {
	await withDir(async (dir) => {
		await writeRound(dir, "r-applied", {
			createdAt: "2026-12-02T00:00:00.000Z",
			score: 0.7,
			baselineScore: 0.4,
			sealedScore: 0.5,
			holdout: { sealed: 8, floor: 8 },
			status: "applied",
			gate: { promote: true },
			identity: { evalSetHash: "eval-a", gateConfigHash: "gate-a", judgeModel: "m" },
		});
		// A proposal-only preview writes a report.json (it is evidence for the
		// panel) but never completed a measured round.
		await writeRound(dir, "r-proposal", {
			createdAt: "2026-12-03T00:00:00.000Z",
			score: 0.9,
			baselineScore: 0.4,
			sealedScore: 0.5,
			holdout: { sealed: 8, floor: 8 },
			status: "proposal-only",
			observation: true,
			gate: { promote: false },
			identity: { evalSetHash: "eval-a", gateConfigHash: "gate-a", judgeModel: "m" },
		});
		// A dry-round failure report carries the marker even when its status is error.
		await writeRound(dir, "r-dry-error", {
			createdAt: "2026-12-04T00:00:00.000Z",
			status: "error",
			observation: true,
		});

		const { stdout } = await run(process.execPath, [SCRIPT, "--dir", dir, "--json"]);
		const payload = JSON.parse(stdout);

		assert.equal(payload.rounds.total, 1, "previews are not rounds");
		assert.equal(payload.rounds.applied, 1);
		assert.equal(payload.rounds.latest.id, "r-applied");
		assert.equal(payload.sealed.points.length, 1);
		assert.equal(payload.sealed.decisiveRounds, 1);
		assert.equal(payload.identity.groups.length, 1);
		assert.equal(payload.identity.groups[0].rounds, 1);
		assert.equal(payload.cost.measuredRounds, 1);
		assert.ok(Math.abs(payload.cost.measuredDeltaS - 0.3) < 1e-9);
	});
});

test("rounds written before identity existed are reported as incomparable, not equal", async () => {
	await withDir(async (dir) => {
		await writeRound(dir, "r-legacy", { createdAt: "2026-12-01T00:00:00.000Z", score: 0.5, baselineScore: 0.5 });

		const { stdout } = await run(process.execPath, [SCRIPT, "--dir", dir, "--json"]);
		const payload = JSON.parse(stdout);

		assert.equal(payload.rounds.total, 1);
		assert.equal(payload.identity.unidentified, 1);
		assert.equal(payload.identity.groups.length, 0);
		assert.equal(payload.identity.comparable, false);
		// No eval store, no ledger, no experience store: the report still prints
		// and still exits 0.
		assert.equal(payload.cost.rounds, 0);
		// No experience store reads as an empty one, not as a failure.
		assert.equal(payload.adoption.unreadable, false);
		assert.equal(payload.adoption.active, 0);
	});
});
