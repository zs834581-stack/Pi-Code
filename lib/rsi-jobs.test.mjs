import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { IMPROVEMENT_CLAIM_TTL_MS, readRsiJob, resetRsiJobs, startRsiJob, tryClaimImprovementCwd, waitForRsiJob } = await jiti.import("./rsi-jobs.ts");

beforeEach(() => resetRsiJobs());

const done = (message = "done") => async () => ({ ok: true, status: "promoted", message });

test("a job runs in the background and keeps its result", async () => {
  const job = startRsiJob("/project", done());
  assert.equal(job.status, "running");
  assert.equal(job.result, undefined);

  const finished = await waitForRsiJob(job.id);
  assert.equal(finished.status, "done");
  assert.equal(finished.result.message, "done");
  assert.ok(finished.finishedAt);
  assert.ok(finished.elapsedMs >= 0);
});

test("a run that reports failure ends as error", async () => {
  const job = startRsiJob("/project", async () => ({ ok: false, status: "error", message: "no judge model" }));
  const finished = await waitForRsiJob(job.id);
  assert.equal(finished.status, "error");
  assert.equal(finished.result.message, "no judge model");
});

test("a run that throws is reported instead of crashing the route", async () => {
  const job = startRsiJob("/project", async () => {
    throw new Error("replay exploded");
  });
  const finished = await waitForRsiJob(job.id);
  assert.equal(finished.status, "error");
  assert.equal(finished.result.ok, false);
  assert.equal(finished.result.message, "replay exploded");
});

test("one running job per project, but two projects run side by side", async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const first = startRsiJob("/one", async () => {
    await blocked;
    return { ok: true, status: "promoted", message: "first" };
  });
  const again = startRsiJob("/one", done("second"));
  assert.equal(again.id, first.id);
  assert.equal(again.status, "running");

  const other = startRsiJob("/two", done("other"));
  assert.notEqual(other.id, first.id);

  release();
  assert.equal((await waitForRsiJob(first.id)).status, "done");
  assert.equal((await waitForRsiJob(other.id)).status, "done");

  const restarted = startRsiJob("/one", done("third"));
  assert.notEqual(restarted.id, first.id);
});

test("finished jobs expire after ten minutes, running jobs do not", async () => {
  const job = startRsiJob("/project", done(), () => 1_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(readRsiJob(job.id, 1_000 + 60_000).status, "done");
  assert.equal(readRsiJob(job.id, 1_000 + 11 * 60_000), undefined);

  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const running = startRsiJob("/other", async () => {
    await blocked;
    return { ok: true, status: "promoted", message: "late" };
  }, () => 1_000);
  assert.equal(readRsiJob(running.id, 1_000 + 60 * 60_000).status, "running");
  release();
  await waitForRsiJob(running.id);
});

test("a running job that never settles is failed at the hard cap", async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const job = startRsiJob("/stuck", async () => {
    await blocked;
    return { ok: true, status: "promoted", message: "late" };
  }, () => 1_000);

  const late = 1_000 + 2 * 60 * 60 * 1000 + 10 * 60 * 1000;
  const stale = readRsiJob(job.id, late);
  assert.equal(stale.status, "error");
  assert.match(stale.result.message, /hard cap/);

  // The project is no longer blocked: a new Improve click starts a fresh job.
  const next = startRsiJob("/stuck", done("retry"), () => late);
  assert.notEqual(next.id, job.id);
  release();
  await waitForRsiJob(job.id);
});

test("reading an unknown job returns undefined", () => {
  assert.equal(readRsiJob("missing"), undefined);
});

test("one improvement round per project, across every entry point", () => {
  const release = tryClaimImprovementCwd("/project");
  assert.equal(typeof release, "function");
  assert.equal(tryClaimImprovementCwd("/project"), undefined, "a second round is refused");
  release?.();
  const again = tryClaimImprovementCwd("/project");
  assert.equal(typeof again, "function", "released after the round finishes");
  again?.();
});

test("the same folder spelled differently is the same claim", () => {
  const release = tryClaimImprovementCwd("/project/./work");
  assert.equal(tryClaimImprovementCwd("/project/work"), undefined, "paths are normalised before comparison");
  release?.();
});

test("a claim leaked by a killed round expires at the hard cap", () => {
  const t0 = 1_000_000;
  const claimed = tryClaimImprovementCwd("/project", t0);
  assert.equal(typeof claimed, "function");
  // Nothing releases this claim: the round died without unwinding (ENOSPC, a
  // killed replay, a restart). A Set kept it forever and every later round was
  // answered with "already running".
  assert.equal(tryClaimImprovementCwd("/project", t0 + 60_000), undefined, "a live round keeps the project");
  const recovered = tryClaimImprovementCwd("/project", t0 + IMPROVEMENT_CLAIM_TTL_MS + 1);
  assert.equal(typeof recovered, "function", "past the cap the claim is stale, not authoritative");

  // The dead round's `finally` can still run later; it must not free the round
  // that replaced it.
  claimed?.();
  assert.equal(tryClaimImprovementCwd("/project", t0 + IMPROVEMENT_CLAIM_TTL_MS + 2), undefined);
  recovered?.();
  assert.equal(typeof tryClaimImprovementCwd("/project", t0 + IMPROVEMENT_CLAIM_TTL_MS + 3), "function");
});

test("startRsiJob treats two spellings of one project as the same running job", async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const first = startRsiJob("/project", async () => {
    await blocked;
    return { ok: true, status: "promoted", message: "first" };
  });
  const same = startRsiJob("/project/./work/..", done("second"));
  assert.equal(same.id, first.id, "the job registry uses the same canonical project key as the claim");
  release();
  await waitForRsiJob(first.id);
});
