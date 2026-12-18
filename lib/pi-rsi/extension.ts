import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { applyPenalties, fingerprint, penalizeIds } from "./attribution.ts";
import { loadConfig, type RsiConfig } from "./config.ts";
import { consolidateStore, planConsolidation } from "./consolidate.ts";
import { applyCredit, applyInjection } from "./credit.ts";
import {
	buildDigest,
	collectErrors,
	EXTRACT_STATE,
	entriesAfterId,
	entriesAfterMarker,
	hasSignal,
	inferOutcome,
	readSessionFile,
	type TranscriptEntry,
} from "./episode.ts";
import {
	buildExtractionPrompt,
	EXTRACTION_SYSTEM_PROMPT,
	ExtractParseError,
	parseExtraction,
	withTimeout,
} from "./extract.ts";
import { EXPERIENCE_SECTION, formatExperienceSection } from "./format.ts";
import { type ImproveOverrides, loadImproveConfig, mergeImproveConfig } from "./improve/config.ts";
import { createJudge, type JudgeOptions } from "./improve/judge.ts";
import { rollbackImprovement } from "./improve/promote.ts";
import { createReplayRunner } from "./improve/replay.ts";
import { runImprovement } from "./improve/run.ts";
import type { Judge, ReplayRunner } from "./improve/types.ts";
import { withStoreLock } from "./lock.ts";
import { mergeInto } from "./merge.ts";
import { redact } from "./redact.ts";
import { selectExperiences } from "./score.ts";
import {
	appendExperience,
	createExperience,
	debugDir,
	defaultRsiDir,
	experienceFilePath,
	listPending,
	loadArchive,
	loadExperiences,
	prunePending,
	removePending,
	resolveExperience,
	rewriteExperiences,
	writePending,
} from "./store.ts";
import type { Experience, ExperienceInput, ExperienceKind } from "./types.ts";

export interface RsiOptions {
	dir?: string;
	maxItems?: number;
	saveCommand?: string;
	creditCommand?: string;
	statusCommand?: string;
	config?: Partial<RsiConfig>;
	complete?: (request: { systemPrompt: string; prompt: string; signal: AbortSignal }) => Promise<string>;
	improve?: ImproveOverrides;
	improveDeps?: { runner?: ReplayRunner; judge?: Judge; now?: () => Date };
}

const KINDS: readonly ExperienceKind[] = ["procedure", "failure", "fact"];

const RECALL_DEFAULT_LIMIT = 5;
const RECALL_MAX_LIMIT = 20;
const RECALL_MAX_CHARS = 4000;

