/**
 * Built-in skills and plugin packages (server-only fork glue).
 *
 * `bundled/skills/` and `bundled/packages/superpowers/` ship with the source so
 * a fresh install has the same 27 skills without cloning anything. The SDK's
 * DefaultResourceLoader / DefaultPackageManager read them from `agentDir`, so
 * this module stages the bundled files there once, before any loader runs.
 *
 * Rules:
 *   - never overwrite a file the user already has (a skill they edited, a
 *     package they updated) — only missing entries are copied;
 *   - `bundled/packages/superpowers/git-metadata/` is the upstream `.git`
 *     directory. A nested `.git` cannot be committed to this repository, so it
 *     is stored under a different name and renamed back while staging. Keeping
 *     it means the package manager sees a normal clone and can still update
 *     the package later instead of re-downloading it;
 *   - idempotent per agent dir, and any failure is returned rather than thrown:
 *     a missing bundle must never stop the app from starting.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { replaceFileAtomicSync } from "@/lib/atomic-file";

export const BUNDLED_PACKAGE_SOURCE = "git:github.com/obra/superpowers";
const PACKAGE_CACHE_RELATIVE = join("git", "github.com", "obra", "superpowers");
const GIT_METADATA_DIR = "git-metadata";

export interface BundledSeedOptions {
	/** Test hook: overrides getAgentDir(). */
	agentDir?: string;
	/** Test hook: overrides bundled root discovery. */
	bundledRoot?: string;
	/** Re-run even if this process already seeded the dir. */
	force?: boolean;
}

export interface BundledSeedResult {
	root?: string;
	skillsCopied: string[];
	packageSeeded: boolean;
	settingsUpdated: boolean;
	skipped: boolean;
	error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Explicit recursive copy. `fs.cpSync` is avoided because some sandboxed
 * runtimes reject its `\\?\` long-path writes; plain read/write also keeps the
 * binary git pack files byte-identical without any syscall surprises.
 */
function copyTree(source: string, target: string): void {
	mkdirSync(target, { recursive: true });
	for (const entry of readdirSync(source, { withFileTypes: true })) {
		if (!entry.isFile() && !entry.isDirectory()) continue;
		const from = join(source, entry.name);
		const to = join(target, entry.name);
		if (entry.isDirectory()) copyTree(from, to);
		else writeFileSync(to, readFileSync(from), { flag: "wx" });
	}
}

/**
 * Dev: <repo>/bundled. Desktop: <server resources>/bundled (see prepare-desktop).
 * An explicit override is authoritative and never falls back, so a deployment
 * (or a test) can point it at a missing directory to disable the bundle.
 */
export function resolveBundledRoot(explicit?: string): string | undefined {
	const configured = explicit ?? process.env.PI_WEB_BUNDLED_DIR;
	const candidates = configured !== undefined && configured.length > 0
		? [resolve(configured)]
		: [join(process.cwd(), "bundled")];
	return candidates.find((root) =>
		existsSync(join(root, "skills")) && existsSync(join(root, "packages", "superpowers", GIT_METADATA_DIR)));
}

/** Register the built-in package in settings.json without dropping other settings. */
function registerBundledPackage(settingsPath: string): boolean {
	let settings: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
		if (isRecord(parsed)) settings = parsed;
	} catch {
		// A missing or malformed settings file is replaced with the minimum valid one.
	}
	const packages = Array.isArray(settings.packages) ? settings.packages as unknown[] : [];
	const present = packages.some((entry) => {
		const source = typeof entry === "string" ? entry : isRecord(entry) && typeof entry.source === "string" ? entry.source : undefined;
		return source === BUNDLED_PACKAGE_SOURCE;
	});
	if (present) return false;
	settings.packages = [...packages, BUNDLED_PACKAGE_SOURCE];
	mkdirSync(dirname(settingsPath), { recursive: true });
	replaceFileAtomicSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
	return true;
}

const seededDirs = new Set<string>();

/** Test hook: forget which dirs were already seeded in this process. */
export function resetBundledSeedCache(): void {
	seededDirs.clear();
}

/**
 * Stage bundled resources into the agent dir. Called at server boot and again
 * (cheaply) from the skills/plugins read paths so a missed instrumentation
 * hook cannot leave a fresh install empty.
 */
export function seedBundledResources(options: BundledSeedOptions = {}): BundledSeedResult {
	const agentDir = options.agentDir ?? getAgentDir();
	const root = resolveBundledRoot(options.bundledRoot);
	const result: BundledSeedResult = {
		skillsCopied: [],
		packageSeeded: false,
		settingsUpdated: false,
		skipped: false,
		...(root === undefined ? {} : { root }),
	};
	if (root === undefined) return { ...result, skipped: true, error: "bundled resources directory not found" };
	if (!options.force && seededDirs.has(agentDir)) return { ...result, skipped: true };
	try {
		const sourceSkills = join(root, "skills");
		const targetSkills = join(agentDir, "skills");
		mkdirSync(targetSkills, { recursive: true });
		for (const entry of readdirSync(sourceSkills, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const target = join(targetSkills, entry.name);
			if (existsSync(target)) continue;
			copyTree(join(sourceSkills, entry.name), target);
			result.skillsCopied.push(entry.name);
		}

		const cacheDir = join(agentDir, PACKAGE_CACHE_RELATIVE);
		if (!existsSync(join(cacheDir, ".git"))) {
			mkdirSync(cacheDir, { recursive: true });
			const sourcePackage = join(root, "packages", "superpowers");
			for (const entry of readdirSync(sourcePackage, { withFileTypes: true })) {
				const name = entry.name === GIT_METADATA_DIR ? ".git" : entry.name;
				const target = join(cacheDir, name);
				if (existsSync(target)) continue;
				const from = join(sourcePackage, entry.name);
				if (entry.isDirectory()) copyTree(from, target);
				else if (entry.isFile()) writeFileSync(target, readFileSync(from), { flag: "wx" });
			}
			result.packageSeeded = true;
		}

		result.settingsUpdated = registerBundledPackage(join(agentDir, "settings.json"));
		seededDirs.add(agentDir);
		return result;
	} catch (error) {
		return { ...result, error: error instanceof Error ? error.message : String(error) };
	}
}
