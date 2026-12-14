import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

export const LOCK_DIR = ".lock";

export interface LockOptions {
	waitMs?: number;
	staleMs?: number;
	pollMs?: number;
}

export async function withStoreLock<T>(dir: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
	const lock = join(dir, LOCK_DIR);
	const waitMs = options.waitMs ?? 3000;
	const staleMs = options.staleMs ?? 30000;
	const pollMs = options.pollMs ?? 40;
	const deadline = Date.now() + waitMs;
	await mkdir(dir, { recursive: true });
	for (;;) {
		try {
			await mkdir(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				const info = await stat(lock);
				if (Date.now() - info.mtimeMs > staleMs) {
					await rm(lock, { recursive: true, force: true });
					continue;
				}
			} catch {
				// Holder released between mkdir and stat; retry immediately.
			}
			if (Date.now() >= deadline) throw new Error(`lock timeout: ${lock}`);
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
	}
	try {
		return await fn();
	} finally {
		await rm(lock, { recursive: true, force: true });
	}
}
