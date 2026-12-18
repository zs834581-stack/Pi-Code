import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { defaultRsiDir, experienceFilePath, loadExperiences } from "./pi-rsi/store.ts";
import {
	findManagedBlock,
	hasManagedBlock,
	isInside,
	replaceManagedBlock,
	validateSkillName,
} from "./pi-rsi/improve/skill-block.ts";
import { discoverContract, MAX_EPOCH, renderContractBlock, seedItems } from "./rsi-eval-contract.ts";
import { liveGraduations, readGraduations } from "./rsi-graduation.ts";
import { blockedInProject, readScope } from "./rsi-scope.ts";
import { projectScopeCwds } from "./rsi-project-scope.ts";
import { projectKey } from "./rsi-project-key.ts";
import { effectiveSkillCwd, readRsiFileConfig } from "./rsi-config.ts";
import type { Experience, ExperienceKind } from "./pi-rsi/types.ts";

/**
 * Turns proven experiences into a project skill skeleton.
 *
 * A skill file has two independently owned regions, and this module respects
 * the split instead of fighting over one block:
 *
 *   `<!-- rsi:begin --> … <!-- rsi:end -->`            measured surface
 *   `<!-- rsi:digest:begin --> … <!-- rsi:digest:end -->`  recollections
 *
 * The first belongs to the improvement pipeline (contract discovery, harness
 * promotions). The second is the experience digest this module writes. Keeping
 * them apart is what lets auto-conversion run on a timer without erasing the one
 * artefact the loop actually scored — the earlier "refuse to write" guard was
 * safe, but it also meant automatic conversion could never touch an existing
 * project skill, which is no conversion at all.
 */

const SKILL_FILE = "SKILL.md";
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
/** Separate markers: the digest is recollections, the managed block is measurement. */
const DIGEST_BEGIN = "<!-- rsi:digest:begin -->";
const DIGEST_END = "<!-- rsi:digest:end -->";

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
	/** True when the skill is owned by the RSI digest region. */
	hasDigest: boolean;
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
	/**
	 * Explicit skills root (global skills dir when skillScope=global). When set,
	 * the skill is written here instead of `<cwd>/.pi/skills`, and the safety
	 * check is anchored on this root.
	 */
	skillsRoot?: string;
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

export function skillsRoot(cwd: string, rootOverride?: string): string {
	return rootOverride ?? join(cwd, ".pi", "skills");
}

export function skillPath(cwd: string, name: string, rootOverride?: string): string {
	return join(skillsRoot(cwd, rootOverride), name, SKILL_FILE);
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
	const lines = text.split(/\r?\n/);
	if ((lines[0] ?? "").trim() !== "---") return {};
	// Close on a delimiter line instead of the first `\n---` substring: a body
	// horizontal rule used to truncate the head at the wrong place.
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	if (end < 0) return {};
	const head = lines.slice(1, end).join("\n");
	return { name: frontmatterField(head, "name"), description: frontmatterField(head, "description") };
}

