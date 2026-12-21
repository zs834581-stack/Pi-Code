import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { EvalTask } from "./pi-rsi/improve/types.ts";
import type { Experience } from "./pi-rsi/types.ts";
import { listAllSessions, openSessionManager } from "./session-reader.ts";
import type { SessionInfo } from "./types.ts";
import { readEvalStore, solidifySessionIntoEvalDetailed } from "./rsi-eval-ingest.ts";
import { checkCarriesNecessity, checkIsSpecific, isStableFlip, recordExperienceProvenance } from "./rsi-eval-provenance.ts";
import { readExperienceSources, type ExperienceSource } from "./rsi-experience-source.ts";
import { experienceUsageRegex } from "./rsi-experience-usage.ts";
import { readRecallEvents, type RecallEvent } from "./rsi-recall-log.ts";

/**
 * Turns a stored experience into an eval case — without letting it grade itself.
 *
 * The store already records where a lesson came from in prose (`trigger`), but
 * nothing in the pipeline ever turned that into a measurable scenario, so
 * `recordExperienceProvenance` had no producer and the experience→case edge
 * stayed empty by construction. This module closes that edge, with one rule
 * that is not negotiable:
 *
 *   the case derived from an experience may **never** be the case that
 *   verifies it.
 *
 * The derived case is written as `train` and the binding is recorded in
 * `contracts/experience-cases.jsonl`. Only a *different* case that also passes
 * lets `recordExperienceProvenance` issue an `experience` provenance record,
 * and only that record can later promote the case to `gate` (as a regression
 * guard, not as a win). A lesson that only its own session confirms therefore
 * stays inert — which is the intended outcome, not a bug.
 */

export const EXPERIENCE_BINDINGS_FILE = join("contracts", "experience-cases.jsonl");

export interface ExperienceCaseBinding {
	taskId: string;
	experienceId: string;
	sourceSessionId: string;
	/** Prompt the case asks; kept so a rebuild can spot a stale binding. */
	prompt: string;
	derivedAt: string;
	/** How the session was linked: `memory`, `adoption` or `match`. */
	via?: ExperienceCaseVia;
}

/** Where the session→lesson link came from. Only `match` is a guess. */
export type ExperienceCaseVia = "memory" | "adoption" | "match";

export interface DeriveResult {
	created: Array<{ taskId: string; experienceId: string; sessionId: string; via: ExperienceCaseVia }>;
	skipped: Array<{ experienceId: string; reason: string }>;
}

const STOPWORDS = new Set([
	"the", "and", "for", "with", "this", "that", "from", "into", "when", "then",
	"should", "must", "use", "using", "not", "but", "you", "your", "are", "was",
	"were", "have", "has", "had", "will", "would", "can", "could", "does", "did",
]);

/** Latin words plus CJK bigrams: triggers are short and often Chinese. */
export function scenarioTokens(text: string): Set<string> {
	const lower = text.toLowerCase();
	const tokens = new Set<string>();
	for (const word of lower.match(/[a-z0-9][a-z0-9._-]{2,}/g) ?? []) {
		if (!STOPWORDS.has(word)) tokens.add(word);
	}
	for (const run of lower.match(/[\u4e00-\u9fa5]+/g) ?? []) {
		if (run.length <= 2) tokens.add(run);
		else for (let index = 0; index + 1 < run.length; index += 1) tokens.add(run.slice(index, index + 2));
	}
	return tokens;
}

/** Coverage of the smaller side; 0 when either side is empty. */
export function scenarioOverlap(left: string, right: string): { shared: number; score: number } {
	const a = scenarioTokens(left);
	const b = scenarioTokens(right);
	if (a.size === 0 || b.size === 0) return { shared: 0, score: 0 };
	let shared = 0;
	for (const token of a) if (b.has(token)) shared += 1;
	return { shared, score: shared / Math.min(a.size, b.size) };
}

/**
 * What a session is "about", for matching purposes.
 *
 * The opening question is not enough: a stored trigger is usually an abstract
 * lesson ("node -e with heredocs fails on Windows"), while the session opens
 * with a project question. The failure it describes lives in the user turns, so
 * the window covers the first few of them and stays bounded.
 */
