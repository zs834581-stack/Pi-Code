import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { defaultRsiDir, experienceFilePath, loadExperiences } from "./pi-rsi/store.ts";
import {
	hasManagedBlock,
	isInside,
	replaceManagedBlock,
	validateSkillName,
} from "./pi-rsi/improve/skill-block.ts";
import type { Experience, ExperienceKind } from "./pi-rsi/types.ts";

/**
 * Turns proven experiences into a project skill skeleton.
 *
 * The generated `SKILL.md` keeps its prose outside the managed block so a human
 * can flesh out the workflow, while the experience digest lives between the
 * `<!-- rsi:begin -->` markers — exactly the region the improve pipeline is
 * allowed to rewrite. Regenerating therefore refreshes the digest without
 * clobbering hand-written guidance.
 */

const SKILL_FILE = "SKILL.md";
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export type SkillGenErrorCode = "invalid-name" | "exists" | "no-experiences" | "unsafe-path";

export class SkillGenError extends Error {
	readonly code: SkillGenErrorCode;

	constructor(code: SkillGenErrorCode, message: string) {
		super(message);
		this.name = "SkillGenError";
		this.code = code;
	}
}

export interface SkillSummary {
	name: string;
	path: string;
	description: string;
	hasBlock: boolean;
}

export interface SkillGenOptions {
	cwd: string;
	name: string;
	description?: string;
	/** Keep only experiences carrying this tag. */
	tag?: string;
	/** Keep only experiences of this kind. */
	kind?: ExperienceKind;
	limit?: number;
	overwrite?: boolean;
	/**
	 * RSI data directory holding experience.jsonl. Callers that already know the
	 * effective dir (the API route) pass it so this module reads the same store as
	 * the rest of RSI instead of falling back to `~/.pi/agent/rsi`.
	 */
	dir?: string;
}

export interface SkillGenResult {
	name: string;
	path: string;
	description: string;
	content: string;
	experiences: Experience[];
	/** False when an existing managed block was refreshed in place. */
	created: boolean;
}

export function skillsRoot(cwd: string): string {
	return join(cwd, ".pi", "skills");
}

export function skillPath(cwd: string, name: string): string {
	return join(skillsRoot(cwd), name, SKILL_FILE);
}

function normalizeName(raw: string): string {
	const name = raw.trim();
	if (!NAME_PATTERN.test(name)) throw new SkillGenError("invalid-name", `invalid skill name: ${raw}`);
	// validateSkillName additionally rejects path traversal; keep both gates.
	try {
		validateSkillName(name);
	} catch {
		throw new SkillGenError("invalid-name", `invalid skill name: ${raw}`);
	}
	return name;
}

function firstLine(text: string): string {
	const line = text.split(/\r?\n/).map((item) => item.trim()).find((item) => item.length > 0);
	return (line ?? "").replace(/[.。]\s*$/, "");
}

