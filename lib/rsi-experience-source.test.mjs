import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const source = await jiti.import("./rsi-experience-source.ts");

test("a stored lesson is bound to the session that stored it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-exp-source-"));
	try {
		const transcript = [
			{ id: "e1", type: "message", message: { role: "toolCall", toolName: "rsi_remember" } },
			{ id: "e2", type: "message", message: { role: "toolResult", toolName: "rsi_remember", content: "Stored exp_abc123." } },
			{ id: "e3", type: "message", message: { role: "assistant", content: "Saved that lesson." } },
		];
		assert.deepEqual(source.detectRememberedIds(transcript), ["exp_abc123"]);
		// Prose that mentions the id without the tool call is not a binding.
		assert.deepEqual(source.detectRememberedIds([{ id: "x", message: { role: "assistant", content: "Stored exp_zzz." } }]), []);

		await source.recordExperienceSources(dir, [
			{ at: "2026-11-01T00:00:00.000Z", experienceId: "exp_abc123", sessionId: "s-1", cwd: "D:/repo", outcome: "unknown" },
			{ at: "2026-11-02T00:00:00.000Z", experienceId: "exp_abc123", sessionId: "s-1", cwd: "D:/repo", outcome: "completed" },
		]);
		const read = await source.readExperienceSources(dir);
		assert.equal(read.get("exp_abc123").sessionId, "s-1");
		assert.equal(read.get("exp_abc123").outcome, "completed", "the later settle knows the outcome");
		assert.equal(await source.sourceOf(dir, "exp_missing"), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
