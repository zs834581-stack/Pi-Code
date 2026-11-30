import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const drafts = await jiti.import("./rsi-harness-drafts.ts");

function entry(overrides) {
	return {
		id: "harness-202601010101-aaaaaa",
		createdAt: "2026-01-01T01:01:01.000Z",
		round: 1,
		components: ["recall-prompt"],
		hypothesis: "tighten the recall instruction",
		score: 0.4,
		deltaS: 0,
		deltaC: 0,
		accepted: false,
		reason: "no measurable gain (+0.0%)",
		...overrides,
	};
}

test("nearMissDrafts keeps a round that won a case without regressing", () => {
	const picked = drafts.nearMissDrafts([entry({ reason: "wins: 1 < 2" })], 10);
	assert.equal(picked.length, 1);
	assert.equal(picked[0].round, 1);
});

test("nearMissDrafts keeps a positive-but-below-bar gain", () => {
	const picked = drafts.nearMissDrafts([entry({ reason: "no measurable gain (+3.3%)" })], 10);
	assert.equal(picked.length, 1);
});

test("nearMissDrafts drops regressions, flat rounds, unmeasured faults and accepted work", () => {
	const picked = drafts.nearMissDrafts(
		[
			entry({ id: "a", reason: "regressions: 1 > 0" }),
			entry({ id: "b", reason: "no measurable gain (+0.0%)" }),
			entry({ id: "c", reason: "eval set load failed: count exceeds maximum 20", hypothesis: "" }),
			entry({ id: "d", reason: "wins: 2 < 2", accepted: true }),
			entry({ id: "e", reason: "total timeout", hypothesis: "timeout" }),
		],
		10,
	);
	assert.deepEqual(picked, []);
});

test("nearMissDrafts honours the window and the limit", () => {
	const entries = Array.from({ length: 6 }, (_, index) =>
		entry({ id: `n${index}`, round: index, reason: "wins: 1 < 2" }),
	);
	const picked = drafts.nearMissDrafts(entries, 4, 2);
	assert.deepEqual(picked.map((draft) => draft.round), [4, 5]);
});

test("nearMissEvidence quotes the previous draft and survives a missing file", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-drafts-"));
	try {
		await mkdir(join(dir, "improvements", "r1"), { recursive: true });
		await writeFile(join(dir, "improvements", "r1", "candidate.md"), "# Recall\nCheck the falsified list before answering.\n");
		const withBody = await drafts.nearMissEvidence(dir, [entry({ id: "r1", reason: "wins: 1 < 2" })], 10);
		assert.match(withBody.text, /continue from the closest one/);
		assert.match(withBody.text, /Check the falsified list before answering/);

		const missing = await drafts.nearMissEvidence(dir, [entry({ id: "gone", reason: "wins: 1 < 2" })], 10);
		assert.match(missing.text, /round 1/);
		assert.doesNotMatch(missing.text, /draft:/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("nearMissEvidence is empty when nothing nearly passed", async () => {
	const result = await drafts.nearMissEvidence("/nonexistent", [entry({ reason: "no measurable gain (+0.0%)" })], 10);
	assert.equal(result.text, "");
	assert.deepEqual(result.drafts, []);
});
