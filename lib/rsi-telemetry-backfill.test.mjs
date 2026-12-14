import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";

import { usageFromSession, planBackfill, applyBackfill } from "./rsi-telemetry-backfill.ts";
import { readRecallEvents } from "./rsi-recall-log.ts";
import { experienceFilePath } from "./pi-rsi/store.ts";

const require = createRequire(import.meta.url);
const { createExperience, appendExperience } = require("./pi-rsi/store.ts");

function usage(id, data, extra = {}) {
	return JSON.stringify({
		type: "custom",
		customType: "rsi-usage",
		id,
		timestamp: data.at,
		data,
		...extra,
	});
}

test("usageFromSession extracts only rsi-usage entries and tolerates torn lines", () => {
	const text = [
		JSON.stringify({ type: "session", id: "s1" }),
		usage("e1", { ids: ["a", "b"], outcome: "completed", penalized: [], at: "2026-01-01T00:00:00Z" }),
		"{not json",
		usage("e2", { ids: [], outcome: "completed", penalized: [], at: "2026-01-02T00:00:00Z" }),
		usage("e3", { ids: ["c"], outcome: "error", penalized: ["c"], at: "2026-01-03T00:00:00Z" }),
	].join("\n");
	const found = usageFromSession(text, "sess-1");
	assert.equal(found.length, 2, "empty injection sets and non-usage entries are ignored");
	assert.deepEqual(found[0], {
		entryId: "e1",
		sessionId: "sess-1",
		at: "2026-01-01T00:00:00Z",
		ids: ["a", "b"],
		outcome: "completed",
		penalized: [],
	});
	assert.equal(found[1].outcome, "error");
});

test("planBackfill derives adoption only from completed runs, not from errors", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-backfill-"));
	try {
		const rsi = join(root, "rsi");
		const sessions = join(root, "sessions");
		const project = join(sessions, "proj");
		await mkdir(project, { recursive: true });
		await mkdir(rsi, { recursive: true });
		await writeFile(join(rsi, "experience.jsonl"), "", "utf8");
		await writeFile(join(project, "2026-01-01_a.jsonl"), [
			usage("e1", { ids: ["a", "b"], outcome: "completed", penalized: ["b"], at: "2026-01-01T00:00:00Z" }),
			usage("e2", { ids: ["c"], outcome: "error", penalized: [], at: "2026-01-01T01:00:00Z" }),
			usage("e3", { ids: ["d"], outcome: "aborted", penalized: [], at: "2026-01-01T02:00:00Z" }),
		].join("\n"), "utf8");

		const plan = await planBackfill({ rsiDir: rsi, sessionsDir: sessions });
		assert.equal(plan.sessionsScanned, 1);
		assert.equal(plan.usageFound, 3);
		assert.equal(plan.recallAdded, 3);
		assert.deepEqual(plan.events.map((event) => event.adopted), [["a"], [], []]);
		assert.equal(plan.adoptionCredited, 0, "no experiences in the store to credit yet");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("applyBackfill writes recall.jsonl, credits earned adoptions, and is idempotent", async () => {
	const root = await mkdtemp(join(tmpdir(), "rsi-backfill-"));
	try {
		const rsi = join(root, "rsi");
		const sessions = join(root, "sessions");
		await mkdir(rsi, { recursive: true });
		await mkdir(sessions, { recursive: true });
		const experience = createExperience({
			kind: "procedure",
			tags: ["test"],
			trigger: "a trigger",
			action: "an action",
			evidence: "evidence",
			bounds: "bounds",
		}, new Date("2026-01-01T00:00:00Z"));
		await appendExperience(experienceFilePath(rsi), experience);
		await writeFile(join(sessions, "2026-01-01_a.jsonl"), [
			usage("e1", { ids: [experience.id], outcome: "completed", penalized: [], at: "2026-01-02T00:00:00Z" }),
		].join("\n"), "utf8");

		const first = await planBackfill({ rsiDir: rsi, sessionsDir: sessions });
		assert.equal(first.adoptionCredited, 1);
		await applyBackfill({ rsiDir: rsi, plan: first });
		assert.equal((await readRecallEvents(rsi)).length, 1);
		let stored = JSON.parse(await readFile(experienceFilePath(rsi), "utf8"));
		assert.equal(stored.stats.adopted, 1);

		const second = await planBackfill({ rsiDir: rsi, sessionsDir: sessions });
		assert.equal(second.recallAdded, 0, "entry id already logged");
		assert.equal(second.adoptionCredited, 0, "counter already credited");
		await applyBackfill({ rsiDir: rsi, plan: second });
		assert.equal((await readRecallEvents(rsi)).length, 1);
		stored = JSON.parse(await readFile(experienceFilePath(rsi), "utf8"));
		assert.equal(stored.stats.adopted, 1, "a second pass never double-credits");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
