#!/usr/bin/env node
/**
 * Inspect / seed the workspace contract that gates the improvement loop.
 *
 * The contract is what makes a skill edit measurable: every item is a fact only
 * this repository can supply (`typecheck is npm run typecheck`, `the bundle lands
 * in dist/index.js`), so the probe rejects the model's plausible near-miss and
 * only a skill that carries the fact can pass. Nothing here reads the experience
 * store — those are anecdotes from other projects and cannot move a probe.
 *
 * Dry run by default. `--apply` writes `<rsiDir>/evals/contract-probes.jsonl`
 * and the epoch manifest; `--skill` also seeds the project SKILL.md when its
 * managed block is still an experience digest.
 *
 * Usage:
 *   node scripts/rsi-eval-contract.mjs --cwd <project> [--epoch 3] [--apply] [--skill] [--json]
 *
 * The independent model reviewer is on by default: a claim nobody tried to
 * falsify is just a claim, and the reviewer can only veto with a counterexample
 * this process re-checks. It costs one model call per behaviour claim, so
 * `--no-refute` exists for offline runs; without a model it degrades to the
 * deterministic re-discovery pass instead of failing.
 */
import { resolve } from "node:path";
import { homedir } from "node:os";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const contract = await jiti.import("../lib/rsi-eval-contract.ts");
const skills = await jiti.import("../lib/rsi-skill-gen.ts");
const adversarial = await jiti.import("../lib/rsi-adversarial.ts");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const asJson = args.includes("--json");
const withSkill = args.includes("--skill");
const withRefute = !args.includes("--no-refute");
const valueOf = (flag) => {
	const index = args.indexOf(flag);
	return index >= 0 ? args[index + 1] : undefined;
};

const cwd = resolve(valueOf("--cwd") ?? process.cwd());
const rsiDir = resolve(valueOf("--dir") ?? process.env.PI_RSI_DIR ?? resolve(homedir(), ".pi", "agent", "rsi"));
const epochFlag = valueOf("--epoch");
const epoch = epochFlag === undefined ? undefined : Number(epochFlag);

const report = await contract.ensureContractEvals(rsiDir, {
	cwd,
	...(Number.isFinite(epoch) ? { epoch } : {}),
	dryRun: !apply,
});
const seeded = withSkill ? await skills.ensureContractSkill({ cwd, ...(Number.isFinite(epoch) ? { epoch } : {}) }) : undefined;
// Adversarial pass: every behaviour claim is re-interviewed against the same
// discovery it came from. A claim that no longer survives cannot gate, and the
// report says so instead of leaving the demotion to a silent gate later.
const propositions = adversarial.propositionsFromItems(report.items);
// The reviewer is a veto, not a judge: it can only refute with a counterexample
// this process re-checks against the workspace. No model → no veto.
let refute;
let refuterNote = "off";
if (withRefute) {
	const { openRsiCompletion } = await jiti.import("../lib/rsi-runtime.ts");
	const { createCompletionRefuter } = await jiti.import("../lib/rsi-refuter.ts");
	const { effectiveRsiSettings } = await jiti.import("../lib/rsi-config.ts");
	// Explicit --model wins; otherwise use the model configured in the settings
	// panel (empty = no restriction, the runtime resolves its default).
	const completion = await openRsiCompletion(valueOf("--model") ?? effectiveRsiSettings(rsiDir).config.model).catch(() => undefined);
	if (completion === undefined) refuterNote = "degraded: no model available";
	else {
		refute = createCompletionRefuter({ completion, cwd, limit: 6 });
		refuterNote = `independent refuter (${completion.model.id})`;
	}
}
const admission = await adversarial.admitPropositions({
	dir: rsiDir,
	items: report.items,
	propositions,
	tasks: report.probes,
	...(refute === undefined ? {} : { refute }),
});

if (asJson) {
	console.log(
		JSON.stringify(
			{
				cwd,
				dir: rsiDir,
				epoch: report.epoch,
				hash: report.hash,
				tiers: report.items.reduce((acc, item) => ({ ...acc, [item.tier]: (acc[item.tier] ?? 0) + 1 }), {}),
				written: report.written,
				skipped: report.skipped,
				probes: report.probes.map((task) => task.id),
				admission: {
					propositions: propositions.length,
					survived: admission.survived,
					refuted: admission.refuted,
					refuter: refuterNote,
				},
				...(seeded === undefined ? {} : { skill: seeded }),
			},
			null,
			2,
		),
	);
} else {
	const tiers = report.items.reduce((acc, item) => ({ ...acc, [item.tier]: (acc[item.tier] ?? 0) + 1 }), {});
	console.log(`${apply ? "applied" : "dry run"}  ${cwd}`);
	console.log(`contract epoch ${report.epoch}  hash ${report.hash}  items ${report.items.length}`);
	console.log(`tiers: ${Object.entries(tiers).map(([tier, count]) => `${tier}=${count}`).join("  ")}`);
	if (report.skipped === "unchanged") console.log("contract unchanged — existing probes left in place");
	else if (report.skipped === "no-items") console.log("nothing discoverable in this workspace");
	else console.log(`${apply ? "wrote" : "would write"} ${report.written} probe(s) to evals/contract-probes.jsonl`);
	for (const item of report.items) {
		const mark = item.tier === "fact" ? "seed " : item.tier === "apply" ? "test " : "guard";
		console.log(`  ${mark} ${item.id.padEnd(26)} ${item.claim}`);
	}
	if (seeded !== undefined) {
		console.log(seeded.seeded ? `skill seeded at ${seeded.path} (${seeded.facts} facts)` : `skill left untouched${seeded.path === undefined ? "" : `: ${seeded.path}`}`);
	}
	console.log(
		`admission: ${admission.survived.length}/${propositions.length} behaviour claim(s) survived re-discovery` +
			(admission.refuted.length === 0 ? "" : ` — refuted: ${admission.refuted.map((entry) => `${entry.id} (${entry.reason})`).join(", ")}`) +
			`; refuter: ${refuterNote}`,
	);
	if (!apply) console.log("\nre-run with --apply to write");
}
