/**
 * Adoption credit is per turn, not per settle.
 *
 * A settle can carry several injections: the branch is sliced from the cursor,
 * so an unread window may hold two turns at once. Crediting "some tool call in
 * this window succeeded" to every adopted lesson in it inflated
 * `stats.succeeded` and, through the reliability term, the weight of lessons that
 * were never actually used.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createPiWebRsiExtension } = await jiti.import("./rsi-extension.ts");
const { appendExperience, createExperience, experienceFilePath, loadExperiences } = await jiti.import("./pi-rsi/store.ts");

function experience(trigger) {
	return createExperience(
		{
			kind: "procedure",
			tags: [],
			trigger,
			action: `do ${trigger}`,
			evidence: "",
			bounds: "",
		},
		new Date("2026-01-01T00:00:00.000Z"),
	);
}

test("adoption credit belongs to the turn that followed each injection", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-credit-"));
	try {
		const worked = experience("worked");
		const talked = experience("talked");
		const file = experienceFilePath(dir);
		await appendExperience(file, worked);
		await appendExperience(file, talked);

		const handlers = [];
		const pi = {
			on(event, fn) {
				handlers.push({ event, fn });
			},
			registerCommand() {},
			registerTool() {},
		};
		createPiWebRsiExtension({
			env: { PI_RSI_DIR: dir, PI_RSI_AUTO_EXTRACT: "off" },
			agentDir: dir,
			cwd: dir,
		}).factory(pi);

		// Two turns in one unread window: the first ran a tool, the second only
		// talked. Each injection ends the segment it belongs to.
		const branch = [
			{ id: "e1", message: { role: "toolResult", isError: false } },
			{
				id: "u1",
				customType: "rsi-usage",
				data: { ids: [worked.id], outcome: "completed", penalized: [], at: "2026-01-01T00:00:01.000Z" },
			},
			{ id: "e2", message: { role: "assistant" } },
			{
				id: "u2",
				customType: "rsi-usage",
				data: { ids: [talked.id], outcome: "completed", penalized: [], at: "2026-01-01T00:00:02.000Z" },
			},
		];
		const ctx = { sessionManager: { getBranch: () => branch, getSessionId: () => "s-1" }, cwd: dir };
		for (const handler of handlers.filter((entry) => entry.event === "agent_settled")) {
			await handler.fn({}, ctx);
		}

		const stored = new Map((await loadExperiences(file)).map((entry) => [entry.id, entry.stats]));
		assert.equal(stored.get(worked.id).succeeded, 1, "the turn that ran a tool credits its lesson");
		assert.equal(stored.get(talked.id).succeeded, 0, "a turn that only talked credits nothing");
		assert.equal(stored.get(worked.id).adopted, 1, "adoption is still recorded for both");
		assert.equal(stored.get(talked.id).adopted, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
