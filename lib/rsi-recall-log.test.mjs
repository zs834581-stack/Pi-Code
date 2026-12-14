import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const recall = await jiti.import("./rsi-recall-log.ts");

function experience(id, overrides = {}) {
	return {
		id,
		kind: "procedure",
		tags: [],
		trigger: `when ${id}`,
		action: `do ${id}`,
		evidence: "",
		bounds: "",
		aliases: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		stats: { injected: 0, adopted: 0, succeeded: 0, failed: 0 },
		maxWeight: 1,
		weight: 0.5,
		...overrides,
	};
}

test("adoption means survived an unpenalised completed run, nothing more", () => {
	assert.deepEqual(recall.adoptedIds(["a", "b"], ["b"], "completed"), ["a"]);
	// An aborted or errored run says nothing about whether the advice was usable.
	assert.deepEqual(recall.adoptedIds(["a"], [], "aborted"), []);
	assert.deepEqual(recall.adoptedIds(["a"], [], "error"), []);
	assert.deepEqual(recall.adoptedIds(["a"], ["a"], "completed"), []);
});

test("the recall log answers which runs an experience appeared in", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-recall-log-"));
	try {
		await recall.appendRecallEvent(dir, {
			at: "2026-02-01T00:00:00.000Z",
			sessionId: "s1",
			entryId: "e1",
			ids: ["a", "b"],
			outcome: "completed",
			penalized: ["b"],
			adopted: ["a"],
		});
		await recall.appendRecallEvent(dir, {
			at: "2026-02-02T00:00:00.000Z",
			ids: ["a"],
			outcome: "error",
			penalized: ["a"],
			adopted: [],
		});
		const events = await recall.readRecallEvents(dir);
		assert.equal(events.length, 2);
		const summary = recall.summarizeRecall(events);
		assert.equal(summary.runs, 2);
		assert.equal(summary.injected, 3);
		assert.equal(summary.adopted, 1);
		assert.deepEqual(summary.byId.a, { injected: 2, adopted: 1, refuted: 1 });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("adoption gives the dead counter a writer without inflating weight", () => {
	const list = [experience("a"), experience("b")];
	const next = recall.applyAdoption(list, ["a"]);
	assert.equal(next[0].stats.adopted, 1);
	assert.equal(next[0].weight, 0.5, "survival is weaker evidence than a good verdict");
	assert.equal(next[1].stats.adopted, 0);
	assert.equal(list[0].stats.adopted, 0, "input is not mutated");
});
