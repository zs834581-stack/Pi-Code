/**
 * RRSI — evidence ledger, negative evidence and component pruning (fork glue).
 *
 * The ledger is the memory of *why* a change was kept or rejected. Two consumers:
 *  - the proposer reads `negativeEvidence()` so a falsified hypothesis is not
 *    regenerated every round (regularizer 4);
 *  - `pruneTargets()` computes rolling per-component yield and names components
 *    that should be retired (regularizer 6), while `coldComponents()` drives
 *    structured exploration (regularizer C) toward untouched components.
 *
 * Append-only JSONL, deliberately outside the vendored tree and outside the
 * declared mutation surface — the loop must never edit its own evidence.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessComponentSpec, HarnessSettings } from "./rsi-harness-surface.ts";
import type { CaseOutcome } from "./rsi-regret.ts";

export const LEDGER_FILE = "ledger.jsonl";

export interface LedgerEntry {
	id: string;
	createdAt: string;
	round: number;
	/** Components touched by this run. */
	components: string[];
	/** The hypothesis that was tested, in one line. */
	hypothesis: string;
	score: number;
	deltaS: number;
	deltaC: number;
	accepted: boolean;
	reason: string;
	/**
	 * Model that executed the round, as configured (`provider/id`).
	 *
	 * Without this the ledger cannot tell two rounds apart when the model was
	 * swapped: baseline scores are model-specific, so `0.733` and `0.433` read
	 * like a regression when they are two different brains. Absent on entries
	 * written before the field existed and on rounds with no model at all.
	 */
	model?: string;
	/** ② optional task-free behavioral contrast from a measured round. */
	contrast?: string;
	/**
	 * Per-case outcome of a measured round (ids and pass counts, never prompt
	 * text). The next round turns this into a regret bundle: which cases the
	 * edit broke, and which it left unsolved.
	 */
	cases?: CaseOutcome[];
	/** ⑤ optional adoption semantics tag on accepted rounds. */
	adoption?: string;
	/**
	 * True for an observation round (proposal-only / dry-run).
	 *
	 * The entry stays in the append-only ledger as evidence that the round was
	 * attempted, but it must never drive planning: it did not spend a measured
	 * round, cannot advance or satisfy the rejection streak, contributes no
	 * component yield, and is not a genealogy node.
	 */
	observation?: boolean;
}

/**
 * Append one JSON line, terminating a torn previous line first. Without this a
 * crash mid-write glued the next entry onto the partial one, and the reader
 * silently dropped both.
 */
async function appendJsonLine(path: string, line: string): Promise<void> {
	let prefix = "";
	try {
		const current = await readFile(path, "utf8");
		if (current.length > 0 && !current.endsWith("\n")) prefix = "\n";
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	await appendFile(path, `${prefix}${line}\n`, "utf8");
}

export async function appendLedgerEntry(dir: string, entry: LedgerEntry): Promise<void> {
	await mkdir(dir, { recursive: true });
	await appendJsonLine(join(dir, LEDGER_FILE), JSON.stringify(entry));
}

export async function readLedger(dir: string): Promise<LedgerEntry[]> {
	let text: string;
	try {
		text = await readFile(join(dir, LEDGER_FILE), "utf8");
	} catch (error) {
		// Only a missing file is an empty ledger. A permission or I/O error means
		// the round counter and the negative-evidence window cannot be trusted;
		// silently restarting at round 1 would duplicate history.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw new Error(`ledger unreadable: ${error instanceof Error ? error.message : String(error)}`);
	}
	const entries: LedgerEntry[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (line.trim().length === 0) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (typeof value === "object" && value !== null) entries.push(value as LedgerEntry);
		} catch {
			// A torn trailing line is ignored; the file is append-only.
		}
	}
	return entries;
}

export function nextRound(entries: readonly LedgerEntry[]): number {
	return entries.reduce(
		(max, entry) => (entry.observation === true ? max : Math.max(max, entry.round + 1)),
		0,
	);
}

/**
 * A rejection reason that means "the candidate was never measured". Older
 * builds recorded these with the proposal's hypothesis, so filtering on an
 * empty hypothesis alone leaves them in the prompt as falsified directions.
 */
