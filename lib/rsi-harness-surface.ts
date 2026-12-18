/**
 * RRSI — declared, multi-component Harness mutation surface (fork glue).
 *
 * The vendored improve engine can only mutate one SKILL.md through
 * ReplayRequest.skillPath. This module widens the surface to several Harness
 * components without touching the vendored tree: each component contributes a
 * *body*, bodies are encoded into a single bundle file for replay, and a
 * promoted bundle is split back into the component files on apply.
 *
 * Hard rules:
 *  - every path must stay inside its root (cwd or rsiDir);
 *  - verifier inputs are never part of the surface (evals, gate, judge,
 *    sealed lock, rsi-config.json, lineage, ledger, audit);
 *  - every write is atomic and backed up so a promotion can be rolled back.
 */

import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
	findManagedBlock,
	hasManagedBlock,
	hashText,
	isInside,
	replaceManagedBlock,
	resolveSkill,
} from "./pi-rsi/improve/skill-block.ts";

export type HarnessKind =
	| "skill"
	| "project-rules"
	| "recall-prompt"
	| "context"
	| "subagent"
	| "tool-policy";

export type HarnessMode = "managed-block" | "whole-file" | "json-keys";

export interface HarnessComponentConfig {
	id?: string;
	kind?: HarnessKind;
	/** Relative to cwd (project kinds) or rsiDir (rsi kinds). */
	path?: string;
	mode?: HarnessMode;
	enabled?: boolean;
	/** Only for mode "json-keys": the sole writable keys. */
	allowKeys?: string[];
}

export interface RsiHarnessConfig {
	/** Switch the whole multi-component pipeline on. Default true. */
	enabled?: boolean;
	components?: HarnessComponentConfig[];
	/** C — structured exploration: prefer components untouched for this many rounds. */
	exploration?: { coldWindow?: number };
	/** 1 — leakage screening before scoring. */
	leakage?: { enabled?: boolean; minMatchChars?: number };
	/** 2 — noise floor S >= S* - delta. */
	noise?: { controlRuns?: number; delta?: number; enabled?: boolean };
	/** 3 — cost-aware acceptance dC <= beta0 + beta1 * dS(% . */
	cost?: { enabled?: boolean; beta0?: number; beta1?: number };
	/** 5 — annealed edit budget. */
	edits?: { enabled?: boolean; base?: number; min?: number; annealRounds?: number };
	/** 4 — evidence ledger / negative evidence window. */
	ledger?: { window?: number };
	/** 6 — component pruning by rolling yield. */
	prune?: { enabled?: boolean; window?: number; minRounds?: number; minYield?: number };
	/** 7 — independent authority gate. */
	authority?: { mode?: "allow" | "deny" | "review" };
}

export interface HarnessComponentSpec {
	id: string;
	kind: HarnessKind;
	path: string;
	root: string;
	mode: HarnessMode;
	allowKeys: string[];
}

export interface HarnessSettings {
	enabled: boolean;
	components: HarnessComponentConfig[];
	exploration: { coldWindow: number };
	leakage: { enabled: boolean; minMatchChars: number };
	noise: { enabled: boolean; controlRuns: number; delta: number };
	cost: { enabled: boolean; beta0: number; beta1: number };
	edits: { enabled: boolean; base: number; min: number; annealRounds: number };
	ledger: { window: number };
	prune: { enabled: boolean; window: number; minRounds: number; minYield: number };
	authority: { mode: "allow" | "deny" | "review" };
}

/** Three safe, text-only components are on by default. */
export const DEFAULT_HARNESS_COMPONENTS: HarnessComponentConfig[] = [
	{ id: "skill", kind: "skill", mode: "managed-block", enabled: true },
	{ id: "project-rules", kind: "project-rules", mode: "managed-block", enabled: true },
	{ id: "recall-prompt", kind: "recall-prompt", mode: "whole-file", enabled: true },
];

