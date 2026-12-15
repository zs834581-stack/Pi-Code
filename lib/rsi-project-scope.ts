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
import { effectiveSkillCwd, readRsiFileConfig } from "./rsi-config.ts";
import { projectKey } from "./rsi-project-key.ts";

/** The project folder a writing round records: `skillCwd` when configured, else `cwd`. */
export function effectiveProjectCwd(dir: string, cwd: string): string {
	try {
		return effectiveSkillCwd(cwd, readRsiFileConfig(dir));
	} catch {
		return cwd;
	}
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
