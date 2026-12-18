import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { artifactHash, recordProvenance, type Provenance } from "./rsi-eval-provenance.ts";
import { hashText } from "./pi-rsi/improve/skill-block.ts";
import type { EvalTask } from "./pi-rsi/improve/types.ts";

/**
 * Adversarial admission: a claim has to survive the repository.
 *
 * The loop now derives its fitness from the workspace, so the failure mode moves
 * up one level: a claim can be *discovered* wrongly, or a proposal can assert
 * something the repository does not support ("always run `npm run test`" in a
 * repo with no test script) purely to satisfy a grader. Two defences, both
 * deterministic:
 *
 *   1. re-discovery — a claim must still be produced by a fresh scan before it
 *      can gate. The workspace is re-interviewed every round, and silence
 *      counts as refutation.
 *   2. witness checking — a claim that names its evidence (`package.json#
 *      scripts.build`) is verified against that witness. An unmatched witness
 *      rejects the claim before replay, which is the cheapest possible place to
 *      stop a skill that lies.
 *
 * A model refuter can be injected as an *extra* veto, never as an acquittal.
 */

export type EvidenceVerdict = "supported" | "refuted" | "unknown";

export interface ClaimAudit {
	claim: string;
	evidence: string;
	verdict: EvidenceVerdict;
}

export interface CandidateAudit {
	claims: ClaimAudit[];
	/** Claims whose named witness contradicts the workspace. */
	unsupported: ClaimAudit[];
	/** Claims with no witness, or a witness this checker does not understand. */
	unwitnessed: ClaimAudit[];
}

/** Bullets written by the contract renderer: `- claim — evidence: \`witness\``. */
const CLAIM_LINE = /^\s*[-*]\s+(.+?)\s+—\s+evidence:\s+`([^`]+)`\s*$/;

async function isDir(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

function dig(value: unknown, path: readonly string[]): unknown {
	let current: unknown = value;
	for (const key of path) {
		if (typeof current !== "object" || current === null) return undefined;
		current = (current as Record<string, unknown>)[key];
	}
	return current;
}

/**
 * Verify a witness string against the workspace.
 *
 * `unknown` is a first-class verdict: a witness format this checker does not
 * model must not be reported as either proof or refutation.
 */
export async function verifyWitness(cwd: string, witness: string): Promise<EvidenceVerdict> {
	const trimmed = witness.trim();
	if (trimmed.length === 0) return "unknown";
	// `package.json#scripts.typecheck` and `... --external`. Anything else — a
	// prose provenance like "lockfile / packageManager" — is not a witness this
	// checker can adjudicate, and saying "refuted" there would reject honest
	// candidates for writing their evidence in the wrong style.
	const withSelector = /^([^\s#]+)#([A-Za-z0-9_.]+)(?:\s+(--[A-Za-z0-9-]+))?$/.exec(trimmed);
	if (withSelector !== null) {
		const [, path, selector, modifier] = withSelector;
		return verifySelector(cwd, path as string, selector as string, modifier);
	}
	// A bare witness must at least look like a path: a single word is a label.
	if (/\s/.test(trimmed) || !/[./\\]/.test(trimmed)) return "unknown";
	// A home-relative witness (`~/.pi/agent/skills`) names bytes outside the
	// project: `join(cwd, "~/...")` is not that path. Check the real home; a
	// custom agent dir means it may legitimately be absent here, which is
	// "unknown" (not modeled), never "refuted" — rejecting it would reject every
	// global-scope candidate for a path style the checker did not resolve.
	if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		const homePath = join(homedir(), trimmed.slice(2));
		if ((await isFile(homePath)) || (await isDir(homePath))) return "supported";
		return "unknown";
	}
	if (isAbsolute(trimmed)) {
		// Unlike `~` (outside the project, may legitimately be absent on this
		// host), an absolute witness names a path the checker can test: a
		// missing absolute witness is refuted exactly like a relative one.
		return (await isFile(trimmed)) || (await isDir(trimmed)) ? "supported" : "refuted";
	}
	const absolute = join(cwd, trimmed);
	return (await isFile(absolute)) || (await isDir(absolute)) ? "supported" : "refuted";
}

async function verifySelector(cwd: string, path: string, selector: string, modifier?: string): Promise<EvidenceVerdict> {
	const file = join(cwd, path);
	if (!(await isFile(file))) return "refuted";
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(file, "utf8"));
	} catch {
		return "unknown";
	}
	const keys = selector.split(".").filter((part) => part.length > 0);
	if (keys.length === 0) return "unknown";
	const found = dig(parsed, keys);
	if (found === undefined || found === null) return "refuted";
	if (modifier !== undefined) {
		return typeof found === "string" && found.includes(modifier) ? "supported" : "refuted";
	}
	return "supported";
}

/** Every `- claim — evidence: \`witness\`` line, verified. */
export async function auditClaims(cwd: string, text: string): Promise<CandidateAudit> {
	const claims: ClaimAudit[] = [];
	for (const line of text.split(/\r?\n/)) {
		const match = CLAIM_LINE.exec(line);
		if (match === null) continue;
		const claim = (match[1] ?? "").trim();
		const evidence = (match[2] ?? "").trim();
		if (claim.length === 0 || evidence.length === 0) continue;
		claims.push({ claim, evidence, verdict: await verifyWitness(cwd, evidence) });
	}
	return {
		claims,
		unsupported: claims.filter((entry) => entry.verdict === "refuted"),
		unwitnessed: claims.filter((entry) => entry.verdict === "unknown"),
	};
}

