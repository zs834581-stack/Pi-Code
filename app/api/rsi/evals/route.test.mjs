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
const { GET, POST, PUT } = await jiti.import("./route.ts");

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

/* ---------------------------------------------- P2b graded checks */

function post(body) {
	return POST(new Request("http://localhost/api/rsi/evals", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	}));
}

test("a graded case may omit check: it is derived from checks", async () => {
	// The earlier tests leave a deliberately broken store; repair it first, as an
	// operator would, so this test measures the API contract rather than that fault.
	await rm(join(dir, "evals", "broken.jsonl"), { force: true });

	const response = await post({
		id: "sess-graded1",
		prompt: "print both tokens",
		checks: [
			{ type: "assert", contains: ["ALPHA"] },
			{ type: "assert", contains: ["BETA"] },
		],
	});
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.deepEqual(body.task.check, { type: "assert", contains: ["ALPHA", "BETA"] });
	assert.equal(body.task.checks.length, 2);

	const binary = await post({
		id: "sess-binary1",
		prompt: "print one token",
		check: { type: "assert", contains: ["ALPHA"] },
	});
	assert.equal(binary.status, 200);

	const listed = await (await GET()).json();
	assert.equal(listed.tasks.find((item) => item.id === "sess-graded1").checkCount, 2);
	assert.equal(listed.tasks.find((item) => item.id === "sess-binary1").checkCount, 1);
});

test("a check that is not the conjunction of checks is refused", async () => {
	const response = await post({
		id: "sess-bad1",
		prompt: "print both tokens",
		check: { type: "assert", contains: ["ALPHA"] },
		checks: [
			{ type: "assert", contains: ["ALPHA"] },
			{ type: "assert", contains: ["BETA"] },
		],
	});
	assert.equal(response.status, 400);
	assert.match((await response.json()).error, /not the conjunction/);
});

test("a malformed checks array is a request error, not a silent downgrade", async () => {
	const response = await post({
		id: "sess-bad2",
		prompt: "print both tokens",
		checks: [{ type: "regex", pattern: "ALPHA" }],
	});
	assert.equal(response.status, 400);
	assert.match((await response.json()).error, /only contain assert/);
});
