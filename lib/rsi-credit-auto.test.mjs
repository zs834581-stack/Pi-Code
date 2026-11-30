import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createPiWebRsiExtension } = await jiti.import("./rsi-extension.ts");
const { appendExperience, createExperience, experienceFilePath, loadExperiences } = await jiti.import("./pi-rsi/store.ts");

/**
 * P0-B regression: the automatic path used to record adoption but never a
 * success, so `stats.succeeded` was 0 across an entire real store and the
 * reliability term in `scoreExperience` degenerated to a constant.
 *
 * The rule pinned here: a settled turn that produced no successful tool call
 * booked no lesson at all. That condition matters after the rotation fallback
 * (P0-A) was added, because every chat turn now injects *something*.
 */

const NOW = new Date("2026-01-01T00:00:00.000Z");

function lesson(id) {
	return {
		...createExperience(
			{ kind: "procedure", tags: ["testing"], trigger: "A flaky test.", action: "Retry it once.", evidence: "run 1", bounds: "" },
			NOW,
		),
		id,
		weight: 1,
	};
}

function fakePi() {
	const handlers = new Map();
	return {
		handlers,
		on(name, handler) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerCommand() {},
		registerTool() {},
		appendEntry() {},
	};
}

/** Drive every registered `agent_settled` handler with a synthetic branch. */
async function settle(pi, branch, cwd) {
	for (const handler of pi.handlers.get("agent_settled") ?? []) {
		await handler({}, { cwd, sessionManager: { getBranch: () => branch, getSessionId: () => "sess_1" } });
	}
}

async function withStore(fn) {
	const dir = await mkdtemp(join(tmpdir(), "rsi-credit-"));
	try {
		const pi = fakePi();
		createPiWebRsiExtension({ env: { PI_RSI_DIR: dir }, agentDir: dir, cwd: dir }).factory(pi);
		await fn(dir, pi);
	} finally {
		// Windows can still hold a handle on the lock file for a moment.
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

function usageEntry(id, ids, outcome) {
	return {
		id,
		type: "custom",
		customType: "rsi-usage",
		data: { ids, outcome, penalized: [], at: NOW.toISOString() },
	};
}

test("a settled turn with a successful tool call credits the injected lesson", async () => {
	await withStore(async (dir, pi) => {
		await appendExperience(experienceFilePath(dir), lesson("exp_hit"));
		await settle(
			pi,
			[
				usageEntry("e1", ["exp_hit"], "completed"),
				{ id: "e2", type: "message", message: { role: "toolResult", isError: false } },
			],
			dir,
		);
		const [stored] = await loadExperiences(experienceFilePath(dir));
		assert.equal(stored.stats.adopted, 1);
		assert.equal(stored.stats.succeeded, 1);
	});
});

test("a settled turn that only talked books adoption but no success", async () => {
	await withStore(async (dir, pi) => {
		await appendExperience(experienceFilePath(dir), lesson("exp_talk"));
		await settle(pi, [usageEntry("e1", ["exp_talk"], "completed")], dir);
		const [stored] = await loadExperiences(experienceFilePath(dir));
		assert.equal(stored.stats.adopted, 1);
		assert.equal(stored.stats.succeeded, 0);
	});
});

test("a failed tool call never credits, even when the turn finished", async () => {
	await withStore(async (dir, pi) => {
		await appendExperience(experienceFilePath(dir), lesson("exp_fail"));
		await settle(
			pi,
			[
				usageEntry("e1", ["exp_fail"], "completed"),
				{ id: "e2", type: "message", message: { role: "toolResult", isError: true } },
			],
			dir,
		);
		const [stored] = await loadExperiences(experienceFilePath(dir));
		assert.equal(stored.stats.succeeded, 0);
	});
});

test("an errored turn credits nothing", async () => {
	await withStore(async (dir, pi) => {
		await appendExperience(experienceFilePath(dir), lesson("exp_err"));
		await settle(
			pi,
			[
				usageEntry("e1", ["exp_err"], "error"),
				{ id: "e2", type: "message", message: { role: "toolResult", isError: false } },
			],
			dir,
		);
		const [stored] = await loadExperiences(experienceFilePath(dir));
		assert.equal(stored.stats.adopted, 0);
		assert.equal(stored.stats.succeeded, 0);
	});
});