export function sessionScenarioText(session: SessionInfo, maxChars = 4000): string {
	let text = session.firstMessage ?? "";
	if (session.path === undefined || text.length >= maxChars) return text.slice(0, maxChars);
	try {
		const entries = openSessionManager(session.path).getEntries() as unknown as Array<Record<string, unknown>>;
		for (const entry of entries.slice(0, 400)) {
			if (entry.type !== "message") continue;
			const message = (entry.message ?? entry) as Record<string, unknown>;
			if (message.role !== "user") continue;
			const content = message.content;
			if (typeof content === "string") text += ` ${content}`;
			else if (Array.isArray(content)) {
				for (const part of content) {
					const block = part as Record<string, unknown>;
					if (block.type === "text" && typeof block.text === "string") text += ` ${block.text}`;
				}
			}
			if (text.length >= maxChars) break;
		}
	} catch {
		// An unreadable transcript leaves the opening question, which is still a
		// legitimate (if weaker) signal.
	}
	return text.slice(0, maxChars);
}

function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function sameWorkspace(left: string, right: string): boolean {
	return normalizePath(left) === normalizePath(right);
}

/**
 * Is the session's opening question a task worth solidifying into an eval case?
 *
 * Adoption used to link any session that once injected the lesson, including a
 * greeting whose reply became a model_rubric case (`prompt: "hello"`). Such a
 * case consumes replay budget and can never be load-bearing, so every source
 * needs a minimal substantive opening before it becomes a case.
 */
export function hasSubstantiveOpening(session: Pick<SessionInfo, "firstMessage">): boolean {
	const text = (session.firstMessage ?? "").replace(/\s+/g, " ").trim();
	if (text.length < 8 || text === "(no messages)") return false;
	return scenarioTokens(text).size >= 2;
}

export async function readExperienceBindings(dir: string): Promise<ExperienceCaseBinding[]> {
	let text: string;
	try {
		text = await readFile(join(dir, EXPERIENCE_BINDINGS_FILE), "utf8");
	} catch {
		return [];
	}
	const bindings: ExperienceCaseBinding[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const parsed = JSON.parse(trimmed) as Partial<ExperienceCaseBinding>;
			if (
				typeof parsed.taskId === "string" &&
				typeof parsed.experienceId === "string" &&
				typeof parsed.sourceSessionId === "string"
			) {
				const prompt = typeof parsed.prompt === "string" ? parsed.prompt : "";
				// Bindings written before `hasSubstantiveOpening` existed can carry a
				// greeting ("hello") as their prompt. Ignore them on read so they stop
				// consuming a budget slot, and so derivation may bind that lesson to a
				// real session instead of treating it as already covered.
				if (!hasSubstantiveOpening({ firstMessage: prompt })) continue;
				bindings.push({
					taskId: parsed.taskId,
					experienceId: parsed.experienceId,
					sourceSessionId: parsed.sourceSessionId,
					prompt,
					derivedAt: typeof parsed.derivedAt === "string" ? parsed.derivedAt : "",
					...(parsed.via === "memory" || parsed.via === "adoption" || parsed.via === "match" ? { via: parsed.via } : {}),
				});
			}
		} catch {
			// A half-written line is a lost binding, not a corrupt store.
		}
	}
	return bindings;
}

async function appendBinding(dir: string, binding: ExperienceCaseBinding): Promise<void> {
	await mkdir(join(dir, "contracts"), { recursive: true });
	await appendFile(join(dir, EXPERIENCE_BINDINGS_FILE), `${JSON.stringify(binding)}\n`, "utf8");
}

function caseId(experienceId: string, taken: ReadonlySet<string>): string {
	const base = `exp-${experienceId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48)}`;
	const root = /^[A-Za-z0-9]/.test(base) ? base : `exp-${base}`;
	if (!taken.has(root)) return root;
	for (let index = 2; index < 100; index += 1) {
		const candidate = `${root}-${index}`;
		if (!taken.has(candidate)) return candidate;
	}
	return `${root}-${Date.now()}`;
}

/**
 * Most plausible source session for a lesson.
 *
 * A stored trigger is abstract and a session is concrete, so raw overlap of the
 * whole trigger is the wrong measure: a talkative session shares a few common
 * words with almost every lesson. The discriminator is a token that is *rare
 * across the candidate sessions* — `heredoc`, `gbk`, `wechat` — so the ranking
 * is by shared rare tokens. This is a provenance heuristic, not proof; the case
 * it produces is still a real recorded session, so a wrong link weakens the
 * attribution, never the regression guard.
 */
