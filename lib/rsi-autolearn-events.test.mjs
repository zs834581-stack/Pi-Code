import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const events = await jiti.import("./rsi-autolearn-events.ts");

test("rotation overwrites a leftover .rotating file instead of appending to it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-events-rotate-"));
	try {
		const path = join(dir, "auto-learn-events.jsonl");
		const row = (index) =>
			`${JSON.stringify({ at: "2026-11-27T00:00:00.000Z", ruleId: "r", action: "consolidate", trigger: "task_complete", decision: "ran", pad: "x".repeat(600), index })}\n`;
		const lines = Array.from({ length: 1200 }, (_, index) => row(index));
		await writeFile(path, lines.join(""), "utf8");
		// A previous rotation crashed after writing its temp copy.
		await writeFile(`${path}.rotating`, "STALE_LEFTOVER_LINE\n", "utf8");

		await events.recordAutoLearnEvent(dir, {
			at: "2026-12-01T00:00:00.000Z",
			ruleId: "r",
			action: "consolidate",
			trigger: "task_complete",
			decision: "ran",
		});

		const text = await readFile(path, "utf8");
		const parsed = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
		assert.equal(parsed.length, 801, "800 kept lines plus the new event");
		assert.doesNotMatch(text, /STALE_LEFTOVER_LINE/, "the stale temp copy is not kept");
		assert.doesNotMatch(parsed[0], /"index":0[,}]/, "the oldest lines were rotated out");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
