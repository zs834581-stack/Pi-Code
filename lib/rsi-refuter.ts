import { readFile, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Proposition } from "./rsi-adversarial.ts";
import type { RsiCompletion } from "./rsi-runtime.ts";

/**
 * An independent refuter, wired as a veto only.
 *
 * `admitPropositions` already re-derives every claim from a fresh workspace
 * scan, which catches a claim the repository stopped making. It cannot catch a
 * claim that is *worded* so that the regex probe passes while the statement is
 * false. A model reviewer can, but an unconstrained reviewer is exactly the
 * kind of judge this loop has learned not to trust: it would happily "refute"
 * an honest claim in prose.
 *
 * So the reviewer is only allowed to hand back a **counterexample**, and the
 * counterexample is checked here by code, not by the model. Three kinds are
 * checkable without executing anything the model wrote:
 *
 *   - `path`          — a path exists / does not exist
 *   - `package-script`— `package.json#scripts.<name>` exists / does not
 *   - `file-contains` — a file does / does not contain a literal string
 *
 * Anything else, including a confident paragraph, is `unknown`: it neither
 * refutes nor acquits. A refutation is persisted as `adversarial` provenance by
 * `admitPropositions`, and `admitGateTasks` demotes the case from `gate` for as
 * long as the claim stays refuted.
 */

export type Counterexample =
	| { kind: "path"; path: string; present: boolean }
	| { kind: "package-script"; script: string; present: boolean }
	| { kind: "file-contains"; path: string; text: string; present: boolean };

export interface RefuterReply {
	refuted: boolean;
	reason: string;
	counterexample?: Counterexample;
}

export interface RefuterOptions {
	cwd: string;
	/** Anything that can turn a prompt into text. Absent means "degrade". */
	ask?: (prompt: string, signal: AbortSignal) => Promise<string>;
	/** Claims to interrogate per round. A refuter that runs forever is a stall. */
	limit?: number;
	timeoutMs?: number;
}

export interface RefutationVerdict {
	refuted: boolean;
	reason: string;
	counterexample: Counterexample;
	detail: string;
}

const MAX_FILE_BYTES = 1_000_000;

/** Resolve inside `cwd` only: a counterexample may not point at the filesystem at large. */
function inside(cwd: string, path: string): string | undefined {
	if (path.trim().length === 0 || isAbsolute(path)) return undefined;
	const root = resolve(cwd);
	const target = resolve(root, path);
	const rel = relative(root, target);
	if (rel.length === 0 || rel.startsWith("..") || rel.split(sep).includes("..")) return undefined;
	return target;
}

function exists(path: string): Promise<boolean> {
	return stat(path).then(
		() => true,
		() => false,
	);
}

