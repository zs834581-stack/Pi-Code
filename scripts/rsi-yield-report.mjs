#!/usr/bin/env node
/**
 * Yield report for the improvement loop.
 *
 * Answers one question with numbers: is the loop producing measurable, honest
 * gains, and at what token cost? Four series, each from a store the app already
 * writes — nothing here is inferred or estimated:
 *
 *   sealed    `report.json` `sealedScore` + `holdout.{sealed,floor}`: did the
 *             held-out score move, and was the exam large enough to decide?
 *   identity  per-round `identity` (added to the report in v0.8.8). Two scores
 *             may only be compared when this block matches; rounds written
 *             before it existed are reported as unidentified, never assumed
 *             equal.
 *   cost      `ledger.jsonl` `deltaS` / `deltaC` per round.
 *   adoption  the experience store: injected vs adopted, plus zombies.
 *
 * Usage:
 *   node scripts/rsi-yield-report.mjs [--dir <rsi>] [--cwd <project>] [--json] [--limit <n>]
 *
 * Exit code is always 0: this reports, it does not gate.
 */
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

const args = process.argv.slice(2);
const flag = (name, fallback) => {
	const at = args.indexOf(name);
	return at === -1 || at + 1 >= args.length ? fallback : args[at + 1];
};
const json = args.includes("--json");
const limit = Math.max(1, Number(flag("--limit", "20")) || 20);

function agentDir() {
	const configured = process.env.PI_CODING_AGENT_DIR?.trim();
	return configured !== undefined && configured.length > 0 ? configured : join(homedir(), ".pi", "agent");
}

const dir = resolve(flag("--dir", process.env.PI_RSI_DIR?.trim() || join(agentDir(), "rsi")));
const cwd = resolve(flag("--cwd", process.cwd()));

const ROUND_DIRS = ["improvements", "improvements-archive", "archive"];

