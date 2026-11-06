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

import { appendFile, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
	} catch {
		return [];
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
	await appendFile(join(dir, AUTHORITY_FILE), `${JSON.stringify(entry)}\n`, "utf8");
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

	const audit = await readAudit(dir);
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
	const root = join(options.dir, "improvements", options.improvementId);
	try {
		const records = await Promise.all(
			options.specs.map(async (spec) => ({
				spec,
				text: await readFile(join(root, "backup", `${spec.id}.backup`), "utf8"),
			})),
		);
		await restoreComponents(records);
		await writeFile(
			join(root, "applied.json"),
			`${JSON.stringify({ rolledBack: true, at: new Date().toISOString() }, null, 2)}\n`,
			"utf8",
		);
		const reason = options.reason ?? "manual rollback";
		await recordAudit(options.dir, {
			auditId: auditId(),
			createdAt: new Date().toISOString(),
			action: "rollback",
			improvementId: options.improvementId,
			components: options.specs.map((spec) => spec.id),
			reason,
		});
		return { ok: true, reason };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}
