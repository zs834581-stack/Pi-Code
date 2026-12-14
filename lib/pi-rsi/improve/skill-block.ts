import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const BEGIN = "<!-- rsi:begin -->";
const END = "<!-- rsi:end -->";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface ManagedBlock {
	begin: number;
	end: number;
}

export interface ResolvedSkill {
	name: string;
	path: string;
	root: string;
	text: string;
	eol: "\n" | "\r\n";
	hasBlock: boolean;
}

export interface ResolveSkillOptions {
	cwd: string;
	name?: string;
	envSkill?: string;
	/** Explicit skills root (e.g. the agent's user-level skills dir). */
	skillsRoot?: string;
}

function linesOf(text: string): string[] {
	return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function findManagedBlock(text: string): ManagedBlock | undefined {
	const lines = linesOf(text);
	let begin = -1;
	let end = -1;
	let begins = 0;
	let ends = 0;
	for (let index = 0; index < lines.length; index += 1) {
		const content = (lines[index] ?? "").replace(/\r?\n$/, "").trim();
		if (content === BEGIN) {
			begin = index;
			begins += 1;
		} else if (content === END) {
			end = index;
			ends += 1;
		}
	}
	if (begins === 0 && ends === 0) return undefined;
	if (begins !== 1 || ends !== 1 || begin > end) throw new Error("malformed managed block");
	return { begin, end };
}

export function hasManagedBlock(text: string): boolean {
	return findManagedBlock(text) !== undefined;
}

export function detectEol(text: string): "\n" | "\r\n" {
	return text.includes("\r\n") ? "\r\n" : "\n";
}

export function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function renderBlock(body: string, eol: "\n" | "\r\n"): string {
	const normalized = body.replace(/\r\n/g, "\n").replace(/\n+$/, "");
	return [BEGIN, normalized, END].join(eol) + eol;
}

export function replaceManagedBlock(original: string, body: string): string {
	const eol = detectEol(original);
	const rendered = renderBlock(body, eol);
	const block = findManagedBlock(original);
	if (block === undefined) {
		let prefix = original;
		if (prefix.length > 0 && !prefix.endsWith("\n")) prefix += eol;
		if (prefix.length > 0 && !prefix.endsWith(`${eol}${eol}`)) prefix += eol;
		return prefix + rendered;
	}
	const lines = linesOf(original);
	return lines.slice(0, block.begin).join("") + rendered + lines.slice(block.end + 1).join("");
}

export function validateSkillName(raw: string): string {
	const name = raw.trim();
	if (!NAME.test(name) || name.includes("..")) throw new Error(`invalid skill name: ${raw}`);
	return name;
}

function normalizeForCompare(value: string): string {
	return process.platform === "win32" ? value.toLowerCase() : value;
}

export function isInside(root: string, path: string): boolean {
	const rel = relative(normalizeForCompare(resolve(root)), normalizeForCompare(resolve(path)));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function locateNamed(root: string, name: string): Promise<string> {
	const flat = join(root, `${name}.md`);
	const nested = join(root, name, "SKILL.md");
	const [hasFlat, hasNested] = await Promise.all([isFile(flat), isFile(nested)]);
	if (hasFlat && hasNested) throw new Error(`ambiguous skill: ${name}.md and ${name}/SKILL.md`);
	if (hasFlat) return flat;
	if (hasNested) return nested;
	throw new Error(`skill not found: ${name}`);
}

function skillNameFromPath(path: string): string {
	return basename(path) === "SKILL.md" ? basename(dirname(path)) : basename(path, ".md");
}

async function findDefaultSkill(root: string): Promise<{ name: string; path: string }> {
	let names: string[];
	try {
		names = await readdir(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`no project skills at ${root}`);
		throw error;
	}
	const candidates: string[] = [];
	for (const entry of names.sort()) {
		const flat = join(root, entry);
		const nested = join(root, entry, "SKILL.md");
		if (entry.endsWith(".md") && (await isFile(flat))) candidates.push(flat);
		else if (await isFile(nested)) candidates.push(nested);
	}
	const withBlocks: string[] = [];
	for (const candidate of candidates) {
		const text = await readFile(candidate, "utf8");
		if (hasManagedBlock(text)) withBlocks.push(candidate);
	}
	if (withBlocks.length !== 1) {
		const list = withBlocks.length === 0 ? "none" : withBlocks.join(", ");
		throw new Error(`expected exactly one skill with a managed block, found: ${list}`);
	}
	const path = withBlocks[0] as string;
	return { name: skillNameFromPath(path), path };
}

export async function resolveSkill(options: ResolveSkillOptions): Promise<ResolvedSkill> {
	const root = options.skillsRoot ?? join(options.cwd, ".pi", "skills");
	const requested = options.name ?? options.envSkill;
	let name: string;
	let path: string;
	if (requested === undefined || requested.trim().length === 0) {
		const found = await findDefaultSkill(root);
		name = found.name;
		path = found.path;
	} else {
		name = validateSkillName(requested);
		path = await locateNamed(root, name);
	}
	const realRoot = await realpath(root);
	const realFile = await realpath(path);
	if (!isInside(realRoot, realFile)) throw new Error(`skill escapes project skills: ${realFile}`);
	const text = await readFile(realFile, "utf8");
	const block = findManagedBlock(text);
	return {
		name,
		path: realFile,
		root: realRoot,
		text,
		eol: detectEol(text),
		hasBlock: block !== undefined,
	};
}