async function readJson(path: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * Check the model's counterexample against the workspace.
 *
 * `verified` means the counterexample itself is true (the file really is
 * absent). It does not yet mean the claim is refuted — see `contradicts`.
 */
export async function verifyCounterexample(
	cwd: string,
	counterexample: Counterexample,
): Promise<{ verified: boolean; detail: string }> {
	if (counterexample.kind === "path") {
		const target = inside(cwd, counterexample.path);
		if (target === undefined) return { verified: false, detail: "counterexample path escapes the workspace" };
		const actual = await exists(target);
		return {
			verified: actual === counterexample.present,
			detail: `${counterexample.path} ${actual ? "exists" : "does not exist"}`,
		};
	}
	if (counterexample.kind === "package-script") {
		const pkg = await readJson(join(cwd, "package.json"));
		if (typeof pkg !== "object" || pkg === null) return { verified: false, detail: "package.json is not readable" };
		const scripts = (pkg as Record<string, unknown>).scripts;
		const value = typeof scripts === "object" && scripts !== null
			? (scripts as Record<string, unknown>)[counterexample.script]
			: undefined;
		const actual = typeof value === "string" && value.trim().length > 0;
		return {
			verified: actual === counterexample.present,
			detail: `package.json#scripts.${counterexample.script} ${actual ? "exists" : "does not exist"}`,
		};
	}
	const target = inside(cwd, counterexample.path);
	if (target === undefined) return { verified: false, detail: "counterexample path escapes the workspace" };
	let text: string;
	try {
		text = (await readFile(target, "utf8")).slice(0, MAX_FILE_BYTES);
	} catch {
		// A missing file cannot prove anything about its contents.
		return { verified: false, detail: `${counterexample.path} is not readable` };
	}
	const actual = text.includes(counterexample.text);
	return {
		verified: actual === counterexample.present,
		detail: `${counterexample.path} ${actual ? "contains" : "does not contain"} the quoted text`,
	};
}

/** The witness a proposition names, split into `path` + `#selector`. */
function witnessOf(evidence: string): { path: string; selector?: string } {
	const trimmed = evidence.trim().replace(/\s+--[A-Za-z0-9-]+$/, "");
	const hash = trimmed.indexOf("#");
	if (hash === -1) return { path: trimmed };
	return { path: trimmed.slice(0, hash), selector: trimmed.slice(hash + 1) };
}

/**
 * A true counterexample only refutes a claim if it is *about that claim*.
 *
 * This is the rule that keeps the reviewer from refuting a claim about the
 * build script with a fact about the docs folder.
 */
export function contradicts(proposition: Proposition, counterexample: Counterexample): boolean {
	const witness = witnessOf(proposition.evidence);
	if (counterexample.kind === "package-script") {
		if (proposition.evidence.includes("#") === false) return false;
		if (witness.path !== "package.json") return false;
		return witness.selector === `scripts.${counterexample.script}`;
	}
	const subject = witness.path.replace(/^\.\//, "");
	const pointed = counterexample.path.replace(/^\.\//, "");
	return subject === pointed || subject.startsWith(`${pointed}/`) || pointed.startsWith(`${subject}/`);
}

const KINDS = new Set(["path", "package-script", "file-contains"]);

function asCounterexample(value: unknown): Counterexample | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.kind !== "string" || !KINDS.has(raw.kind)) return undefined;
	if (raw.kind === "package-script") {
		if (typeof raw.script !== "string" || raw.script.trim().length === 0) return undefined;
		if (typeof raw.present !== "boolean") return undefined;
		return { kind: "package-script", script: raw.script.trim(), present: raw.present };
	}
	if (typeof raw.path !== "string" || raw.path.trim().length === 0) return undefined;
	if (typeof raw.present !== "boolean") return undefined;
	if (raw.kind === "path") return { kind: "path", path: raw.path.trim(), present: raw.present };
	if (typeof raw.text !== "string" || raw.text.length === 0) return undefined;
	return { kind: "file-contains", path: raw.path.trim(), text: raw.text, present: raw.present };
}

const MAX_SIBLINGS = 12;

/**
 * The facts the reviewer may reason about.
 *
 * A text-only reviewer has no repository access, and without facts it can only
 * answer "cannot verify" — wiring it up changes nothing. So the code checks the
 * claim's own witness first and puts the result in the prompt. The reviewer is
 * still not trusted: whatever it returns is re-checked by `verifyCounterexample`.
 */
export async function witnessFacts(cwd: string, proposition: Proposition): Promise<string[]> {
	const witness = witnessOf(proposition.evidence);
	if (witness.selector !== undefined && witness.path === "package.json" && witness.selector.startsWith("scripts.")) {
		const name = witness.selector.slice("scripts.".length);
		const pkg = await readJson(join(cwd, "package.json"));
		const scripts = typeof pkg === "object" && pkg !== null ? (pkg as Record<string, unknown>).scripts : undefined;
		const entries = typeof scripts === "object" && scripts !== null ? (scripts as Record<string, unknown>) : {};
		const names = Object.keys(entries);
		const command = typeof entries[name] === "string" ? (entries[name] as string) : undefined;
		return [
			`package.json scripts: ${names.length === 0 ? "(none)" : JSON.stringify(names)}`,
			`package.json#scripts.${name}: ${command === undefined ? "absent" : `"${command}"`}`,
		];
	}
	if (witness.path.length === 0) return [];
	const target = inside(cwd, witness.path);
	if (target === undefined) return [`${witness.path}: outside the workspace, not inspected`];
	const present = await exists(target);
	if (!present) return [`${witness.path}: does not exist`];
	const lines = [`${witness.path}: exists`];
	try {
		const listing = await readdir(target, { withFileTypes: true });
		const names = listing.slice(0, MAX_SIBLINGS).map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
		lines.push(`${witness.path} contains: ${names.join(", ")}${listing.length > MAX_SIBLINGS ? ", …" : ""}`);
	} catch {
		// A file, not a directory: the reviewer only needs to know it exists.
	}
	return lines;
}

/**
 * Parse the reviewer's reply.
 *
 * A refutation without a counterexample is discarded on purpose: "I think this
 * is wrong" is not evidence, and accepting it would give the model exactly the
 * acquittal power this design removes.
 */
export function parseRefutation(text: string): RefuterReply | undefined {
	const unfenced = text.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
	const start = unfenced.indexOf("{");
	const end = unfenced.lastIndexOf("}");
	if (start === -1 || end <= start) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(unfenced.slice(start, end + 1));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const raw = parsed as Record<string, unknown>;
	if (typeof raw.refuted !== "boolean") return undefined;
	const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
	if (raw.refuted !== true) return { refuted: false, reason: reason || "no refutation" };
	const counterexample = asCounterexample(raw.counterexample);
	if (counterexample === undefined) return undefined;
	return { refuted: true, reason: reason || "counterexample supplied", counterexample };
}

const SYSTEM_PROMPT = [
	"You are an independent reviewer of claims made by an agent skill about a repository.",
	"You are given the repository facts the claim's witness resolves to; the repository itself is not otherwise readable.",
	"You may ONLY refute a claim by supplying a counterexample whose truth can be checked by code.",
	"Allowed counterexample kinds:",
	'  {"kind":"path","path":"<relative path>","present":true|false}',
	'  {"kind":"package-script","script":"<name>","present":true|false}',
	'  {"kind":"file-contains","path":"<relative path>","text":"<literal>","present":true|false}',
	"Reply with one JSON object and nothing else:",
	'  {"refuted":true,"reason":"...","counterexample":{...}}',
	'  {"refuted":false,"reason":"..."}',
	"If you cannot supply a machine-checkable counterexample, return refuted:false with the reason \"cannot verify\".",
	"Do not speculate about style, intent, or better wording.",
].join("\n");

/**
 * Build the `refute` hook consumed by `admitPropositions`.
 *
 * No `ask` (no model, no quota) returns `undefined`, which leaves the existing
 * deterministic path untouched: the loop degrades instead of stalling. Per-call
 * failures are swallowed the same way — a reviewer outage must never fail a
 * round, and it must never be read as a refutation either.
 */
export function createRefuter(
	options: RefuterOptions,
): ((proposition: Proposition) => Promise<{ refuted: boolean; reason: string } | undefined>) | undefined {
	if (options.ask === undefined) return undefined;
	const ask = options.ask;
	const limit = Math.max(0, options.limit ?? 6);
	const timeoutMs = Math.max(1, options.timeoutMs ?? 120_000);
	let used = 0;
	return async (proposition) => {
		if (used >= limit) return undefined;
		used += 1;
		const signal = AbortSignal.timeout(timeoutMs);
		let reply: RefuterReply | undefined;
		try {
			// Facts are read before the model runs: a reviewer that cannot see the
			// repository can only ever answer "cannot verify", which is why this
			// hook used to be wired and inert at the same time.
			const facts = await witnessFacts(options.cwd, proposition).catch(() => []);
			reply = parseRefutation(
				await ask(
					[
						`Repository: ${options.cwd}`,
						`Claim: ${proposition.claim}`,
						proposition.expect === undefined ? "" : `Expected behaviour: ${proposition.expect}`,
						`Witness it names: ${proposition.evidence}`,
						facts.length === 0 ? "Repository facts: none could be read for this witness." : "Repository facts (checked by code just now):",
						...facts.map((line) => `  ${line}`),
					]
						.filter((line) => line.length > 0)
						.join("\n"),
					signal,
				),
			);
		} catch {
			return undefined;
		}
		if (reply?.refuted !== true || reply.counterexample === undefined) return undefined;
		if (!contradicts(proposition, reply.counterexample)) return undefined;
		const check = await verifyCounterexample(options.cwd, reply.counterexample);
		if (!check.verified) return undefined;
		return { refuted: true, reason: `${reply.reason} (${check.detail})` };
	};
}

/**
 * Wire a model completion into a refuter.
 *
 * The model sees the claim, its witness and its expected behaviour, but never
 * the eval case or the grader — it may only say "the repository contradicts
 * this", not "this is not what the test wants".
 */
export function createCompletionRefuter(options: {
	completion: RsiCompletion;
	cwd: string;
	limit?: number;
	timeoutMs?: number;
}): (proposition: Proposition) => Promise<{ refuted: boolean; reason: string } | undefined> {
	return createRefuter({
		cwd: options.cwd,
		...(options.limit === undefined ? {} : { limit: options.limit }),
		...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
		ask: async (prompt, signal) =>
			options.completion.complete({
				systemPrompt: SYSTEM_PROMPT,
				prompt,
				signal,
			}),
	}) as (proposition: Proposition) => Promise<{ refuted: boolean; reason: string } | undefined>;
}