async function readJson(path) {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

/** Every round on disk, newest first. A half-written round is skipped, not fatal. */
async function readRounds() {
	const rounds = [];
	for (const folder of ROUND_DIRS) {
		let names;
		try {
			names = await readdir(join(dir, folder));
		} catch {
			continue;
		}
		for (const name of names) {
			const report = await readJson(join(dir, folder, name, "report.json"));
			if (report === undefined) continue;
			// Observation rounds (proposal-only / dry-run) write a report too, but
			// they are previews, not measured rounds: counting them inflated the
			// sealed series, the identity groups and the measured-gain total while
			// their ledger rows were already excluded from `cost`. `observation`
			// is the explicit marker; the two statuses cover reports written by
			// older builds before the marker existed.
			if (
				report.observation === true ||
				report.status === "proposal-only" ||
				report.status === "dry-run"
			) continue;
			rounds.push({ folder, name, report });
		}
	}
	return rounds.sort((left, right) => {
		const a = left.report.createdAt ?? "";
		const b = right.report.createdAt ?? "";
		return a === b ? left.name.localeCompare(right.name) : String(b).localeCompare(String(a));
	});
}

async function readLedger() {
	try {
		const text = await readFile(join(dir, "ledger.jsonl"), "utf8");
		const rows = [];
		for (const line of text.split(/\r?\n/)) {
			if (line.trim().length === 0) continue;
			try {
				rows.push(JSON.parse(line));
			} catch {
				// A truncated tail line must not hide the rows before it.
			}
		}
		return rows;
	} catch {
		return [];
	}
}

/**
 * The exam the next round would face. A historical series cannot answer "can
 * the next round decide anything", and that is the question an operator asks
 * right after seeing ten undecided rounds in a row.
 */
async function storeStats() {
	try {
		const { readEvalStore } = await jiti.import("../lib/rsi-eval-ingest.ts");
		const { SEALED_FLOOR } = await jiti.import("../lib/rsi-holdout.ts");
		const store = await readEvalStore(dir);
		const sealed = store.tasks.filter((task) => task.split === "sealed").length;
		return { cases: store.tasks.length, sealed, floor: SEALED_FLOOR, decisive: sealed >= SEALED_FLOOR };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function sealedPoints(rounds) {
	return rounds
		.filter(({ report }) => report.sealedScore !== undefined && report.sealedScore !== null)
		.map(({ name, report }) => {
			const holdout = report.holdout ?? {};
			const sealed = holdout.sealed ?? 0;
			const floor = holdout.floor ?? 0;
			return {
				id: report.id ?? name,
				at: report.createdAt ?? null,
				sealedScore: report.sealedScore,
				// The round's own measured delta. `ledger.deltaS` is the gain over
				// the best score so far, which is 0 on the round that *sets* the
				// best; this one stays readable in that case.
				gain: typeof report.score === "number" && typeof report.baselineScore === "number"
					? report.score - report.baselineScore
					: null,
				sealed,
				floor,
				// A shortfall is not a bad score, it is no score: two held-out
				// cases cannot outvote a coin flip, so the round is reported as
				// undecided rather than as evidence either way.
				decisive: floor > 0 && sealed >= floor,
				shortfall: holdout.shortfall ?? null,
				promoted: report.gate?.promote === true,
				status: report.status ?? null,
			};
		});
}

function identityGroups(rounds) {
	const groups = new Map();
	let unidentified = 0;
	for (const { report } of rounds) {
		const identity = report.identity;
		if (identity?.evalSetHash === undefined || identity?.gateConfigHash === undefined) {
			unidentified += 1;
			continue;
		}
		const key = `${identity.evalSetHash}|${identity.gateConfigHash}|${identity.judgeModel ?? ""}`;
		const entry = groups.get(key) ?? { key, rounds: 0, first: report.createdAt ?? null, last: report.createdAt ?? null };
		entry.rounds += 1;
		entry.last = entry.last ?? report.createdAt ?? null;
		groups.set(key, entry);
	}
	return {
		groups: [...groups.values()],
		unidentified,
		// One group means every identified round is comparable with the others;
		// zero identified rounds means the question cannot be answered yet.
		comparable: groups.size === 1 && unidentified === 0,
	};
}

function costSeries(ledger) {
	// Observation rounds (proposal-only / dry-run) leave an audit row but did not
	// spend a measured round; counting them would inflate the round totals.
	const rows = ledger
		.filter((row) => row.observation !== true)
		.map((row) => ({
		id: row.id ?? null,
		at: row.createdAt ?? null,
		deltaS: Number(row.deltaS ?? 0),
		deltaC: Number(row.deltaC ?? 0),
		accepted: row.accepted === true,
		reason: row.reason ?? null,
	}));
	const accepted = rows.filter((row) => row.accepted);
	return {
		rounds: rows.length,
		accepted: accepted.length,
		deltaS: rows.reduce((total, row) => total + row.deltaS, 0),
		deltaC: rows.reduce((total, row) => total + row.deltaC, 0),
		acceptedDeltaS: accepted.reduce((total, row) => total + row.deltaS, 0),
		acceptedDeltaC: accepted.reduce((total, row) => total + row.deltaC, 0),
		recent: rows.slice(0, limit),
	};
}

async function adoption() {
	const { loadExperiences, experienceFilePath } = await jiti.import("../lib/pi-rsi/store.ts");
	const { summarizeExperiences } = await jiti.import("../lib/rsi-observe.ts");
	try {
		const experiences = await loadExperiences(experienceFilePath(dir));
		const report = summarizeExperiences(experiences, { now: new Date() });
		return {
			...report.totals,
			zombies: report.zombies.length,
			thresholds: report.thresholds,
			unreadable: false,
		};
	} catch (error) {
		return { unreadable: true, error: error instanceof Error ? error.message : String(error) };
	}
}

function percent(value) {
	if (value === null || value === undefined || Number.isNaN(value)) return "n/a";
	return `${(value * 100).toFixed(1)}%`;
}

async function main() {
	const rounds = await readRounds();
	const ledger = await readLedger();
	const points = sealedPoints(rounds);
	// Only what the rounds themselves recorded. Recomputing a "current" tuple
	// here would not match: a round hashes the set it actually scored (after
	// de-duplication and runner-capability filtering), which the store alone
	// cannot reproduce — and a fingerprint that quietly differs from the one it
	// is compared to is worse than none.
	const identity = {
		latest: rounds.find(({ report }) => report.identity !== undefined)?.report.identity ?? null,
		...identityGroups(rounds),
	};
	const store = await storeStats();
	const cost = costSeries(ledger);
	const measured = rounds.filter(
		({ report }) => typeof report.score === "number" && typeof report.baselineScore === "number",
	);
	cost.measuredRounds = measured.length;
	cost.measuredDeltaS = measured.reduce((total, { report }) => total + (report.score - report.baselineScore), 0);
	const experienceStore = await adoption();

	const decisive = points.filter((point) => point.decisive);
	const trend = decisive.length < 2
		? null
		: {
				from: decisive[decisive.length - 1].sealedScore,
				to: decisive[0].sealedScore,
				delta: decisive[0].sealedScore - decisive[decisive.length - 1].sealedScore,
			};

	const payload = {
		generatedAt: new Date().toISOString(),
		dir,
		cwd,
		rounds: {
			total: rounds.length,
			applied: rounds.filter(({ report }) => report.status === "applied").length,
			rejected: rounds.filter(({ report }) => report.status === "rejected").length,
			latest: rounds[0] === undefined
				? null
				: {
						id: rounds[0].report.id ?? rounds[0].name,
						at: rounds[0].report.createdAt ?? null,
						score: rounds[0].report.score ?? null,
						sealedScore: rounds[0].report.sealedScore ?? null,
						status: rounds[0].report.status ?? null,
					},
		},
		sealed: {
			points: points.slice(0, limit),
			decisiveRounds: decisive.length,
			undecidedRounds: points.length - decisive.length,
			latestDecisive: decisive[0] ?? null,
			trend,
		},
		identity,
		store,
		cost,
		adoption: experienceStore,
	};

	if (json) {
		console.log(JSON.stringify(payload, null, 2));
		return payload;
	}

	console.log(`yield report — ${dir}`);
	console.log(`rounds: ${payload.rounds.total} (applied ${payload.rounds.applied}, rejected ${payload.rounds.rejected})`);
	if (payload.rounds.latest !== null) {
		const latest = payload.rounds.latest;
		console.log(`latest: ${latest.id} score=${percent(latest.score)} sealed=${latest.sealedScore ?? "n/a"} status=${latest.status ?? "?"}`);
	}
	console.log("");
	console.log("sealed score (held-out exam; decisive only when sealed >= floor):");
	if (store.error === undefined) {
		console.log(`  store now: ${store.cases} cases, ${store.sealed}/${store.floor} sealed — next round ${store.decisive ? "can decide" : "cannot decide"}`);
	} else {
		console.log(`  store now: unreadable (${store.error})`);
	}
	if (points.length === 0) {
		console.log("  (no round recorded a sealed score)");
	}
	for (const point of points.slice(0, limit)) {
		const mark = point.decisive ? "decisive" : `undecided ${point.sealed}/${point.floor}`;
		console.log(`  ${point.at ?? "?"}  ${String(point.sealedScore).padStart(7)}  ${mark}  ${point.promoted ? "promoted" : point.status ?? ""}`);
	}
	if (trend !== null) {
		console.log(`  trend over ${decisive.length} decisive rounds: ${trend.from} -> ${trend.to} (${trend.delta >= 0 ? "+" : ""}${trend.delta})`);
	}
	console.log("");
	const short = (value) => (typeof value === "string" ? value.slice(0, 12) : "unknown");
	console.log("identity (two scores are comparable only inside one group):");
	if (identity.latest === null) {
		console.log("  latest evalSet=unknown gate=unknown model=n/a");
	} else {
		console.log(`  latest evalSet=${short(identity.latest.evalSetHash)} gate=${short(identity.latest.gateConfigHash)} model=${identity.latest.judgeModel ?? "n/a"} runtime=${identity.latest.runtime ?? "n/a"}`);
	}
	if (identity.groups.length === 0) {
		console.log("  (no round carries an identity yet — scores are not comparable)");
	}
	for (const group of identity.groups) {
		console.log(`  group ${group.key.slice(0, 24)}…  rounds=${group.rounds}`);
	}
	console.log(`  unidentified rounds: ${identity.unidentified}`);
	console.log("");
	console.log("cost (ledger + per-round reports):");
	console.log(`  rounds=${cost.rounds} accepted=${cost.accepted} deltaS=${cost.deltaS.toFixed(3)} deltaC=${cost.deltaC}`);
	console.log(`  accepted only: deltaS=${cost.acceptedDeltaS.toFixed(3)} deltaC=${cost.acceptedDeltaC}`);
	console.log(`  measured gain (score - baseline, ${cost.measuredRounds} rounds): ${cost.measuredDeltaS.toFixed(3)}`);
	console.log("  note: ledger deltaS is measured against the best score so far, so the round that sets a new best reports 0");
	console.log("");
	console.log("adoption (experience store):");
	if (experienceStore.unreadable) {
		console.log(`  unreadable: ${experienceStore.error}`);
	} else {
		console.log(`  active=${experienceStore.active} injected=${experienceStore.injected} adopted=${experienceStore.adopted} conversion=${percent(experienceStore.conversion)} zombies=${experienceStore.zombies}`);
	}
	return payload;
}

try {
	await main();
} catch (error) {
	// The report is an observation, not a gate: a broken store must still exit 0
	// so a scheduled run does not read as a failure of the loop itself.
	console.error(`yield report failed: ${error instanceof Error ? error.message : String(error)}`);
	if (json) {
		console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, null, 2));
	}
}
