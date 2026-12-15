import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
	lineagePath,
	lineageTree,
	listLineage,
	readLineage,
	readParentBaseline,
	recordLineage,
} = await jiti.import("./rsi-genealogy.ts");
const { appendLedgerEntry } = await jiti.import("./rsi-ledger.ts");

const A = "imp_20260101000000_aaaaaaaa";
const B = "imp_20260102000000_bbbbbbbb";
const C = "imp_20260103000000_cccccccc";
const D = "imp_20260104000000_dddddddd";

async function tempDir() {
	return mkdtemp(join(tmpdir(), "rsi-genealogy-"));
}

test("recordLineage records nodes and assigns versions to applied runs", async () => {
	const dir = await tempDir();
	try {
		await recordLineage(dir, { id: A, status: "applied", gatePromote: true });
		await recordLineage(dir, { id: B, status: "applied", gatePromote: true });
		await recordLineage(dir, { id: C, status: "rejected", gatePromote: false });
		const file = await readLineage(dir);
		assert.equal(file.nodes.length, 3);
		const byId = new Map(file.nodes.map((node) => [node.id, node]));
		assert.equal(byId.get(A).version, 1);
		assert.equal(byId.get(B).version, 2);
		assert.equal(byId.get(C).version, undefined);
		// Nodes are sorted by id for stable output.
		assert.deepEqual(file.nodes.map((node) => node.id), [A, B, C]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("recordLineage is idempotent and keeps the assigned version on refresh", async () => {
	const dir = await tempDir();
	try {
		await recordLineage(dir, { id: A, status: "applied", gatePromote: true });
		await recordLineage(dir, { id: A, status: "applied", gatePromote: true });
		const file = await readLineage(dir);
		assert.equal(file.nodes.length, 1);
		assert.equal(file.nodes[0].version, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("recordLineage threads a parent link and candidate hash", async () => {
	const dir = await tempDir();
	try {
		await recordLineage(dir, { id: A, status: "applied", gatePromote: true });
		await recordLineage(dir, { id: B, status: "applied", gatePromote: true, parentId: A, candidateHash: "deadbeef" });
		const file = await readLineage(dir);
		const b = file.nodes.find((node) => node.id === B);
		assert.equal(b.parentId, A);
		assert.equal(b.candidateHash, "deadbeef");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("readLineage tolerates a missing or corrupt file", async () => {
	const dir = await tempDir();
	try {
		// Missing file → empty lineage, no throw.
		assert.deepEqual((await readLineage(dir)).nodes, []);
		// Corrupt file → empty lineage, no throw.
		await writeFile(lineagePath(dir), "{not json");
		assert.deepEqual((await readLineage(dir)).nodes, []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("lineageTree builds a forest from parent links", async () => {
	const nodes = [
		{ id: A, parentId: undefined, version: 1, createdAt: "", status: "applied", gatePromote: true },
		{ id: B, parentId: A, version: 2, createdAt: "", status: "applied", gatePromote: true },
		{ id: C, parentId: B, version: 3, createdAt: "", status: "applied", gatePromote: true },
		{ id: D, parentId: undefined, version: undefined, createdAt: "", status: "rejected", gatePromote: false },
	];
	const tree = lineageTree(nodes, undefined);
	// Two roots: A (with descendants) and D.
	assert.equal(tree.length, 2);
	const roots = tree.map((root) => root.node.id).sort();
	assert.deepEqual(roots, [A, D]);
	const rootA = tree.find((root) => root.node.id === A);
	assert.equal(rootA.depth, 0);
	assert.equal(rootA.children.length, 1);
	assert.equal(rootA.children[0].node.id, B);
	assert.equal(rootA.children[0].depth, 1);
	assert.equal(rootA.children[0].children[0].node.id, C);
	assert.equal(rootA.children[0].children[0].depth, 2);
});

test("lineageTree marks the champion and guards against cycles", async () => {
	const nodes = [
		{ id: A, parentId: undefined, version: 1, createdAt: "", status: "applied", gatePromote: true },
		{ id: B, parentId: A, version: 2, createdAt: "", status: "applied", gatePromote: true },
	];
	const tree = lineageTree(nodes, B);
	assert.equal(tree[0].isChampion, false);
	assert.equal(tree[0].children[0].isChampion, true);

	// A cycle (B -> A -> B): every node's parent exists, so neither is a root and
	// the forest is empty — but the build must not recurse forever.
	const cyclic = [
		{ id: A, parentId: B, version: 1, createdAt: "", status: "applied", gatePromote: true },
		{ id: B, parentId: A, version: 2, createdAt: "", status: "applied", gatePromote: true },
	];
	const cyclicTree = lineageTree(cyclic, undefined);
	assert.equal(cyclicTree.length, 0);
});

test("listLineage derives current version and tree; no champion without applied.json", async () => {
	const dir = await tempDir();
	try {
		await recordLineage(dir, { id: A, status: "applied", gatePromote: true });
		await recordLineage(dir, { id: B, status: "applied", gatePromote: true, parentId: A });
		const view = await listLineage(dir);
		assert.equal(view.currentVersion, 2);
		assert.equal(view.championId, undefined);
		assert.equal(view.tree.length, 1);
		assert.equal(view.tree[0].node.id, A);
		assert.equal(view.tree[0].children[0].node.id, B);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("listLineage surfaces the last applied node as champion", async () => {
	const dir = await tempDir();
	try {
		await recordLineage(dir, { id: A, status: "applied", gatePromote: true });
		await recordLineage(dir, { id: B, status: "applied", gatePromote: true, parentId: A });
		const appliedDir = join(dir, "improvements", B);
		await mkdir(appliedDir, { recursive: true });
		await writeFile(join(appliedDir, "applied.json"), JSON.stringify({
			id: B,
			skillPath: "skills/x/SKILL.md",
			baseHash: "base",
			appliedHash: "abc",
			candidateHash: "cand",
			appliedAt: "2026-01-02T00:00:00.000Z",
		}));
		const view = await listLineage(dir);
		assert.equal(view.championId, B);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("readParentBaseline reads the parent improvement's candidate.md", async () => {
	const dir = await tempDir();
	try {
		const candidateDir = join(dir, "improvements", A);
		await mkdir(candidateDir, { recursive: true });
		const candidatePath = join(candidateDir, "candidate.md");
		await writeFile(candidatePath, "# Parent skill\n\nDo the thing.\n");
		assert.equal(await readParentBaseline(dir, A), "# Parent skill\n\nDo the thing.\n");
		// An unknown parent has no candidate → undefined, not a throw.
		assert.equal(await readParentBaseline(dir, B), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("harness round ids survive a lineage read/write round trip", async () => {
	const dir = await tempDir();
	const H = "harness-202611270318-iqy8q7";
	try {
		await recordLineage(dir, { id: H, status: "rejected", gatePromote: false });
		const file = await readLineage(dir);
		assert.equal(file.nodes.length, 1, "a harness node is not filtered out by the imp_* check");
		assert.equal(file.nodes[0].id, H);
		assert.equal(file.nodes[0].version, undefined, "a rejected round gets no skill version");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("listLineage falls back to the ledger when lineage.json is missing", async () => {
	const dir = await tempDir();
	const H = "harness-202611270318-iqy8q7";
	try {
		await appendLedgerEntry(dir, {
			id: H,
			createdAt: "2026-11-27T03:18:00.000Z",
			round: 1,
			components: ["recall-prompt"],
			hypothesis: "h",
			score: 0,
			deltaS: 0,
			deltaC: 1,
			accepted: false,
			reason: "no measurable gain (+0.0%)",
		});
		const view = await listLineage(dir);
		assert.equal(view.nodes.length, 1, "the ledger fills an absent lineage file");
		assert.equal(view.nodes[0].id, H);
		assert.equal(view.currentVersion, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("listLineage ignores observation rows when falling back to the ledger", async () => {
	const dir = await tempDir();
	const measured = "harness-202611270318-iqy8q7";
	const observed = "harness-202611270319-obs001";
	try {
		await appendLedgerEntry(dir, {
			id: observed,
			createdAt: "2026-11-27T03:19:00.000Z",
			round: 0,
			components: ["recall-prompt"],
			hypothesis: "preview",
			score: 0,
			deltaS: 0,
			deltaC: 0,
			accepted: false,
			reason: "proposal only: no replay promotion",
			observation: true,
		});
		await appendLedgerEntry(dir, {
			id: measured,
			createdAt: "2026-11-27T03:18:00.000Z",
			round: 0,
			components: ["recall-prompt"],
			hypothesis: "h",
			score: 0.5,
			deltaS: 0.1,
			deltaC: 1,
			accepted: false,
			reason: "no measurable gain (+0.0%)",
		});
		const view = await listLineage(dir);
		assert.deepEqual(view.nodes.map((node) => node.id), [measured], "an observation is not a lineage node");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("listLineage names a harness round as champion and drops it once rolled back", async () => {
	const dir = await tempDir();
	const H = "harness-202611270318-iqy8q7";
	const legacy = "imp_20261113000000_aaaaaaaa";
	try {
		await recordLineage(dir, { id: legacy, status: "applied", gatePromote: true });
		await recordLineage(dir, { id: H, status: "applied", gatePromote: true, parentId: legacy });
		const legacyDir = join(dir, "improvements", legacy);
		await mkdir(legacyDir, { recursive: true });
		await writeFile(join(legacyDir, "applied.json"), JSON.stringify({
			id: legacy,
			skillPath: "skills/x/SKILL.md",
			baseHash: "base",
			appliedHash: "abc",
			candidateHash: "cand",
			appliedAt: "2026-01-02T00:00:00.000Z",
		}));
		const harnessDir = join(dir, "improvements", H);
		await mkdir(harnessDir, { recursive: true });
		await writeFile(join(harnessDir, "applied.json"), JSON.stringify({
			id: H,
			at: "2026-11-27T03:18:00.000Z",
			components: [{ id: "skill", path: "/x/SKILL.md", hash: "a".repeat(64) }],
			score: 1,
		}));
		const view = await listLineage(dir);
		assert.equal(view.championId, H, "the newer harness round is the champion");

		await writeFile(join(harnessDir, "applied.json"), JSON.stringify({
			id: H,
			at: "2026-11-27T03:18:00.000Z",
			components: [{ id: "skill", path: "/x/SKILL.md", hash: "a".repeat(64) }],
			score: 1,
			rolledBack: true,
			rolledBackAt: "2026-11-27T04:00:00.000Z",
		}));
		const rolledBack = await listLineage(dir);
		assert.equal(rolledBack.championId, legacy, "a rolled back harness round hands the crown back");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
