import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { LOCK_DIR, withStoreLock } from "./pi-rsi/lock.ts";

test("a late release after a stale-lock reclaim leaves the new owner's lock", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-rsi-lock-owner-"));
	try {
		const ownerFile = join(dir, LOCK_DIR, "owner");
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		const holder = withStoreLock(dir, () => gate);
		for (let attempt = 0; attempt < 100 && !existsSync(ownerFile); attempt += 1) await delay(5);
		assert.equal(existsSync(ownerFile), true, "the holder records its ownership token");

		// Another process treats the lock as stale, reclaims it and writes its
		// own token. The old holder now finishing must not delete the new lock.
		await writeFile(ownerFile, "reclaimer", "utf8");
		release();
		await holder;
		assert.equal(await readFile(ownerFile, "utf8"), "reclaimer");
		await stat(join(dir, LOCK_DIR));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a lock still owned by its holder is removed on release", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-rsi-lock-release-"));
	try {
		await withStoreLock(dir, async () => {
			assert.equal(existsSync(join(dir, LOCK_DIR, "owner")), true);
		});
		assert.equal(existsSync(join(dir, LOCK_DIR)), false, "the owner releases its own lock");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
