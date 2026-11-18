import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-evals-route-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, PUT } = await jiti.import("./route.ts");

after(async () => {
	if (originalDir === undefined) delete process.env.PI_RSI_DIR;
	else process.env.PI_RSI_DIR = originalDir;
	await rm(dir, { recursive: true, force: true });
});

test("GET reports an unreadable eval store instead of an empty list", async () => {
	await mkdir(join(dir, "evals"), { recursive: true });
	await writeFile(join(dir, "evals", "broken.jsonl"), "{not json}\n", "utf8");
	const response = await GET();
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.deepEqual(body.tasks, []);
	assert.match(body.evalLoadError, /invalid JSON/, "the panel can tell 'broken' from 'empty'");
});

test("freeze refuses an unreadable store instead of locking an empty set", async () => {
	const response = await PUT(new Request("http://localhost/api/rsi/evals", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action: "freeze" }),
	}));
	assert.equal(response.status, 409);
	const body = await response.json();
	assert.match(body.error, /cannot freeze a sealed set that cannot be read/);
});
