import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { readRsiJob, resetRsiJobs, startRsiJob, waitForRsiJob } = await jiti.import("./rsi-jobs.ts");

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

test("reading an unknown job returns undefined", () => {
  assert.equal(readRsiJob("missing"), undefined);
});
