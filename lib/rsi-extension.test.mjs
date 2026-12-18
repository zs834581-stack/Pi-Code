import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  contextCompletion,
  createPiWebRsiExtension,
  resolvePiBinCandidates,
  resolvePiRsiDataDir,
  resolvePiRsiReplayCommand,
} = await jiti.import("./rsi-extension.ts");
const { effectiveRsiSettings, writeRsiFileConfig } = await jiti.import("./rsi-config.ts");
const {
  appendExperience,
  createExperience,
  experienceFilePath,
  loadArchive,
  loadExperiences,
  writePending,
} = await jiti.import("./pi-rsi/store.ts");
const { readPendingReport } = await jiti.import("./rsi-maintenance.ts");
const queue = await jiti.import("./rsi-retry-queue.ts");

const COMMANDS = [
  "rsi-remember",
  "rsi-credit",
  "rsi-extract",
  "rsi-consolidate",
  "rsi-status",
  "rsi-improve",
];

function fakePi() {
  const commands = [];
  const tools = [];
  return {
    commands,
    tools,
    on() {},
    registerCommand(name) {
      commands.push(name);
    },
    registerTool(tool) {
      tools.push(tool.name);
    },
  };
}

test("resolves PI_RSI_DIR before the agent directory", () => {
  const custom = join(tmpdir(), "rsi-custom");
  assert.equal(
    resolvePiRsiDataDir({
      env: { PI_RSI_DIR: custom },
      agentDir: join(tmpdir(), "agent"),
    }),
    custom,
  );
});

test("leaves PI_RSI_PI_BIN to pi-rsi", () => {
  assert.equal(
    resolvePiRsiReplayCommand({
      env: { PI_RSI_PI_BIN: "custom-pi" },
      cwd: tmpdir(),
    }),
    undefined,
  );
});

