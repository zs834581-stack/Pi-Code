/**
 * Built-in skills and plugin packages (server-only fork glue).
 *
 * `bundled/skills/`, `bundled/packages/superpowers/`,
 * `bundled/packages/pi-provider-all/` and `bundled/packages/pi-web-access/`
 * ship with the source so a fresh install has the same 29 skills and all
 * three provider/extension packages without cloning anything. pi-provider-all
 * is a five-in-one provider bundle (WorkBuddy, Kimi, DeepSeek, Qwen, Doubao)
 * whose extensions import playwright at module load time, so the runtime
 * ships under node_modules/ together with the DeepSeek PoW wasm
 * (`providers/deepseek/assets/pow.wasm`); pi-web-access carries its five
 * web-extraction deps and the librarian skill it registers. The SDK's
 * DefaultResourceLoader / DefaultPackageManager read them from `agentDir`, so
 * this module stages the bundled files there once, before any loader runs.
 *
 * Rules:
 *   - never overwrite a file the user already has (a skill they edited, a
 *     package they updated) — only missing entries are copied;
 *   - `<package>/git-metadata/` is the upstream `.git` directory. A nested
 *     `.git` cannot be committed to this repository, so it is stored under a
 *     different name and renamed back while staging. Keeping it means the
 *     package manager sees a normal clone and can still update the package
 *     later instead of re-downloading it;
 *   - one missing package directory must not stop the others from staging;
 *   - idempotent per agent dir, and any failure is returned rather than thrown:
 *     a missing bundle must never stop the app from starting.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { replaceFileAtomicSync } from "@/lib/atomic-file";

/** Kept for compatibility: the first bundled package and its settings entry. */
export const BUNDLED_PACKAGE_SOURCE = "git:github.com/obra/superpowers";

export interface BundledPackageSpec {
	/** Exact `settings.json` packages entry (must match what the SDK stores). */
	source: string;
	/** Directory under `bundled/packages/`. */
	dir: string;
	/** Cache path relative to `agentDir`. */
	cache: string;
	/**
	 * Directory names of legacy local-path settings entries pointing at this
	 * same package. On upgrade those entries are replaced in place by `source`
	 * instead of being left beside it: loading one provider extension twice
	 * registers the same provider and slash commands twice.
	 */
	replaces?: readonly string[];
	/**
	 * `settings.json` package sources (URLs) this package replaces. When the
	 * bundled set changes — e.g. five single-provider packages were merged
	 * into one multi-provider package — the old entries must not stay beside
	 * the new one: the SDK would load the same provider extensions twice and
	 * register duplicate providers and slash commands. Matching entries are
	 * migrated in place (same semantics as `replaces`, but for URLs).
	 */
	supersedes?: readonly string[];
}

export const BUNDLED_PACKAGES: readonly BundledPackageSpec[] = [
	{
		source: BUNDLED_PACKAGE_SOURCE,
		dir: "superpowers",
		cache: join("git", "github.com", "obra", "superpowers"),
	},
	{
		// pi-provider-all is a five-in-one provider bundle (WorkBuddy CN+Global,
		// Kimi, DeepSeek, Qwen, Doubao) that replaces the five single-provider
		// packages previously bundled here. Its `pi.extensions` field loads each
		// provider's src/index.ts separately, so five packages became one clone.
		// It imports playwright at module load time (browser-based logins), so
		// the runtime ships under node_modules/, and it solves DeepSeek's PoW
		// challenge locally via providers/deepseek/assets/pow.wasm.
		source: "https://github.com/zs834581-stack/pi-provider-all",
		dir: "pi-provider-all",
		cache: join("git", "github.com", "zs834581-stack", "pi-provider-all"),
		replaces: ["pi-provider-all", "pi-provider-kimi", "pi-provider-doubao",
			"pi-provider-qwen", "pi-provider-Qwen", "pi-provider-deepseek",
			"pi-provider-DeepSeek", "pi-provider-workbuddy", "pi-WorkBuddy"],
		supersedes: [
			"https://github.com/zs834581-stack/pi-WorkBuddy",
			"https://github.com/zs834581-stack/pi-Kimi",
			"https://github.com/zs834581-stack/pi-doubao",
			"https://github.com/zs834581-stack/pi-Qwen",
			"https://github.com/zs834581-stack/pi-deepseek",
		],
	},
	{
		// pi-web-access is a web-research extension (web_search, code_search,
		// fetch_content, /websearch) rather than a provider. It needs no API key
		// thanks to Exa MCP, so its five extraction deps ship under
		// node_modules/; the extension also registers its own librarian skill.
		source: "https://github.com/panamini/pi-tooling",
		dir: "pi-web-access",
		cache: join("git", "github.com", "panamini", "pi-tooling"),
		replaces: ["pi-web-access"],
	},
];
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
	/** True when at least one package was staged by this call. */
	packageSeeded: boolean;
	/** Settings sources staged by this call, in BUNDLED_PACKAGES order. */
	packagesSeeded: string[];
	settingsUpdated: boolean;
	/** Set when settings.json could not be read or written; staging still succeeded. */
	settingsError?: string;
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
		else if (!existsSync(to)) writeFileSync(to, readFileSync(from), { flag: "wx" });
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
		existsSync(join(root, "skills")) &&
		BUNDLED_PACKAGES.some((pkg) => existsSync(join(root, "packages", pkg.dir, GIT_METADATA_DIR))));
}

