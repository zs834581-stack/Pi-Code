/**
 * The project folders one session's RSI work can be recorded under.
 *
 * `skillCwd` lets a fixed project folder own `.pi/skills` even when the session
 * is opened elsewhere; the improve/rollback routes and auto-learn resolve that
 * folder before writing, so their `applied.json` and graduation rows carry it as
 * `cwd`. Real-session regression detection, however, is triggered from the
 * session's own `agent_settled` hook with the session cwd. Comparing the two by
 * exact equality found no live promotion at all in a configured workspace, so
 * auto-rollback never fired in the very setup the setting exists for. Resolving
 * both spellings to one scope closes that gap without widening it to unrelated
 * projects.
 */
import { effectiveSkillCwd, readRsiFileConfigResult } from "./rsi-config.ts";
import { projectKey } from "./rsi-project-key.ts";

/** The project folder a writing round records: `skillCwd` when configured, else `cwd`. */
export interface EffectiveProjectCwd {
	cwd: string;
	/** True when the config file could not be read and `cwd` was used as-is. */
	degraded: boolean;
	error?: string;
}

/**
 * Resolve the project folder and say whether a config read failure forced the
 * fallback. A silent fallback made `applied.json` (written earlier with
 * `skillCwd`) and the regression lookup disagree with no diagnostic anywhere.
 */
export function effectiveProjectCwdResult(dir: string, cwd: string): EffectiveProjectCwd {
	// `readRsiFileConfig` swallows read/parse failures and returns `{}`; the
	// result variant exposes the error so the degraded fallback is diagnosable.
	const read = readRsiFileConfigResult(dir);
	if (read.error !== undefined) return { cwd, degraded: true, error: read.error };
	return { cwd: effectiveSkillCwd(cwd, read.file), degraded: false };
}

export function effectiveProjectCwd(dir: string, cwd: string): string {
	const result = effectiveProjectCwdResult(dir, cwd);
	if (result.degraded) {
		console.warn(`[rsi] could not read rsi config in ${dir}; using session cwd as project scope (${result.error ?? "unknown error"})`);
	}
	return result.cwd;
}

/** Every project folder that means "this project" for a session opened in `cwd`. */
export function projectScopeCwds(dir: string, cwd: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (value: string): void => {
		if (value.length === 0) return;
		const key = projectKey(value);
		if (seen.has(key)) return;
		seen.add(key);
		out.push(value);
	};
	add(cwd);
	add(effectiveProjectCwd(dir, cwd));
	return out;
}

/** True when `candidate` is any of the project folders in `aliases`. */
export function inProjectScope(candidate: string | undefined, aliases: readonly string[]): boolean {
	if (candidate === undefined || candidate.length === 0) return false;
	const key = projectKey(candidate);
	return aliases.some((alias) => projectKey(alias) === key);
}
