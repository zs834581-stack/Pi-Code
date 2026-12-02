import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("./useScheduledTasks.ts", import.meta.url), "utf8");
const script = new Script(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText);
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

// Fresh module per fixture: the store keeps listeners and in-flight state at
// module scope. The stream stand-in records its callbacks so `onOpen` can be
// fired exactly as EventSource would fire it.
function fixture() {
  let now = 1_000;
  let listCalls = 0;
  let unsubscribe = null;
  const stream = {};
  const exports = {};
  script.runInNewContext({
    exports,
    require(id) {
      if (id === "react") {
        return {
          useSyncExternalStore(subscribe, getSnapshot) {
            unsubscribe ??= subscribe(() => undefined);
            return getSnapshot();
          },
        };
      }
      if (id === "@/lib/scheduled-tasks/client") {
        return {
          scheduledApi: {
            list: async () => {
              listCalls += 1;
              await settle();
              return { tasks: [], scheduler: { owner: true, ownerInfo: null } };
            },
          },
        };
      }
      if (id === "@/lib/scheduled-tasks/shared-stream") {
        return { openSharedEventStream: (options) => { Object.assign(stream, options); return () => undefined; } };
      }
      throw new Error(`Unexpected import ${id}`);
    },
    setTimeout,
    clearTimeout,
    Date: class extends Date { static now() { return now; } },
  });
  return {
    ...exports,
    stream,
    get listCalls() { return listCalls; },
    advance(ms) { now += ms; },
    unmount() { unsubscribe?.(); unsubscribe = null; },
  };
}

test("the first subscriber and the stream open share one list GET", async () => {
  const store = fixture();
  store.useScheduledTasks();
  store.stream.onOpen();
  await settle();
  assert.equal(store.listCalls, 1);
  assert.equal(store.useScheduledTasks().loaded, true);
  store.unmount();
});

test("concurrent explicit refreshes share one in-flight GET", async () => {
  const store = fixture();
  await Promise.all([store.refreshScheduledTasks(), store.refreshScheduledTasks()]);
  assert.equal(store.listCalls, 1);
});

test("a real reconnect still reloads after the fresh-load window", async () => {
  const store = fixture();
  store.useScheduledTasks();
  await settle();
  store.advance(3_000);
  store.stream.onOpen();
  await settle();
  assert.equal(store.listCalls, 2);
  store.unmount();
});
