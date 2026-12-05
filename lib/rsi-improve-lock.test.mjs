/**
 * The cross-process improvement claim.
 *
 * `tryClaimImprovementCwd` only serializes rounds inside one Node process. Two
 * processes (the Next server that owns the panel/scheduler and the agent process
 * that fires lifecycle hooks) each pass that check, replay against their own
 * baseline and write the same components. These cases pin the on-disk claim that
 * closes that window, including the two ways it can go wrong: a dead holder left
 * behind by a killed round, and a late release from a round whose claim already
 * expired.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const mod = await jiti.import("@/lib/rsi-improve-lock.ts");
const { claimImproveLock, improveLockPath, IMPROVE_LOCK_STALE_MS } = mod;

async function withDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), "rsi-lock-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function readOwner(path) {
	return JSON.parse(await readFile(path, "utf8"));
}

test("one claim per project, held until released", () =>
	withDir(async (dir) => {
		const first = claimImproveLock(dir, "/proj/a");
		assert.equal(first.kind, "held");
		const path = improveLockPath(dir, "/proj/a");
		const owner = await readOwner(path);
		assert.equal(owner.pid, process.pid);
		assert.equal(owner.host, hostname());
		assert.equal(typeof owner.token, "string");

		// A duplicate claim in the same process is a real contention case: the
		// second round would rewrite the first round's components. It must be
		// refused rather than stealing the file.
		const second = claimImproveLock(dir, "/proj/a");
		assert.equal(second.kind, "busy");
		assert.equal(second.owner.pid, process.pid);

		// Another project is a different file and stays free.
		const other = claimImproveLock(dir, "/proj/b");
		assert.equal(other.kind, "held");

		first.release();
		first.release();
		const reacquired = claimImproveLock(dir, "/proj/a");
		assert.equal(reacquired.kind, "held");

		other.release();
		reacquired.release();
	}));

test("a claim left by a dead or expired holder is reclaimed", () =>
	withDir(async (dir) => {
		const path = improveLockPath(dir, "/proj/stale");
		await mkdir(join(dir, "locks"), { recursive: true });
		// Same host, no longer running: past the hard cap no round can still be
		// alive, so the file must not block the project forever.
		const old = new Date(Date.now() - IMPROVE_LOCK_STALE_MS - 60_000).toISOString();
		await writeFile(path, JSON.stringify({ pid: 999_999, host: hostname(), token: "dead", at: old }), "utf8");

		const claim = claimImproveLock(dir, "/proj/stale");
		assert.equal(claim.kind, "held");
		assert.notEqual((await readOwner(path)).token, "dead");

		// A late release from the dead round must not delete the live claim.
		await writeFile(path, JSON.stringify({ pid: process.pid, host: hostname(), token: "live", at: new Date().toISOString() }), "utf8");
		if (claim.kind === "held") claim.release();
		assert.equal((await readOwner(path)).token, "live");
	}));

test("a lock file that is still being written is not stolen", () =>
	withDir(async (dir) => {
		const path = improveLockPath(dir, "/proj/partial");
		await mkdir(join(dir, "locks"), { recursive: true });
		// `wx` creates the file before the holder fills it; that gap is not a
		// corrupt claim worth stealing.
		await writeFile(path, "", "utf8");
		assert.equal(claimImproveLock(dir, "/proj/partial").kind, "busy");

		// The same empty file an hour later is an abandoned claim.
		const old = new Date(Date.now() - 60 * 60 * 1000);
		await utimes(path, old, old);
		assert.equal(claimImproveLock(dir, "/proj/partial").kind, "held");
	}));

test("a shared data dir on another machine is bounded by the TTL", () =>
	withDir(async (dir) => {
		const path = improveLockPath(dir, "/proj/remote");
		await mkdir(join(dir, "locks"), { recursive: true });
		const write = (at) =>
			writeFile(path, JSON.stringify({ pid: 1, host: "some-other-host", token: "remote", at }), "utf8");

		await write(new Date().toISOString());
		assert.equal(claimImproveLock(dir, "/proj/remote").kind, "busy");

		await write(new Date(Date.now() - IMPROVE_LOCK_STALE_MS - 60_000).toISOString());
		assert.equal(claimImproveLock(dir, "/proj/remote").kind, "held");
	}));

test("an unusable lock directory degrades instead of reporting contention", () =>
	withDir(async (dir) => {
		// The data dir path is occupied by a file, so `<dir>/locks` cannot be made.
		const blocked = join(dir, "blocked");
		await writeFile(blocked, "", "utf8");
		const claim = claimImproveLock(blocked, "/proj/x");
		assert.equal(claim.kind, "degraded");
		assert.match(claim.reason, /EEXIST|ENOTDIR|ENOENT|EPERM|EACCES/);
	}));