export const DEFAULT_HARNESS_SETTINGS: HarnessSettings = {
	enabled: true,
	components: DEFAULT_HARNESS_COMPONENTS,
	exploration: { coldWindow: 3 },
	leakage: { enabled: true, minMatchChars: 8 },
	noise: { enabled: true, controlRuns: 2, delta: 0.02 },
	cost: { enabled: true, beta0: 20, beta1: 10 },
	edits: { enabled: true, base: 4, min: 1, annealRounds: 12 },
	ledger: { window: 12 },
	prune: { enabled: true, window: 10, minRounds: 3, minYield: 0.005 },
	authority: { mode: "allow" },
};

function clamp(raw: unknown, min: number, max: number, fallback: number, int = false): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	const value = int ? Math.trunc(raw) : raw;
	return Math.min(max, Math.max(min, value));
}

function bool(raw: unknown, fallback: boolean): boolean {
	return typeof raw === "boolean" ? raw : fallback;
}

/** Merge a partially sanitized file config with defaults. Pure. */
export function resolveHarnessSettings(raw: RsiHarnessConfig | undefined): HarnessSettings {
	const d = DEFAULT_HARNESS_SETTINGS;
	// An explicit array is authoritative, including `[]` ("disable all components").
	// Only a missing/non-array value falls back to the defaults; silently replacing
	// an empty array made a deliberate opt-out restart the default arms.
	const components = Array.isArray(raw?.components) ? raw.components : d.components;
	const mode = raw?.authority?.mode;
	return {
		enabled: bool(raw?.enabled, d.enabled),
		components,
		exploration: { coldWindow: clamp(raw?.exploration?.coldWindow, 1, 50, d.exploration.coldWindow, true) },
		leakage: {
			enabled: bool(raw?.leakage?.enabled, d.leakage.enabled),
			minMatchChars: clamp(raw?.leakage?.minMatchChars, 4, 64, d.leakage.minMatchChars, true),
		},
		noise: {
			enabled: bool(raw?.noise?.enabled, d.noise.enabled),
			controlRuns: clamp(raw?.noise?.controlRuns, 0, 20, d.noise.controlRuns, true),
			delta: clamp(raw?.noise?.delta, 0, 0.5, d.noise.delta),
		},
		cost: {
			enabled: bool(raw?.cost?.enabled, d.cost.enabled),
			beta0: clamp(raw?.cost?.beta0, 0, 1000, d.cost.beta0, true),
			beta1: clamp(raw?.cost?.beta1, 0, 1000, d.cost.beta1, true),
		},
		edits: {
			enabled: bool(raw?.edits?.enabled, d.edits.enabled),
			base: clamp(raw?.edits?.base, 1, 100, d.edits.base, true),
			min: clamp(raw?.edits?.min, 1, 100, d.edits.min, true),
			annealRounds: clamp(raw?.edits?.annealRounds, 1, 200, d.edits.annealRounds, true),
		},
		ledger: { window: clamp(raw?.ledger?.window, 1, 200, d.ledger.window, true) },
		prune: {
			enabled: bool(raw?.prune?.enabled, d.prune.enabled),
			window: clamp(raw?.prune?.window, 1, 200, d.prune.window, true),
			minRounds: clamp(raw?.prune?.minRounds, 1, 100, d.prune.minRounds, true),
			minYield: clamp(raw?.prune?.minYield, 0, 1, d.prune.minYield),
		},
		authority: {
			// Unknown values fail closed: a misspelled "review" must not disable the
			// approval gate and let every permanent write through.
			mode: mode === "deny" || mode === "review" ? mode
				: mode === "allow" || mode === undefined ? "allow"
				: "review",
		},
	};
}

/** Verifier inputs, gate policy and audit files are never writable. */
const FORBIDDEN = /(?:^|[\\/])(evals|improvements|lineage\.json|rsi-config\.json|verification\.jsonl|sealed|authority\.jsonl|best\.json|ledger\.jsonl|gate|judge)(?:[\\/]|$)/i;
/**
 * RSI-side components need a stricter boundary than project files. An rsiKind
 * component may name any relative path under `rsiDir`, so without this list a
 * config could point at `approvals/x.approved` (self-granting review) or at the
 * evidence files a later round reads. Neither is a mutable surface.
 */
