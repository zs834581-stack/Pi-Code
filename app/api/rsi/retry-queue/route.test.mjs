import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-retry-route-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, POST } = await jiti.import("./route.ts");
const q = await jiti.import("@/lib/rsi-retry-queue.ts");

after(async () => {
  if (originalDir === undefined) delete process.env.PI_RSI_DIR;
  else process.env.PI_RSI_DIR = originalDir;
  await rm(dir, { recursive: true, force: true });
});

const rule = { id: "extract-on-task", enabled: true, on: "task_complete", action: "extract" };
const post = (body) => POST(new Request("http://localhost/api/rsi/retry-queue", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
}));

test("GET reports an empty durable queue on a healthy install", async () => {
  const response = await GET();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.summary, { total: 0, pending: 0, due: 0, running: 0, dead: 0 });
  assert.deepEqual(body.jobs, []);
});

test("retry_now revives exhausted entries and clear empties the queue", async () => {
  const oneAttempt = q.resolveRetryQueueOptions({ maxAttempts: 1 });
  const dead = q.upsertRetryFailure(q.emptyRetryQueue(), {
    rule, cwd: "/proj", lastError: "judge 500",
  }, new Date(), oneAttempt);
  q.saveRetryQueue(dir, dead);
  const before = await (await GET()).json();
  assert.equal(before.summary.dead, 1);
  assert.equal(before.jobs[0].action, "extract");
  assert.equal(before.jobs[0].lastError, "judge 500");

  const revived = await post({ action: "retry_now" });
  assert.equal(revived.status, 200);
  const afterRetry = await revived.json();
  assert.equal(afterRetry.count, 1);
  assert.equal(afterRetry.jobs[0].status, "pending");
  assert.equal(afterRetry.jobs[0].attempts, 0);

  const cleared = await post({ action: "clear", key: rule.id });
  const afterClear = await cleared.json();
  assert.equal(afterClear.count, 1);
  assert.equal(afterClear.summary.total, 0);
  assert.equal((await (await GET()).json()).summary.total, 0);
});

test("unknown actions and malformed bodies are rejected", async () => {
  assert.equal((await post({ action: "launch" })).status, 400);
  assert.equal((await post("not json")).status, 400);
});
