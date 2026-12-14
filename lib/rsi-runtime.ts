import { createModelRuntimeWithExtensions } from "./model-runtime";
import { completeRsiText, pickRsiModel, type RsiModel } from "./rsi-completion";
import type { PendingReplayComplete } from "./rsi-maintenance";

/**
 * One model runtime plus the model the RSI helper functions should call.
 *
 * Extraction replays and judging all need short, cheap completions, so they
 * share this shape instead of each opening the runtime themselves. Returns
 * `undefined` when no model is configured — every caller degrades to a
 * deterministic path rather than failing the whole operation.
 */
export interface RsiCompletion {
	runtime: Awaited<ReturnType<typeof createModelRuntimeWithExtensions>>;
	model: RsiModel;
	complete: PendingReplayComplete;
}

export async function openRsiCompletion(spec?: string): Promise<RsiCompletion | undefined> {
	const runtime = await createModelRuntimeWithExtensions();
	const model = await pickRsiModel(runtime, spec);
	if (model === undefined) return undefined;
	return {
		runtime,
		model,
		complete: (request) => completeRsiText(runtime, model, request),
	};
}
