import { resolvePiRsiDataDir } from "../rsi-extension";
import { rsiRunConsolidate } from "../rsi-api";
import { effectiveRsiSettings, resolveRsiModelSpec } from "../rsi-config";
import { runImproveForProject } from "../rsi-improve-service";
import { retryPendingExperiences, writePendingReport } from "../rsi-maintenance";
import { openRsiCompletion } from "../rsi-runtime";
import type { ScheduledTask } from "./types";

/**
 * Headless RSI work for scheduled runs.
 *
 * A scheduled RSI task is deliberately *not* a chat: no session is created and
 * no prompt is sent, so a nightly consolidation costs nothing in tokens. The
 * three intents map one-to-one onto the manual buttons in the RSI settings
 * panel, which is what keeps the two paths honest.
 */

export interface RsiRunResult {
	ok: boolean;
	/** One line for the run history; English like every other run error. */
	summary: string;
	/** Structured numbers, shown in the run detail. */
	detail: Record<string, unknown>;
}
async function consolidate(dir: string, signal?: AbortSignal, sessionModel?: string): Promise<RsiRunResult> {
	if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("RSI consolidate aborted");
	const settings = effectiveRsiSettings(dir);
	const completion = await openRsiCompletion(resolveRsiModelSpec(settings, sessionModel));
	const result = await rsiRunConsolidate(dir, {
		config: settings.config,
		...(completion === undefined ? {} : { complete: completion.complete }),
		runRetire: true,
		runVerify: true,
	});
	const { plan, pending } = result;
	// A failed replay batch (no model, extraction errors) is a failed task:
	// always reporting ok:true kept `consecutiveFailures` at 0 and let a broken
	// nightly RSI task retry forever without the scheduler disarming it.
	const ok = pending.error === undefined && pending.attempted === pending.processed;
	return {
		ok,
		summary: `consolidated: ${plan.merges} merged, ${plan.archivedIds.length} archived, ${pending.kept} pending kept${
			result.retired ? `, ${result.retired.count} retired (stale)` : ""
		}${result.verified ? `, ${result.verified.checked} verified (${result.verified.retired.length} invalid)` : ""}${
			pending.error === undefined ? "" : `; pending replay failed: ${pending.error}`
		}${pending.attempted > pending.processed && pending.error === undefined ? `; ${pending.attempted - pending.processed} pending replay(s) failed` : ""}`,
		detail: {
			merges: plan.merges,
			archived: plan.archivedIds.length,
			revived: plan.revived.length,
			active: plan.active,
			pendingKept: pending.kept,
			modelAvailable: completion !== undefined,
			...(result.retired ? { retired: result.retired } : {}),
			...(result.verified ? { verified: result.verified } : {}),
		},
	};
}

async function extract(dir: string, signal?: AbortSignal, sessionModel?: string): Promise<RsiRunResult> {
	if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("RSI extract aborted");
	const settings = effectiveRsiSettings(dir);
	const completion = await openRsiCompletion(resolveRsiModelSpec(settings, sessionModel));
	const result = await retryPendingExperiences(dir, {
		...(completion === undefined ? {} : { complete: completion.complete }),
		config: settings.config,
		max: settings.maintenance.retryPendingMax,
	});
	const report = await writePendingReport(dir, result);
	const ok = result.error === undefined && result.processed === result.attempted;
	return {
		ok,
		summary: `extracted: ${result.processed}/${result.attempted} replayed, ${result.kept} kept${
			result.error === undefined ? "" : `; ${result.error}`
		}`,
		detail: { ...result, at: report.at, modelAvailable: completion !== undefined },
	};
}

/**
 * Whether a completed improve-round status counts as a successful task run.
 * A gate rejection or an authority denial is a measured decision; a skipped
 * round means another round holds the project claim. Only a run that stopped
 * early (error / aborted) is a task fault.
 */
export function isImproveDecisionStatus(status: string): boolean {
	return (
		status === "promoted" ||
		status === "rejected" ||
		status === "denied" ||
		status === "skipped" ||
		status === "proposal-only" ||
		status === "dry-run"
	);
}

async function improve(task: ScheduledTask, dir: string, signal?: AbortSignal, sessionModel?: string): Promise<RsiRunResult> {
	if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("RSI improve aborted");
	const outcome = await runImproveForProject({
		dir,
		cwd: task.cwd,
		...(task.rsiSkill === undefined || task.rsiSkill.length === 0 ? {} : { skill: task.rsiSkill }),
		...(sessionModel === undefined ? {} : { model: sessionModel }),
		...(signal === undefined ? {} : { signal }),
	});
	// A completed decision is a successful run for the scheduler: "rejected"
	// means the gate measured the proposal and declined it, which is negative
	// evidence, not a job fault. Treating it as failure spent five retries on an
	// unchanged round and then disarmed the task. Only an unfinished run fails;
	// "skipped" (another round holds the claim) is not a fault either.
	return {
		ok: outcome.ok || isImproveDecisionStatus(outcome.status),
		summary: `${outcome.status}: ${outcome.message}`,
		detail: {
			status: outcome.status,
			...(outcome.improvementId === undefined ? {} : { improvementId: outcome.improvementId }),
			...(outcome.report === undefined
				? {}
				: {
						gate: outcome.report.gate,
						summary: outcome.report.summary,
						errors: outcome.report.errors,
					}),
		},
	};
}

/** Runs the task's intent. Throws only for an intent the task should not carry. */
export async function runRsiTask(
	task: ScheduledTask,
	dataDir = resolvePiRsiDataDir({ env: process.env }),
	signal?: AbortSignal,
	sessionModel?: string,
): Promise<RsiRunResult> {
	switch (task.rsiIntent) {
		case "consolidate":
			return consolidate(dataDir, signal, sessionModel);
		case "extract":
			return extract(dataDir, signal, sessionModel);
		case "improve":
			return improve(task, dataDir, signal, sessionModel);
		default:
			throw new Error(`not an RSI task: ${String(task.rsiIntent)}`);
	}
}