test("uses the bundled CLI through the current Node executable", async () => {
  const root = await mkdtemp(join(tmpdir(), "rsi-cli-"));
  const cli = join(
    root,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "bundle",
    "cli.js",
  );
  await mkdir(join(cli, ".."), { recursive: true });
  await writeFile(cli, "");
  try {
    assert.deepEqual(
      resolvePiRsiReplayCommand({
        env: {},
        cwd: root,
        execPath: "node.exe",
      }),
      { piBin: "node.exe", argsPrefix: [cli] },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("suggests the configured, env, and PATH pi executables", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "rsi-pibin-"));
  try {
    await writeFile(
      join(dataDir, "rsi-config.json"),
      `${JSON.stringify({ improve: { piBin: "/opt/configured-pi" } })}\n`,
    );
    const pathHit = join("/tools", process.platform === "win32" ? "pi.cmd" : "pi");
    const candidates = resolvePiBinCandidates({
      env: { PI_RSI_PI_BIN: "/env/pi", PATH: `/empty${delimiter}/tools` },
      dataDir,
      fileExists: (path) => path === pathHit,
    });
    assert.deepEqual(candidates, ["/opt/configured-pi", "/env/pi", pathHit]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("gives /rsi-improve an in-process runner when no pi CLI exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "rsi-in-process-"));
  try {
    let captured;
    const extension = createPiWebRsiExtension({
      env: { PI_RSI_DIR: root },
      agentDir: root,
      cwd: root,
      execPath: join(root, "node.exe"),
      fileExists: () => false,
      warn: () => {},
      rsiFactory: (_pi, options) => {
        captured = options;
      },
    });
    extension.factory(fakePi());
    assert.equal(typeof captured?.improveDeps?.runner?.run, "function");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pending replay resolves a renamed provider through the unique model id", async () => {
  const root = await mkdtemp(join(tmpdir(), "rsi-model-alias-"));
  const agentDir = join(root, "agent");
  const dataDir = join(agentDir, "rsi");
  const warnings = [];
  const originalWarn = console.warn;
  try {
    console.warn = (...args) => warnings.push(args.join(" "));
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, "rsi-config.json"),
      `${JSON.stringify({
        config: { model: "old-provider/target-model" },
        maintenance: { autoRetryPending: true, retryPendingMax: 5 },
      })}\n`,
    );
    await writePending(dataDir, {
      digest: "the build broke while reusing the cache",
      errors: [{ tool: "bash", text: "cache is stale" }],
      cwd: root,
      reason: "failure",
      origin: "auto",
      createdAt: new Date().toISOString(),
    });
    const handlers = new Map();
    const pi = {
      ...fakePi(),
      on(name, handler) {
        handlers.set(name, handler);
      },
    };
    const extension = createPiWebRsiExtension({
      env: { PI_RSI_DIR: dataDir },
      agentDir,
      cwd: root,
      rsiFactory: () => {},
    });
    extension.factory(pi);
    const replay = handlers.get("before_agent_start");
    const fallback = { provider: "fallback", id: "fallback-model" };
    const target = { provider: "new-provider", id: "target-model" };
    let completedWith;
    const ctx = {
      model: fallback,
      modelRegistry: {
        find: () => undefined,
        getAvailable: () => [fallback, target],
        hasConfiguredAuth: () => true,
        complete: async (model) => {
          completedWith = model;
          return {
            stopReason: "stop",
            content: [{ type: "text", text: "[]" }],
          };
        },
      },
    };
    await replay({ systemPromptOptions: { sections: {} } }, ctx);
    assert.equal(completedWith, target, "the alias must resolve to the uniquely named model, not ctx.model");
    assert.ok(warnings.some((line) => /unique model id/.test(line)), "the alias resolve is logged, not silent");
  } finally {
    console.warn = originalWarn;
    await rm(root, { recursive: true, force: true });
  }
});

test("the /rsi-improve command resolves a renamed provider instead of falling back silently", async () => {
  const root = await mkdtemp(join(tmpdir(), "rsi-improve-model-alias-"));
  const agentDir = join(root, "agent");
  const dataDir = join(agentDir, "rsi");
  const warnings = [];
  const originalWarn = console.warn;
  try {
    console.warn = (...args) => warnings.push(args.join(" "));
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, "rsi-config.json"),
      `${JSON.stringify({
        config: { model: "old-provider/target-model" },
        improve: { model: "old-provider/target-model" },
      })}\n`,
    );
    const commands = new Map();
    const pi = {
      ...fakePi(),
      registerCommand(name, options) {
        commands.set(name, options);
      },
    };
    const extension = createPiWebRsiExtension({
      env: { PI_RSI_DIR: dataDir },
      agentDir,
      cwd: root,
      rsiFactory: undefined,
    });
    extension.factory(pi);
    const handler = commands.get("rsi-improve")?.handler;
    assert.equal(typeof handler, "function");
    const fallback = { provider: "fallback", id: "fallback-model" };
    const target = { provider: "new-provider", id: "target-model" };
    const checked = [];
    const ctx = {
      cwd: root,
      model: fallback,
      modelRegistry: {
        find: () => undefined,
        getAvailable: () => [fallback, target],
        hasConfiguredAuth: (model) => {
          checked.push(model);
          return true;
        },
        complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: "{}" }] }),
      },
      ui: { notify: () => {} },
    };
    await handler("--dry-run", ctx);
    assert.deepEqual(checked, [target], "the command must test the resolved alias model, not ctx.model");
    assert.ok(warnings.some((line) => /unique model id/.test(line)), "the alias resolve is logged, not silent");
  } finally {
    console.warn = originalWarn;
    await rm(root, { recursive: true, force: true });
  }
});

test("registers the RSI commands and tool", () => {
  const extension = createPiWebRsiExtension({
    env: {},
    agentDir: join(tmpdir(), "agent"),
    cwd: join(tmpdir(), "missing-cwd"),
  });
  const pi = fakePi();
  extension.factory(pi);
  assert.equal(extension.name, "rsi");
  assert.equal(extension.builtin, true);
  assert.equal(extension.replaceable, true);
  assert.deepEqual([...pi.commands].sort(), [...COMMANDS].sort());
  assert.deepEqual(pi.tools, [
    "rsi_remember",
    "rsi_recall",
    "rsi_verify",
    "rsi_feedback",
    "rsi_self_correct",
    "rsi_retry_now",
    "rsi_evidence_status",
  ]);
});

