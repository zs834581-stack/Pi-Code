/**
 * Experience → component routing.
 *
 * The improvement loop edits several components (a project skill, the recall
 * prompt) and the experience store is one flat list. Without a rule, the only
 * thing the proposer can do is read the top-N lessons and try to fit them wherever
 * it is currently editing, which is how a lesson about `npm run typecheck` ends up
 * in a prompt about tone.
 *
 * Routing is a heuristic, not a measurement: it only decides *where* a lesson is
 * offered for consideration, and every resulting edit still has to survive replay,
 * the seven regularizers and the authority gate. Tags are the strongest signal a
 * stored experience carries, so they drive the decision; kind is the fallback.
 */
import type { Experience } from "./pi-rsi/types.ts";

export interface RoutableComponent {
	id: string;
	kind: string;
}

/** Tags that describe how the agent should talk or recall, not what it should do. */
const PROMPT_TAGS = new Set(["prompt", "recall", "style", "tone", "format", "wording", "language"]);
/** Tags that describe a standing convention rather than a one-off procedure. */
const RULE_TAGS = new Set(["rule", "rules", "convention", "policy", "standard", "preference", "coding-style"]);
/** Tags that describe a procedure the agent must execute. */
const SKILL_TAGS = new Set([
	"build",
	"command",
	"test",
	"verify",
	"verification",
	"tool",
	"workflow",
	"procedure",
	"deploy",
	"lint",
	"typecheck",
]);

/**
 * Component kinds in this repo are `skill`, `project-rules` and `recall-prompt`,
 * so a literal "prompt" lookup would never match. Match the role, not the string.
 */
function isPrompt(component: RoutableComponent): boolean {
	return /prompt/i.test(component.kind) || /prompt/i.test(component.id);
}

function isSkill(component: RoutableComponent): boolean {
	return /skill/i.test(component.kind) || /skill/i.test(component.id);
}

function isRules(component: RoutableComponent): boolean {
	return /rules|agents|instruction|policy/i.test(component.kind) || /rules|agents|instruction|policy/i.test(component.id);
}

function firstComponent(components: readonly RoutableComponent[], pick: (component: RoutableComponent) => boolean): string | undefined {
	return components.find(pick)?.id;
}

/**
 * Which component a lesson should be offered to.
 *
 * `undefined` means "no component takes this" rather than "the skill": a prompt
 * lesson in a workspace without a prompt component is not silently rewritten into
 * the skill, because that is the misrouting this rule exists to prevent.
 *
 * A convention is not a procedure. Before this rule existed every procedural
 * lesson went to the skill and every other one to the prompt, so a standing rule
 * ("never edit generated files") could only be expressed as a step or as a tone
 * hint — neither of which the next agent can enforce.
 */
export function routeExperience(
	experience: Pick<Experience, "kind" | "tags">,
	components: readonly RoutableComponent[],
): string | undefined {
	const tags = experience.tags.map((tag) => tag.toLowerCase());
	const wantsPrompt = tags.some((tag) => PROMPT_TAGS.has(tag));
	const wantsSkill = tags.some((tag) => SKILL_TAGS.has(tag));
	const wantsRule = tags.some((tag) => RULE_TAGS.has(tag));
	// A tag naming the procedure wins over a tag naming the register: "verify" in a
	// lesson with a "format" tag is still a procedure.
	if (wantsSkill) return firstComponent(components, isSkill) ?? firstComponent(components, isPrompt);
	if (wantsRule) return firstComponent(components, isRules) ?? firstComponent(components, isSkill);
	if (wantsPrompt) return firstComponent(components, isPrompt) ?? firstComponent(components, isSkill);
	if (experience.kind === "fact") return firstComponent(components, isSkill);
	return firstComponent(components, isSkill) ?? firstComponent(components, isPrompt);
}

export interface ExperienceContextOptions {
	limit?: number;
	/** Characters of trigger/action kept per lesson. */
	excerpt?: number;
	/**
	 * `experienceId → skill version` already landed in this component.
	 *
	 * A graduated lesson is the component's own text, so offering it first only
	 * invites duplication. It stays visible — deleting it from the window would
	 * also delete the citation the loop uses to credit it — but it sorts after
	 * every unapplied lesson.
	 */
	settled?: ReadonlyMap<string, number>;
}

/**
 * The proposer's window onto the experience store.
 *
 * Deliberately small and cited: each line carries the id the proposal is expected
 * to reference, so a promoted change can be traced back to the lesson that
 * informed it. Marked unmeasured because that is what it is — the loop has not
 * scored any of these yet.
 *
 * The shape follows the target. A skill is a set of executable procedures, a
 * rules file is a set of imperatives, and a recall prompt is a few words the
 * model reads before it starts. Offering all three the same "When: … | Do: …"
 * line taught the proposer to paste procedure prose into a tone prompt — the
 * lesson was right and the form was wrong. Only the framing differs; the id and
 * the citation rule are identical, so attribution still joins on one key.
 */
