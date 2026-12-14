/**
 * Closed-loop doctor: check the things that make the RSI/RRSI loop look dead,
 * and report evidence instead of guesses.
 *
 *   node --experimental-strip-types scripts/rsi-loop-doctor.mjs [--json]
 *
 * Checks (exit code is always 0 — this reports, it does not gate):
 *   provider  — the model this loop actually runs resolves and answers;
 *   telemetry — recall/reuse/graduation files exist and have rows;
 *   extraction — newest lesson age and pending-replay backlog;
 *   gates     — how many gate cases have provenance (the measured surface);
 *   loop      — when the unattended trigger last ran, what the last rounds
 *               concluded, and whether the bytes on disk are still the bytes
 *               the last promotion applied (drift = the record is a lie);
 *   trigger   — every auto-learn consideration, including the ones that did
 *               nothing: "never fired" and "skipped for a named reason" are
 *               different facts and only one of them is a problem;
 *   sessions  — real sessions grouped by the harness bytes they received, so a
 *               promotion can be judged on work rather than on replay alone.
 *
 * The point is to separate "the code is broken" from "no run has happened yet":
 * three of these can be healthy in code while the data on disk is empty because
 * the feature shipped after those sessions, or the app was not used.
 */
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { readFile, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";

const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
const rsiDir = resolve(process.env.PI_RSI_DIR?.trim() || join(agentDir, "rsi"));
const json = process.argv.includes("--json");

async function readJson(path, fallback = undefined) {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return fallback;
	}
}

async function fileInfo(path) {
	try {
		const info = await stat(path);
		const text = await readFile(path, "utf8").catch(() => "");
		return { exists: true, rows: text.trim().split("\n").filter(Boolean).length, mtime: info.mtime.toISOString() };
	} catch {
		return { exists: false, rows: 0, mtime: undefined };
	}
}

const report = { rsiDir, checkedAt: new Date().toISOString() };

/* 1 — provider reachability, without printing keys. */
{
	const settings = (await readJson(join(agentDir, "settings.json"), {})) ?? {};
	const models = (await readJson(join(agentDir, "models.json"), { providers: {} })) ?? {};
	const rsiConfig = (await readJson(join(rsiDir, "rsi-config.json"), {})) ?? {};
	// The loop runs `improve.model` (or `config.model`), and those are written as
	// `provider/model`. Reading only `settings.defaultProvider` — a key this
	// build never writes — reported "no provider configured" on a machine with
	// three working providers, i.e. the one tool built to answer "is the loop
	// alive" always answered no. Resolve what the loop would actually use and
	// say which rule supplied it.
	const configured = [rsiConfig.improve?.model, rsiConfig.config?.model].find(
		(value) => typeof value === "string" && value.includes("/"),
	);
	const [fromModel, modelPart] = configured === undefined ? [] : [configured.split("/")[0], configured.slice(configured.indexOf("/") + 1)];
	const providerNames = Object.keys(models.providers ?? {});
	const provider = fromModel ?? settings.defaultProvider ?? (providerNames.length === 1 ? providerNames[0] : undefined);
	const source = fromModel !== undefined
		? "rsi-config improve.model"
		: settings.defaultProvider !== undefined
			? "settings.defaultProvider"
			: providerNames.length === 1
				? "sole provider in models.json"
				: "unresolved";
	const entry = provider === undefined ? undefined : models.providers?.[provider];
	let host = "";
	try {
		host = new URL(entry?.baseUrl ?? "").host;
	} catch {
		host = "(invalid baseUrl)";
	}
	const model = modelPart ?? settings.defaultModel ?? entry?.models?.[0]?.id ?? "";
	let answered = false;
	let status = provider === undefined
		? `no provider configured (models.json has ${providerNames.length}: ${providerNames.join(", ") || "none"})`
		: entry === undefined
			? `provider ${provider} is not in models.json`
			: entry.apiKey === undefined || entry.baseUrl === undefined
				? `provider ${provider} has no ${entry.apiKey === undefined ? "apiKey" : "baseUrl"}`
				: "not probed";
	if (status === "not probed") {
		try {
			const body = JSON.stringify({
				model,
				messages: [{ role: "user", content: "ping" }],
				max_tokens: 1,
			});
			const url = new URL("chat/completions", entry.baseUrl.replace(/\/$/, "") + "/");
			const mod = url.protocol === "https:" ? await import("node:https") : await import("node:http");
			status = await new Promise((done) => {
				const req = mod.request(url, {
					method: "POST",
					headers: { "content-type": "application/json", authorization: `Bearer ${entry.apiKey}`, "content-length": Buffer.byteLength(body) },
					timeout: 10000,
				}, (res) => {
					res.resume();
					res.on("end", () => done(`HTTP ${res.statusCode}`));
				});
				req.on("error", (error) => done(error.code ?? error.message));
				req.on("timeout", () => { req.destroy(); done("TIMEOUT"); });
				req.write(body);
				req.end();
			});
			// An endpoint that answers 401 proves it is there and the key is not:
			// conflating that with "unreachable" sends the reader hunting a network.
			answered = /^HTTP \d+$/.test(status);
		} catch (error) {
			status = error instanceof Error ? error.message.slice(0, 80) : "unknown error";
		}
	}
	report.provider = { name: provider, model, host, source, answered, reachable: /^HTTP 2/.test(status), status };
}

