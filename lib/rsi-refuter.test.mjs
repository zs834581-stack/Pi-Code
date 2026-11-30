import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const refuter = await jiti.import("./rsi-refuter.ts");

async function workspace() {
	const dir = await mkdtemp(join(tmpdir(), "rsi-refuter-"));
	await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { build: "next build" } }), "utf8");
	await writeFile(join(dir, "README.md"), "The bundle lands in dist/index.js.\n", "utf8");
	return dir;
}

function proposition(evidence = "package.json#scripts.test") {
	return {
		id: "probe-typecheck",
		itemId: "typecheck",
		claim: "the project exposes a test script",
		expect: "npm test runs",
		evidence,
		source: "contract",
	};
}

test("a refutation without a counterexample is not evidence", () => {
	assert.equal(refuter.parseRefutation('{"refuted":true,"reason":"looks wrong"}'), undefined);
	assert.equal(refuter.parseRefutation('{"refuted":true,"reason":"x","counterexample":{"kind":"vibes"}}'), undefined);
	assert.equal(refuter.parseRefutation("I could not verify this."), undefined);
});

test("a fenced JSON reply with a checkable counterexample parses", () => {
	const parsed = refuter.parseRefutation(
		'```json\n{"refuted":true,"reason":"no test script","counterexample":{"kind":"package-script","script":"test","present":false}}\n```',
	);
	assert.equal(parsed.refuted, true);
	assert.equal(parsed.counterexample.script, "test");
});

test("the counterexample is checked by code, not by the model", async () => {
	const dir = await workspace();
	try {
		const trueAbsence = await refuter.verifyCounterexample(dir, { kind: "package-script", script: "test", present: false });
		assert.equal(trueAbsence.verified, true);
		const falseAbsence = await refuter.verifyCounterexample(dir, { kind: "package-script", script: "build", present: false });
		assert.equal(falseAbsence.verified, false, "build exists, so claiming it is absent is not a counterexample");
		const contains = await refuter.verifyCounterexample(dir, {
			kind: "file-contains",
			path: "README.md",
			text: "dist/index.js",
			present: true,
		});
		assert.equal(contains.verified, true);
		const escaped = await refuter.verifyCounterexample(dir, { kind: "path", path: "../../etc/passwd", present: true });
		assert.equal(escaped.verified, false, "a counterexample may not reach outside the workspace");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a true counterexample only refutes the claim it is about", () => {
	assert.equal(
		refuter.contradicts(proposition("package.json#scripts.test"), {
			kind: "package-script",
			script: "test",
			present: false,
		}),
		true,
	);
	assert.equal(
		refuter.contradicts(proposition("package.json#scripts.test"), {
			kind: "path",
			path: "docs",
			present: false,
		}),
		false,
		"a missing docs directory says nothing about the test script",
	);
	assert.equal(
		refuter.contradicts(proposition("dist/index.js"), { kind: "path", path: "dist/index.js", present: false }),
		true,
	);
});

test("the refuter accepts a verified counterexample and ignores an unverifiable one", async () => {
	const dir = await workspace();
	try {
		const ask = async () =>
			JSON.stringify({
				refuted: true,
				reason: "there is no test script",
				counterexample: { kind: "package-script", script: "test", present: false },
			});
		const refute = refuter.createRefuter({ cwd: dir, ask, timeoutMs: 1000 });
		const verdict = await refute(proposition());
		assert.equal(verdict.refuted, true);
		assert.match(verdict.reason, /does not exist/);

		const liar = refuter.createRefuter({
			cwd: dir,
			ask: async () =>
				JSON.stringify({
					refuted: true,
					reason: "the build script is missing",
					counterexample: { kind: "package-script", script: "build", present: false },
				}),
		});
		assert.equal(await liar(proposition("package.json#scripts.build")), undefined, "a false counterexample is discarded");

		const prose = refuter.createRefuter({ cwd: dir, ask: async () => '{"refuted":true,"reason":"I disagree"}' });
		assert.equal(await prose(proposition()), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("no model means no refuter, and a failing model is not a refutation", async () => {
	assert.equal(refuter.createRefuter({ cwd: "." }), undefined);
	const dir = await workspace();
	try {
		const refute = refuter.createRefuter({
			cwd: dir,
			ask: async () => {
				throw new Error("429");
			},
		});
		assert.equal(await refute(proposition()), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the per-round budget is enforced", async () => {
	const dir = await workspace();
	try {
		let asked = 0;
		const refute = refuter.createRefuter({
			cwd: dir,
			limit: 1,
			ask: async () => {
				asked += 1;
				return JSON.stringify({ refuted: false, reason: "cannot verify" });
			},
		});
		await refute(proposition());
		await refute(proposition());
		assert.equal(asked, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the reviewer is shown the facts its witness resolves to", async () => {
	const dir = await workspace();
	try {
		const prompts = [];
		const ask = async (prompt) => {
			prompts.push(prompt);
			return JSON.stringify({ refuted: false, reason: "cannot verify" });
		};
		const refute = refuter.createRefuter({ cwd: dir, ask });
		await refute(proposition());
		assert.match(prompts[0], /package\.json scripts: \["build"\]/);
		assert.match(prompts[0], /package\.json#scripts\.test: absent/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a path witness is resolved to existence and listing, not left to the model", async () => {
	const dir = await workspace();
	try {
		const facts = await refuter.witnessFacts(dir, proposition("README.md"));
		assert.deepEqual(facts, ["README.md: exists"]);
		const missing = await refuter.witnessFacts(dir, proposition("docs"));
		assert.deepEqual(missing, ["docs: does not exist"]);
		const escaped = await refuter.witnessFacts(dir, proposition("../etc"));
		assert.match(escaped[0], /outside the workspace/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("with facts in hand the reviewer can refute an absent witness, and code still decides", async () => {
	const dir = await workspace();
	try {
		const refute = refuter.createRefuter({
			cwd: dir,
			// Exactly what the live reviewer produced once it could see the facts.
			ask: async () =>
				JSON.stringify({
					refuted: true,
					reason: "the bundle script is not defined",
					counterexample: { kind: "package-script", script: "bundle", present: false },
				}),
		});
		const verdict = await refute(proposition("package.json#scripts.bundle"));
		assert.equal(verdict.refuted, true);
		assert.match(verdict.reason, /scripts\.bundle does not exist/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