/** Lists skills under `<cwd>/.pi/skills` (or an explicit root), tolerating a missing folder. */
export async function listProjectSkills(cwd: string, rootOverride?: string): Promise<SkillSummary[]> {
	const root = skillsRoot(cwd, rootOverride);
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
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				// A read failure is not "this skill has no block": hiding it made
				// callers believe no managed block existed and overwrite one.
				throw error;
			}
			const meta = readFrontmatter(text);
			found.push({
				name: meta.name ?? (candidate === nested ? entry : entry.replace(/\.md$/, "")),
				path: candidate,
				description: meta.description ?? "",
				hasBlock: hasManagedBlock(text),
				hasDigest: hasDigestRegion(text),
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

/**
 * Evidence a lesson has to show before it may be written into a project skill.
 *
 * Weight cannot do this job: every experience starts at the ceiling (`weight: 1`,
 * `maxWeight: 1`), so 416 of 418 records in a real store sat at the same value
 * and ranking by weight ranked by nothing. What separates a lesson from a
 * plausible sentence is what happened when it was used:
 *
 *   * `succeeded` — it was injected and the round then did real work;
 *   * `adopted`   — it was injected, unpenalised, and the round finished;
 *   * corroboration — recalled at least twice with at most half of those
 *     exposures blamed for a failure. One unlucky turn is noise; a record that
 *     keeps being recalled without being blamed is at least not harmful.
 *
 * A brand-new lesson has none of these and stays out. That is the point: a skill
 * that ships unverified prose labels itself as validated and the improvement
 * pipeline then measures an agent against text nobody earned.
 */
export const MIN_CORROBORATING_INJECTIONS = 2;

export function experienceQualifies(experience: Experience): boolean {
	if (experience.stats.succeeded > 0) return true;
	if (experience.stats.adopted > 0) return true;
	const injected = experience.stats.injected;
	return injected >= MIN_CORROBORATING_INJECTIONS && experience.stats.failed * 2 <= injected;
}

/**
 * Lessons eligible for one project's skill.
 *
 * Two filters beyond tag/kind, both about *this* skill rather than the store:
 *  - a lesson learned in another project is not evidence about this repository
 *    (the store is global, the skill is not);
 *  - a lesson already graduated into this project's skill is the skill's own
 *    text, so repeating it in the digest only duplicates what the file says.
 *
 * A third filter, `experienceQualifies`, is about evidence: a lesson nobody has
 * used cannot be labelled "validated" just because the store holds it.
 */
export async function selectExperiences(options: {
	tag?: string;
	kind?: ExperienceKind;
	limit?: number;
	dir?: string;
	cwd?: string;
}): Promise<Experience[]> {
	const dir = resolveExperienceDir(options.dir);
	const all = await loadExperiences(experienceFilePath(dir));
	const limit = options.limit !== undefined && options.limit > 0 ? options.limit : 20;
	const project = options.cwd === undefined ? undefined : resolve(options.cwd);
	// Written records use `skillCwd` when configured while lookup uses the
	// session cwd: query every project alias, exactly like `graduated` below.
	const scopeAliases = options.cwd === undefined ? [] : projectScopeCwds(dir, options.cwd);
	const scopeRecords = await readScope(dir).catch(() => []);
	const blocked = new Set<string>();
	for (const alias of scopeAliases) {
		for (const id of blockedInProject(scopeRecords, alias)) blocked.add(id);
	}
	// With `skillCwd` every session writes the same project skill, so a lesson
	// remembered in a session opened in another folder still belongs to this
	// workspace; without it the origin folder is the project, as before.
	const config = project === undefined ? undefined : readRsiFileConfig(dir);
	const targetKey = project === undefined ? undefined : projectKey(project);
	const sameProject = (originCwd: string): boolean => {
		const origin = resolve(originCwd);
		if (targetKey === undefined) return true;
		if (projectKey(origin) === targetKey) return true;
		if (config?.skillCwd?.trim()) return projectKey(effectiveSkillCwd(origin, config)) === targetKey;
		return false;
	};
	const graduated: ReadonlySet<string> = project === undefined
		? new Set<string>()
		: new Set(
				liveGraduations(await readGraduations(dir).catch(() => []), {
					cwd: project,
					cwds: options.cwd === undefined ? [] : projectScopeCwds(dir, options.cwd),
				}).keys(),
			);
	return all
		.filter((exp) => (options.tag ? exp.tags.includes(options.tag) : true))
		.filter((exp) => (options.kind ? exp.kind === options.kind : true))
		.filter((exp) => project === undefined || exp.originCwd === undefined || sameProject(exp.originCwd))
		.filter((exp) => !blocked.has(exp.id))
		.filter((exp) => !graduated.has(exp.id))
		.filter(experienceQualifies)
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
		`Recalled from ${experiences.length} experience${experiences.length === 1 ? "" : "s"} in the RSI store.`,
		"These are recollections, not measurements: none of them has been scored against this project. The improvement pipeline must earn any promotion before they can be trusted.",
		"This section is rewritten by the improvement pipeline — put hand-written guidance outside the markers.",
	].join("\n");
	if (experiences.length === 0) {
		return `${intro}\n\n_No experiences matched the filter yet._`;
	}
	return [intro, "", ...experiences.map((exp, index) => renderExperience(exp, index))].join("\n\n");
}

function renderSkeleton(name: string, description: string, body: string): string {
	return replaceManagedBlock(skeletonHeader(name, description), body);
}

/** Frontmatter and prose every generated skill starts from. */
function skeletonHeader(name: string, description: string): string {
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
	return header;
}

function splitLines(text: string): string[] {
	return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function renderDigestRegion(body: string, eol: "\n" | "\r\n"): string {
	const normalized = body.replace(/\r\n/g, "\n").replace(/\n+$/, "");
	return [DIGEST_BEGIN, normalized, DIGEST_END].join(eol) + eol;
}

function findDigestRegion(text: string): { begin: number; end: number } | undefined {
	const lines = splitLines(text);
	let begin = -1;
	let end = -1;
	for (let index = 0; index < lines.length; index += 1) {
		const content = (lines[index] ?? "").replace(/\r?\n$/, "").trim();
		if (begin === -1) {
			if (content === DIGEST_BEGIN) begin = index;
			continue;
		}
		// First complete pair only: taking the last markers left the earlier
		// begin marker orphaned after a replace.
		if (content === DIGEST_END) {
			end = index;
			break;
		}
	}
	if (begin === -1 || end === -1 || begin > end) return undefined;
	return { begin, end };
}

export function hasDigestRegion(text: string): boolean {
	return findDigestRegion(text) !== undefined;
}

/** Replace the digest region only; every byte outside it is preserved. */
export function replaceDigestRegion(original: string, body: string): string {
	const eol = original.includes("\r\n") ? "\r\n" : "\n";
	const rendered = renderDigestRegion(body, eol);
	const region = findDigestRegion(original);
	if (region === undefined) {
		let prefix = original;
		if (prefix.length > 0 && !prefix.endsWith("\n")) prefix += eol;
		if (prefix.length > 0 && !prefix.endsWith(`${eol}${eol}`)) prefix += eol;
		return prefix + rendered;
	}
	const lines = splitLines(original);
	return lines.slice(0, region.begin).join("") + rendered + lines.slice(region.end + 1).join("");
}

/** Renders the skill without touching disk — powers the settings preview. */
export async function previewSkill(options: SkillGenOptions): Promise<SkillGenResult> {
	const name = normalizeName(options.name);
	const path = skillPath(options.cwd, name, options.skillsRoot);
	const rootAnchor = options.skillsRoot ?? options.cwd;
	if (!isInside(rootAnchor, path)) throw new SkillGenError("unsafe-path", `skill escapes project: ${path}`);
	const experiences = await selectExperiences(options);
	const description =
		options.description?.trim() ||
		`Practices recalled from ${experiences.length} experience${experiences.length === 1 ? "" : "s"} that survived use in this project.`;
	const body = renderManagedBlock(name, experiences);
	// A new digest skill gets the digest region, not the managed block: the
	// contract seeder can then add its measured region later without a rewrite.
	const content = replaceDigestRegion(skeletonHeader(name, description), body);
	return { name, path, description, content, experiences, created: true };
}

/**
 * Does this managed block belong to the improvement pipeline?
 *
 * `ensureContractSkill` seeds `## Project contract` and the harness rewrites the
 * same region, so the block is the measured surface. An experience digest is
 * unmeasured prose; replacing the contract with it erases every promotion the
 * loop has earned (and, before this guard, it did so on a 60-minute timer even
 * when the selection was empty).
 */
export function isPipelineOwnedBlock(text: string): boolean {
	const block = findManagedBlock(text);
	if (block === undefined) return false;
	const body = text
		.split(/\r?\n/)
		.slice(block.begin + 1, block.end)
		.join("\n");
	return /^#{1,6}[ \t]*Project contract\b/m.test(body) || /\bcontract-epoch:\s*\d+/.test(body);
}

/**
 * Writes the skill skeleton. Without `overwrite` an existing file is left
 * alone; with it, only the region this module owns is replaced.
 *
 * Ownership is decided by what the file already contains. A skill with a digest
 * region gets that region refreshed. A skill whose managed block belongs to the
 * improve pipeline gets the digest *appended in its own region* — the measured
 * block is never rewritten. Only a legacy single-block digest keeps the old
 * shape, so an existing file is not restructured under the user's feet.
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

	// Never write a digest that distils nothing: it would replace whatever the
	// region already held with a "no experiences" placeholder.
	if (preview.experiences.length === 0) {
		throw new SkillGenError("no-experiences", "no experiences matched the filter");
	}

	const digest = renderManagedBlock(preview.name, preview.experiences);
	let content: string;
	if (existing === undefined) {
		content = preview.content;
	} else if (hasDigestRegion(existing) || isPipelineOwnedBlock(existing)) {
		content = replaceDigestRegion(existing, digest);
	} else {
		content = replaceManagedBlock(existing, digest);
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
	// Trim again after slicing: the cut can land on a separator (`foo-`).
	const trimmed = base.slice(0, 60).replace(/^[-._]+|[-._]+$/g, "");
	return NAME_PATTERN.test(trimmed) ? trimmed : "project-practices";
}

/**
 * Auto-conversion entry point used by auto-learn and the improve seed step.
 *
 * Writes `<cwd>/.pi/skills/<name>/SKILL.md` from the top-ranked experiences,
 * refreshing only the digest region so repeated runs converge instead of
 * failing with `exists`. When the improve pipeline already owns the managed
 * block (`## Project contract`, harness promotions), the digest is appended in
 * its own region and the measured block is left byte-identical — the two
 * owners never contend for the same text.
 */
export async function autoGenerateProjectSkill(options: {
	cwd: string;
	dir?: string;
	name?: string;
	limit?: number;
	skillsRoot?: string;
}): Promise<
	| { ok: true; name: string; path: string; created: boolean; experiences: number }
	| {
			ok: false;
			code: "no-cwd" | "no-experiences" | "unsafe-path" | "invalid-name" | "exists";
			message: string;
	  }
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
			...(options.skillsRoot === undefined ? {} : { skillsRoot: options.skillsRoot }),
		});
		return { ok: true, name: result.name, path: result.path, created: result.created, experiences: result.experiences.length };
	} catch (error) {
		if (error instanceof SkillGenError) {
			return { ok: false, code: error.code, message: error.message };
		}
		throw error;
	}
}

