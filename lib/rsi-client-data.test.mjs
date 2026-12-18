import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { rsiFetch, clearRsiFetchCache } = await jiti.import("./rsi-client-data.ts");

test("RSI GETs share one in-flight response; writes invalidate the snapshot", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ calls }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    clearRsiFetchCache();
    const [a, b] = await Promise.all([
      rsiFetch("/api/rsi/config"),
      rsiFetch("/api/rsi/config"),
    ]);
    assert.equal(calls, 1, "并发的同一 URL 只发一次请求");
    assert.deepEqual(await a.json(), { calls: 1 });
    assert.deepEqual(await b.json(), { calls: 1 }, "去重后的 Response 可被多次消费");

    await rsiFetch("/api/rsi/config", { method: "PUT", body: "{}" });
    assert.equal(calls, 2, "写请求直通网络");
    const fresh = await rsiFetch("/api/rsi/config");
    assert.deepEqual(await fresh.json(), { calls: 3 }, "写请求后 GET 拿到新数据");
  } finally {
    globalThis.fetch = originalFetch;
    clearRsiFetchCache();
  }
});

test("GETs with different request init do not share one cache entry", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ calls }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    clearRsiFetchCache();
    const [a, b] = await Promise.all([
      rsiFetch("/api/rsi/config", { headers: { "x-tenant": "one" } }),
      rsiFetch("/api/rsi/config", { headers: { "x-tenant": "two" } }),
    ]);
    assert.equal(calls, 2, "不同请求头不能共用同一条 GET 缓存");
    assert.deepEqual(await a.json(), { calls: 1 });
    assert.deepEqual(await b.json(), { calls: 2 });
  } finally {
    globalThis.fetch = originalFetch;
    clearRsiFetchCache();
  }
});
