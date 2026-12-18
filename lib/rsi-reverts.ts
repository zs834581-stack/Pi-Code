/**
 * Versions the world rejected, and the guard that keeps them from coming back.
 *
 * `rsi-regression` restores a skill after two real sessions fail with one of its
 * lessons penalised. That fixes the file, but not the loop: the lessons it
 * carried are released again, the proposer reads the same evidence, and the most
 * likely next proposal is the text that was just rolled back. A round that
 * re-promotes identical bytes would keep spending replay budget to relearn the
 * same rejection.
 *
 * This sidecar is the memory of that refusal. It is deliberately separate from
 * both `rsi-regression` (which writes it) and `rsi-harness-improve` (which reads
 * it) so neither has to import the other — the judge and the player stay apart.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { projectKey } from "./rsi-project-key.ts";

/** Sidecar of versions the world rejected, read by the re-promotion guard. */
export const REVERTS_FILE = "reverts.jsonl";

/**
 * How long rejected bytes stay refused.
 *
 * The loop's proposer regenerates from the same lessons, so the round after a
 * rollback is exactly when the same text would come back. A week is long enough
 * to break that same-day loop and short enough that a genuinely fixed workspace
 * (new dependency, corrected contract) can try again.
 */
export const RE_PROMOTION_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

export interface RevertRecord {
	at: string;
	/**
	 * Component key the refusal is scoped to: the skill folder (the same key
	 * `reuse.jsonl` uses) for a skill component, the component id otherwise
	 * (`recall-prompt`). A prompt promotion has no folder, and scoping by folder
	 * would have left its rejected bytes free to return.
	 */
	skill: string;
	improvementId: string;
	/** Hash of the bytes the promotion wrote; identical bytes are refused. */
	hash: string;
	/**
	 * Project the rejection came from. Project-local components (skill,
	 * project-rules, context, subagent) are refused only in the same project;
	 * shared components (recall-prompt / tool-policy in the RSI dir) omit this
	 * because every project loads those bytes. Legacy records omit it too.
	 */
	cwd?: string;
}

export async function recordRevert(dir: string, record: RevertRecord): Promise<void> {
	await mkdir(dir, { recursive: true });
	await appendFile(join(dir, REVERTS_FILE), `${JSON.stringify(record)}\n`, "utf8");
}

export async function readReverts(dir: string): Promise<RevertRecord[]> {
	const text = await readFile(join(dir, REVERTS_FILE), "utf8").catch(() => "");
	const records: RevertRecord[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const value = JSON.parse(trimmed) as Partial<RevertRecord>;
			if (typeof value.skill !== "string" || typeof value.hash !== "string") continue;
			records.push({
				at: typeof value.at === "string" ? value.at : "",
				skill: value.skill,
				improvementId: typeof value.improvementId === "string" ? value.improvementId : "",
				hash: value.hash,
				...(typeof value.cwd === "string" && value.cwd.length > 0 ? { cwd: value.cwd } : {}),
			});
		} catch {
			// Torn line: keep the rest.
		}
	}
	return records;
}

/**
 * The revert that should stop this write, if any.
 *
 * Bytes must match exactly: a different body is a different experiment and is
 * allowed to run. The skill name must match too — the same text in another
 * project's skill carries no evidence about this one.
 */
export function revertWithin(
	records: readonly RevertRecord[],
	input: { skill: string; hash: string; cwd?: string; now?: Date; windowMs?: number },
): RevertRecord | undefined {
	const now = (input.now ?? new Date()).getTime();
	const windowMs = input.windowMs ?? RE_PROMOTION_COOLDOWN_MS;
	const inputKey = input.cwd === undefined ? undefined : projectKey(input.cwd);
	return records.find((record) => {
		if (record.skill !== input.skill || record.hash !== input.hash) return false;
		// A project-local rejection is evidence about that project only: the same
		// bytes in another workspace's own skill/rules were never rejected there.
		// An input without a cwd cannot prove it is that project, so it must not
		// match a project-scoped record either.
		if (record.cwd !== undefined && (inputKey === undefined || projectKey(record.cwd) !== inputKey)) return false;
		const at = Date.parse(record.at);
		// An unparseable timestamp is treated as fresh: refusing is the safe side.
		return Number.isNaN(at) || now - at < windowMs;
	});
}