/**
 * Seed the managed block from the *workspace contract* instead of the
 * experience store.
 *
 * The experience store records daily-conversation anecdotes from unrelated
 * repositories; a skill built from them cannot make any agent better at *this*
 * project, and 38 unattended rounds confirmed it (0.0% gain, every replay case
 * asserting strings from someone else's session). The contract holds facts that
 * only this workspace can supply, so the seeded block is the first version of
 * the skill that can actually move a probe.
 *
 * Ownership rule: a block already headed `## Project contract` belongs to the
 * improvement pipeline and is never regenerated — otherwise every round would
 * erase the edit it is supposed to evaluate. Any older block (experience digest,
 * placeholder) is migrated once.
 */
export async function ensureContractSkill(options: {
	cwd: string;
	dir?: string;
	epoch?: number;
	skillsRoot?: string;
}): Promise<{ seeded: boolean; created: boolean; path?: string; facts: number; epoch: number }> {
	// Discovery must probe the same skills root this seed writes to: under
	// global scope `<cwd>/.pi/skills` is empty, so the skill facts
	// (`layout-skill-dir`, `trap-skill-first`) were omitted from every seeded
	// contract and rounds had no probe asking the agent to consult the skill.
	const items = await discoverContract({
		cwd: options.cwd,
		epoch: options.epoch,
		...(options.skillsRoot === undefined ? {} : { skillsRoot: options.skillsRoot }),
	});
	const epoch = Math.max(0, Math.min(MAX_EPOCH, Math.trunc(options.epoch ?? MAX_EPOCH)));
	const facts = seedItems(items);
	if (facts.length === 0) return { seeded: false, created: false, facts: 0, epoch };

	const skills = await listProjectSkills(options.cwd, options.skillsRoot);
	// Only a skill the pipeline owns may receive the contract: one with a managed
	// block, an RSI digest region, or the deterministic project skill name. A
	// read failure now throws out of `listProjectSkills` instead of hiding a
	// block, so the single-skill fallback below only covers the legacy
	// one-skill-workspace migration and never picks "first of several user skills".
	const derivedName = deriveSkillName(options.cwd);
	const target =
		skills.find((skill) => skill.hasBlock)
		?? skills.find((skill) => skill.hasDigest)
		?? skills.find((skill) => skill.name === derivedName)
		?? (skills.length === 1 ? skills[0] : undefined);
	const block = renderContractBlock(items, epoch);

	if (target === undefined) {
		const name = deriveSkillName(options.cwd);
		const path = skillPath(options.cwd, name, options.skillsRoot);
		const description = `Workspace contract for ${name}: ${facts.length} facts discovered from this repository.`;
		const content = replaceManagedBlock(renderSkeleton(name, description, block), block);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, content, "utf8");
		return { seeded: true, created: true, path, facts: facts.length, epoch };
	}

	const text = await readFile(target.path, "utf8").catch(() => undefined);
	if (text === undefined) return { seeded: false, created: false, facts: facts.length, epoch };
	const current = findManagedBlock(text);
	if (current !== undefined) {
		const body = text.split(/\r?\n/).slice(current.begin + 1, current.end).join("\n");
		if (/(^|\n)\s*## Project contract\s*(\n|$)/.test(body)) {
			// An epoch bump is new evidence rather than a rewrite: append the facts
			// this epoch discovered that the block does not mention yet, and leave
			// every improver edit intact. Without this, a ladder step would hand the
			// loop a wider test surface while the skill could not possibly know about
			// it — headroom with no way to close it.
			const marked = Number(/contract-epoch:\s*(\d+)/.exec(body)?.[1] ?? "-1");
			if (marked >= epoch) return { seeded: false, created: false, path: target.path, facts: facts.length, epoch };
			const fresh = facts.filter((item) => !body.includes(item.claim));
			// A hand-written contract block may lack the epoch comment. Add it on
			// write so the next call sees the epoch instead of appending again.
			const withEpoch = /contract-epoch:\s*\d+/.test(body)
				? body.replace(/contract-epoch:\s*\d+/, `contract-epoch: ${epoch}`)
				: `<!-- contract-epoch: ${epoch} -->\n${body}`;
			const next = fresh.length === 0 ? withEpoch : [
				withEpoch,
				"",
				`### Contract update (epoch ${epoch})`,
				"",
				...fresh.map((item) => `- ${item.claim} — evidence: \`${item.evidence}\``),
			].join("\n");
			await writeFile(target.path, replaceManagedBlock(text, next), "utf8");
			return { seeded: true, created: false, path: target.path, facts: facts.length, epoch };
		}
	}
	await writeFile(target.path, replaceManagedBlock(text, block), "utf8");
	return { seeded: true, created: false, path: target.path, facts: facts.length, epoch };
}