const UNMEASURED_REASON =
	/^(?:eval set load failed|total timeout|proposer unavailable|judge unavailable|sealed eval integrity|no writable harness components|authority denied|dry run|proposal only|preflight:|scoring budget infeasible|only \d+ (?:cases|runs); need|eval id already exists|session not found|session outcome is)/i;

/**
 * True when a ledger row carries no measurement of the proposal: the round
 * stopped before replay (transport, data or budget fault). Such a row is
 * evidence that the loop fired, never evidence that a direction failed, so it
 * is excluded from falsified-direction prompts and from `rejectedStreak`.
 */
export function isUnmeasuredReason(reason: string): boolean {
	return UNMEASURED_REASON.test(reason.trim());
}

/** Compact prompt section listing falsified directions. Never grows unbounded. */
export function negativeEvidence(entries: readonly LedgerEntry[], window: number): string {
	// An entry without a hypothesis never tested a direction: preflight failures,
	// timeouts and broken eval loads are recorded with an empty hypothesis. Listing
	// them under "previously falsified directions" tells the proposer to avoid a
	// direction it never proposed.
	const rejected = entries
		.filter((entry) => entry.observation !== true)
		.slice(-window)
		.filter((entry) =>
			!entry.accepted &&
			entry.hypothesis.trim().length > 0 &&
			!isUnmeasuredReason(entry.reason),
		);
	if (rejected.length === 0) return "";
	const lines = rejected.slice(-6).map((entry) => {
		const where = entry.components.length > 0 ? entry.components.join("+") : "bundle";
		return `- [${where}] ${entry.hypothesis}: ${entry.reason}`.slice(0, 220);
	});
	return [
		"Previously falsified directions — do not repeat them verbatim:",
		...lines,
	].join("\n").slice(0, 1400);
}

export interface ComponentYield {
	component: string;
	rounds: number;
	totalDeltaS: number;
	accepted: number;
	lastTouchedRound: number;
}

/** Rolling contribution of each component, used by both pruning and exploration. */
export function componentYield(
	entries: readonly LedgerEntry[],
	window: number,
	specs: readonly HarnessComponentSpec[],
): ComponentYield[] {
	const recent = entries.filter((entry) => entry.observation !== true).slice(-window);
	return specs.map((spec) => {
		const touched = recent.filter((entry) => entry.components.includes(spec.id));
		return {
			component: spec.id,
			rounds: touched.length,
			totalDeltaS: touched.reduce((sum, entry) => sum + (Number.isFinite(entry.deltaS) ? entry.deltaS : 0), 0),
			accepted: touched.filter((entry) => entry.accepted).length,
			lastTouchedRound: touched.reduce((max, entry) => Math.max(max, entry.round), -1),
		};
	});
}

export interface PruneTarget {
	component: string;
	rounds: number;
	yield: number;
	reason: string;
}

/** Components with enough history but no measurable contribution. */
export function pruneTargets(
	entries: readonly LedgerEntry[],
	specs: readonly HarnessComponentSpec[],
	settings: HarnessSettings,
): PruneTarget[] {
	if (!settings.prune.enabled) return [];
	return componentYield(entries, settings.prune.window, specs)
		.filter((entry) => entry.rounds >= settings.prune.minRounds && entry.totalDeltaS <= settings.prune.minYield)
		.map((entry) => ({
			component: entry.component,
			rounds: entry.rounds,
			yield: entry.totalDeltaS,
			reason: `${entry.rounds} rounds with yield ${entry.totalDeltaS.toFixed(4)} <= ${settings.prune.minYield}`,
		}));
}

/** Structured exploration: cold (long-untouched) components first. */
export function coldComponents(
	entries: readonly LedgerEntry[],
	specs: readonly HarnessComponentSpec[],
	settings: HarnessSettings,
	round: number,
): string[] {
	const yields = componentYield(entries, Math.max(settings.ledger.window, settings.prune.window) * 2, specs);
	return [...yields]
		.sort((a, b) => {
			const coldA = round - a.lastTouchedRound >= settings.exploration.coldWindow || a.lastTouchedRound < 0;
			const coldB = round - b.lastTouchedRound >= settings.exploration.coldWindow || b.lastTouchedRound < 0;
			if (coldA !== coldB) return coldA ? -1 : 1;
			return a.lastTouchedRound - b.lastTouchedRound;
		})
		.map((entry) => entry.component);
}