function clipText(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function recallExperiences(
	list: readonly Experience[],
	params: { query: string; tags?: string[]; limit?: number },
): Experience[] {
	const requested = params.limit ?? RECALL_DEFAULT_LIMIT;
	const limit = Number.isFinite(requested)
		? Math.min(RECALL_MAX_LIMIT, Math.max(1, Math.floor(requested)))
		: RECALL_DEFAULT_LIMIT;
	const selected = selectExperiences(list, {
		query: params.query,
		...(params.tags === undefined ? {} : { tags: params.tags }),
		limit,
	});
	if (selected.length >= limit) return selected;
	const seen = new Set(selected.map((experience) => experience.id));
	const terms = params.query
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter((term) => term.length > 0);
	if (terms.length === 0) return selected;
	const wantedTags = (params.tags ?? []).map((tag) => tag.toLowerCase()).filter((tag) => tag.length > 0);
	const extras = list
		.filter((experience) => experience.weight > 0 && !seen.has(experience.id))
		.filter(
			(experience) =>
				wantedTags.length === 0 ||
				wantedTags.some((tag) => experience.tags.some((value) => value.toLowerCase() === tag)),
		)
		.filter((experience) => {
			const haystack = [
				experience.trigger,
				experience.action,
				experience.evidence,
				experience.bounds,
				...experience.tags,
				...experience.aliases,
			]
				.join("\n")
				.toLowerCase();
			return terms.every((term) => haystack.includes(term));
		})
		.sort((left, right) => right.weight - left.weight || left.id.localeCompare(right.id));
	return [...selected, ...extras].slice(0, limit);
}

function formatRecall(experiences: readonly Experience[]): string {
	const blocks: string[] = [];
	let size = 0;
	for (const experience of experiences) {
		const tags = experience.tags.length > 0 ? ` tags: ${experience.tags.join(", ")}` : "";
		const block = [
			`- ${experience.id} [${experience.kind}] weight=${experience.weight.toFixed(2)}${tags}`,
			`  When: ${clipText(experience.trigger, 500)}`,
			`  Do: ${clipText(experience.action, 1000)}`,
			`  Why: ${clipText(experience.evidence, 600)}`,
			`  Valid only: ${clipText(experience.bounds, 500)}`,
		].join("\n");
		if (size > 0 && size + block.length + 2 > RECALL_MAX_CHARS) break;
		blocks.push(block);
		size += block.length + 2;
	}
	return blocks.join("\n\n");
}

class NoModelError extends Error {}

interface RunState {
	ids: string[];
	startEntryId?: string;
}

function pickModel(ctx: ExtensionContext, modelSpec: string | undefined): ExtensionContext["model"] {
	const wanted = modelSpec?.replace(/\s+/g, " ").trim() ?? "";
	if (wanted.length > 0) {
		const slash = wanted.indexOf("/");
		const provider = slash > 0 ? wanted.slice(0, slash).trim() : undefined;
		const id = (slash > 0 ? wanted.slice(slash + 1) : wanted).trim();
		if (provider !== undefined) {
			const found = ctx.modelRegistry.find(provider, id);
			if (found !== undefined) return found;
		}
		const available = ctx.modelRegistry.getAvailable();
		const exact = available.find(
			(model) =>
				(provider === undefined || model.provider === provider) &&
				(model.id === id || `${model.provider}/${model.id}` === wanted),
		);
		if (exact !== undefined) return exact;
		// A provider segment renamed in models.json ("澜砥/澜砥 N2.6" while the
		// provider is "澜砥大模型") used to fall through to an unrelated model
		// silently. Resolve by the model id when it is unique across providers;
		// an ambiguous id is never guessed.
		const byId = available.filter((model) => model.id === id);
		if (byId.length === 1) {
			const matched = byId[0] as NonNullable<ExtensionContext["model"]>;
			console.warn(
				`[rsi] model spec "${wanted}" does not match as written; using the unique model id "${matched.provider}/${matched.id}"`,
			);
			return matched;
		}
		if (byId.length > 1) {
			console.warn(
				`[rsi] configured model "${wanted}" is ambiguous by id across providers (${byId.map((model) => `${model.provider}/${model.id}`).join(", ")}); configure a provider name that matches models.json`,
			);
		}
		const fallback = ctx.model ?? available[0];
		const names = available.map((model) => `${model.provider}/${model.id}`);
		const listed = names.length === 0 ? "no models available" : `available: ${names.slice(0, 8).join(", ")}${names.length > 8 ? ", …" : ""}`;
		console.warn(
			`[rsi] configured model "${wanted}" is unavailable; falling back to ${fallback === undefined ? "no model" : `${fallback.provider}/${fallback.id}`} (${listed})`,
		);
		return fallback;
	}
	return ctx.model ?? ctx.modelRegistry.getAvailable()[0];
}

interface ImproveArgs {
	skill?: string;
	proposalOnly: boolean;
	dryRun: boolean;
	force: boolean;
	runs?: number;
	rollback?: string;
	error?: string;
}

function parseImproveArgs(raw: string): ImproveArgs {
	const tokens = raw
		.trim()
		.split(/\s+/)
		.filter((token) => token.length > 0);
	const result: ImproveArgs = { proposalOnly: false, dryRun: false, force: false };
	let index = 0;
	while (index < tokens.length) {
		const token = tokens[index] as string;
		if (token === "--proposal-only") {
			result.proposalOnly = true;
		} else if (token === "--dry-run") {
			result.dryRun = true;
		} else if (token === "--force") {
			result.force = true;
		} else if (token === "--runs") {
			const value = tokens[index + 1];
			const parsed = value === undefined ? Number.NaN : Number.parseInt(value, 10);
			if (!Number.isInteger(parsed) || parsed < 1) {
				return { ...result, error: "--runs needs a positive integer" };
			}
			result.runs = parsed;
			index += 1;
		} else if (token.startsWith("--runs=")) {
			const parsed = Number.parseInt(token.slice("--runs=".length), 10);
			if (!Number.isInteger(parsed) || parsed < 1) {
				return { ...result, error: "--runs needs a positive integer" };
			}
			result.runs = parsed;
		} else if (token === "--rollback") {
			const next = tokens[index + 1];
			if (next !== undefined && !next.startsWith("--")) {
				result.rollback = next;
				index += 1;
			} else {
				result.rollback = "last";
			}
		} else if (token.startsWith("--")) {
			return { ...result, error: `unknown option: ${token}` };
		} else if (result.skill === undefined) {
			result.skill = token;
		} else {
			return { ...result, error: `unexpected argument: ${token}` };
		}
		index += 1;
	}
	if (result.proposalOnly && result.dryRun) {
		return { ...result, error: "use either --proposal-only or --dry-run" };
	}
	if (
		result.rollback !== undefined &&
		(result.skill !== undefined || result.proposalOnly || result.dryRun || result.force || result.runs !== undefined)
	) {
		return { ...result, error: "--rollback cannot be combined with other options" };
	}
	return result;
}

export default function rsiExtension(pi: ExtensionAPI, options: RsiOptions = {}): void {
	const dir = options.dir ?? defaultRsiDir();
	const file = experienceFilePath(dir);
	const config: RsiConfig = { ...loadConfig(), ...options.config };
	const maxItems = options.maxItems ?? 5;
	let run: RunState | undefined;

	async function completeWithModel(ctx: ExtensionContext, prompt: string, signal: AbortSignal): Promise<string> {
		const model = pickModel(ctx, config.model);
		if (model === undefined || !ctx.modelRegistry.hasConfiguredAuth(model)) throw new NoModelError("no model");
		const result = await ctx.modelRegistry.complete(
			model,
			{
				systemPrompt: EXTRACTION_SYSTEM_PROMPT,
				messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
			},
			{ maxTokens: 800, signal },
		);
		if (result.stopReason === "error" || result.stopReason === "aborted") {
			throw new Error(result.errorMessage ?? `model stopped with ${result.stopReason}`);
		}
		return result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
	}

	type SelectedModel = NonNullable<ReturnType<typeof pickModel>>;

	async function completeJudgeWithModel(
		ctx: ExtensionContext,
		model: SelectedModel,
		prompt: string,
		judgeOptions: JudgeOptions,
	): Promise<{ text: string }> {
		if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new NoModelError("no judge model");
		const result = await ctx.modelRegistry.complete(
			model,
			{
				systemPrompt: "You grade agent eval output. Return only the requested JSON object.",
				messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
			},
			{ maxTokens: 400, temperature: 0, signal: AbortSignal.timeout(judgeOptions.timeoutMs) },
		);
		if (result.stopReason === "error" || result.stopReason === "aborted") {
			throw new Error(result.errorMessage ?? `judge stopped with ${result.stopReason}`);
		}
		return {
			text: result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
		};
	}

	async function extractInputs(
		ctx: ExtensionContext,
		digest: string,
		errors: ReadonlyArray<{ tool: string; text: string }>,
		signal: AbortSignal,
		cwd: string,
	): Promise<ExperienceInput[]> {
		const prompt = buildExtractionPrompt(digest, cwd);
		const text =
			options.complete === undefined
				? await completeWithModel(ctx, prompt, signal)
				: await options.complete({ systemPrompt: EXTRACTION_SYSTEM_PROMPT, prompt, signal });
		return parseExtraction(text, errors, config.maxPerSession);
	}

	function failureReason(error: unknown): string {
		if (error instanceof ExtractParseError) return "parse";
		if (error instanceof NoModelError) return "no-model";
		if (error instanceof Error && /timeout/i.test(error.message)) return "timeout";
		return "network";
	}

	async function extractAndStore(
		ctx: ExtensionContext,
		digest: string,
		errors: ReadonlyArray<{ tool: string; text: string }>,
		origin: string,
		writePendingOnFailure = true,
		cwd: string = ctx.cwd,
	): Promise<boolean> {
		const signal = AbortSignal.timeout(config.timeoutMs);
		try {
			const inputs = await withTimeout(extractInputs(ctx, digest, errors, signal, cwd), config.timeoutMs);
			if (inputs.length > 0) {
				await withStoreLock(dir, async () => {
					let list = await loadExperiences(file);
					for (const input of inputs) {
						list = mergeInto(
							list,
							{ ...input, originCwd: input.originCwd ?? cwd },
							new Date(),
							config.mergeThreshold,
						).list;
					}
					await rewriteExperiences(file, list);
				});
			}
			return true;
		} catch (error) {
			if (writePendingOnFailure) {
				await writePending(dir, {
					digest,
					errors: [...errors],
					cwd,
					reason: failureReason(error),
					origin,
					createdAt: new Date().toISOString(),
				});
			}
			return false;
		}
	}

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return;
		const list = await loadExperiences(file);
		const selected = selectExperiences(list, {
			query: event.prompt,
			cwd: ctx.cwd,
			limit: maxItems,
			fallback: true,
		});
		const section = formatExperienceSection(selected);
		if (section === undefined) delete event.systemPromptOptions.sections[EXPERIENCE_SECTION];
		else event.systemPromptOptions.sections[EXPERIENCE_SECTION] = section;
		run = {
			ids: selected.map((experience) => experience.id),
			startEntryId: ctx.sessionManager.getLeafId() ?? undefined,
		};
		if (selected.length > 0) {
			const used = new Set(selected.map((experience) => experience.id));
			await withStoreLock(dir, async () => {
				const fresh = await loadExperiences(file);
				await rewriteExperiences(
					file,
					fresh.map((experience) => (used.has(experience.id) ? applyInjection(experience) : experience)),
				);
			});
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		const current = run;
		run = undefined;
		if (current === undefined) return;
		try {
			const branch = ctx.sessionManager.getBranch() as unknown as TranscriptEntry[];
			if (current.ids.length > 0) {
				const window = entriesAfterId(branch, current.startEntryId ?? "");
				const outcome = inferOutcome(window, event.aborted);
				const fingerprints = new Set(collectErrors(window).map((error) => fingerprint(error.tool, error.text)));
				let penalized: string[] = [];
				await withStoreLock(dir, async () => {
					const list = await loadExperiences(file);
					const injected = current.ids
						.map((id) => resolveExperience(list, id))
						.filter((experience): experience is Experience => experience !== undefined);
					penalized = penalizeIds(injected, { outcome, fingerprints });
					if (penalized.length > 0) await rewriteExperiences(file, applyPenalties(list, penalized, new Date()));
				});
				pi.appendEntry("rsi-usage", { ids: current.ids, outcome, penalized, at: new Date().toISOString() });
			}
			if (config.autoExtract === "off") return;
			const fresh = entriesAfterMarker(branch);
			if (fresh.length === 0) return;
			if (config.autoExtract === "signal" && !hasSignal(fresh, current.ids.length)) return;
			const digest = buildDigest(fresh, config.maxChars);
			if (digest.length === 0) return;
			const last = fresh.at(-1);
			if (last !== undefined) {
				pi.appendEntry(EXTRACT_STATE, { lastEntryId: last.id, at: new Date().toISOString(), mode: "auto" });
			}
			const task = extractAndStore(ctx, digest, collectErrors(fresh), "auto");
			if (ctx.mode === "print" || ctx.mode === "json") await task;
			else void task;
		} catch {
			// Attribution and extraction must never break the session.
		}
	});

	pi.registerTool({
		name: "rsi_remember",
		label: "Remember experience",
		description:
			"Store a verified, reusable lesson for later sessions. Use after a task proves a method works or fails. Include how it was verified and where it stops being valid.",
		parameters: Type.Object({
			kind: Type.Union([Type.Literal("procedure"), Type.Literal("failure"), Type.Literal("fact")]),
			tags: Type.Array(Type.String()),
			trigger: Type.String(),
			action: Type.String(),
			evidence: Type.String(),
			bounds: Type.String(),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const experience = createExperience({
				kind: params.kind,
				tags: params.tags.map((tag) => redact(tag)),
				trigger: redact(params.trigger),
				action: redact(params.action),
				evidence: redact(params.evidence),
				bounds: redact(params.bounds),
				originCwd: ctx.cwd,
			});
			await withStoreLock(dir, () => appendExperience(file, experience));
			return { content: [{ type: "text", text: `Stored ${experience.id}.` }], details: { id: experience.id } };
		},
	});

	pi.registerTool({
		name: "rsi_recall",
		label: "Recall experience",
		description:
			"Search reusable experience saved in earlier sessions, across all projects. Use when you need a verified procedure, a known failure mode, or a fact before acting. Returns id, kind, weight, trigger, action, evidence, and validity bounds.",
		parameters: Type.Object({
			query: Type.String(),
			tags: Type.Optional(Type.Array(Type.String())),
			limit: Type.Optional(Type.Number()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const list = await loadExperiences(file);
			const selected = recallExperiences(list, params);
			if (selected.length === 0) {
				return {
					content: [{ type: "text", text: "No matching experience. Try a broader query or run /rsi-status." }],
					details: { ids: [], count: 0 },
				};
			}
			return {
				content: [
					{ type: "text", text: `${selected.length} matching experience(s):\n\n${formatRecall(selected)}` },
				],
				details: { ids: selected.map((experience) => experience.id), count: selected.length },
			};
		},
	});

	pi.registerCommand(options.saveCommand ?? "rsi-remember", {
		description: "Store an experience: kind | when | do | why | valid-only",
		handler: async (args, ctx) => {
			const parts = args.split("|").map((part) => part.trim());
			if (parts.length < 5 || !KINDS.includes(parts[0] as ExperienceKind)) {
				ctx.ui.notify("usage: /rsi-remember procedure|failure|fact | when | do | why | valid-only", "error");
				return;
			}
			const experience = createExperience({
				kind: parts[0] as ExperienceKind,
				tags: [],
				trigger: redact(parts[1] as string),
				action: redact(parts[2] as string),
				evidence: redact(parts[3] as string),
				bounds: redact(parts.slice(4).join(" | ")),
				originCwd: ctx.cwd,
			});
			await withStoreLock(dir, () => appendExperience(file, experience));
			ctx.ui.notify(`Stored ${experience.id}`, "info");
		},
	});

	pi.registerCommand(options.creditCommand ?? "rsi-credit", {
		description: "Rate an experience: <id|alias|last> good|bad",
		handler: async (args, ctx) => {
			const [rawId, outcome] = args.trim().split(/\s+/);
			const id = rawId === "last" ? run?.ids[0] : rawId;
			if (id === undefined || (outcome !== "good" && outcome !== "bad")) {
				ctx.ui.notify("usage: /rsi-credit <id|alias|last> good|bad", "error");
				return;
			}
			const updated = await withStoreLock(dir, async () => {
				const list = await loadExperiences(file);
				const found = resolveExperience(list, id);
				if (found === undefined) return undefined;
				const next = applyCredit(found, outcome);
				await rewriteExperiences(
					file,
					list.map((experience) => (experience.id === found.id ? next : experience)),
				);
				return next;
			});
			if (updated === undefined) ctx.ui.notify(`No experience ${id}`, "error");
			else ctx.ui.notify(`${updated.id} weight ${updated.weight.toFixed(2)}`, "info");
		},
	});

	pi.registerCommand("rsi-extract", {
		description: "Extract experiences from this session or a session file: [path] [--dry-run]",
		handler: async (args, ctx) => {
			const dryRun = args.includes("--dry-run");
			const path = args.replace("--dry-run", "").trim();
			let entries: TranscriptEntry[];
			let cwd = ctx.cwd;
			if (path.length > 0) {
				const parsed = readSessionFile(await readFile(path, "utf8"));
				entries = parsed.entries;
				cwd = parsed.cwd ?? cwd;
			} else {
				entries = entriesAfterMarker(ctx.sessionManager.getBranch() as unknown as TranscriptEntry[]);
			}
			const digest = buildDigest(entries, config.maxChars);
			if (digest.length === 0) {
				ctx.ui.notify("Nothing new to extract", "info");
				return;
			}
			const prompt = buildExtractionPrompt(digest, cwd);
			if (dryRun) {
				await mkdir(debugDir(dir), { recursive: true });
				const target = join(debugDir(dir), "last-extract-payload.txt");
				await writeFile(target, prompt, "utf8");
				ctx.ui.notify(`${prompt.slice(0, 2000)}\n\nFull payload: ${target}`, "info");
				return;
			}
			const ok = await extractAndStore(ctx, digest, collectErrors(entries), "manual", true, cwd);
			ctx.ui.notify(
				ok ? "Extraction finished" : "Extraction failed; queued for /rsi-consolidate",
				ok ? "info" : "warning",
			);
		},
	});

	pi.registerCommand("rsi-consolidate", {
		description: "Merge, revive, and archive experiences: [--dry-run]",
		handler: async (args, ctx) => {
			const dryRun = args.includes("--dry-run");
			let processed = 0;
			let kept = 0;
			if (dryRun) {
				kept = (await listPending(dir)).length;
			} else {
				await prunePending(dir, config.pendingTtlDays, config.pendingMax);
				for (const entry of await listPending(dir)) {
					const ok = await extractAndStore(
						ctx,
						entry.item.digest,
						entry.item.errors,
						entry.item.origin,
						false,
						entry.item.cwd,
					);
					if (ok) {
						await removePending(entry.path);
						processed += 1;
					} else {
						kept += 1;
					}
				}
			}
			const plan = dryRun
				? planConsolidation({
						active: await loadExperiences(file),
						archived: await loadArchive(dir),
						maxActive: config.maxActive,
						threshold: config.mergeThreshold,
					})
				: await consolidateStore(dir, { maxActive: config.maxActive, threshold: config.mergeThreshold });
			ctx.ui.notify(
				[
					`pending: ${processed} processed, ${kept} kept`,
					`merged: ${plan.merges.length}`,
					`revived: ${plan.revived.length}`,
					`archived: ${plan.archivedIds.length}`,
					`active: ${plan.active.length}`,
				].join("\n"),
				"info",
			);
		},
	});

	pi.registerCommand(options.statusCommand ?? "rsi-status", {
		description: "Show experience counts and the strongest entries",
		handler: async (_args, ctx) => {
			const list = await loadExperiences(file);
			const pending = await listPending(dir);
			const archived = await loadArchive(dir);
			const active = list.filter((experience) => experience.weight > 0);
			const top = [...active]
				.sort((a, b) => b.weight - a.weight)
				.slice(0, 5)
				.map(
					(experience) =>
						`${experience.id} w=${experience.weight.toFixed(2)} [${experience.kind}] ${experience.trigger.slice(0, 60)}`,
				);
			ctx.ui.notify(
				[
					`${active.length}/${list.length} active (cap ${config.maxActive})`,
					`pending: ${pending.length}`,
					`archived: ${archived.length}`,
					...top,
				].join("\n"),
				"info",
			);
		},
	});

	pi.registerCommand("rsi-improve", {
		description:
			"Promote relevant experiences into a skill: [skill] [--proposal-only] [--dry-run] [--force] [--runs N] | --rollback [id|last]",
		handler: async (args, ctx) => {
			const parsed = parseImproveArgs(args);
			if (parsed.error !== undefined) {
				ctx.ui.notify(
					`usage: /rsi-improve [skill] [--proposal-only] [--dry-run] [--force] [--runs N] | --rollback [id|last]\n${parsed.error}`,
					"error",
				);
				return;
			}
			const now = options.improveDeps?.now ?? (() => new Date());
			if (parsed.rollback !== undefined) {
				try {
					const result = await rollbackImprovement({
						rsiDir: dir,
						skillRoot: join(ctx.cwd, ".pi", "skills"),
						...(parsed.rollback === "last" ? {} : { id: parsed.rollback }),
						now: now(),
					});
					ctx.ui.notify(`Rolled back ${result.record.id}`, "info");
				} catch (error) {
					ctx.ui.notify(`Rollback failed: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
				return;
			}
			const improveConfig = mergeImproveConfig(loadImproveConfig(), options.improve ?? {});
			const modelSpec = improveConfig.model ?? config.model;
			const model = parsed.proposalOnly ? undefined : pickModel(ctx, modelSpec);
			const modelAvailable = model !== undefined && ctx.modelRegistry.hasConfiguredAuth(model);
			const runner = options.improveDeps?.runner ?? createReplayRunner({ piBin: improveConfig.piBin });
			const judge: Judge =
				options.improveDeps?.judge ??
				(model === undefined
					? {
							async judge() {
								return { pass: false, reason: "no judge model available", error: "network" };
							},
						}
					: createJudge(
							{
								complete: (prompt, judgeOptions) => completeJudgeWithModel(ctx, model, prompt, judgeOptions),
							},
							{
								...(modelSpec === undefined ? {} : { model: modelSpec }),
								timeoutMs: improveConfig.timeoutMs,
							},
						));
			try {
				const outcome = await runImprovement({
					cwd: ctx.cwd,
					rsiDir: dir,
					config: improveConfig,
					deps: { runner, judge, now },
					...(parsed.skill === undefined ? {} : { skill: parsed.skill }),
					...(process.env.PI_RSI_SKILL === undefined ? {} : { envSkill: process.env.PI_RSI_SKILL }),
					...(parsed.proposalOnly ? { proposalOnly: true } : {}),
					...(parsed.dryRun ? { dryRun: true } : {}),
					...(parsed.force ? { force: true } : {}),
					...(parsed.runs === undefined ? {} : { runs: parsed.runs }),
					modelAvailable,
				});
				ctx.ui.notify(outcome.message, outcome.ok ? "info" : "warning");
			} catch (error) {
				ctx.ui.notify(`Improvement failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
