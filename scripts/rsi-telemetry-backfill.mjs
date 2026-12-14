/**
 * Backfill recall telemetry from pi session transcripts.
 *
 *   node --experimental-strip-types scripts/rsi-telemetry-backfill.mjs [--apply] [--json]
 *       [--rsi <dir>] [--sessions <dir>]
 *
 * Dry-run by default: it prints exactly what would be written and changes
 * nothing. `--apply` is required to actually write recall.jsonl and the earned
 * adoption counters. The pass is idempotent — session entry ids are the key —
 * so re-running is safe. Exit 0 means "the backfill was computed", not "applied".
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { planBackfill, applyBackfill } from "../lib/rsi-telemetry-backfill.ts";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const json = args.includes("--json");
const flag = (name, fallback) => {
	const at = args.indexOf(name);
	return at === -1 || at + 1 >= args.length ? fallback : args[at + 1];
};

const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
const rsiDir = flag("--rsi", process.env.PI_RSI_DIR?.trim() || join(agentDir, "rsi"));
const sessionsDir = flag("--sessions", join(agentDir, "sessions"));

if (!existsSync(sessionsDir)) {
	console.error(`sessions directory not found: ${sessionsDir}`);
	process.exit(1);
}

const plan = await planBackfill({ rsiDir, sessionsDir });
const outcomes = {};
for (const event of plan.events) outcomes[event.outcome] = (outcomes[event.outcome] ?? 0) + 1;

if (json) {
	console.log(JSON.stringify({ apply, rsiDir, sessionsDir, ...plan, events: plan.events.length, outcomes }, null, 2));
} else {
	console.log(`rsi dir:      ${rsiDir}`);
	console.log(`sessions:     ${sessionsDir}`);
	console.log(`mode:         ${apply ? "APPLY" : "dry-run (use --apply to write)"}`);
	console.log("");
	console.log(`sessions scanned: ${plan.sessionsScanned}`);
	console.log(`rsi-usage found:  ${plan.usageFound}`);
	console.log(`recall to add:    ${plan.recallAdded}  (outcomes: ${JSON.stringify(outcomes)})`);
	console.log(`adoptions to credit: ${plan.adoptionCredited}`);
	console.log("");
	if (plan.recallAdded === 0) {
		console.log("nothing to backfill (already current)");
	} else {
		console.log("first events:");
		for (const event of plan.events.slice(0, 5)) {
			console.log(`  ${event.at.slice(0, 19)} ${event.outcome.padEnd(9)} ids=${event.ids.length} adopted=${event.adopted.length}`);
		}
		if (plan.events.length > 5) console.log(`  ... ${plan.events.length - 5} more`);
	}
}

if (apply && plan.recallAdded > 0) {
	await applyBackfill({ rsiDir, plan });
	console.log(json ? "" : "\napplied.");
}
