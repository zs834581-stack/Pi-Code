import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  chooseReplayStrategy,
  createInProcessReplayRunner,
  pickReplayModel,
  renderPrintOutput,
} = await jiti.import("./rsi-replay.ts");

const MODEL = { provider: "test", id: "test-model" };

function request(overrides = {}) {
  return {
    prompt: "run the eval",
    skillPath: "/skills/demo/SKILL.md",
    cwd: "/work",
    timeoutMs: 1_000,
    ...overrides,
  };
}

function fakeSession({ messages = [], prompt, abort } = {}) {
  const state = { disposed: false, aborted: false, prompts: [], options: [] };
  return {
    state,
    messages,
    async prompt(text, options) {
      state.prompts.push(text);
      state.options.push(options);
      if (prompt !== undefined) await prompt();
    },
    async abort() {
      state.aborted = true;
      if (abort !== undefined) await abort();
    },
    dispose() {
      state.disposed = true;
    },
  };
}

const assistant = (text, stopReason = "stop", extra = {}) => ({
  role: "assistant",
  stopReason,
  content: [{ type: "text", text }],
  ...extra,
});

test("picks the first model, a bare id, or provider/id, and resolves a stale provider by unique id", async () => {
  const runtime = {
    getAvailable: async () => [
      { provider: "p1", id: "first" },
      { provider: "p2", id: "second" },
    ],
  };
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    assert.deepEqual(await pickReplayModel(runtime), { provider: "p1", id: "first" });
    assert.deepEqual(await pickReplayModel(runtime, "second"), { provider: "p2", id: "second" });
    assert.deepEqual(await pickReplayModel(runtime, "p2/second"), { provider: "p2", id: "second" });
    assert.deepEqual(
      await pickReplayModel(runtime, "stale-provider/second"),
      { provider: "p2", id: "second" },
      "the replay side must resolve the same alias the proposer resolves",
    );
  } finally {
    console.warn = original;
  }
  assert.match(warnings.join(" "), /unique model id/);
});

test("replay never guesses between providers that share a model id", async () => {
  const runtime = {
    getAvailable: async () => [
      { provider: "a", id: "same" },
      { provider: "b", id: "same" },
    ],
  };
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    assert.equal(await pickReplayModel(runtime, "missing/same"), undefined);
  } finally {
    console.warn = original;
  }
  assert.match(warnings.join(" "), /ambiguous by id/);
});

test("looks like print mode: the last assistant message's text, one newline per block", () => {
  assert.deepEqual(
    renderPrintOutput([
      { role: "user", content: [] },
      assistant("earlier"),
      assistant("answer", "stop", { content: [{ type: "text", text: "answer" }, { type: "thinking", text: "hidden" }] }),
    ]),
    { stdout: "answer\n", stderr: "", exitCode: 0 },
  );
  assert.deepEqual(renderPrintOutput([assistant("", "error", { errorMessage: "model exploded" })]), {
    stdout: "",
    stderr: "model exploded",
    exitCode: 1,
  });
  assert.deepEqual(renderPrintOutput([assistant("cut", "length")]).stderr, "Response was truncated: the model reached its output token limit.");
});

test("runs the prompt against one session and disposes it", async () => {
  const session = fakeSession({ messages: [assistant("the answer")] });
  let received;
  const runner = createInProcessReplayRunner({
    agentDir: "/agent",
    deps: {
      runtime: { getAvailable: async () => [MODEL] },
      async createSession(options) {
        received = options;
        return session;
      },
    },
  });

  const outcome = await runner.run(request({ model: "test/test-model" }));
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.stdout, "the answer\n");
  assert.equal(outcome.stderr, "");
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.spawnError, undefined);
  assert.deepEqual(received, {
    cwd: "/work",
    agentDir: "/agent",
    skillPath: "/skills/demo/SKILL.md",
    model: MODEL,
    runtime: received.runtime,
  });
  assert.deepEqual(session.state.prompts, ["run the eval"]);
  assert.deepEqual(session.state.options, [{ expandPromptTemplates: false }]);
  assert.equal(session.state.disposed, true);
});

