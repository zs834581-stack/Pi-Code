import { resolvePiRsiDataDir } from "../rsi-extension";
import { rsiRunConsolidate } from "../rsi-api";
import { effectiveRsiSettings } from "../rsi-config";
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
async function consolidate(dir: string): Promise<RsiRunResult> {
	const settings = effectiveRsiSettings(dir);
	const completion = await openRsiCompletion(settings.config.model);
	const result = await rsiRunConsolidate(dir, {
		config: settings.config,
		...(completion === undefined ? {} : { complete: completion.complete }),
		runRetire: true,
		runVerify: true,
	});
	const { plan, pending } = result;
	return {
		ok: true,
		summary: `consolidated: ${plan.merges} merged, ${plan.archivedIds.length} archived, ${pending.kept} pending kept${
			result.retired ? `, ${result.retired.count} retired (stale)` : ""
		}${result.verified ? `, ${result.verified.checked} verified (${result.verified.retired.length} invalid)` : ""}`,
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

async function extract(dir: string): Promise<RsiRunResult> {
	const settings = effectiveRsiSettings(dir);
	const completion = await openRsiCompletion(settings.config.model);
	const result = await retryPendingExperiences(dir, {
		...(completion === undefined ? {} : { complete: completion.complete }),
		config: settings.config,
		max: settings.maintenance.retryPendingMax,
	});
	const report = await writePendingReport(dir, result);
	return {
		ok: true,
		summary: `extracted: ${result.processed}/${result.attempted} replayed, ${result.kept} kept`,
		detail: { ...result, at: report.at, modelAvailable: completion !== undefined },
	};
}

async function improve(task: ScheduledTask, dir: string): Promise<RsiRunResult> {
	const outcome = await runImproveForProject({
		dir,
		cwd: task.cwd,
		...(task.rsiSkill === undefined || task.rsiSkill.length === 0 ? {} : { skill: task.rsiSkill }),
	});
	return {
		ok: outcome.ok,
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
export async function runRsiTask(task: ScheduledTask, dataDir = resolvePiRsiDataDir({ env: process.env })): Promise<RsiRunResult> {
	switch (task.rsiIntent) {
		case "consolidate":
			return consolidate(dataDir);
		case "extract":
			return extract(dataDir);
		case "improve":
			return improve(task, dataDir);
		default:
			throw new Error(`not an RSI task: ${String(task.rsiIntent)}`);
	}
}