/* 2 — telemetry files. */
{
	const [recall, reuse, graduation] = await Promise.all([
		fileInfo(join(rsiDir, "recall.jsonl")),
		fileInfo(join(rsiDir, "reuse.jsonl")),
		fileInfo(join(rsiDir, "graduation.jsonl")),
	]);
	report.telemetry = { recall, reuse, graduation };
	if (existsSync(join(rsiDir, "experience.jsonl"))) {
		const lines = (await readFile(join(rsiDir, "experience.jsonl"), "utf8")).trim().split("\n").filter(Boolean);
		let adopted = 0;
		let succeeded = 0;
		let injected = 0;
		for (const line of lines) {
			try {
				const entry = JSON.parse(line);
				adopted += (entry.stats?.adopted ?? 0) > 0 ? 1 : 0;
				succeeded += (entry.stats?.succeeded ?? 0) > 0 ? 1 : 0;
				injected += (entry.stats?.injected ?? 0) > 0 ? 1 : 0;
			} catch {
				// ignore a torn line
			}
		}
		report.telemetry.experiences = { total: lines.length, injected, adopted, succeeded };
	}
}

/* 3 — extraction freshness and pending backlog. */
{
	// The file's mtime moves whenever a backfill or a credit rewrites it; it says
	// nothing about when a lesson was last *learned*. Use the lesson content.
	let newestLesson;
	const text = await readFile(join(rsiDir, "experience.jsonl"), "utf8").catch(() => "");
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line);
			const at = typeof entry.updatedAt === "string" ? entry.updatedAt : entry.createdAt;
			if (typeof at === "string" && (newestLesson === undefined || at > newestLesson)) newestLesson = at;
		} catch {
			// ignore a torn line
		}
	}
	const pendingDir = join(rsiDir, "pending");
	let pending = 0;
	try {
		pending = (await readdir(pendingDir)).filter((name) => name.endsWith(".json")).length;
	} catch {
		// no pending directory yet
	}
	const state = (await readJson(join(rsiDir, "auto-learn-state.json"), {})) ?? {};
	const extract = state["extract-on-task"];
	const ageDays = newestLesson === undefined
		? undefined
		: Number(((Date.now() - new Date(newestLesson).getTime()) / 86_400_000).toFixed(1));
	report.extraction = {
		newestLesson,
		ageDays,
		pending,
		lastExtract: extract?.lastRunAt,
		lastStatus: extract?.lastStatus,
	};
}

/* 4 — measured surface: gate cases with provenance. */
{
	const provenance = (await readFile(join(rsiDir, "contracts", "provenance.jsonl"), "utf8").catch(() => ""))
		.trim().split("\n").filter(Boolean);
	const ids = new Set();
	for (const line of provenance) {
		try {
			const record = JSON.parse(line);
			if (typeof record.taskId === "string") ids.add(record.taskId);
		} catch {
			// ignore a torn line
		}
	}
	const evalsDir = join(rsiDir, "evals");
	let gate = 0;
	let withEvidence = 0;
	for (const name of await readdir(evalsDir).catch(() => [])) {
		if (!name.endsWith(".jsonl")) continue;
		const text = await readFile(join(evalsDir, name), "utf8").catch(() => "");
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const task = JSON.parse(line);
				if (task.split !== "gate" || typeof task.id !== "string") continue;
				gate += 1;
				if (ids.has(task.id)) withEvidence += 1;
			} catch {
				// ignore a torn line
			}
		}
	}
	report.measured = { gateCases: gate, withProvenance: withEvidence };
}

