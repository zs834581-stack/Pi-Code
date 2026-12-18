import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const scope = await jiti.import("./rsi-project-scope.ts");

test("a corrupt rsi config reports the degraded project-scope fallback", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-project-scope-"));
	try {
		await writeFile(join(dir, "rsi-config.json"), "{not json", "utf8");
		const result = scope.effectiveProjectCwdResult(dir, "D:/session");
		assert.equal(result.cwd, "D:/session");
		assert.equal(result.degraded, true, "the silent fallback is now visible");
		assert.match(result.error ?? "", /.+/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("skillCwd aliases both session and effective project folders", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-project-scope-"));
	try {
		await writeFile(join(dir, "rsi-config.json"), JSON.stringify({ skillCwd: "D:/workspace" }), "utf8");
		const result = scope.effectiveProjectCwdResult(dir, "D:/session");
		assert.equal(result.degraded, false);
		assert.equal(result.cwd, "D:/workspace");
		const folders = scope.projectScopeCwds(dir, "D:/session");
		assert.equal(folders.length, 2);
		assert.ok(scope.inProjectScope("D:/workspace", folders));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