const FORBIDDEN_RSI = /(?:^|[\\/])(approvals|contracts|backups?|improvements-archive|meta|experience\.jsonl|scope\.jsonl|reverts\.jsonl|provenance\.jsonl|feedback\.jsonl|recall\.jsonl|reuse\.jsonl|experience-reuse\.jsonl|graduation\.jsonl|attribution\.jsonl|session-observations\.jsonl|trace(?:-probes)?\.jsonl|gate-calibration\.jsonl|admission\.jsonl|probes\.jsonl|contract-probes\.jsonl|experience-cases\.jsonl|solidified\.jsonl|recall-state\.json|refuter-state\.json|retired\.json|rsi-pending-report\.json|(?:skill|prompt|component)-watch-state\.json|auto-learn-retry-queue(?:\.lock)?\.json|auto-learn-retry-revivals\.json|auto-learn-state\.json|auto-learn-events\.jsonl|\.sealed\.lock\.json)(?:[\\/]|$)/i;
const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Files pi itself loads as project context from the session cwd, in order. */
const LIVE_CONTEXT_FILES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;

/**
 * pi loads only the first existing context file in this priority order. A write
 * to a lower-priority name while a higher-priority file exists lands on a file
 * no live session reads; creating a higher-priority file (or one with no
 * earlier existing file) becomes the active context once written.
 */
async function isLiveContextPath(cwd: string, path: string): Promise<boolean> {
	const resolved = resolve(path);
	const dir = resolve(cwd);
	if (dirname(resolved) !== dir) return false;
	const name = basename(resolved);
	const index = (LIVE_CONTEXT_FILES as readonly string[]).indexOf(name);
	if (index < 0) return false;
	const folded = process.platform === "win32" || process.platform === "darwin";
	for (const earlier of LIVE_CONTEXT_FILES.slice(0, index)) {
		// On case-insensitive filesystems AGENTS.md and AGENTS.MD are the same
		// physical file, so an alias of the target does not shadow it.
		if (folded && earlier.toLowerCase() === name.toLowerCase()) continue;
		if (await exists(join(dir, earlier))) return false;
	}
	return true;
}

/** Project/workspace subagent profiles, the only subagent files loaded at spawn. */
function isLiveSubagentPath(cwd: string, path: string): boolean {
	const resolved = resolve(path);
	if (!resolved.endsWith(".md")) return false;
	return [join(resolve(cwd), ".pi", "agents"), join(resolve(cwd), ".agents", "agents")]
		.some((dir) => dirname(resolved) === resolve(dir));
}

/**
 * A component is only a real mutation surface when the live runtime consumes
 * the file it writes. Replay always measures the bundle, but a promotion that
 * lands on a file no live session reads is a closed loop with its last hop
 * missing. Fixed-location components must resolve to the exact file the
 * extension loads; project-side ones to a file pi actually reads.
 */
async function isLiveTarget(kind: HarnessKind, cwd: string, rsiDir: string, path: string): Promise<boolean> {
	switch (kind) {
		case "skill":
			// resolveHarnessSurface already picked the skill via the loader's own resolver.
			return true;
		case "recall-prompt":
			return resolve(path) === resolve(join(rsiDir, "recall-prompt.md"));
		case "tool-policy":
			return resolve(path) === resolve(join(rsiDir, "tool-policy.json"));
		case "project-rules":
		case "context":
			return isLiveContextPath(cwd, path);
		case "subagent":
			return isLiveSubagentPath(cwd, path);
	}
}

