/**
 * RRSI — authority gate (fork glue).
 *
 * The proposer proposes, the selector judges, and this gate decides whether a
 * permanent write is *permitted*. It is deliberately independent of the gate:
 * `force` relaxes the vendored gate's case counts but can never relax evidence,
 * the declared surface, or the approval requirement.
 *
 * Every decision is written to an append-only audit file. The gate itself, the
 * audit file and the evidence ledger are outside the declared mutation surface,
 * so the loop cannot grant itself authority.
 */

import { appendFile, mkdir, readFile, readdir, rename, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { hashText } from "./pi-rsi/improve/skill-block.ts";
import { withStoreLock } from "./pi-rsi/lock.ts";
import { replaceFileAtomicSync } from "./atomic-file.ts";
import { restoreComponents } from "./rsi-harness-surface.ts";
import type { HarnessComponentSpec, HarnessSettings } from "./rsi-harness-surface.ts";

export const AUTHORITY_FILE = "authority.jsonl";
export const APPROVALS_DIR = "approvals";

export interface AuthorityEvidence {
	leakageOk: boolean;
	noiseOk: boolean;
	costOk: boolean;
	editsOk: boolean;
	guardrailOk: boolean;
}

export interface AuthorityRequest {
	improvementId: string;
	components: readonly string[];
	gateReason: string;
	evidence: AuthorityEvidence;
	backupReady: boolean;
	/** Present only to prove a force override cannot bypass the gate. */
	force?: boolean;
}

export interface AuditEntry {
	auditId: string;
	createdAt: string;
	action: "grant" | "deny" | "rollback";
	improvementId: string;
	components: string[];
	reason: string;
	evidence?: AuthorityEvidence;
}

export interface AuthorityDecision {
	allowed: boolean;
	reason: string;
	auditId: string;
}

function auditId(): string {
	return `auth-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function readAudit(dir: string): Promise<AuditEntry[]> {
	let text: string;
	try {
		text = await readFile(join(dir, AUTHORITY_FILE), "utf8");
	} catch (error) {
		// Only a missing file is an empty audit. Treating EACCES as empty made the
		// replay-protection check pass and let one improvement id be granted twice.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw new Error(`audit unreadable: ${error instanceof Error ? error.message : String(error)}`);
	}
	const entries: AuditEntry[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (line.trim().length === 0) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (typeof value === "object" && value !== null) entries.push(value as AuditEntry);
		} catch {
			// ignore a torn append
		}
	}
	return entries;
}

async function recordAudit(dir: string, entry: AuditEntry): Promise<void> {
	await mkdir(dir, { recursive: true });
	const path = join(dir, AUTHORITY_FILE);
	let prefix = "";
	try {
		const current = await readFile(path, "utf8");
		if (current.length > 0 && !current.endsWith("\n")) prefix = "\n";
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	await appendFile(path, `${prefix}${JSON.stringify(entry)}\n`, "utf8");
}

/**
 * Consume one approval token for `review` mode.
 *
 * An improvement id is generated per run, so approving a *past* id could never
 * let the next run through — review mode would deadlock the loop forever.
 * Approval is therefore a pre-authorization: any unused `.approved` file grants
 * exactly one future write and is atomically renamed to `.consumed`.
 * An exact `<improvementId>.approved` file is still honoured for compatibility.
 */
export async function consumeApproval(dir: string, improvementId: string): Promise<boolean> {
	const folder = join(dir, APPROVALS_DIR);
	const exact = join(folder, `${improvementId}.approved`);
	try {
		if ((await stat(exact)).isFile()) {
			await rename(exact, `${exact}.consumed`);
			return true;
		}
	} catch {
		// no exact approval (or already consumed)
	}
	let names: string[];
	try {
		names = await readdir(folder);
	} catch {
		return false;
	}
	for (const name of names.filter((entry) => entry.endsWith(".approved")).sort()) {
		const path = join(folder, name);
		try {
			await rename(path, `${path}.consumed`);
			return true;
		} catch {
			// another run consumed it first
		}
	}
	return false;
}

export async function authorize(
	dir: string,
	request: AuthorityRequest,
	settings: HarnessSettings,
): Promise<AuthorityDecision> {
	const id = auditId();
	const createdAt = new Date().toISOString();
	const base = {
		auditId: id,
		createdAt,
		improvementId: request.improvementId,
		components: [...request.components],
		evidence: request.evidence,
	};
	const deny = async (reason: string): Promise<AuthorityDecision> => {
		await recordAudit(dir, { ...base, action: "deny", reason });
		return { allowed: false, reason, auditId: id };
	};

	if (settings.authority.mode === "deny") return deny("authority mode is deny");
	if (request.components.length === 0) return deny("no declared components");
	if (!request.backupReady) return deny("no rollback backup was taken");
	const failed = Object.entries(request.evidence)
		.filter(([, ok]) => ok !== true)
		.map(([key]) => key);
	if (failed.length > 0) return deny(`evidence incomplete: ${failed.join(", ")}`);
	// `force` only relaxes the vendored gate's case counts. Evidence checks above
	// are unconditional, so a forced run still cannot pass with failing evidence.

	let audit: AuditEntry[];
	try {
		audit = await readAudit(dir);
	} catch (error) {
		// Fail closed: without the audit trail the replay-protection check cannot
		// run, and a lost grant record must not become one extra permission.
		return { allowed: false, reason: error instanceof Error ? error.message : String(error), auditId: id };
	}
	if (audit.some((entry) => entry.action === "grant" && entry.improvementId === request.improvementId)) {
		return deny("duplicate promotion id (replay protection)");
	}

	if (settings.authority.mode === "review") {
		const approved = await consumeApproval(dir, request.improvementId);
		if (!approved) return deny(`review required: no approval token in ${APPROVALS_DIR}/ (approve the next write from settings)`);
	}

	const reason = `granted: ${request.gateReason}${request.force === true ? " (force affected gate counts only)" : ""}`;
	await recordAudit(dir, { ...base, action: "grant", reason });
	return { allowed: true, reason, auditId: id };
}

/** Continuity: a promoted run must still carry its backups and applied record. */
export async function verifyContinuity(
	dir: string,
	improvementId: string,
): Promise<{ ok: boolean; reason: string }> {
	const root = join(dir, "improvements", improvementId);
	try {
		const backups = await readdir(join(root, "backup"));
		if (backups.length === 0) return { ok: false, reason: "no component backups" };
		await stat(join(root, "applied.json"));
		return { ok: true, reason: `${backups.length} component backup(s) and applied.json present` };
	} catch {
		return { ok: false, reason: "missing backup directory or applied.json" };
	}
}

/** Rollback one promoted run to the exact bytes captured before the write. */
export async function rollbackHarnessImprovement(options: {
	dir: string;
	improvementId: string;
	specs: readonly HarnessComponentSpec[];
	reason?: string;
}): Promise<{ ok: boolean; reason: string }> {
	try {
		// Cross-session settlement can select the same live run before the
		// `rolledBack` marker is visible. Serializing the restore + the marker
		// re-check makes the loser a no-op instead of a second restore and a
		// duplicate audit row.
		return await withStoreLock(options.dir, () => rollbackHarnessImprovementLocked(options));
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

async function rollbackHarnessImprovementLocked(options: {
	dir: string;
	improvementId: string;
	specs: readonly HarnessComponentSpec[];
	reason?: string;
}): Promise<{ ok: boolean; reason: string }> {
	const root = join(options.dir, "improvements", options.improvementId);
	try {
		// Keep the original applied record (id, components, score, gate,
		// authority) and add the rollback marker: replacing it with a bare
		// {rolledBack:true} erased the audit trail of what was applied.
		const appliedPath = join(root, "applied.json");
		let previous: Record<string, unknown> = {};
		try {
			const parsed: unknown = JSON.parse(await readFile(appliedPath, "utf8"));
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				previous = parsed as Record<string, unknown>;
			}
		} catch {
			// Keep the rollback record even when the original cannot be read.
		}
		// A run already rolled back is a settled fact: restoring its backup again
		// would overwrite bytes a later promotion may own and append a second
		// rollback audit for one fact.
		if (previous.rolledBack === true || typeof previous.rolledBackAt === "string") {
			return { ok: false, reason: `already rolled back: ${options.improvementId}` };
		}
		// Restore only the components this run actually wrote. Reverting every
		// declared component also reverted unrelated edits made after the
		// promotion, which is not a rollback of this improvement.
		const recorded = appliedComponents(previous.components);
		const specsById = new Map(options.specs.map((spec) => [spec.id, spec]));
		const targets: Array<{ spec: HarnessComponentSpec; expected?: string }> = [];
		for (const entry of recorded) {
			const spec = specsById.get(entry.id);
			// Prefer the path recorded at promotion time. Resolving it from the
			// current config could restore the old bytes into a different file (the
			// component moved) or into another project's file (specs come from cwd).
			const path = entry.path ?? spec?.path;
			if (path === undefined) continue;
			targets.push({
				spec: spec === undefined
					? { id: entry.id, kind: "skill", path, root: dirname(path), mode: "whole-file", allowKeys: [] }
					: { ...spec, path },
				...(entry.hash === undefined ? {} : { expected: entry.hash }),
			});
		}
		if (recorded.length === 0) targets.push(...options.specs.map((spec) => ({ spec })));
		if (targets.length === 0) {
			return { ok: false, reason: "applied record names no restorable component" };
		}
		// Contiguity: a rollback restores the bytes captured *before* the
		// promotion, so it is only a rollback while the file still carries the
		// promoted bytes. The legacy pipeline has always refused a chained edit
		// ("skill changed since apply"); without the same test here, a hand edit
		// made after the round was silently erased by the next automatic revert.
		const drift: string[] = [];
		for (const target of targets) {
			if (target.expected === undefined) continue;
			const current = await readFile(target.spec.path, "utf8").catch(() => "");
			if (hashText(current) !== target.expected) drift.push(`${target.spec.id} (${target.spec.path})`);
		}
		if (drift.length > 0) {
			return {
				ok: false,
				reason: `refusing to roll back: ${drift.join(", ")} changed after this promotion; re-promote the intended version or restore the file by hand first`,
			};
		}
		const records = await Promise.all(
			targets.map(async ({ spec }) => ({
				spec,
				text: await readFile(join(root, "backup", `${spec.id}.backup`), "utf8"),
			})),
		);
		await restoreComponents(records);
		// Same reason as the promotion write: a reader may hold this file while the
		// rollback marks it, and a truncated record would erase the audit trail of
		// what was applied instead of just adding `rolledBack`.
		replaceFileAtomicSync(
			appliedPath,
			`${JSON.stringify({ ...previous, rolledBack: true, rolledBackAt: new Date().toISOString() }, null, 2)}\n`,
		);
		const reason = options.reason ?? "manual rollback";
		await recordAudit(options.dir, {
			auditId: auditId(),
			createdAt: new Date().toISOString(),
			action: "rollback",
			improvementId: options.improvementId,
			components: targets.map((target) => target.spec.id),
			reason,
		});
		return { ok: true, reason };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

interface AppliedComponent {
	id: string;
	path?: string;
	/** Whole-file hash written at promotion time; absent in hand-made records. */
	hash?: string;
}

/**
 * Components from applied.json: strings in older records, `{id, path}` today.
 * The recorded path is kept so a rollback writes back to the file that was
 * actually promoted, not to whatever the current config resolves to.
 */
function appliedComponents(value: unknown): AppliedComponent[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const out: AppliedComponent[] = [];
	for (const entry of value) {
		if (typeof entry === "string" && entry.length > 0) {
			if (!seen.has(entry)) {
				seen.add(entry);
				out.push({ id: entry });
			}
			continue;
		}
		if (typeof entry !== "object" || entry === null) continue;
		const id = (entry as { id?: unknown }).id;
		if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue;
		const raw = (entry as { path?: unknown }).path;
		const path = typeof raw === "string" && isAbsolute(raw) && !raw.split(/[\\/]/).includes("..")
			? raw
			: undefined;
		const rawHash = (entry as { hash?: unknown }).hash;
		const hash = typeof rawHash === "string" && /^[0-9a-f]{64}$/i.test(rawHash) ? rawHash : undefined;
		seen.add(id);
		out.push({ id, ...(path === undefined ? {} : { path }), ...(hash === undefined ? {} : { hash }) });
	}
	return out;
}