/* 5 — does the loop close by itself, and are the live bytes the applied bytes? */
{
	const rsiConfig = (await readJson(join(rsiDir, "rsi-config.json"), {})) ?? {};
	const rules = rsiConfig.autoLearn?.rules ?? [];
	const improveRules = rules.filter((rule) => rule.action === "improve");
	const state = (await readJson(join(rsiDir, "auto-learn-state.json"), {})) ?? {};
	const queue = (await readJson(join(rsiDir, "auto-learn-retry-queue.json"), { jobs: [] })) ?? { jobs: [] };
	const ledgerText = await readFile(join(rsiDir, "ledger.jsonl"), "utf8").catch(() => "");
	const rounds = ledgerText
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => {
			try {
				const entry = JSON.parse(line);
				return typeof entry.round === "number"
					? { round: entry.round, accepted: entry.accepted === true, score: entry.score, reason: String(entry.reason ?? ""), id: entry.id, createdAt: entry.createdAt }
					: undefined;
			} catch {
				return undefined;
			}
		})
		.filter((entry) => entry !== undefined)
		.sort((left, right) => left.round - right.round);
	const last = rounds[rounds.length - 1];
	const accepted = rounds.filter((round) => round.accepted);

	// A promoted round writes `applied.json` with the hash of what it wrote. If
	// the file on disk no longer hashes to that, the loop's record of "what is
	// live" is wrong — either a human edited it or a later write skipped the
	// record. Either way the next round proposes against a fiction.
	//
	// The *last promotion*, not the last round: a rejected or dry round that ran
	// afterwards wrote no `applied.json`, and saying "nothing to check" there
	// would hide the bytes that are actually live.
	let drift;
	const promoted = accepted[accepted.length - 1];
	if (promoted?.id !== undefined) {
		const applied = await readJson(join(rsiDir, "improvements", promoted.id, "applied.json"), {});
		const components = [];
		for (const component of applied?.components ?? []) {
			const text = await readFile(component.path, "utf8").catch(() => undefined);
			const hash = text === undefined ? undefined : createHash("sha256").update(text, "utf8").digest("hex");
			components.push({
				id: component.id,
				path: component.path,
				present: text !== undefined,
				matches: hash !== undefined && hash === component.hash,
				kind: component.id === "recall-prompt" ? "prompt" : "skill",
			});
		}
		drift = { appliedAt: applied?.at, components };
	}
	report.loop = {
		improveRules: improveRules.map((rule) => ({
			id: rule.id,
			enabled: rule.enabled !== false,
			on: rule.on,
			// Guardrail state is per project (`<rule>@<project>`), so the rule id
			// no longer points at a single `lastRunAt`. Report the newest run.
			lastStatus: state[rule.id]?.lastStatus,
			lastRunAt: newestRunAt(state, rule.id) ?? state[rule.id]?.lastRunAt,
			lastSummary: state[rule.id]?.lastSummary,
		})),
		retryQueue: {
			jobs: queue.jobs.length,
			dead: queue.jobs.filter((job) => job.status === "dead").length,
			pending: queue.jobs.filter((job) => job.status === "pending").length,
		},
		rounds: rounds.length,
		lastRound: last,
		acceptedRounds: accepted.length,
		drift,
	};
}

/**
 * Newest `lastRunAt` across a rule's per-project guardrail entries.
 *
 * Inline rather than imported so this script stays runnable with a bare `node`
 * (it is the first thing to run when the app will not start).
 */
function newestRunAt(state, ruleId) {
	const prefix = `${ruleId}@`;
	let best;
	for (const [key, entry] of Object.entries(state ?? {})) {
		if (key !== ruleId && !key.startsWith(prefix)) continue;
		const at = entry?.lastRunAt;
		if (typeof at !== "string") continue;
		if (best === undefined || at > best) best = at;
	}
	return best;
}