function sourceKey(entry: unknown): string | undefined {
	return typeof entry === "string" ? entry
		: isRecord(entry) && typeof entry.source === "string" ? entry.source : undefined;
}

/**
 * Canonical key for de-duplication. `https://host/repo`, `https://host/repo/`,
 * `https://HOST/repo.git` and an uppercase host all name the same package;
 * Windows/POSIX spellings of one local directory do too. Query strings are
 * deliberately ignored so a pinned entry is not joined by a second clone —
 * the first occurrence (the user's own) is always the one kept.
 */
function packageKey(source: string): string {
	const trimmed = source.trim();
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
		try {
			const url = new URL(trimmed);
			return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "")}`;
		} catch {
			// Fall through: an unparsable URL is still not a local path.
		}
	}
	if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || /^[^/\\]+@/.test(trimmed)) {
		return trimmed.replace(/\/+$/, "").toLowerCase();
	}
	const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
	return isAbsolute(normalized)
		? resolve(normalized).replace(/\\/g, "/").toLowerCase()
		: normalized.toLowerCase();
}

/**
 * A legacy entry is a *local directory* whose leaf name matches a built-in
 * package alias. Recognise local paths positively: scp-style `git@host:repo`,
 * bare `gitlab.com/org/repo` and any `scheme:` specifier are remote sources a
 * user may have chosen deliberately and must never be silently rewritten.
 * Object-form entries (`{ source, autoload, ... }`) are the SDK's normal
 * representation and are migrated just like plain strings.
 */
function isLegacyLocalEntry(entry: unknown, aliases: readonly string[]): boolean {
	const source = sourceKey(entry);
	if (source === undefined) return false;
	const trimmed = source.trim();
	const looksLocal = /^[A-Za-z]:[\\/]/.test(trimmed) ||
		trimmed.startsWith("\\\\") || trimmed.startsWith("//") ||
		trimmed.startsWith("/") || /^\.{1,2}[\\/]/.test(trimmed) ||
		trimmed.startsWith("~/") || isAbsolute(trimmed);
	if (!looksLocal) return false;
	const leaf = trimmed.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() ?? "";
	// Win32 silently strips trailing spaces and dots from path components.
	const canonicalLeaf = leaf.trim().replace(/\.+$/, "");
	return aliases.some((alias) => alias.toLowerCase() === canonicalLeaf.toLowerCase());
}

interface RegistrationResult {
	updated: boolean;
	error?: string;
}

/** Register built-in packages in settings.json without dropping other settings. */
function registerBundledPackages(settingsPath: string, specs: readonly BundledPackageSpec[]): RegistrationResult {
	let settings: Record<string, unknown> = {};
	try {
		const content = readFileSync(settingsPath, "utf8");
		// The SDK strips a UTF-8 BOM, so must we. More importantly, never rewrite
		// a file we cannot parse: a BOM, a hand-edited comment, or a transient
		// half-write must not silently wipe the user's other settings.
		let parsed: unknown;
		try {
			parsed = JSON.parse(content.replace(/^\uFEFF/, ""));
		} catch {
			return { updated: false, error: "settings.json is not valid JSON; bundled packages were not registered" };
		}
		if (!isRecord(parsed)) {
			return { updated: false, error: "settings.json is not an object; bundled packages were not registered" };
		}
		settings = parsed;
	} catch {
		// Missing file: create the minimum valid one below.
	}
	let packages: unknown[] = Array.isArray(settings.packages) ? [...settings.packages] as unknown[] : [];
	let changed = false;
	for (const spec of specs) {
		const aliases = spec.replaces;
		if (aliases === undefined || aliases.length === 0) continue;
		const migrated = packages.map((entry) => {
			if (!isLegacyLocalEntry(entry, aliases)) return entry;
			// Keep autoload/extensions/skills/... — only the source is replaced.
			return isRecord(entry) ? { ...entry, source: spec.source } : spec.source;
		});
		if (migrated.some((entry, index) => entry !== packages[index])) {
			packages = migrated;
			changed = true;
		}
	}
	// Same idea for removed bundled URLs: an old single-provider package URL
	// left beside the merged package would load the same extensions twice.
	for (const spec of specs) {
		const superseded = spec.supersedes;
		if (superseded === undefined || superseded.length === 0) continue;
		const keys = new Set(superseded.map(packageKey));
		const migrated = packages.map((entry) => {
			const source = sourceKey(entry);
			if (source === undefined || !keys.has(packageKey(source))) return entry;
			return isRecord(entry) ? { ...entry, source: spec.source } : spec.source;
		});
		if (migrated.some((entry, index) => entry !== packages[index])) {
			packages = migrated;
			changed = true;
		}
	}
	const present = new Set(
		packages.map((entry) => sourceKey(entry)).filter((key): key is string => key !== undefined).map(packageKey),
	);
	const missing = specs.filter((spec) => !present.has(packageKey(spec.source))).map((spec) => spec.source);
	if (missing.length > 0) {
		packages = [...packages, ...missing];
		changed = true;
	}
	if (!changed) return { updated: false };
	// Migration can produce a duplicate when a user had both the local path and
	// the built-in URL (or a URL variant); keep the first occurrence and order.
	const seen = new Set<string>();
	packages = packages.filter((entry) => {
		const source = sourceKey(entry);
		if (source === undefined) return true;
		const key = packageKey(source);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	settings.packages = packages;
	try {
		mkdirSync(dirname(settingsPath), { recursive: true });
		replaceFileAtomicSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
		return { updated: true };
	} catch (error) {
		return {
			updated: false,
			error: `could not update settings.json: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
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
		packagesSeeded: [],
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

		// Only register packages present in the bundle *and* carrying a usable
		// clone. A damaged object database must not be staged: the SDK's update
		// path (fetch / reset / clean) reads the index and trees.
		const available = BUNDLED_PACKAGES.filter((pkg) => {
			const packageDir = join(root, "packages", pkg.dir);
			const meta = join(packageDir, GIT_METADATA_DIR);
			return existsSync(packageDir) && existsSync(join(meta, "HEAD")) &&
				existsSync(join(meta, "config")) && existsSync(join(meta, "index")) &&
				existsSync(join(meta, "objects"));
		});
		for (const pkg of available) {
			const cacheDir = join(agentDir, pkg.cache);
			const gitPresent = existsSync(join(cacheDir, ".git"));
			mkdirSync(cacheDir, { recursive: true });
			const sourcePackage = join(root, "packages", pkg.dir);
			for (const entry of readdirSync(sourcePackage, { withFileTypes: true })) {
				const name = entry.name === GIT_METADATA_DIR ? ".git" : entry.name;
				const target = join(cacheDir, name);
				const from = join(sourcePackage, entry.name);
				if (entry.isDirectory()) {
					// Never rewrite an existing clone's history, but do repair files
					// a package update or a manual edit removed from the worktree.
					if (name === ".git" && gitPresent) continue;
					copyTree(from, target);
				} else if (entry.isFile() && !existsSync(target)) {
					writeFileSync(target, readFileSync(from), { flag: "wx" });
				}
			}
			if (!gitPresent) result.packagesSeeded.push(pkg.source);
		}
		result.packageSeeded = result.packagesSeeded.length > 0;

		const registration = registerBundledPackages(join(agentDir, "settings.json"), available);
		result.settingsUpdated = registration.updated;
		if (registration.error !== undefined) {
			result.settingsError = registration.error;
			// Surfaced through the same channel as staging failures so the boot
			// hook logs it instead of the panel silently showing "missing".
			if (result.error === undefined) result.error = registration.error;
		}
		// A failed settings write must be retried from the read paths instead of
		// being cached away as a successful seed.
		if (registration.error === undefined) seededDirs.add(agentDir);
		return result;
	} catch (error) {
		return { ...result, error: error instanceof Error ? error.message : String(error) };
	}
}