export function pickSession(
	experience: Experience,
	sessions: readonly SessionInfo[],
	options: { cwd?: string; used?: ReadonlySet<string>; minShared?: number; minDistinctive?: number } = {},
): { session: SessionInfo; score: number; shared: number } | undefined {
	const minShared = options.minShared ?? 2;
	const minDistinctive = options.minDistinctive ?? 2;
	const eligible = sessions.filter((session) => {
		if (options.used?.has(session.id) === true) return false;
		if (options.cwd !== undefined && session.cwd.length > 0 && !sameWorkspace(session.cwd, options.cwd)) return false;
		if (!hasSubstantiveOpening(session)) return false;
		return (session.firstMessage ?? "").trim().length > 0 || session.path !== undefined;
	});
	if (eligible.length === 0) return undefined;

	const docs = eligible.map((session) => ({ session, tokens: scenarioTokens(sessionScenarioText(session)) }));
	const frequency = new Map<string, number>();
	for (const doc of docs) for (const token of doc.tokens) frequency.set(token, (frequency.get(token) ?? 0) + 1);
	// With a handful of sessions every token looks rare, so rarity is only used
	// as a signal once there is a population to be rare in.
	const rare = docs.length >= 6 ? Math.max(1, Math.floor(docs.length * 0.25)) : Number.POSITIVE_INFINITY;
	const trigger = scenarioTokens(experience.trigger);

	let best: { session: SessionInfo; score: number; shared: number } | undefined;
	for (const doc of docs) {
		let shared = 0;
		let distinctive = 0;
		for (const token of trigger) {
			if (!doc.tokens.has(token)) continue;
			shared += 1;
			if ((frequency.get(token) ?? 0) <= rare) distinctive += 1;
		}
		if (shared < minShared || distinctive < minDistinctive) continue;
		const score = distinctive + shared / Math.max(10, trigger.size);
		if (best === undefined || score > best.score) best = { session: doc.session, score, shared };
	}
	return best;
}

/**
 * The session a lesson was actually stored in, when the transcript says so.
 *
 * This is the difference between a guess and a foreign key: `pickSession` below
 * still exists for the 418 lessons recorded before the binding did, but anything
 * created after it resolves exactly. The workspace guard stays, because a case
 * is replayed in *this* project's cwd and a lesson from another one would score
 * the wrong repository.
 */
export function exactSession(
	experience: Experience,
	sessions: readonly SessionInfo[],
	sources: ReadonlyMap<string, ExperienceSource>,
	options: { cwd?: string; used?: ReadonlySet<string> } = {},
): { session: SessionInfo; score: number; shared: number } | undefined {
	const source = sources.get(experience.id);
	if (source?.sessionId === undefined) return undefined;
	if (options.used?.has(source.sessionId) === true) return undefined;
	const session = sessions.find((candidate) => candidate.id === source.sessionId);
	if (session === undefined || !hasSubstantiveOpening(session)) return undefined;
	if (options.cwd !== undefined && session.cwd.length > 0 && !sameWorkspace(session.cwd, options.cwd)) return undefined;
	return { session, score: Number.POSITIVE_INFINITY, shared: 0 };
}

/**
 * Sessions in which the agent actually *used* the lesson.
 *
 * `recall.jsonl` records `adopted` ids per session: the model had the lesson
 * injected *and* the run completed without penalising it. That is a second
 * exact producer next to `rsi_remember` — the link is observed rather than
 * guessed — and it is the one that covers lessons the user never asked to
 * remember. Later events win, because the most recent adoption is the freshest
 * example of the lesson being useful.
 */
export function adoptedSessions(events: readonly RecallEvent[]): Map<string, string> {
	const adopted = new Map<string, string>();
	for (const event of events) {
		if (event.sessionId === undefined) continue;
		for (const id of event.adopted) adopted.set(id, event.sessionId);
	}
	return adopted;
}

/** The adoption-linked session, when it still exists and belongs to this workspace. */
export function adoptionSession(
	experience: Experience,
	sessions: readonly SessionInfo[],
	adopted: ReadonlyMap<string, string>,
	options: { cwd?: string; used?: ReadonlySet<string> } = {},
): { session: SessionInfo; score: number; shared: number } | undefined {
	const sessionId = adopted.get(experience.id);
	if (sessionId === undefined || options.used?.has(sessionId) === true) return undefined;
	const session = sessions.find((candidate) => candidate.id === sessionId);
	if (session === undefined || !hasSubstantiveOpening(session)) return undefined;
	if (options.cwd !== undefined && session.cwd.length > 0 && !sameWorkspace(session.cwd, options.cwd)) return undefined;
	return { session, score: Number.POSITIVE_INFINITY, shared: 0 };
}

/**
 * Is this check strong enough to guard a regression?
 *
 * See `checkIsSpecific` in the provenance module: the producer keeps weak cases
 * as `train`, and only this predicate decides whether one may ever gate.
 */