/* 6 — every trigger consideration, including the ones that did nothing. */
{
	const text = await readFile(join(rsiDir, "auto-learn-events.jsonl"), "utf8").catch(() => "");
	const rows = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line);
			if (typeof row.at === "string" && typeof row.ruleId === "string") rows.push(row);
		} catch {
			// ignore a torn line
		}
	}
	const now = Date.now();
	const weekAgo = now - 7 * 86_400_000;
	const byRule = new Map();
	for (const row of rows) {
		const entry = byRule.get(row.ruleId) ?? { ruleId: row.ruleId, fired: 0, ran: 0, skipped: 0, last7d: { ran: 0, guardrail: 0, error: 0 } };
		entry.fired += 1;
		if (row.decision === "ran") {
			entry.ran += 1;
			if (new Date(row.at).getTime() >= weekAgo) entry.last7d.ran += 1;
			if (entry.lastRanAt === undefined || row.at > entry.lastRanAt) {
				entry.lastRanAt = row.at;
				entry.lastStatus = row.status;
			}
		} else {
			entry.skipped += 1;
			if (new Date(row.at).getTime() >= weekAgo) entry.last7d[row.decision === "error" ? "error" : "guardrail"] += 1;
			if (entry.lastSkippedAt === undefined || row.at > entry.lastSkippedAt) {
				entry.lastSkippedAt = row.at;
				entry.lastSkippedReason = row.reason ?? row.decision;
			}
		}
		byRule.set(row.ruleId, entry);
	}
	report.trigger = { events: rows.length, rules: [...byRule.values()], last: rows.slice(-5) };
}

/* 7 — real sessions, grouped by the harness bytes they received. */
{
	const text = await readFile(join(rsiDir, "session-observations.jsonl"), "utf8").catch(() => "");
	const bySession = new Map();
	let anonymous = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line);
			if (typeof row.at !== "string") continue;
			if (typeof row.sessionId === "string") bySession.set(row.sessionId, row);
			else anonymous += 1;
		} catch {
			// ignore a torn line
		}
	}
	const sessions = [...bySession.values()];
	const promptPath = join(rsiDir, "recall-prompt.md");
	let livePromptHash;
	try {
		// Must hash what `before_agent_start` injects: trimmed, then clipped.
		const injected = (await readFile(promptPath, "utf8")).trim().slice(0, 4000);
		if (injected.length > 0) livePromptHash = createHash("sha256").update(injected, "utf8").digest("hex");
	} catch {
		// no prompt file: nothing is live
	}
	const cohorts = new Map();
	for (const row of sessions) {
		const key = typeof row.promptHash === "string" ? row.promptHash : "none";
		const entry = cohorts.get(key) ?? { promptHash: key, sessions: 0, toolCalls: 0, toolErrors: 0, errors: 0, compliant: 0, models: new Set() };
		entry.sessions += 1;
		entry.toolCalls += Number(row.toolCalls ?? 0);
		entry.toolErrors += Number(row.toolErrors ?? 0);
		entry.errors += row.outcome === "error" ? 1 : 0;
		entry.compliant += row.compliance === true ? 1 : 0;
		if (typeof row.model === "string") entry.models.add(row.model);
		cohorts.set(key, entry);
	}
	const shaped = [...cohorts.values()].map((entry) => ({
		promptHash: entry.promptHash,
		live: livePromptHash !== undefined && entry.promptHash === livePromptHash,
		sessions: entry.sessions,
		toolCalls: entry.toolCalls,
		toolErrors: entry.toolErrors,
		errorRate: entry.sessions === 0 ? 0 : entry.errors / entry.sessions,
		toolErrorRate: entry.toolCalls === 0 ? 0 : entry.toolErrors / entry.toolCalls,
		complianceRate: entry.sessions === 0 ? 0 : entry.compliant / entry.sessions,
		models: [...entry.models],
	}));
	report.sessions = {
		observed: sessions.length + anonymous,
		livePromptHash: livePromptHash?.slice(0, 12),
		withLivePrompt: sessions.filter((row) => row.promptHash !== undefined && row.promptHash === livePromptHash).length,
		cohorts: shaped.sort((left, right) => right.sessions - left.sessions),
	};
}

