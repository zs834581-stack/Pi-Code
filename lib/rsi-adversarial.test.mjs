import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const adversarial = await jiti.import("./rsi-adversarial.ts");
const provenance = await jiti.import("./rsi-eval-provenance.ts");

async function repo() {
	const dir = await mkdtemp(join(tmpdir(), "rsi-adv-"));
	await writeFile(
		join(dir, "package.json"),
		JSON.stringify({
			name: "demo",
			scripts: {
				typecheck: "tsc --noEmit",
				build: "esbuild src/index.ts --outfile=dist/index.js --external:react",
			},
		}),
		"utf8",
	);
	await mkdir(join(dir, ".pi", "skills", "demo"), { recursive: true });
	await writeFile(join(dir, ".pi", "skills", "demo", "SKILL.md"), "# demo\n", "utf8");
	return dir;
}

test("a witness is checked against the file it names", async () => {
	const cwd = await repo();
	try {
		assert.equal(await adversarial.verifyWitness(cwd, "package.json#scripts.typecheck"), "supported");
		assert.equal(await adversarial.verifyWitness(cwd, "package.json#scripts.test"), "refuted");
		assert.equal(await adversarial.verifyWitness(cwd, ".pi/skills/demo/"), "supported");
		assert.equal(await adversarial.verifyWitness(cwd, ".pi/skills/gone/"), "refuted");
		assert.equal(await adversarial.verifyWitness(cwd, "package.json#scripts.build --external"), "supported");
		assert.equal(await adversarial.verifyWitness(cwd, "lockfile / packageManager"), "unknown", "prose is not a witness");
		assert.equal(await adversarial.verifyWitness(cwd, "package.json#scripts (no test)"), "unknown");
		// A format this checker does not model is not evidence either way.
		assert.equal(await adversarial.verifyWitness(cwd, "some-prose-explanation"), "unknown");
		assert.equal(await adversarial.verifyWitness(cwd, ""), "unknown");
		// A home-relative witness is not `cwd/~/...`: it must never be refuted
		// just because the checker joined it under the project.
		assert.notEqual(await adversarial.verifyWitness(cwd, "~/.pi/agent/skills"), "refuted");
		// An absolute witness the checker can test is refuted when absent, the
		// same as a relative one; only `~` stays unknown.
		assert.equal(await adversarial.verifyWitness(cwd, join(cwd, "missing-absolute-witness")), "refuted");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("a candidate that invents a witness is caught before replay", async () => {
	const cwd = await repo();
	try {
		const text = [
			"## Project contract",
			"",
			"- 验证使用 `npm run typecheck` — evidence: `package.json#scripts.typecheck`",
			"- 测试使用 `npm run test` — evidence: `package.json#scripts.test`",
			"- 某条没有出处的规则",
		].join("\n");
		const audit = await adversarial.auditCandidate(cwd, text);
		assert.equal(audit.claims.length, 2);
		assert.equal(audit.unsupported.length, 1);
		assert.match(audit.unsupported[0].claim, /npm run test/);
		assert.equal(audit.claims[0].verdict, "supported");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("rediscovery refutes a claim the workspace stopped making, and admits one it repeats", async () => {
	const items = [
		{ id: "flow-verify-before-claim", expect: "^typecheck$" },
		{ id: "guard-external-inline", expect: "^external$" },
	];
	const survived = adversarial.refuteByDiscovery(
		{ id: "flow-verify-before-claim", claim: "c", expect: "^typecheck$", evidence: "e", source: "contract" },
		items,
	);
	assert.equal(survived.refuted, false);
	const changed = adversarial.refuteByDiscovery(
		{ id: "flow-verify-before-claim", claim: "c", expect: "^build$", evidence: "e", source: "contract" },
		items,
	);
	assert.equal(changed.refuted, true);
	assert.match(changed.reason, /expects something else/);
	const vanished = adversarial.refuteByDiscovery(
		{ id: "guard-no-such", claim: "c", evidence: "e", source: "contract" },
		items,
	);
	assert.equal(vanished.refuted, true);
	assert.match(vanished.reason, /no longer produces/);
});

test("admission records a refutation that the gate can never undo", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-adv-"));
	try {
		const items = [{ id: "probe-keep", expect: "^keep$" }];
		const result = await adversarial.admitPropositions({
			dir,
			items,
			propositions: [
				{ id: "probe-keep", claim: "kept", expect: "^keep$", evidence: "a", source: "contract" },
				{ id: "probe-lost", claim: "lost", expect: "^lost$", evidence: "b", source: "contract" },
			],
		});
		assert.deepEqual(result.survived, ["probe-keep"]);
		assert.deepEqual(result.refuted.map((entry) => entry.id), ["probe-lost"]);

		// A discovery refutation is re-derived, not persisted: the contract refresh
		// drops the stale record when the workspace stops producing the claim, and
		// the case then loses admission for lack of provenance.
		const task = { id: "probe-lost", prompt: "p", check: { type: "regex", pattern: "^lost$" }, split: "gate" };
		const refreshed = await provenance.recordContractProvenance(dir, {
			tasks: [task, { id: "probe-keep", prompt: "k", check: { type: "regex", pattern: "^keep$" }, split: "gate" }],
			cwd: "/repo",
		});
		assert.equal(refreshed.recorded, 2);
		const kept = await provenance.admitGateTasks(dir, [task]);
		assert.deepEqual(kept.admitted, ["probe-lost"], "the workspace re-testified, so the claim stands again");
		const second = await provenance.recordContractProvenance(dir, {
			tasks: [{ id: "probe-keep", prompt: "k", check: { type: "regex", pattern: "^keep$" }, split: "gate" }],
			cwd: "/repo",
		});
		assert.equal(second.dropped, 1);
		const gone = await provenance.admitGateTasks(dir, [task]);
		assert.deepEqual(gone.admitted, []);
		assert.match(gone.demoted[0].reason, /without provenance/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an injected refuter may only veto, never grant", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-adv-"));
	try {
		const items = [{ id: "probe-a", expect: "^a$" }, { id: "probe-b", expect: "^b$" }];
		const result = await adversarial.admitPropositions({
			dir,
			items,
			propositions: [
				{ id: "probe-a", claim: "a", expect: "^a$", evidence: "e", source: "contract" },
				{ id: "probe-b", claim: "b", expect: "^b$", evidence: "e", source: "contract" },
			],
			refute: async (proposition) =>
				proposition.id === "probe-b" ? { refuted: true, reason: "counterexample: no such script" } : { refuted: false, reason: "no counterexample" },
		});
		assert.deepEqual(result.survived, ["probe-a"]);
		assert.equal(result.refuted[0].stage, "model");
		// A counterexample is durable: even a fresh contract record for the same
		// case cannot buy the claim back.
		const task = { id: "probe-b", prompt: "p", check: { type: "regex", pattern: "^b$" }, split: "gate" };
		await provenance.recordContractProvenance(dir, { tasks: [task], cwd: "/repo" });
		const admission = await provenance.admitGateTasks(dir, [task]);
		assert.deepEqual(admission.admitted, []);
		assert.match(admission.demoted[0].reason, /refuted by independent refuter/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("only behaviour tiers are interrogated; facts are transcriptions", () => {
	const propositions = adversarial.propositionsFromItems([
		{ id: "cmd-typecheck", claim: "types", expect: "^t$", evidence: "e", tier: "fact" },
		{ id: "flow-verify", claim: "verify", expect: "^v$", evidence: "e", tier: "apply" },
		{ id: "guard-no-test", claim: "guard", expect: "^g$", evidence: "e", tier: "guard" },
	]);
	assert.deepEqual(propositions.map((entry) => entry.id), ["probe-flow-verify", "probe-guard-no-test"]);
	assert.deepEqual(propositions.map((entry) => entry.itemId), ["flow-verify", "guard-no-test"]);
	// The prefixed task id must not be used as a discovery lookup, or every claim
	// is refuted on a technicality.
	const survived = adversarial.refuteByDiscovery(propositions[0], [
		{ id: "flow-verify", expect: "^v$" },
	]);
	assert.equal(survived.refuted, false);
});

test("a refutation records the task's artifact hash when the current task is passed", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-adv-"));
	try {
		const task = { id: "probe-a", prompt: "run a", check: { type: "regex", pattern: "^a$" }, split: "train" };
		const result = await adversarial.admitPropositions({
			dir,
			items: [{ id: "a", expect: "^a$" }],
			propositions: [{ id: "probe-a", itemId: "a", claim: "a", expect: "^a$", evidence: "e", source: "contract" }],
			tasks: [task],
			refute: async () => ({ refuted: true, reason: "counterexample: no such script" }),
		});
		assert.equal(result.refuted.length, 1);
		const record = (await provenance.readProvenance(dir)).get("probe-a");
		assert.equal(record?.kind, "adversarial");
		assert.equal(record?.artifactHash, provenance.artifactHash(task), "the record uses the case identity hash, not a proposition hash");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