export interface Proposition {
	/** Eval task id (`probe-...`), and the key the provenance store uses. */
	id: string;
	/**
	 * Discovery id the claim came from. Kept apart from `id` because a task id
	 * carries the `probe-` prefix and looking that up against discovery items
	 * would refute every claim on a technicality.
	 */
	itemId?: string;
	claim: string;
	/** The check the claim would gate on, when it comes from a contract item. */
	expect?: string;
	evidence: string;
	source: string;
}

export interface Refutation {
	id: string;
	refuted: boolean;
	stage: "discovery" | "witness" | "model" | "survived";
	reason: string;
}

/**
 * Re-interview the workspace about a proposition.
 *
 * The comparison is on `id + expect`, not on the claim's prose: a case whose
 * expected answer changed is a different measurement, and the old admission
 * does not carry over.
 */
export function refuteByDiscovery(
	proposition: Proposition,
	items: readonly { id: string; expect: string }[],
): Refutation {
	const lookup = proposition.itemId ?? proposition.id;
	const current = items.find((item) => item.id === lookup);
	if (current === undefined) {
		return { id: proposition.id, refuted: true, stage: "discovery", reason: "a fresh scan no longer produces this claim" };
	}
	if (proposition.expect !== undefined && current.expect !== proposition.expect) {
		return { id: proposition.id, refuted: true, stage: "discovery", reason: "the workspace now expects something else" };
	}
	return { id: proposition.id, refuted: false, stage: "survived", reason: "rediscovered unchanged" };
}

export interface RefuterSummary {
	checked: number;
	refuted: number;
	error?: string;
}

export interface AdmitOptions {
	dir: string;
	propositions: readonly Proposition[];
	/** Freshly discovered items, the only authority on whether a claim still holds. */
	items: readonly { id: string; expect: string }[];
	/**
	 * Current eval tasks. A refutation is stored against the case's real
	 * `artifactHash(task)` (id + prompt + check + cwd) so provenance joins use
	 * one hash口径; without a matching task the legacy proposition hash is kept.
	 */
	tasks?: readonly EvalTask[];
	/** Optional independent veto: it may refute, it may never grant. */
	refute?: (proposition: Proposition) => Promise<{ refuted: boolean; reason: string } | undefined>;
	at?: string;
}

/**
 * Admit, record, or refute — and hand the verdicts to the provenance store so
 * `admitGateTasks` applies them without a second opinion.
 */
export async function admitPropositions(options: AdmitOptions): Promise<{
	survived: string[];
	refuted: Refutation[];
	records: Provenance[];
}> {
	const at = options.at ?? new Date().toISOString();
	const records: Provenance[] = [];
	const survived: string[] = [];
	const refuted: Refutation[] = [];
	for (const proposition of options.propositions) {
		const verdict = refuteByDiscovery(proposition, options.items);
		let final = verdict;
		if (!verdict.refuted && options.refute !== undefined) {
			const extra = await options.refute(proposition).catch(() => undefined);
			if (extra?.refuted === true) {
				final = { id: proposition.id, refuted: true, stage: "model", reason: extra.reason };
			}
		}
		if (final.refuted) {
			refuted.push(final);
			// Only a counterexample is persisted. "The workspace no longer says
			// this" is re-derived every round by the contract refresh, which drops
			// the stale record on its own; persisting it would make a temporary
			// absence permanent.
			if (final.stage !== "model") continue;
			const task = options.tasks?.find((entry) => entry.id === proposition.id);
			records.push({
				taskId: proposition.id,
				kind: "adversarial",
				at,
				artifactHash: task === undefined
					? hashText(JSON.stringify({ id: proposition.id, claim: proposition.claim, evidence: proposition.evidence }))
					: artifactHash(task),
				evidence: proposition.evidence,
				refuter: final.stage === "model" ? "independent refuter" : "workspace rediscovery",
				refuted: true,
			});
			continue;
		}
		survived.push(proposition.id);
	}
	if (survived.length === 0 && records.length === 0) return { survived, refuted, records };
	if (records.length > 0) await recordProvenance(options.dir, records);
	return { survived, refuted, records };
}

/**
 * Propositions carried by a probe set, with the witness that justifies each.
 *
 * Only `apply` and `guard` tiers are claims about behaviour; `fact` items are
 * transcriptions and are never interrogated.
 */
export function propositionsFromItems(
	items: readonly { id: string; claim: string; expect: string; evidence: string; tier: string }[],
): Proposition[] {
	return items
		.filter((item) => item.tier !== "fact")
		.map((item) => ({
			id: `probe-${item.id}`,
			itemId: item.id,
			claim: item.claim,
			expect: item.expect,
			evidence: item.evidence,
			source: "contract",
		}));
}

/** Propositions a *skill* asserts, so a proposal can be checked before replay. */
export async function auditCandidate(cwd: string, candidateText: string): Promise<CandidateAudit> {
	return auditClaims(cwd, candidateText);
}

/** Convenience for the harness: does this task still have a live premise? */
export async function taskStillClaimed(
	task: EvalTask,
	items: readonly { id: string }[],
): Promise<boolean> {
	const id = task.id.startsWith("probe-") ? task.id.slice("probe-".length) : task.id;
	return items.some((item) => item.id === id);
}