test("replaying pending extractions consolidates the store afterwards", async () => {
  const root = await mkdtemp(join(tmpdir(), "rsi-auto-consolidate-"));
  const agentDir = join(root, "agent");
  const dataDir = join(agentDir, "rsi");
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "rsi-config.json"), `${JSON.stringify({
      config: { maxActive: 50 },
      maintenance: { autoRetryPending: true, retryPendingMax: 5 },
    }, null, 2)}\n`);

    // 55 active experiences, one replayed extraction, and a cap of 50: only the
    // consolidation pass can archive the six that no longer fit. Distinct UUID
    // triggers keep mergeAll from folding the seeds together first.
    for (let index = 0; index < 55; index += 1) {
      const marker = randomUUID();
      await appendExperience(experienceFilePath(dataDir), createExperience({
        kind: "fact",
        tags: [`seed-${marker}`],
        trigger: `seeded lesson ${marker}`,
        action: `apply lesson ${marker}`,
        evidence: "seeded",
        bounds: "tests",
      }));
    }
    await writePending(dataDir, {
      digest: "the build broke while reusing the cache",
      errors: [{ tool: "bash", text: "cache is stale" }],
      cwd: root,
      reason: "failure",
      origin: "auto",
      createdAt: new Date().toISOString(),
    });

    const handlers = new Map();
    const pi = {
      ...fakePi(),
      on(name, handler) {
        handlers.set(name, handler);
      },
    };
    const extension = createPiWebRsiExtension({
      env: { PI_RSI_MAX_ACTIVE: "50" },
      agentDir,
      cwd: root,
      rsiFactory: () => {},
    });
    extension.factory(pi);
    const replay = handlers.get("before_agent_start");
    assert.equal(typeof replay, "function");

    const model = { provider: "test", id: "test-model" };
    const ctx = {
      model,
      modelRegistry: {
        find: () => model,
        getAvailable: () => [model],
        hasConfiguredAuth: () => true,
        complete: async () => ({
          stopReason: "stop",
          content: [{
            type: "text",
            text: JSON.stringify([{
              kind: "failure",
              tags: ["build"],
              trigger: "build breaks after reusing a stale cache",
              action: "clear the cache before rebuilding",
              evidence: "",
              bounds: "windows builds",
            }]),
          }],
        }),
      },
    };
    const sections = {};
    await replay({ systemPromptOptions: { sections } }, ctx);
    assert.match(sections["rsi-status-guidance"], /rsi_evidence_status/, "capability guidance is injected even without recall-prompt.md");
    assert.match(sections["rsi-status-guidance"], /1 leakage screening/, "guidance states the enabled evidence regime, not just a tool hint");
    assert.match(sections["rsi-status-guidance"], /7 cold-component structured exploration/, "guidance numbering matches the settings UI");
    assert.match(sections["rsi-status-guidance"], /禁止仅凭工具清单/, "guidance also covers Chinese-language self-checks");

    const report = await readPendingReport(dataDir);
    assert.equal(report.processed, 1);
    const active = await loadExperiences(experienceFilePath(dataDir));
    const archived = await loadArchive(dataDir);
    assert.equal(active.length, 50, "the replay should be followed by a consolidation");
    assert.equal(archived.length, 6);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rsi_retry_now re-queues a dead auto-learn entry without any CLI", async () => {
  const root = await mkdtemp(join(tmpdir(), "rsi-retry-tool-"));
  const originalDir = process.env.PI_RSI_DIR;
  process.env.PI_RSI_DIR = root;
  try {
    const tools = new Map();
    const pi = {
      on() {},
      registerCommand() {},
      registerTool(tool) { tools.set(tool.name, tool); },
    };
    createPiWebRsiExtension({ env: process.env }).factory(pi);
    const tool = tools.get("rsi_retry_now");
    assert.ok(tool, "the recovery tool is actually registered, not just listed in the status report");
    assert.ok(tools.has("rsi_evidence_status"));

    const rule = { id: "improve-on-session", enabled: true, on: "session_end", action: "improve", requireEvals: true };
    const dead = queue.upsertRetryFailure(queue.emptyRetryQueue(), {
      rule, cwd: "/proj", lastError: "some unclassified root cause", permanent: true,
    }, new Date(), queue.DEFAULT_RETRY_QUEUE_OPTIONS);
    queue.saveRetryQueue(root, dead);
    assert.equal(queue.loadRetryQueue(root).jobs[0].status, "dead");

    const output = await tool.execute("call-1", {}, undefined, undefined, {});
    assert.match(output.content[0].text, /1 dead entry\/entries re-queued/);
    assert.equal(queue.loadRetryQueue(root).jobs[0].status, "pending");
    assert.equal(queue.loadRetryQueue(root).jobs[0].attempts, 0);
  } finally {
    if (originalDir === undefined) delete process.env.PI_RSI_DIR;
    else process.env.PI_RSI_DIR = originalDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("contains a throwing vendored extension", () => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => {
    errors.push(args);
  };
  try {
    const extension = createPiWebRsiExtension({
      env: {},
      agentDir: join(tmpdir(), "agent"),
      cwd: join(tmpdir(), "missing-cwd"),
      rsiFactory: () => {
        throw new Error("boom");
      },
    });
    assert.doesNotThrow(() => extension.factory(fakePi()));
    assert.equal(errors.length, 1);
  } finally {
    console.error = original;
  }
});