/**
 * The lessons actually offered to one component: routed, weighted, settled-last
 * and limited exactly as `experienceContext` renders them. Exported so the
 * harness can derive which lessons were injected into a component by code
 * instead of relying on the proposer to cite them in prose.
 */
export function routedExperiences(
	experiences: readonly Experience[],
	components: readonly RoutableComponent[],
	componentId: string,
	options: Pick<ExperienceContextOptions, "limit" | "settled"> = {},
): Experience[] {
	const limit = Math.max(0, options.limit ?? 4);
	if (limit === 0) return [];
	const landed = (id: string): number | undefined => options.settled?.get(id);
	return experiences
		.filter((experience) => experience.weight > 0)
		.filter((experience) => routeExperience(experience, components) === componentId)
		.sort(
			(left, right) =>
				// 0 = not yet in the component, 1 = already there.
				Number(landed(left.id) !== undefined) - Number(landed(right.id) !== undefined) ||
				right.weight - left.weight ||
				right.updatedAt.localeCompare(left.updatedAt),
		)
		.slice(0, limit);
}

export function experienceContext(
	experiences: readonly Experience[],
	components: readonly RoutableComponent[],
	componentId: string,
	options: ExperienceContextOptions = {},
): string {
	const limit = Math.max(0, options.limit ?? 4);
	if (limit === 0) return "";
	const excerpt = Math.max(40, options.excerpt ?? 320);
	const landed = (id: string): number | undefined => options.settled?.get(id);
	const routed = routedExperiences(experiences, components, componentId, options);
	if (routed.length === 0) return "";
	const kind = renderKind(components.find((component) => component.id === componentId));
	const frame = FRAMES[kind];
	return [
		frame.header,
		...routed.map((experience) => {
			const version = landed(experience.id);
			const note = version === undefined ? "" : ` | already in this component at v${version}`;
			return `${frame.render(experience, excerpt, note)}`;
		}),
		frame.cite,
	].join("\n");
}

type RenderKind = "skill" | "rules" | "prompt" | "default";

function renderKind(component: RoutableComponent | undefined): RenderKind {
	if (component === undefined) return "default";
	if (/skill/i.test(component.kind) || /skill/i.test(component.id)) return "skill";
	if (/rules|agents|instruction/i.test(component.kind) || /rules|agents|instruction/i.test(component.id)) return "rules";
	if (isPrompt(component)) return "prompt";
	return "default";
}

const CITE = "Cite any lesson you rely on as `evidence: experience:<id>`; an uncited lesson earns nothing and a cited one is checked against the store.";

const FRAMES: Record<
	RenderKind,
	{
		header: string;
		cite: string;
		render: (experience: Experience, excerpt: number, note: string) => string;
	}
> = {
	skill: {
		header: "Recalled practices (unmeasured — none of these has been scored here). Write the ones you use as steps an agent can execute:",
		cite: `Each step must stand on its own. ${CITE}`,
		render: (experience, excerpt, note) =>
			`- ${experience.id} — Do: ${clip(text(experience.action) || text(experience.trigger), excerpt)} | When: ${clip(text(experience.trigger), excerpt)}${text(experience.bounds).trim().length > 0 ? ` | Only: ${clip(experience.bounds, excerpt)}` : ""}${note}`,
	},
	rules: {
		header: "Recalled rules (unmeasured — none of these has been scored here). Express the ones you rely on as imperatives that apply to every change in this repository:",
		cite: `State the rule, not the episode that produced it. ${CITE}`,
		render: (experience, excerpt, note) =>
			`- ${experience.id} — Rule: ${clip(text(experience.action) || text(experience.trigger), excerpt)}${text(experience.bounds).trim().length > 0 ? ` | Exception: ${clip(experience.bounds, excerpt)}` : ""}${note}`,
	},
	prompt: {
		header: "Recalled recall hints (unmeasured — none of these has been scored here). These are read before the model starts, so keep every line short and behavioural:",
		cite: `A hint is a few words of instruction, not a procedure or a citation of one. ${CITE}`,
		render: (experience, excerpt, note) =>
			`- ${experience.id}: ${clip(text(experience.trigger), excerpt)}${text(experience.action).trim().length > 0 ? ` → ${clip(experience.action, excerpt)}` : ""}${note}`,
	},
	default: {
		header: "Recalled experiences (unmeasured — none of these has been scored here):",
		cite: CITE,
		render: (experience, excerpt, note) =>
			`- ${experience.id} — When: ${clip(text(experience.trigger), excerpt)}${text(experience.action).trim().length > 0 ? ` | Do: ${clip(experience.action, excerpt)}` : ""}${note}`,
	},
};

/** Experience fields are required by the type but come from parsed JSONL. */
function text(value: string | undefined): string {
	return value ?? "";
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}
