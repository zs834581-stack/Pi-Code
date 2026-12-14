/**
 * One canonical key per project directory.
 *
 * Auto-learn guardrails used to be keyed by rule id alone, which makes every
 * project share one cooldown: a session in project A consumes the window and a
 * session in project B is then skipped as "guardrail" — indistinguishable, from
 * the outside, from a rule that never fires. Anything that must be per-project
 * (cooldowns, daily budgets, observation cohorts) keys through here so two
 * spellings of the same directory, or the same directory on a case-insensitive
 * filesystem, are one project.
 */
import { resolve } from "node:path";

export function projectKey(cwd: string): string {
	const resolved = resolve(cwd.length === 0 ? "." : cwd);
	// Windows and macOS default to case-insensitive filesystems: `D:/Repo` and
	// `d:/repo` are the same project and must not get two budgets.
	return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}