test("recall attribution records the vendored usage entry and credits survival", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rsi-attribution-"));
  try {
    const experience = createExperience({
      kind: "procedure",
      tags: [],
      trigger: "the build fails after a cache reuse",
      action: "clear the cache before rebuilding",
      evidence: "",
      bounds: "",
    });
    await appendExperience(experienceFilePath(dir), experience);
    const hooks = [];
    const pi = { ...fakePi(), on(name, handler) { hooks.push([name, handler]); } };
    createPiWebRsiExtension({
      env: { PI_RSI_DIR: dir },
      agentDir: dir,
      cwd: dir,
      rsiFactory: () => {},
    }).factory(pi);
    const settled = hooks.filter(([name]) => name === "agent_settled").at(-1)?.[1];
    assert.equal(typeof settled, "function", "the attribution hook is registered");

    const skillPath = join(dir, ".pi", "skills", "demo", "SKILL.md");
    await settled({}, {
      cwd: dir,
      sessionManager: {
        getSessionId: () => "s-1",
        getBranch: () => [
          { id: "e1", type: "custom", customType: "rsi-usage", data: { ids: [experience.id], outcome: "completed", penalized: [], at: "2026-05-01T00:00:00.000Z" } },
          { id: "e2", type: "message", content: [{ type: "toolCall", arguments: { path: skillPath } }] },
        ],
      },
    });

    const { readRecallEvents } = await jiti.import("./rsi-recall-log.ts");
    const events = await readRecallEvents(dir);
    assert.equal(events.length, 1);
    assert.deepEqual([...events[0].adopted], [experience.id]);
    assert.equal(events[0].sessionId, "s-1");

    const [stored] = await loadExperiences(experienceFilePath(dir));
    assert.equal(stored.stats.adopted, 1, "the counter finally has a writer");
    assert.equal(stored.weight, experience.weight, "survival is not a good verdict");

    const { readReuse } = await jiti.import("./rsi-reuse.ts");
    const uses = await readReuse(dir);
    assert.deepEqual(uses.map((use) => use.skill), ["demo"], "the skill the session read is recorded");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a lesson stored in the session is bound to that session, with its outcome", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rsi-exp-source-"));
  try {
    // The vendored rsi_remember tool writes no session id; the transcript does.
    const hooks = [];
    const pi = { ...fakePi(), on(name, handler) { hooks.push([name, handler]); } };
    createPiWebRsiExtension({
      env: { PI_RSI_DIR: dir },
      agentDir: dir,
      cwd: dir,
      rsiFactory: () => {},
    }).factory(pi);
    const settled = hooks.filter(([name]) => name === "agent_settled").at(-1)?.[1];
    await settled({}, {
      cwd: dir,
      sessionManager: {
        getSessionId: () => "s-9",
        getBranch: () => [
          { id: "e1", type: "message", message: { role: "toolCall", toolName: "rsi_remember" }, data: { outcome: "aborted" } },
          { id: "e2", type: "message", message: { role: "toolResult", toolName: "rsi_remember", content: "Stored exp_bound1." } },
          { id: "e3", type: "custom", customType: "rsi-usage", data: { ids: [], outcome: "completed" } },
        ],
      },
    });

    const { readExperienceSources } = await jiti.import("./rsi-experience-source.ts");
    const sources = await readExperienceSources(dir);
    assert.equal(sources.get("exp_bound1")?.sessionId, "s-9");
    assert.equal(sources.get("exp_bound1")?.outcome, "completed", "the settle outcome, not the tool call's");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session tools use the configured model, otherwise follow the session model", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rsi-context-model-"));
  try {
    const session = { provider: "sess", id: "live-model" };
    const configured = { provider: "cfg", id: "configured-model" };
    const calls = [];
    const ctx = {
      model: session,
      modelRegistry: {
        find: (provider, id) => (provider === configured.provider && id === configured.id ? configured : undefined),
        getAvailable: () => [session, configured],
        hasConfiguredAuth: () => true,
        complete: async (model) => {
          calls.push(model);
          return { stopReason: "stop", content: [{ type: "text", text: "ok" }] };
        },
      },
    };
    const request = { systemPrompt: "sys", prompt: "p", signal: new AbortController().signal };

    const sessionComplete = contextCompletion(ctx, effectiveRsiSettings(dir, {}));
    assert.equal(typeof sessionComplete, "function");
    assert.equal(await sessionComplete(request), "ok");
    assert.equal(calls[0], session, "no configured model: verification follows the session model");

    writeRsiFileConfig(dir, { config: { model: "cfg/configured-model" } });
    const configuredComplete = contextCompletion(ctx, effectiveRsiSettings(dir, {}));
    assert.equal(typeof configuredComplete, "function");
    assert.equal(await configuredComplete(request), "ok");
    assert.equal(calls[1], configured, "the model specified in the panel wins over the session model");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
