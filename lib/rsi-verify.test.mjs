import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
	isAutoVerified,
	retireStaleExperiences,
	runRsiVerify,
	loadVerification,
} = await jiti.import("./rsi-verify.ts");
const { createExperience, experienceFilePath, loadExperiences, loadArchive, appendExperience } = await jiti.import(
	"./pi-rsi/store.ts",
);
const { rsiRunConsolidate } = await jiti.import("./rsi-api.ts");

const NOW = new Date("2026-01-01T00:00:00.000Z");
const OLD = new Date("2024-01-01T00:00:00.000Z"); // ~730 days before NOW

function makeExperience(overrides = {}) {
	const base = createExperience(
		{ kind: "procedure", tags: [], trigger: "trigger", action: "action", evidence: "evidence", bounds: "bounds" },
		NOW,
	);
	return { ...base, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), ...overrides };
}

async function withStore(fn) {
	const dir = await mkdtemp(join(tmpdir(), "rsi-verify-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("isAutoVerified: unproven then proven then failed", () => {
	const fresh = makeExperience();
	assert.equal(isAutoVerified(fresh), false);

	const proven = makeExperience({
		stats: { injected: 0, adopted: 0, succeeded: 2, failed: 0 },
		weight: 0.8,
	});
	assert.equal(isAutoVerified(proven), true);

	const failed = makeExperience({
		stats: { injected: 0, adopted: 0, succeeded: 2, failed: 1 },
		weight: 0.6,
	});
	assert.equal(isAutoVerified(failed), false);
});

test("retireStaleExperiences archives old, never-proven experience", async () => {
	await withStore(async (dir) => {
		const oldNeverUsed = makeExperience({ trigger: "old", updatedAt: OLD.toISOString() });
		const recent = makeExperience({ trigger: "recent" });
		const oldButProven = makeExperience({
			trigger: "old-proven",
			updatedAt: OLD.toISOString(),
			stats: { injected: 0, adopted: 0, succeeded: 5, failed: 0 },
			weight: 0.9,
		});
		await appendExperience(experienceFilePath(dir), oldNeverUsed);
		await appendExperience(experienceFilePath(dir), recent);
		await appendExperience(experienceFilePath(dir), oldButProven);

		const result = await retireStaleExperiences(dir, { ttlDays: 180, staleWeight: 0.5, now: NOW });

		assert.deepEqual(result.ids, [oldNeverUsed.id]);
		const active = await loadExperiences(experienceFilePath(dir));
		assert.deepEqual(active.map((e) => e.id).sort(), [recent.id, oldButProven.id].sort());
		const archived = await loadArchive(dir);
		assert.equal(archived.length, 1);
		assert.equal(archived[0].id, oldNeverUsed.id);
	});
});

test("runRsiVerify: records valid, retires invalid low-weight, skips on parse error", async () => {
	await withStore(async (dir) => {
		const keep = makeExperience({
			trigger: "keep-this",
			stats: { injected: 0, adopted: 0, succeeded: 3, failed: 0 },
			weight: 0.9,
		});
		const drop = makeExperience({ trigger: "drop-this", stats: { injected: 0, adopted: 0, succeeded: 0, failed: 0 }, weight: 0.2 });
		const broken = makeExperience({ trigger: "broken", weight: 0.4 });
		for (const e of [keep, drop, broken]) await appendExperience(experienceFilePath(dir), e);

		const complete = async ({ prompt }) => {
			if (prompt.includes("drop-this")) return JSON.stringify({ valid: false, reason: "outdated" });
			if (prompt.includes("broken")) throw new Error("model down");
			return JSON.stringify({ valid: true, reason: "still good" });
		};

		const result = await runRsiVerify(dir, { complete, max: 10, now: NOW });

		assert.equal(result.verified.includes(keep.id), true);
		assert.equal(result.retired.includes(drop.id), true);
		assert.equal(result.inconclusive, 1);
		assert.equal(result.failures?.length, 1, "an inconclusive entry says why it was inconclusive");
		assert.equal(result.failures[0].id, broken.id);
		assert.match(result.failures[0].error, /model down/);

		const active = await loadExperiences(experienceFilePath(dir));
		assert.deepEqual(active.map((e) => e.id).sort(), [keep.id, broken.id].sort());
		const archived = await loadArchive(dir);
		assert.equal(archived.length, 1);
		assert.equal(archived[0].id, drop.id);

		const verdicts = await loadVerification(dir);
		assert.equal(verdicts.get(keep.id)?.valid, true);
		assert.equal(verdicts.has(drop.id), false); // retired entries are not kept in the verdict set
	});
});

test("rsiRunConsolidate runs retire + verify only when opted in", async () => {
	await withStore(async (dir) => {
		const stale = makeExperience({ trigger: "stale", updatedAt: OLD.toISOString() });
		await appendExperience(experienceFilePath(dir), stale);

		// Without the opt-in flags the stale experience must survive untouched.
		const before = await rsiRunConsolidate(dir, {
			config: { maxActive: 500, mergeThreshold: 0.65, pendingTtlDays: 7, pendingMax: 50, maxPerSession: 3, timeoutMs: 1000 },
		});
		assert.equal(before.retired, undefined);
		assert.equal((await loadExperiences(experienceFilePath(dir))).length, 1);

		// With runRetire it is archived.
		const after = await rsiRunConsolidate(dir, {
			config: { maxActive: 500, mergeThreshold: 0.65, pendingTtlDays: 7, pendingMax: 50, maxPerSession: 3, timeoutMs: 1000 },
			runRetire: true,
			runVerify: true,
			complete: async () => JSON.stringify({ valid: true, reason: "ok" }),
			now: () => NOW,
		});
		assert.equal(after.retired?.ids.includes(stale.id), true);
		assert.equal((await loadExperiences(experienceFilePath(dir))).length, 0);
	});
});
