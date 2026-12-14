import { type ChildProcess, spawn } from "node:child_process";
import type { ReplayOutcome, ReplayRequest, ReplayRunner } from "./types.ts";

export interface ReplayRunnerOptions {
	piBin: string;
	argsPrefix?: string[];
	env?: Record<string, string>;
	killGraceMs?: number;
	maxOutputChars?: number;
}

const MAX_OUTPUT = 100_000;
const HARD_KILL_TIMEOUT_MS = 10_000;

function appendOutput(current: string, chunk: string, max: number): string {
	const next = current + chunk;
	return next.length > max ? next.slice(0, max) : next;
}

function killTree(child: ChildProcess): void {
	if (child.pid === undefined || child.killed) return;
	if (process.platform === "win32") {
		const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
			stdio: "ignore",
			windowsHide: true,
		});
		killer.on("error", () => child.kill());
	} else {
		child.kill("SIGKILL");
	}
}

export function createReplayRunner(options: ReplayRunnerOptions): ReplayRunner {
	const maxOutput = Math.max(1_000, options.maxOutputChars ?? MAX_OUTPUT);
	return {
		run(request: ReplayRequest): Promise<ReplayOutcome> {
			return new Promise((resolve) => {
				const started = Date.now();
				const env = {} as NodeJS.ProcessEnv;
				for (const [key, value] of Object.entries(process.env)) {
					if (value !== undefined) env[key] = value;
				}
				Object.assign(env, options.env ?? {}, { PI_RSI_SKILL: request.skillPath });
				const args = [
					...(options.argsPrefix ?? []),
					"--print",
					"--mode",
					"text",
					"--no-session",
					"--no-extensions",
					"--no-mcp",
					"--no-skills",
					"--no-context-files",
					"--no-themes",
					"--no-prompt-templates",
					"--offline",
					"--skill",
					request.skillPath,
					...(request.model === undefined ? [] : ["--model", request.model]),
					"--",
					request.prompt,
				];
				let stdout = "";
				let stderr = "";
				let timedOut = false;
				let finished = false;
				let timer: NodeJS.Timeout | undefined;
				let forceTimer: NodeJS.Timeout | undefined;
				let hardTimer: NodeJS.Timeout | undefined;
				const clearTimers = (): void => {
					if (timer !== undefined) clearTimeout(timer);
					if (forceTimer !== undefined) clearTimeout(forceTimer);
					if (hardTimer !== undefined) clearTimeout(hardTimer);
				};
				const finish = (exitCode: number | null, spawnError?: string): void => {
					if (finished) return;
					finished = true;
					clearTimers();
					resolve({
						exitCode,
						stdout,
						stderr,
						timedOut,
						...(spawnError === undefined ? {} : { spawnError }),
						durationMs: Date.now() - started,
					});
				};
				let child: ChildProcess;
				try {
					child = spawn(options.piBin, args, {
						cwd: request.cwd,
						env,
						stdio: ["pipe", "pipe", "pipe"],
						shell: false,
						windowsHide: true,
					});
				} catch (error) {
					finish(null, error instanceof Error ? error.message : String(error));
					return;
				}
				child.stdout?.on("data", (chunk: unknown) => {
					stdout = appendOutput(stdout, String(chunk), maxOutput);
				});
				child.stderr?.on("data", (chunk: unknown) => {
					stderr = appendOutput(stderr, String(chunk), maxOutput);
				});
				child.on("error", (error) => finish(null, error.message));
				child.on("close", (code) => finish(code));
				child.stdin?.end();
				timer = setTimeout(
					() => {
						if (finished) return;
						timedOut = true;
						killTree(child);
						forceTimer = setTimeout(
							() => {
								if (finished) return;
								try {
									child.kill();
								} catch {
									// Fall through to the hard timeout if the child is already gone.
								}
								hardTimer = setTimeout(() => finish(null), HARD_KILL_TIMEOUT_MS);
								hardTimer.unref();
							},
							Math.max(1, options.killGraceMs ?? 1_000),
						);
						forceTimer.unref();
					},
					Math.max(1, request.timeoutMs),
				);
			});
		},
	};
}
