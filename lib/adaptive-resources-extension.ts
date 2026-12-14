import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_SKILLS,
	filterSuperpowersBootstrap,
	gatePluginTools,
	selectSkillsForPrompt,
	selectToolsForPrompt,
} from "./adaptive-resources.ts";

export const ADAPTIVE_RESOURCES_EXTENSION_NAME = "pi-web-adaptive-resources";

export interface AdaptiveResourcesOptions {
	/** Cap on skills surfaced per turn. Defaults to DEFAULT_MAX_SKILLS. */
	maxSkills?: number;
	/**
	 * Whether the whole feature is active. Read on every run so a future
	 * settings toggle can disable it without a session reload.
	 */
	isEnabled?: () => boolean;
}

/**
 * Inline extension that keeps the system prompt lean:
 *   - before_agent_start: narrow the visible skill list and the active tools
 *     (every built-in and manually installed plugin tool) to what the current
 *     prompt actually calls for;
 *   - context: strip the superpowers bootstrap unless the task is coding-ish.
 *
 * Both handlers derive everything from the latest user prompt, so a task that
 * finishes and is followed by an unrelated turn automatically "closes" the
 * resources it used — no cleanup hook, no state written anywhere.
 *
 * Registered only for normal Pi Web project sessions. Subagents keep their own
 * explicit skill/extension profiles; chat-only sessions load no skills; the
 * provider package is never touched so login/model selection stays intact.
 */
export function createAdaptiveResourcesExtension(
	options: AdaptiveResourcesOptions = {},
): InlineExtension {
	const maxSkills = options.maxSkills ?? DEFAULT_MAX_SKILLS;
	const isEnabled = options.isEnabled ?? (() => true);
	// The `context` event has no prompt field; remember the last user prompt
	// seen by before_agent_start (runs earlier in the same request).
	let lastPrompt = "";

	return {
		name: ADAPTIVE_RESOURCES_EXTENSION_NAME,
		hidden: true,
		factory: (pi) => {
			pi.on("before_agent_start", (event) => {
				const prompt = event.messageType === "user" ? event.prompt : "";
				lastPrompt = prompt;
				if (!isEnabled() || event.messageType !== "user") return undefined;

				const options_ = event.systemPromptOptions;
				options_.skills = selectSkillsForPrompt(options_.skills, { prompt, maxSkills });
				// Curated web rules first, then the generic package-tool gate so
				// built-in and manually installed plugins follow the same policy.
				const narrowed = selectToolsForPrompt(options_.selectedTools, prompt);
				options_.selectedTools = gatePluginTools(narrowed, prompt, pi.getAllTools());
				return undefined;
			});

			pi.on("context", (event) => {
				if (!isEnabled() || lastPrompt.length === 0) return undefined;
				const filtered = filterSuperpowersBootstrap(event.messages, lastPrompt);
				if (filtered.length === event.messages.length) return undefined;
				return { messages: filtered };
			});
		},
	};
}