async function exists(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

function defaultMode(kind: HarnessKind): HarnessMode {
	return kind === "recall-prompt" ? "whole-file" : kind === "tool-policy" ? "json-keys" : "managed-block";
}

/** Resolve declared components to safe absolute paths. Skips unavailable ones. */
/**
 * The project's only skill, when default resolution cannot choose one.
 *
 * `resolveSkill` needs exactly one file with a managed block. A digest-only
 * skill (`rsi-skill-gen` writes the digest outside that block) has none, so it
 * is invisible to that lookup even though it is the file the agent loads. The
 * first promotion appends the managed block, after which normal resolution
 * works again.
 */
async function singleProjectSkill(cwd: string, skillsRoot?: string): Promise<string | undefined> {
	const root = skillsRoot ?? join(cwd, ".pi", "skills");
	let entries: string[];
	try {
		entries = await readdir(root);
	} catch {
		return undefined;
	}
	const candidates: string[] = [];
	for (const entry of entries.sort()) {
		for (const candidate of [join(root, entry, "SKILL.md"), join(root, `${entry}.md`)]) {
			try {
				if ((await stat(candidate)).isFile()) {
					candidates.push(candidate);
					break;
				}
			} catch {
				// Not this layout; try the next candidate.
			}
		}
	}
	if (candidates.length === 1) return candidates[0];
	const blocked: string[] = [];
	for (const candidate of candidates) {
		const text = await readFile(candidate, "utf8").catch(() => "");
		if (hasManagedBlock(text)) blocked.push(candidate);
	}
	return blocked.length === 1 ? blocked[0] : undefined;
}

/**
 * `isInside` over resolved paths, with a realpath fallback: `resolveSkill`
 * returns the realpath of the skill file, and a skills root reached through a
 * symlink (macOS `/tmp` → `/private/tmp`, linked home dirs) would otherwise
 * look like the file escaped the root.
 */
async function contained(root: string, path: string): Promise<boolean> {
	if (isInside(root, path)) return true;
	try {
		return isInside(await realpath(root), await realpath(path));
	} catch {
		return false;
	}
}

export async function resolveHarnessSurface(options: {
	cwd: string;
	rsiDir: string;
	config: RsiHarnessConfig | undefined;
	envSkill?: string;
	skillsRoot?: string;
}): Promise<{ specs: HarnessComponentSpec[]; skipped: string[] }> {
	const settings = resolveHarnessSettings(options.config);
	const specs: HarnessComponentSpec[] = [];
	const skipped: string[] = [];
	const cwd = resolve(options.cwd);
	const rsiDir = resolve(options.rsiDir);
	// A skill may live outside the project folder: `skillScope: "global"` uses the
	// user-level skills dir and an explicit `skillsRoot` can point anywhere. The
	// surface used to bound every component by `cwd`, which silently skipped the
	// skill component in both cases and left the round rewriting only the prompt.
	const skillRoot = options.skillsRoot ?? join(cwd, ".pi", "skills");

	for (const raw of settings.components) {
		const kind = raw.kind ?? "context";
		const id = raw.id ?? kind;
		if (raw.enabled === false || !SAFE_ID.test(id)) {
			skipped.push(id);
			continue;
		}
		const rsiKind = kind === "recall-prompt" || kind === "tool-policy";
		const root = rsiKind ? rsiDir : kind === "skill" ? skillRoot : cwd;
		let path: string | undefined;
		try {
			if (kind === "skill") {
				try {
					const found = await resolveSkill({
						cwd,
						...(options.skillsRoot ? { skillsRoot: options.skillsRoot } : {}),
						...(options.envSkill ? { name: options.envSkill } : {}),
					});
					path = found.path;
				} catch {
					// The vendored default refuses a project whose only skill has no
					// managed block — which is exactly what a digest-only skill is.
					// Dropping the skill arm there would make the loop unable to
					// measure the skill it just generated, so pick the project's
					// single skill and let the first promotion append the block.
					path = await singleProjectSkill(cwd, options.skillsRoot);
				}
			} else if (raw.path !== undefined && raw.path.trim().length > 0) {
				if (resolve(raw.path) === raw.path) throw new Error("absolute path is not allowed");
				path = resolve(root, raw.path);
			} else if (kind === "project-rules") {
				// Target the file pi actually loads, not a name pi would ignore
				// (the old `.pi/AGENTS.md` fallback was never read by the loader).
				for (const name of LIVE_CONTEXT_FILES) {
					const candidate = join(cwd, name);
					if (await exists(candidate)) {
						path = candidate;
						break;
					}
				}
			} else if (kind === "recall-prompt") {
				path = join(rsiDir, "recall-prompt.md");
			} else if (kind === "tool-policy") {
				path = join(rsiDir, "tool-policy.json");
			}
		} catch {
			path = undefined;
		}
		if (
			path === undefined
			|| !(await contained(root, path))
			|| FORBIDDEN.test(path)
			|| (rsiKind && (FORBIDDEN_RSI.test(path) || /\.approved$/i.test(path)))
			|| !(await isLiveTarget(kind, cwd, rsiDir, path))
		) {
			skipped.push(id);
			continue;
		}
		specs.push({
			id,
			kind,
			path,
			root,
			mode: raw.mode ?? defaultMode(kind),
			allowKeys: Array.isArray(raw.allowKeys) ? raw.allowKeys.filter((k) => /^[a-zA-Z0-9_.-]+$/.test(k)) : [],
		});
	}
	return { specs, skipped };
}

function linesOf(text: string): string[] {
	return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** The writable body of one component. Never includes the bundle markers. */
export async function readComponentBody(spec: HarnessComponentSpec): Promise<string> {
	let text = "";
	try {
		text = await readFile(spec.path, "utf8");
	} catch {
		return "";
	}
	let body: string;
	if (spec.mode === "managed-block") {
		const block = findManagedBlock(text);
		body = block === undefined ? "" : linesOf(text).slice(block.begin + 1, block.end).join("");
	} else if (spec.mode === "json-keys") {
		try {
			const parsed: Record<string, unknown> = JSON.parse(text);
			const picked: Record<string, unknown> = {};
			for (const key of spec.allowKeys) if (key in parsed) picked[key] = parsed[key];
			body = `${JSON.stringify(picked, null, 2)}\n`;
		} catch {
			body = "";
		}
	} else {
		body = text;
	}
	if (body.includes(HARNESS_END)) throw new Error(`component ${spec.id} contains a reserved bundle marker`);
	return body;
}

export interface ComponentWrite {
	spec: HarnessComponentSpec;
	before: string;
	after: string;
	hash: string;
}

/**
 * The exact bytes a write would produce, without writing them.
 *
 * Extracted so a caller can ask "what would this change turn into?" — the
 * re-promotion guard compares those bytes against versions the world already
 * rejected, and it must make that decision before anything touches disk.
 */
export async function composeComponentText(spec: HarnessComponentSpec, body: string): Promise<string> {
	if (body.includes(HARNESS_END)) throw new Error(`component ${spec.id} contains a reserved bundle marker`);
	let current = "";
	try {
		current = await readFile(spec.path, "utf8");
	} catch {
		current = "";
	}
	if (spec.mode === "managed-block") {
		return replaceManagedBlock(current, body);
	}
	if (spec.mode === "json-keys") {
		let parsed: Record<string, unknown> = {};
		try {
			parsed = JSON.parse(current || "{}");
		} catch {
			throw new Error(`component ${spec.id} is not valid JSON`);
		}
		let patch: Record<string, unknown>;
		try {
			patch = JSON.parse(body);
		} catch {
			throw new Error(`component ${spec.id} body is not valid JSON`);
		}
		const illegal = Object.keys(patch).filter((key) => !spec.allowKeys.includes(key));
		if (illegal.length > 0) throw new Error(`component ${spec.id} tried to write undeclared keys: ${illegal.join(", ")}`);
		return `${JSON.stringify({ ...parsed, ...patch }, null, 2)}\n`;
	}
	return body;
}

/** Write one component atomically, preserving the surrounding hand-written text. */
export async function writeComponentBody(spec: HarnessComponentSpec, body: string): Promise<ComponentWrite> {
	const before = await readComponentBody(spec);
	const text = await composeComponentText(spec, body);
	await mkdir(dirname(spec.path), { recursive: true });
	const tmp = `${spec.path}.${process.pid}.${Date.now()}.tmp`;
	try {
		await writeFile(tmp, text, "utf8");
		await rename(tmp, spec.path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
	return { spec, before, after: text, hash: hashText(text) };
}

export const HARNESS_BEGIN = (id: string): string => `<!-- rsi-harness:begin id="${id}" -->`;
export const HARNESS_END = "<!-- rsi-harness:end -->";
const BEGIN_RE = /^<!-- rsi-harness:begin id="([a-z0-9][a-z0-9._-]*)" -->\s*$/;

/**
 * Frontmatter for the replay bundle.
 *
 * The bundle is handed to the runner as a *skill* (`--skill`, or
 * `additionalSkillPaths` in-process), and pi only accepts a free-standing
 * markdown file as a skill when it carries a `description`; a file named
 * anything other than `SKILL.md` without one is dropped silently, with no
 * diagnostic. `baseline.md` had none, so every replay ran with zero skill text
 * and both arms were identical by construction — 49 rounds measured nothing and
 * reported "no measurable gain". The frontmatter is what makes the measured
 * object actually reach the agent.
 *
 * It is identical for both arms, so it cannot bias the comparison.
 */
export const BUNDLE_NAME = "rsi-harness-replay";
const BUNDLE_FRONTMATTER = [
	"---",
	`name: ${BUNDLE_NAME}`,
	"description: Repository rules and recalled practices under measurement by the RSI harness.",
	"---",
	"",
].join("\n");

/** Encode bodies into the single file the replay runner loads. */
export function encodeHarnessBundle(bodies: Readonly<Record<string, string>>, order: readonly string[]): string {
	const parts: string[] = [];
	for (const id of order) {
		const body = bodies[id] ?? "";
		if (body.includes(HARNESS_END)) throw new Error(`component ${id} contains a reserved bundle marker`);
		parts.push(HARNESS_BEGIN(id), body.replace(/\n+$/, ""), HARNESS_END, "");
	}
	return `${BUNDLE_FRONTMATTER}${parts.join("\n")}`;
}

/** Split a bundle back into component bodies; rejects malformed input. */
export function decodeHarnessBundle(text: string): Record<string, string> {
	const lines = text.split(/\r?\n/);
	const bodies: Record<string, string> = {};
	let currentId: string | undefined;
	const collected: string[] = [];
	for (const line of lines) {
		const begin = BEGIN_RE.exec(line.trim());
		if (currentId === undefined) {
			if (begin !== null) {
				currentId = begin[1];
				collected.length = 0;
			}
			continue;
		}
		if (line.trim() === HARNESS_END) {
			const value = collected.join("\n");
			bodies[currentId] = value.trim().length === 0 ? "" : `${value}\n`;
			currentId = undefined;
			continue;
		}
		collected.push(line);
	}
	if (currentId !== undefined) throw new Error(`unterminated harness bundle section: ${currentId}`);
	return bodies;
}

/** Back up the full original text of every component before a promotion. */
export async function backupComponents(
	specs: readonly HarnessComponentSpec[],
	backupDir: string,
): Promise<Array<{ spec: HarnessComponentSpec; text: string }>> {
	await mkdir(backupDir, { recursive: true });
	const records: Array<{ spec: HarnessComponentSpec; text: string }> = [];
	for (const spec of specs) {
		let text = "";
		try {
			text = await readFile(spec.path, "utf8");
		} catch {
			text = "";
		}
		records.push({ spec, text });
		await writeFile(join(backupDir, `${spec.id}.backup`), text, "utf8");
	}
	return records;
}

/** Restore every component from the backup taken at promotion time. */
export async function restoreComponents(
	records: readonly { spec: HarnessComponentSpec; text: string }[],
): Promise<void> {
	for (const record of records) {
		await mkdir(dirname(record.spec.path), { recursive: true });
		const tmp = `${record.spec.path}.${process.pid}.restore.tmp`;
		try {
			await writeFile(tmp, record.text, "utf8");
			await rename(tmp, record.spec.path);
		} catch (error) {
			await rm(tmp, { force: true });
			throw error;
		}
	}
}