function frontmatterField(head: string, key: string): string | undefined {
	const match = new RegExp(`^[ \\t]*${key}[ \\t]*:[ \\t]*(.+)$`, "m").exec(head);
	if (!match) return undefined;
	return (match[1] ?? "").trim().replace(/^["']|["']$/g, "");
}

function readFrontmatter(text: string): { name?: string; description?: string } {
	if (!text.startsWith("---")) return {};
	const end = text.indexOf("\n---", 3);
	if (end < 0) return {};
	const head = text.slice(3, end);
	return { name: frontmatterField(head, "name"), description: frontmatterField(head, "description") };
}

/** Lists project skills under `<cwd>/.pi/skills`, tolerating a missing folder. */
export async function listProjectSkills(cwd: string): Promise<SkillSummary[]> {
	const root = skillsRoot(cwd);
	let entries: string[];
	try {
		entries = await readdir(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const found: SkillSummary[] = [];
	for (const entry of entries.sort()) {
		const nested = join(root, entry, SKILL_FILE);
		const flat = join(root, `${entry}.md`);
		for (const candidate of [nested, flat]) {
			let text: string;
			try {
				text = await readFile(candidate, "utf8");
			} catch {
				continue;
			}
			const meta = readFrontmatter(text);
			found.push({
				name: meta.name ?? (candidate === nested ? entry : entry.replace(/\.md$/, "")),
				path: candidate,
				description: meta.description ?? "",
				hasBlock: hasManagedBlock(text),
			});
			break;
		}
	}
	return found;
}

/** Ranks candidate experiences: proven ones first, then most recently confirmed. */
function rank(a: Experience, b: Experience): number {
	if (b.weight !== a.weight) return b.weight - a.weight;
	if (b.stats.adopted !== a.stats.adopted) return b.stats.adopted - a.stats.adopted;
	return b.updatedAt.localeCompare(a.updatedAt);
}

/**
 * Resolve the RSI store the same way the rest of the app does.
 *
 * `defaultRsiDir()` only understands `PI_RSI_DIR`, while the UI and the improve
 * pipeline resolve through `getAgentDir()` (which honours
 * `PI_CODING_AGENT_DIR`). Callers that omit `dir` used to read a different
 * store than the panel showed; keep one order: explicit → PI_RSI_DIR → agent dir.
 */
export function resolveExperienceDir(explicit?: string): string {
	const trimmed = explicit?.trim();
	if (trimmed !== undefined && trimmed.length > 0) return trimmed;
	if (process.env.PI_RSI_DIR?.trim()) return defaultRsiDir();
	try {
		return join(getAgentDir(), "rsi");
	} catch {
		return defaultRsiDir();
	}
}

export async function selectExperiences(options: {
	tag?: string;
	kind?: ExperienceKind;
	limit?: number;
	dir?: string;
}): Promise<Experience[]> {
	const all = await loadExperiences(experienceFilePath(resolveExperienceDir(options.dir)));
	const limit = options.limit !== undefined && options.limit > 0 ? options.limit : 20;
	return all
		.filter((exp) => (options.tag ? exp.tags.includes(options.tag) : true))
		.filter((exp) => (options.kind ? exp.kind === options.kind : true))
		.sort(rank)
		.slice(0, limit);
}

function renderExperience(exp: Experience, index: number): string {
	const lines = [`### ${index + 1}. ${firstLine(exp.trigger)}`, ""];
	const action = exp.action.trim();
	if (action.length > 0) lines.push(action, "");
	if (exp.bounds.trim().length > 0) lines.push(`- **Bounds:** ${exp.bounds.trim()}`);
	if (exp.evidence.trim().length > 0) lines.push(`- **Evidence:** ${exp.evidence.trim()}`);
	if (exp.tags.length > 0) lines.push(`- **Tags:** ${exp.tags.map((tag) => `\`${tag}\``).join(", ")}`);
	if (exp.kind === "failure") lines.push("- **Source:** distilled from a failure episode");
	return lines.join("\n");
}

function renderManagedBlock(name: string, experiences: readonly Experience[]): string {
	const intro = [
		"## Proven practices",
		"",
		`Generated from ${experiences.length} validated experience${experiences.length === 1 ? "" : "s"} in the RSI store.`,
		"This section is rewritten by the improvement pipeline — put hand-written guidance outside the markers.",
	].join("\n");
	if (experiences.length === 0) {
		return `${intro}\n\n_No experiences matched the filter yet._`;
	}
	return [intro, "", ...experiences.map((exp, index) => renderExperience(exp, index))].join("\n\n");
}

function renderSkeleton(name: string, description: string, body: string): string {
	const header = [
		"---",
		`name: ${name}`,
		`description: ${description}`,
		"---",
		"",
		`# ${name}`,
		"",
		description,
		"",
		"## When to use",
		"",
		"Describe the situations this skill should be loaded for.",
		"",
	].join("\n");
	return replaceManagedBlock(header, body);
}

/** Renders the skill without touching disk — powers the settings preview. */
export async function previewSkill(options: SkillGenOptions): Promise<SkillGenResult> {
	const name = normalizeName(options.name);
	const path = skillPath(options.cwd, name);
	if (!isInside(options.cwd, path)) throw new SkillGenError("unsafe-path", `skill escapes project: ${path}`);
	const experiences = await selectExperiences(options);
	const description =
		options.description?.trim() ||
		`Practices distilled from ${experiences.length} validated experience${experiences.length === 1 ? "" : "s"}.`;
	const body = renderManagedBlock(name, experiences);
	const content = renderSkeleton(name, description, body);
	return { name, path, description, content, experiences, created: true };
}

/**
 * Writes the skill skeleton. Without `overwrite` an existing file is left
 * alone; with it, only the managed block is replaced so prose survives.
 */
export async function generateSkill(options: SkillGenOptions): Promise<SkillGenResult> {
	const preview = await previewSkill(options);
	let existing: string | undefined;
	try {
		existing = await readFile(preview.path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}

	if (existing !== undefined && options.overwrite !== true) {
		throw new SkillGenError("exists", `skill already exists: ${preview.path}`);
	}

	const content =
		existing !== undefined
			? replaceManagedBlock(existing, renderManagedBlock(preview.name, preview.experiences))
			: preview.content;

	if (existing === undefined && preview.experiences.length === 0) {
		throw new SkillGenError("no-experiences", "no experiences matched the filter");
	}

	await mkdir(dirname(preview.path), { recursive: true });
	await writeFile(preview.path, content, "utf8");
	return { ...preview, content, created: existing === undefined };
}

/**
 * Derive a project skill name from its folder, e.g. `Pi-261028` → `pi-261028`.
 * Falls back to `project-practices` when the folder name has no usable chars.
 */
export function deriveSkillName(cwd: string): string {
	const base = basename(cwd).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "");
	const trimmed = base.slice(0, 60);
	return NAME_PATTERN.test(trimmed) ? trimmed : "project-practices";
}

/**
 * Auto-conversion entry point used by auto-learn and the improve seed step.
 *
 * Writes `<cwd>/.pi/skills/<name>/SKILL.md` from the top-ranked experiences,
 * always refreshing the managed block so repeated runs converge instead of
 * failing with `exists`. Returns the result, or a structured skip reason when
 * there is nothing to distil — never throws for the expected empty-store case.
 */
export async function autoGenerateProjectSkill(options: {
	cwd: string;
	dir?: string;
	name?: string;
	limit?: number;
}): Promise<
	| { ok: true; name: string; path: string; created: boolean; experiences: number }
	| { ok: false; code: "no-cwd" | "no-experiences" | "unsafe-path" | "invalid-name" | "exists"; message: string }
> {
	if (options.cwd.trim().length === 0) return { ok: false, code: "no-cwd", message: "cwd required" };
	const name = options.name ?? deriveSkillName(options.cwd);
	try {
		const result = await generateSkill({
			cwd: options.cwd,
			name,
			dir: options.dir,
			overwrite: true,
			...(options.limit === undefined ? {} : { limit: options.limit }),
		});
		return { ok: true, name: result.name, path: result.path, created: result.created, experiences: result.experiences.length };
	} catch (error) {
		if (error instanceof SkillGenError) {
			return { ok: false, code: error.code, message: error.message };
		}
		throw error;
	}
}
