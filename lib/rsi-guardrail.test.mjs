import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
	checkSurface,
	createGuardrail,
	noveltyCheck,
	recentCandidates,
	resolveGuardrailConfig,
} = await jiti.import("./rsi-guardrail.ts");
const { newImprovementId, improvementPaths } = await jiti.import("./pi-rsi/improve/promote.ts");
const { replaceManagedBlock } = await jiti.import("./pi-rsi/improve/skill-block.ts");

function skill(body, outside = "# Skill\n\n") {
	return `${outside}<!-- rsi:begin -->\n${body}\n<!-- rsi:end -->\n`;
}

// ---------------------------------------------------------------------------
// Config defaults
// ---------------------------------------------------------------------------

test("resolveGuardrailConfig: safe defaults (surface strict, novelty off)", () => {
	const config = resolveGuardrailConfig(undefined);
	assert.equal(config.enabled, true);
	assert.equal(config.surface.kind, "managed-block");
	assert.equal(config.surface.allowOutsideChanges, false);
	assert.equal(config.novelty.enabled, false);
	assert.equal(config.novelty.threshold, 0.95);
	assert.equal(config.novelty.window, 10);
});

test("resolveGuardrailConfig: clamps novelty threshold and window", () => {
	const config = resolveGuardrailConfig({ novelty: { enabled: true, threshold: 5, window: 999 } });
	assert.equal(config.novelty.threshold, 1);
	assert.equal(config.novelty.window, 50);
});

// ---------------------------------------------------------------------------
// CheckSurface (pure) — the actual diff, not the mutator's claim
// ---------------------------------------------------------------------------

test("checkSurface: a change confined to the managed block passes", () => {
	const baseline = skill("old guidance");
	const candidate = skill("new guidance");
	const result = checkSurface(baseline, candidate, resolveGuardrailConfig(undefined).surface);
	assert.equal(result.ok, true);
	assert.equal(result.outsideChanges, 0);
	assert.equal(result.declared, "managed-block");
});

test("checkSurface: a change outside the managed block is rejected (counter-proof)", () => {
	const baseline = skill("new guidance", "# Skill v1\n\n");
	const candidate = skill("new guidance", "# EDITED OUTSIDE THE BLOCK\n\n");
	const result = checkSurface(baseline, candidate, resolveGuardrailConfig(undefined).surface);
	assert.equal(result.ok, false);
	assert.ok(result.outsideChanges > 0);
});

test("checkSurface: an extra line outside the block is also rejected", () => {
	const baseline = skill("body", "# Skill\n\n");
	const candidate = skill("body", "# Skill\n// injected line\n\n");
	const result = checkSurface(baseline, candidate, resolveGuardrailConfig(undefined).surface);
	assert.equal(result.ok, false);
});

test("checkSurface: allowOutsideChanges disables the check", () => {
	const baseline = skill("body", "# A\n\n");
	const candidate = skill("body", "# B\n\n");
	const result = checkSurface(baseline, candidate, { kind: "managed-block", allowOutsideChanges: true });
	assert.equal(result.ok, true);
	assert.equal(result.declared, "unrestricted");
});

test("checkSurface: appending a block to a blockless baseline is not an outside edit", () => {
	const baseline = "# Skill with no block\n";
	// Mirror the engine: the candidate is the baseline *plus* an appended block,
	// not a different file with a new header.
	const candidate = replaceManagedBlock(baseline, "fresh guidance");
	const result = checkSurface(baseline, candidate, resolveGuardrailConfig(undefined).surface);
	assert.equal(result.ok, true);
});

// ---------------------------------------------------------------------------
// Novelty (pure)
// ---------------------------------------------------------------------------

const noveltyOn = resolveGuardrailConfig({ novelty: { enabled: true, threshold: 0.6 } }).novelty;

test("noveltyCheck: an identical candidate is a near-duplicate", () => {
	const result = noveltyCheck(
		skill("fix the login bug now"),
		[{ id: "imp_prev", text: skill("fix the login bug now") }],
		noveltyOn,
	);
	assert.equal(result.score, 1);
	assert.equal(result.skipped, true);
	assert.equal(result.similarTo, "imp_prev");
	assert.equal(result.compared, 1);
});

test("noveltyCheck: a genuinely different candidate is not skipped", () => {
	const result = noveltyCheck(
		skill("handle payment timeouts with a retry"),
		[{ id: "imp_prev", text: skill("fix the login bug now") }],
		noveltyOn,
	);
	assert.equal(result.skipped, false);
	assert.equal(result.score < 0.6, true);
});

