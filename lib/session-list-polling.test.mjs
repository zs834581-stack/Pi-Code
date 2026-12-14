import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createPollingSessionLister, POLL_SNAPSHOT_TTL_MS } = await jiti.import("./session-list-polling.ts");

const session = (id) => ({ id, path: `/tmp/${id}.jsonl`, cwd: "/proj" });

test("createPollingSessionLister: 复用 TTL 窗口内的结果，不重复扫描", async () => {
  let clock = 1_000;
  let calls = 0;
  const lister = createPollingSessionLister(
    async () => { calls++; return [session(`s${calls}`)]; },
    { now: () => clock, ttlMs: POLL_SNAPSHOT_TTL_MS },
  );

  const first = await lister();
  assert.equal(calls, 1);
  assert.equal(first[0].id, "s1");

  // 窗口内的多次调用（包括并发）都复用同一份，不再触发 load。
  const [a, b] = await Promise.all([lister(), lister()]);
  assert.equal(calls, 1);
  assert.equal(a[0].id, "s1");
  assert.equal(b[0].id, "s1");

  clock += POLL_SNAPSHOT_TTL_MS - 1;
  assert.equal((await lister())[0].id, "s1");
  assert.equal(calls, 1);
});

test("createPollingSessionLister: 窗口过期后重新扫描", async () => {
  let clock = 5_000;
  let calls = 0;
  const lister = createPollingSessionLister(
    async () => { calls++; return [session(`s${calls}`)]; },
    { now: () => clock, ttlMs: 2_000 },
  );

  await lister();
  clock += 2_000;
  const refreshed = await lister();
  assert.equal(calls, 2);
  assert.equal(refreshed[0].id, "s2");
});

test("createPollingSessionLister: 并发调用共享同一个 in-flight promise", async () => {
  let resolveLoad;
  let calls = 0;
  const lister = createPollingSessionLister(
    () => {
      calls++;
      return new Promise((resolve) => { resolveLoad = resolve; });
    },
    { ttlMs: 1_000 },
  );

  const p1 = lister();
  const p2 = lister();
  assert.equal(calls, 1, "第二次调用不应另起扫描");
  resolveLoad([session("shared")]);
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a[0].id, "shared");
  assert.equal(b[0].id, "shared");
});
