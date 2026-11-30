/**
 * Closed-loop doctor: check the things that make the RSI/RRSI loop look dead,
 * and report evidence instead of guesses.
 *
 *   node --experimental-strip-types scripts/rsi-loop-doctor.mjs [--json]
 *
 * Checks (exit code is always 0 — this reports, it does not gate):
 *   provider  — the configured default model endpoint resolves and answers;
 *   telemetry — recall/reuse/graduation files exist and have rows;
 *   extraction — newest lesson age and pending-replay backlog;
 *   gates     — how many gate cases have provenance (the measured surface).
 *
 * The point is to separate "the code is broken" from "no run has happened yet":
 * three of these can be healthy in code while the data on disk is empty because
 * the feature shipped after those sessions, or the app was not used.
 */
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
	const provider = settings.defaultProvider;
	const entry = models.providers?.[provider];
	let host = "";
	try {
		host = new URL(entry?.baseUrl ?? "").host;
	} catch {
		host = "(invalid baseUrl)";
	}
	let reachable = false;
	let status = "no provider configured";
	if (entry?.baseUrl !== undefined && entry.apiKey !== undefined) {
		try {
			const body = JSON.stringify({
				model: settings.defaultModel ?? entry.models?.[0]?.id ?? "",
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
			reachable = /^HTTP 2/.test(status);
		} catch (error) {
			status = error instanceof Error ? error.message.slice(0, 80) : "unknown error";
		}
	}
	report.provider = { name: provider, model: settings.defaultModel, host, reachable, status };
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

if (json) {
	console.log(JSON.stringify(report, null, 2));
} else {
	console.log(`RSI loop doctor — ${report.checkedAt}`);
	console.log("");
	console.log(`[1] provider   ${report.provider.name}/${report.provider.model ?? "?"} @ ${report.provider.host}`);
	console.log(`    ${report.provider.reachable ? "REACHABLE" : "UNREACHABLE"} (${report.provider.status})`);
	console.log(`[2] telemetry recall=${report.telemetry.recall.rows} rows reuse=${report.telemetry.reuse.rows} graduation=${report.telemetry.graduation.rows}`);
	if (report.telemetry.experiences) {
		const e = report.telemetry.experiences;
		console.log(`    experiences: ${e.total} total / ${e.injected} injected / ${e.adopted} adopted / ${e.succeeded} succeeded`);
	}
	console.log(`[3] extraction newest=${report.extraction.newestLesson?.slice(0, 10) ?? "none"} (${report.extraction.ageDays ?? "?"}d ago) pending=${report.extraction.pending}`);
	console.log(`    last extract: ${report.extraction.lastExtract ?? "never"} (${report.extraction.lastStatus ?? "?"})`);
	console.log(`[4] measured  gate=${report.measured.gateCases} with-provenance=${report.measured.withProvenance}`);
}
