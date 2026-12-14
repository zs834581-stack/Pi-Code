/**
 * Resolve a configured replay binary only when it can actually be spawned.
 *
 * Kept dependency-free (node:fs / node:path only) because the read-only status
 * module imports it too; pulling in the replay runner would drag the whole
 * pi-coding-agent SDK into every status request.
 *
 * The vendored DEFAULT_IMPROVE_CONFIG ships `piBin: "pi"`, and the settings
 * panel persists that value into rsi-config.json on first save. On a packaged
 * desktop install there is no `pi` CLI on PATH, but chooseReplayStrategy treats
 * any non-empty filePiBin as an explicit user choice: every replay then fails
 * with spawnError in ~0ms, all checks score 0, and the RRSI gate sees 0 vs 0
 * forever. Falling back to the in-process runner keeps the loop working.
 *
 * Explicit paths are returned untouched: a genuinely stale absolute path must
 * still fail loudly rather than silently switching runtimes.
 */
import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export function configuredReplayBin(
	raw: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
	fileExists: (path: string) => boolean = existsSync,
): string | undefined {
	const bin = raw?.trim();
	if (bin === undefined || bin.length === 0) return undefined;
	if (isAbsolute(bin) || bin.includes("/") || bin.includes("\\")) return bin;
	const names = process.platform === "win32"
		? [bin, `${bin}.exe`, `${bin}.cmd`, `${bin}.bat`]
		: [bin];
	for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
		if (dir.length === 0) continue;
		for (const name of names) {
			if (fileExists(join(dir, name))) return bin;
		}
	}
	return undefined;
}