export { checkIsSpecific };

/**
 * Derive eval cases for experiences that do not have one yet.
 *
 * The check is a semantic regex over the lesson's own action/trigger (the same
 * relation `textAdoptsExperience` measures), not the session answer's literal
 * anchors: assert anchors long enough to be specific were collected into the
 * leakage blocklist, so a candidate that wrote them was rejected before the
 * flip could be scored. That is still a *recollection* of what happened, not a
 * statement about what should happen; the case stays `train` and cannot verify
 * itself.
 */
export async function deriveExperienceCases(options: {
	dir: string;
	cwd: string;
	experiences: readonly Experience[];
	sessions?: readonly SessionInfo[];
	/** Exact lesson origins; read from `contracts/experience-source.jsonl` by default. */
	sources?: ReadonlyMap<string, ExperienceSource>;
	/** Recall events; read from `recall.jsonl` by default (the adoption link). */
	recall?: readonly RecallEvent[];
	limit?: number;
	minShared?: number;
	minDistinctive?: number;
	dryRun?: boolean;
	now?: Date;
}): Promise<DeriveResult> {
	const limit = Math.max(0, options.limit ?? 8);
	const now = options.now ?? new Date();
	const result: DeriveResult = { created: [], skipped: [] };
	if (limit === 0) return result;

	const [bindings, store, sessions, sources, recall] = await Promise.all([
		readExperienceBindings(options.dir),
		readEvalStore(options.dir),
		options.sessions === undefined ? listAllSessions().catch(() => [] as SessionInfo[]) : Promise.resolve(options.sessions),
		options.sources === undefined ? readExperienceSources(options.dir).catch(() => new Map()) : Promise.resolve(options.sources),
		options.recall === undefined ? readRecallEvents(options.dir).catch(() => [] as RecallEvent[]) : Promise.resolve(options.recall),
	]);
	if (store.error !== undefined) throw new Error(`eval set load failed: ${store.error}`);
	const adopted = adoptedSessions(recall);

	const boundExperiences = new Set(bindings.map((binding) => binding.experienceId));
	const usedSessions = new Set(bindings.map((binding) => binding.sourceSessionId));
	const takenIds = new Set(store.tasks.map((task) => task.id));
	const prompts = new Set(store.tasks.map((task) => task.prompt.trim()).filter((prompt) => prompt.length > 0));

	const candidates = [...options.experiences]
		// A lesson whose weight reached zero was discredited by evidence; letting it
		// produce cases would keep paying replay budget to re-litigate it.
		.filter((experience) => experience.weight > 0)
		.filter((experience) => experience.trigger.trim().length >= 8)
		.sort((left, right) => right.weight - left.weight || right.updatedAt.localeCompare(left.updatedAt));

	for (const experience of candidates) {
		if (result.created.length >= limit) break;
		if (boundExperiences.has(experience.id)) {
			result.skipped.push({ experienceId: experience.id, reason: "already bound to a case" });
			continue;
		}
		// Exact links first (remembered origin, then observed adoption), guess last.
		let via: ExperienceCaseVia = "memory";
		let match = exactSession(experience, sessions, sources, { cwd: options.cwd, used: usedSessions });
		if (match === undefined) {
			via = "adoption";
			match = adoptionSession(experience, sessions, adopted, { cwd: options.cwd, used: usedSessions });
		}
		if (match === undefined) {
			via = "match";
			match = pickSession(experience, sessions, {
				cwd: options.cwd,
				used: usedSessions,
				...(options.minShared === undefined ? {} : { minShared: options.minShared }),
				...(options.minDistinctive === undefined ? {} : { minDistinctive: options.minDistinctive }),
			});
		}
		if (match === undefined) {
			result.skipped.push({ experienceId: experience.id, reason: "no completed-looking session matches this trigger" });
			continue;
		}
		const id = caseId(experience.id, takenIds);
		if (options.dryRun === true) {
			result.created.push({ taskId: id, experienceId: experience.id, sessionId: match.session.id, via });
			usedSessions.add(match.session.id);
			takenIds.add(id);
			continue;
		}
		const pattern = experienceUsageRegex(experience);
		const derivedCheck = pattern === undefined
			? undefined
			: { type: "regex" as const, pattern, flags: "i" };
		let prompt = "";
		try {
			const solidified = await solidifySessionIntoEvalDetailed(options.dir, {
				sessionId: match.session.id,
				...(derivedCheck === undefined ? { autoRubric: true } : { check: derivedCheck }),
				cwd: match.session.cwd.length > 0 ? match.session.cwd : options.cwd,
				split: "train",
				id,
			});
			if (solidified.created !== true) {
				result.skipped.push({ experienceId: experience.id, reason: "session already solidified as a case" });
				continue;
			}
			prompt = solidified.task.prompt.trim();
		} catch (error) {
			result.skipped.push({
				experienceId: experience.id,
				reason: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		// The session's own prompt is the scenario; a case reusing an existing
		// prompt would be deduped away at load time and the binding would dangle.
		if (prompts.has(prompt)) {
			result.skipped.push({ experienceId: experience.id, reason: "case duplicates an existing prompt" });
			continue;
		}
		prompts.add(prompt);
		takenIds.add(id);
		usedSessions.add(match.session.id);
		await appendBinding(options.dir, {
			taskId: id,
			experienceId: experience.id,
			sourceSessionId: match.session.id,
			prompt,
			derivedAt: now.toISOString(),
			via,
		});
		result.created.push({ taskId: id, experienceId: experience.id, sessionId: match.session.id, via });
	}
	return result;
}

/**
 * After a scored round: let experience cases earn a provenance record.
 *
 * "Verified" means the case passed **and** at least one other, non-sealed case
 * also passed in the same round. The other case is the independent witness;
 * `recordExperienceProvenance` rejects the claim if `verifiedOn` collapses back
 * to the case itself, so a lesson cannot be confirmed by the session that
 * produced it.
 */
export async function settleExperienceCases(options: {
	dir: string;
	tasks: readonly EvalTask[];
	passes: Readonly<Record<string, number>>;
	/** Baseline passes per case. Required: without a baseline no flip can be claimed. */
	baseline: Readonly<Record<string, number>>;
	/** The lessons the winning proposal cited (explicit citations plus code fallback). Required for the same reason. */
	cited: ReadonlySet<string>;
	/**
	 * The subset of `cited` the proposal named itself (`evidence: experience:<id>`).
	 * Any necessary claim whose lesson only entered through `cited` is recorded
	 * with `necessarySource: "fallback"`, so the advisory fallback can be measured
	 * without changing the gate.
	 */
	explicitCited?: ReadonlySet<string>;
	improvementId?: string;
	runs: number;
	at?: string;
}): Promise<{ recorded: string[]; rejected: Array<{ taskId: string; reason: string }> }> {
	const bindings = await readExperienceBindings(options.dir);
	if (bindings.length === 0) return { recorded: [], rejected: [] };
	const byTask = new Map(bindings.map((binding) => [binding.taskId, binding]));
	const threshold = Math.max(1, Math.ceil(options.runs / 2));
	const independent = options.tasks
		.filter((task) => task.split !== "sealed")
		.filter((task) => (options.passes[task.id] ?? 0) >= threshold)
		.map((task) => task.id);
	const claims = [];
	for (const task of options.tasks) {
		const binding = byTask.get(task.id);
		if (binding === undefined) continue;
		const passes = options.passes[task.id] ?? 0;
		const baseline = options.baseline[task.id];
		// Necessity first: it is the only claim that says the lesson did work
		// rather than merely coexisting with a passing case. All conditions are
		// required — a flip the proposal did not attribute to the lesson belongs
		// to the round, and a flip that did not survive repetition (the same
		// majority bar `recordExperienceProvenance` enforces) is noise.
		if (
			baseline === 0
			&& checkCarriesNecessity(task.check)
			&& isStableFlip(passes, options.runs)
			&& options.cited.has(binding.experienceId)
		) {
			claims.push({
				taskId: task.id,
				experienceId: binding.experienceId,
				verifiedOn: [],
				passes,
				runs: options.runs,
				necessary: true,
				...(options.explicitCited === undefined
					? {}
					: { necessarySource: options.explicitCited.has(binding.experienceId) ? ("explicit" as const) : ("fallback" as const) }),
				baselinePasses: 0,
				...(options.improvementId === undefined ? {} : { improvementId: options.improvementId }),
			});
			continue;
		}
		if (passes === 0) continue;
		claims.push({
			taskId: task.id,
			experienceId: binding.experienceId,
			verifiedOn: independent.filter((id) => id !== task.id),
			passes,
			runs: options.runs,
		});
	}
	if (claims.length === 0) return { recorded: [], rejected: [] };
	return recordExperienceProvenance(options.dir, {
		tasks: options.tasks,
		claims,
		...(options.at === undefined ? {} : { at: options.at }),
	});
}