if (json) {
	console.log(JSON.stringify(report, null, 2));
} else {
	console.log(`RSI loop doctor — ${report.checkedAt}`);
	console.log("");
	console.log(`[1] provider   ${report.provider.name ?? "(none)"}/${report.provider.model || "?"} @ ${report.provider.host}`);
	console.log(`    ${report.provider.reachable ? "REACHABLE" : report.provider.answered ? "ANSWERED, NOT OK" : "UNREACHABLE"} (${report.provider.status}; from ${report.provider.source})`);
	console.log(`[2] telemetry recall=${report.telemetry.recall.rows} rows reuse=${report.telemetry.reuse.rows} graduation=${report.telemetry.graduation.rows}`);
	if (report.telemetry.experiences) {
		const e = report.telemetry.experiences;
		console.log(`    experiences: ${e.total} total / ${e.injected} injected / ${e.adopted} adopted / ${e.succeeded} succeeded`);
	}
	console.log(`[3] extraction newest=${report.extraction.newestLesson?.slice(0, 10) ?? "none"} (${report.extraction.ageDays ?? "?"}d ago) pending=${report.extraction.pending}`);
	console.log(`    last extract: ${report.extraction.lastExtract ?? "never"} (${report.extraction.lastStatus ?? "?"})`);
	console.log(`[4] measured  gate=${report.measured.gateCases} with-provenance=${report.measured.withProvenance}`);
	const loop = report.loop;
	for (const rule of loop.improveRules) {
		console.log(`[5] trigger   ${rule.id} ${rule.enabled ? "enabled" : "DISABLED"} on ${rule.on} — last ${rule.lastStatus ?? "never"}${rule.lastRunAt ? ` at ${rule.lastRunAt.slice(0, 16).replace("T", " ")}` : ""}${rule.lastSummary ? ` (${rule.lastSummary})` : ""}`);
	}
	console.log(`    rounds: ${loop.rounds} recorded, ${loop.acceptedRounds} promoted`
		+ (loop.lastRound === undefined ? "" : `; last #${loop.lastRound.round} ${loop.lastRound.accepted ? "PROMOTED" : "rejected"} ${loop.lastRound.score === undefined ? "" : `${(loop.lastRound.score * 100).toFixed(1)}% `}"${loop.lastRound.reason}"`));
	console.log(`    retry queue: ${loop.retryQueue.jobs} job(s), ${loop.retryQueue.pending} pending, ${loop.retryQueue.dead} dead`);
	if (loop.drift === undefined) {
		console.log("    live bytes: no promoted round to check");
	} else {
		for (const component of loop.drift.components) {
			const verdict = !component.present ? "MISSING" : component.matches ? "matches applied.json" : "DRIFTED from applied.json";
			console.log(`    live bytes: ${component.id} (${component.kind}) ${verdict}`);
		}
	}
	const trigger = report.trigger;
	if (trigger.events === 0) {
		console.log("[6] trigger   no consideration recorded — either no session has ended since this build, or the hook is not registered");
	} else {
		for (const rule of trigger.rules) {
			const ran = rule.lastRanAt === undefined ? "never ran" : `ran ${rule.lastRanAt.slice(0, 16).replace("T", " ")}${rule.lastStatus ? ` (${rule.lastStatus})` : ""}`;
			const skipped = rule.lastSkippedAt === undefined ? "" : `; last skip ${rule.lastSkippedReason} at ${rule.lastSkippedAt.slice(0, 16).replace("T", " ")}`;
			const week = `7d: ${rule.last7d.ran} ran / ${rule.last7d.guardrail} skipped / ${rule.last7d.error} error`;
			console.log(`    ${rule.ruleId}: fired ${rule.fired}, ${ran}${skipped} (${week})`);
		}
	}
	const sessions = report.sessions;
	const live = sessions.cohorts.find((cohort) => cohort.live);
	const baseline = sessions.cohorts.find((cohort) => !cohort.live);
	console.log(`[7] sessions  ${sessions.observed} observed; live prompt ${sessions.livePromptHash ?? "(none)"} has ${sessions.withLivePrompt} session(s)`);
	if (live !== undefined) {
		console.log(`    live cohort: error ${(live.errorRate * 100).toFixed(1)}%, tool-error ${(live.toolErrorRate * 100).toFixed(1)}%, compliant ${(live.complianceRate * 100).toFixed(1)}%`);
	}
	if (baseline !== undefined) {
		console.log(`    baseline:    ${baseline.sessions} session(s) without it — error ${(baseline.errorRate * 100).toFixed(1)}%, tool-error ${(baseline.toolErrorRate * 100).toFixed(1)}%, compliant ${(baseline.complianceRate * 100).toFixed(1)}%`);
	}
	if (sessions.observed === 0) {
		console.log("    note: real-session evidence is empty — a promotion can only be judged in replay until the app is used");
	} else if (sessions.withLivePrompt === 0 && sessions.livePromptHash !== undefined) {
		console.log("    note: no session has run with the live prompt yet — its real-world effect is unmeasured");
	}
}
