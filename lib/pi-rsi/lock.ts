import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const LOCK_DIR = ".lock";
const OWNER_FILE = "owner";

export interface LockOptions {
	waitMs?: number;
	staleMs?: number;
	pollMs?: number;
}

export async function withStoreLock<T>(dir: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
	const lock = join(dir, LOCK_DIR);
	const waitMs = options.waitMs ?? 10_000;
	const staleMs = options.staleMs ?? 30000;
	const pollMs = options.pollMs ?? 40;
	const deadline = Date.now() + waitMs;
	const ownerFile = join(lock, OWNER_FILE);
	const token = randomUUID();
	await mkdir(dir, { recursive: true });
	for (;;) {
		try {
			await mkdir(lock);
			try {
				await writeFile(ownerFile, token, "utf8");
			} catch (error) {
				await rm(lock, { recursive: true, force: true }).catch(() => undefined);
				throw error;
			}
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
		// Only remove a lock this call still owns: after a stale-lock reclaim a
		// late release from the previous holder must not delete the new holder's
		// lock and let a third writer in concurrently.
		try {
			const owner = await readFile(ownerFile, "utf8");
			if (owner.trim() === token) await rm(lock, { recursive: true, force: true });
		} catch {
			// The owner file is gone or the lock was reclaimed: leave it alone.
		}
	}
}