test("a missing model is a spawn error, not a silent default", async () => {
  let created = false;
  const runner = createInProcessReplayRunner({
    deps: {
      runtime: { getAvailable: async () => [MODEL] },
      async createSession() {
        created = true;
        return fakeSession();
      },
    },
  });

  const outcome = await runner.run(request({ model: "other/model" }));
  assert.equal(outcome.exitCode, null);
  assert.match(outcome.spawnError, /model not available: other\/model/);
  assert.equal(created, false);
});

test("a runtime that cannot be created reports a spawn error", async () => {
  const runner = createInProcessReplayRunner({
    createDeps: async () => {
      throw new Error("auth.json is unreadable");
    },
  });
  const outcome = await runner.run(request());
  assert.equal(outcome.exitCode, null);
  assert.equal(outcome.spawnError, "auth.json is unreadable");
});

test("a prompt that throws exits 1 and keeps the message", async () => {
  const session = fakeSession({
    messages: [],
    prompt: async () => {
      throw new Error("provider refused");
    },
  });
  const runner = createInProcessReplayRunner({
    deps: {
      runtime: { getAvailable: async () => [MODEL] },
      createSession: async () => session,
    },
  });

  const outcome = await runner.run(request());
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.stderr, "provider refused");
  assert.equal(session.state.disposed, true);
});

test("a timeout aborts the session, keeps partial output, and reports a killed child", async () => {
  let release;
  const session = fakeSession({
    messages: [assistant("partial answer")],
    prompt: () => new Promise((resolve) => {
      release = resolve;
    }),
    abort: () => release?.(),
  });
  const runner = createInProcessReplayRunner({
    abortGraceMs: 10,
    deps: {
      runtime: { getAvailable: async () => [MODEL] },
      createSession: async () => session,
    },
  });

  const outcome = await runner.run(request({ timeoutMs: 10 }));
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.exitCode, null);
  assert.match(outcome.stderr, /replay timed out after 10ms/);
  assert.equal(outcome.stdout, "partial answer\n");
  assert.equal(session.state.aborted, true);
  assert.equal(session.state.disposed, true);
});

test("passes the caller's project and executable to CLI discovery", () => {
  let received;
  const strategy = chooseReplayStrategy({
    env: {},
    dataDir: "/rsi",
    cwd: "/work",
    execPath: "/node/bin/node",
    fileExists: () => false,
    warn: () => {},
    resolveCli: (options) => {
      received = options;
      return undefined;
    },
  });
  assert.deepEqual(strategy, { kind: "in-process" });
  assert.equal(received.cwd, "/work");
  assert.equal(received.execPath, "/node/bin/node");
});

test("an explicit CLI wins; otherwise replay runs in process", () => {
  const cli = (piBin, argsPrefix = []) => ({ kind: "cli", piBin, argsPrefix });

  assert.deepEqual(
    chooseReplayStrategy({
      env: {},
      dataDir: "/rsi",
      filePiBin: "/configured/pi",
      resolveCli: () => ({ piBin: "node", argsPrefix: ["cli.js"] }),
    }),
    cli("node", ["cli.js"]),
  );
  assert.deepEqual(
    chooseReplayStrategy({ env: {}, dataDir: "/rsi", resolveCli: () => undefined }),
    { kind: "in-process" },
  );
  // A bare name the resolver already rejected is not a user choice: trusting it
  // again made every replay spawn-fail with ENOENT while the status line claimed
  // the in-process fallback was active.
  assert.deepEqual(
    chooseReplayStrategy({ env: {}, dataDir: "/rsi", filePiBin: "pi", resolveCli: () => undefined }),
    { kind: "in-process" },
  );
  assert.deepEqual(
    chooseReplayStrategy({
      env: { PI_RSI_PI_BIN: "pi-env" },
      dataDir: "/rsi",
      filePiBin: "/configured/pi",
      resolveCli: () => undefined,
    }),
    cli("pi-env"),
  );
  assert.deepEqual(
    chooseReplayStrategy({
      env: {},
      dataDir: "/rsi",
      filePiBin: "/configured/pi",
      resolveCli: () => undefined,
    }),
    cli("/configured/pi"),
  );
  // A configured path that no longer exists still selects the CLI: improve
  // must fail with a spawn error instead of quietly using another runtime.
  assert.deepEqual(
    chooseReplayStrategy({
      env: {},
      dataDir: "/rsi",
      filePiBin: "/stale/pi",
      resolveCli: () => undefined,
    }),
    cli("/stale/pi"),
  );
});