/**
 * Make sure a project has at least one managed skill block before a harness
 * round targets the skill component.
 *
 * Both the HTTP service and a direct harness call need this, and the ordering
 * matters: `resolveHarnessSurface` skips the skill component when no skill file
 * resolves, so a round can silently lose its most useful mutation target. Keeping
 * the check here (rather than in one caller) makes the guarantee local to the
 * component that needs it.
 *
 * The contract is tried first. There is deliberately no experience fallback:
 * writing the experience digest here put unmeasured anecdotes straight into the
 * skill *before* any replay, so the first thing the loop scored was a promotion
 * nobody had earned. A workspace with no discoverable contract now gets an empty
 * managed block instead, which the predictor fills from scored rounds. The
 * bootstrap path (`autoGenerateProjectSkill`) writes into its own digest region,
 * so it can run beside the measured block without ever replacing it.
 */
export async function ensureProjectSkill(options: {
	cwd: string;
	dir?: string;
	name?: string;
	epoch?: number;
	skillsRoot?: string;
}): Promise<{ generated: boolean; reason?: string; source?: "contract" | "empty" }> {
	let contract: Awaited<ReturnType<typeof ensureContractSkill>> | undefined;
	let contractError: string | undefined;
	try {
		contract = await ensureContractSkill({
			cwd: options.cwd,
			...(options.dir === undefined ? {} : { dir: options.dir }),
			...(options.epoch === undefined ? {} : { epoch: options.epoch }),
			...(options.skillsRoot === undefined ? {} : { skillsRoot: options.skillsRoot }),
		});
	} catch (error) {
		contractError = error instanceof Error ? error.message : String(error);
	}
	if (contract?.seeded === true) return { generated: contract.created, source: "contract" };

	let existing: Awaited<ReturnType<typeof listProjectSkills>>;
	try {
		existing = await listProjectSkills(options.cwd, options.skillsRoot);
	} catch (error) {
		// A listing failure is not "no managed block exists". Writing the
		// placeholder in that state replaced a seeded `## Project contract` with
		// "no contract discovered yet" whenever the disk read hiccuped.
		const message = error instanceof Error ? error.message : String(error);
		return { generated: false, reason: `skill listing failed: ${message}` };
	}
	if (existing.some((skill) => skill.hasBlock)) return { generated: false, source: "contract" };
	if (contractError !== undefined) return { generated: false, reason: `contract seeding failed: ${contractError}` };
	if ((contract?.facts ?? 0) > 0) return { generated: false, source: "contract" };
	const name = options.name ?? deriveSkillName(options.cwd);
	const block = [
		"## Project contract",
		"",
		"_No contract discovered in this workspace yet. The improvement pipeline fills this block only with changes it measured._",
	].join("\n");
	const path = skillPath(options.cwd, name, options.skillsRoot);
	const description = `Workspace practices for ${name}: no measured contract discovered yet.`;
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, replaceManagedBlock(renderSkeleton(name, description, block), block), "utf8");
	return { generated: true, source: "empty" };
}