test("noveltyCheck: disabled novelty never skips, even for an exact duplicate", () => {
	const off = resolveGuardrailConfig({ novelty: { enabled: false, threshold: 0.1 } }).novelty;
	const result = noveltyCheck(skill("same"), [{ id: "imp_prev", text: skill("same") }], off);
	assert.equal(result.skipped, false);
	assert.equal(result.score, 1);
});

test("noveltyCheck: picks the most similar recent candidate", () => {
	const result = noveltyCheck(
		skill("fix the login bug now"),
		[
			{ id: "imp_far", text: skill("unrelated payment retry logic") },
			{ id: "imp_near", text: skill("fix the login bug now please") },
		],
		noveltyOn,
	);
	assert.equal(result.similarTo, "imp_near");
	assert.equal(result.compared, 2);
});

// ---------------------------------------------------------------------------
// recentCandidates (fs)
// ---------------------------------------------------------------------------

test("recentCandidates: reads recent candidate.md files, excluding the current id", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-guard-"));
	try {
		const now = new Date("2026-10-30T00:00:00Z");
		const ids = [
			newImprovementId(now, "11111111"),
			newImprovementId(now, "22222222"),
			newImprovementId(now, "33333333"),
		];
		for (const id of ids) {
			const paths = improvementPaths(dir, id);
			await mkdir(paths.dir, { recursive: true });
			await writeFile(paths.candidatePath, skill(`body of ${id}`), "utf8");
		}
		const recent = await recentCandidates(dir, ids[1], 10);
		assert.deepEqual(recent.map((entry) => entry.id).sort(), [ids[0], ids[2]].sort());
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("recentCandidates: honors the window and skips runs without candidate.md", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-guard-"));
	try {
		const now = new Date("2026-10-30T00:00:00Z");
		const ids = [1, 2, 3].map((n) => newImprovementId(now, `0000000${n}`));
		for (let index = 0; index < ids.length; index += 1) {
			const paths = improvementPaths(dir, ids[index]);
			await mkdir(paths.dir, { recursive: true });
			if (index !== 1) await writeFile(paths.candidatePath, skill(`body ${index}`), "utf8");
		}
		const recent = await recentCandidates(dir, "imp_20261030000000_ffffffff", 2);
		assert.equal(recent.length, 2); // one of the three is empty, window=2 caps the rest
		assert.equal(recent.every((entry) => entry.text.includes("rsi:begin")), true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// createGuardrail (integration)
// ---------------------------------------------------------------------------

test("createGuardrail: a clean in-block change passes with an empty history", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-guard-"));
	try {
		const guardrail = createGuardrail(resolveGuardrailConfig(undefined));
		const result = await guardrail({
			baselineText: skill("old"),
			candidateText: skill("new"),
			rsiDir: dir,
			improvementId: "imp_20261030000000_00000000",
		});
		assert.equal(result.ok, true);
		assert.equal(result.surface.ok, true);
		assert.equal(result.novelty.skipped, false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("createGuardrail: an out-of-surface change is rejected with a reason", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-guard-"));
	try {
		const guardrail = createGuardrail(resolveGuardrailConfig(undefined));
		const result = await guardrail({
			baselineText: skill("new", "# A\n\n"),
			candidateText: skill("new", "# B\n\n"),
			rsiDir: dir,
			improvementId: "imp_20261030000000_00000000",
		});
		assert.equal(result.ok, false);
		assert.match(result.reason, /escaped the declared surface/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("createGuardrail: a near-duplicate is rejected when novelty is enabled", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rsi-guard-"));
	try {
		const now = new Date("2026-10-30T00:00:00Z");
		const prevId = newImprovementId(now, "abcdef01");
		const paths = improvementPaths(dir, prevId);
		await mkdir(paths.dir, { recursive: true });
		const body = skill("fix the login bug now");
		await writeFile(paths.candidatePath, body, "utf8");
		const guardrail = createGuardrail(resolveGuardrailConfig({ novelty: { enabled: true, threshold: 0.6 } }));
		const result = await guardrail({
			baselineText: skill("old guidance"),
			candidateText: body,
			rsiDir: dir,
			improvementId: "imp_20261030000000_00000000",
		});
		assert.equal(result.ok, false);
		assert.match(result.reason, /near-duplicate/);
		assert.equal(result.novelty.similarTo, prevId);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
