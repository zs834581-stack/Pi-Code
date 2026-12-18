import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  DEFAULT_RSI_MAINTENANCE,
  effectiveRsiSettings,
  configuredModelSpec,
  readRsiFileConfig,
  readRsiFileConfigResult,
  resolveRsiModelSpec,
  sessionModelSpec,
  rsiConfigPath,
  sanitizeRsiFileConfig,
  sanitizeHarness,
  skillsRootFor,
  globalSkillsDir,
  writeRsiFileConfig,
} = await jiti.import("./rsi-config.ts");
const { resolveHarnessSettings } = await jiti.import("./rsi-harness-surface.ts");
const { mergedAutoLearnRules } = await jiti.import("./rsi-autolearn-presets.ts");
const { createPiWebRsiExtension, resolvePiRsiReplayCommand } = await jiti.import("./rsi-extension.ts");
const { writePending } = await jiti.import("./pi-rsi/store.ts");
const { readPendingReport } = await jiti.import("./rsi-maintenance.ts");

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "rsi-config-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("sanitizes known fields and clamps them to the env loader bounds", () => {
  const sanitized = sanitizeRsiFileConfig({
    config: {
      autoExtract: "always",
      model: "  provider/model  ",
      timeoutMs: 999_999,
      maxChars: 1,
      maxPerSession: 0,
      maxActive: 1,
      pendingTtlDays: 1_000,
      pendingMax: 0,
      mergeThreshold: 2,
      unknown: true,
    },
    improve: {
      piBin: "  C:\\tools\\pi.exe  ",
      runs: 9,
      maxTasks: 0,
      gate: { minCases: 0, minAbsoluteGain: -1, maxRegressions: 500, minWinFraction: 7, minRuns: 9 },
      unknown: true,
    },
    maintenance: { autoRetryPending: true, retryPendingMax: 99, unknown: true },
    unknown: true,
  });

  assert.deepEqual(sanitized.config, {
    autoExtract: "always",
    model: "provider/model",
    timeoutMs: 60_000,
    maxChars: 500,
    maxPerSession: 1,
    maxActive: 50,
    pendingTtlDays: 90,
    pendingMax: 1,
    mergeThreshold: 0.95,
  });
  assert.equal(sanitized.improve.piBin, "C:\\tools\\pi.exe");
  assert.equal(sanitized.improve.runs, 5);
  assert.equal(sanitized.improve.maxTasks, 1);
  assert.deepEqual(sanitized.improve.gate, {
    minCases: 1,
    minAbsoluteGain: 0,
    maxRegressions: 100,
    minWinFraction: 1,
    minRuns: 5,
  });
  assert.deepEqual(sanitized.maintenance, { autoRetryPending: true, retryPendingMax: 20 });
  assert.equal("unknown" in sanitized, false);
  assert.equal("unknown" in sanitized.config, false);
  assert.equal("unknown" in sanitized.improve, false);
});

test("drops invalid values instead of writing them", () => {
  assert.deepEqual(
    sanitizeRsiFileConfig({
      config: { autoExtract: "sometimes", timeoutMs: "soon", model: "   " },
      improve: { runs: "many", gate: { minRuns: "often" } },
      maintenance: { autoRetryPending: "yes" },
    }),
    { config: {}, improve: { gate: {} }, maintenance: {} },
  );
  assert.deepEqual(sanitizeRsiFileConfig(null), {});
  assert.deepEqual(sanitizeRsiFileConfig([]), {});
});

test("effective settings let the file win over env, which wins over defaults", async () => {
  await withDir(async (dir) => {
    writeRsiFileConfig(dir, {
      config: { model: "file/model", timeoutMs: 9_000 },
      improve: { runs: 4, gate: { minAbsoluteGain: 0.2 } },
      maintenance: { autoRetryPending: true },
    });

    const effective = effectiveRsiSettings(dir, {
      PI_RSI_MODEL: "env/model",
      PI_RSI_EXTRACT_TIMEOUT_MS: "5000",
      PI_RSI_EVAL_RUNS: "2",
      PI_RSI_GATE_MIN_CASES: "42",
    });
    assert.equal(effective.config.model, "file/model");
    assert.equal(effective.config.timeoutMs, 9_000);
    assert.equal(effective.improve.runs, 4);
    assert.equal(effective.improve.gate.minAbsoluteGain, 0.2);
    assert.equal(effective.improve.gate.minCases, 42);
    assert.equal(effective.maintenance.autoRetryPending, true);
    assert.equal(effective.maintenance.retryPendingMax, DEFAULT_RSI_MAINTENANCE.retryPendingMax);

    const envOnly = effectiveRsiSettings(dir, { PI_RSI_MODEL: "env/model" });
    assert.equal(envOnly.config.model, "file/model");
  });

  await withDir(async (dir) => {
    const envOnly = effectiveRsiSettings(dir, {
      PI_RSI_MODEL: "env/model",
      PI_RSI_EXTRACT_TIMEOUT_MS: "5000",
    });
    assert.equal(envOnly.config.model, "env/model");
    assert.equal(envOnly.config.timeoutMs, 5_000);
    assert.equal(envOnly.file.config, undefined);
  });
});

test("model spec: user-configured model wins, otherwise the session model, otherwise unrestricted", () => {
  const base = { config: { autoExtract: "signal" }, improve: { model: undefined } };
  assert.equal(
    resolveRsiModelSpec({ ...base, config: { autoExtract: "signal", model: "panel/model" } }, "session/live"),
    "panel/model",
    "the model chosen in the settings panel beats the session model",
  );
  assert.equal(
    resolveRsiModelSpec(base, "session/live"),
    "session/live",
    "with no configured model the session model drives RSI/RRSI",
  );
  assert.equal(resolveRsiModelSpec(base), undefined, "no configured and no session model means no restriction");
  assert.equal(
    resolveRsiModelSpec({ ...base, improve: { model: "improve/fallback" } }, "session/live"),
    "improve/fallback",
    "the legacy improve.model still acts as a configured fallback",
  );
  assert.equal(configuredModelSpec({ ...base, improve: { model: "  " } }), undefined);
  assert.equal(sessionModelSpec({ provider: "p", id: "m" }), "p/m");
  assert.equal(sessionModelSpec(undefined), undefined);
});

test("maintenance paths inherit improve.model when config.model is unset", async () => {
  await withDir(async (dir) => {
    writeRsiFileConfig(dir, { improve: { model: "澜砥/澜砥 N2.6" } });
    const inherited = effectiveRsiSettings(dir, {});
    assert.equal(inherited.config.model, "澜砥/澜砥 N2.6", "verify/consolidate use the configured improve model");

    writeRsiFileConfig(dir, {
      config: { model: "explicit/model" },
      improve: { model: "澜砥/澜砥 N2.6" },
    });
    const explicit = effectiveRsiSettings(dir, {});
    assert.equal(explicit.config.model, "explicit/model", "an explicit config.model still wins");
  });
});

test("writes and reads rsi-config.json round-trip", async () => {
  await withDir(async (dir) => {
    const written = writeRsiFileConfig(dir, {
      config: { autoExtract: "off", mergeThreshold: 0.5 },
      maintenance: { autoRetryPending: true, retryPendingMax: 2 },
    });
    assert.deepEqual(written.config, { autoExtract: "off", mergeThreshold: 0.5 });
    assert.deepEqual(readRsiFileConfig(dir).maintenance, { autoRetryPending: true, retryPendingMax: 2 });
    assert.equal(rsiConfigPath(dir), join(dir, "rsi-config.json"));
  });
});

test("reports a corrupt config without treating it as empty during writes", async () => {
  await withDir(async (dir) => {
    await writeFile(rsiConfigPath(dir), "{", "utf8");
    assert.deepEqual(readRsiFileConfig(dir), {});
    const read = readRsiFileConfigResult(dir);
    assert.deepEqual(read.file, {});
    assert.ok(read.error);
  });
});

test("improve.piBin takes priority and missing absolute paths are reported", async () => {
  await withDir(async (dir) => {
    const piBin = resolve(dir, "pi.exe");
    writeRsiFileConfig(dir, { improve: { piBin } });
    assert.deepEqual(
      resolvePiRsiReplayCommand({
        dataDir: dir,
        env: {},
        cwd: dir,
        execPath: resolve(dir, "node.exe"),
        fileExists: () => true,
      }),
      { piBin, argsPrefix: [] },
    );

    const warnings = [];
    assert.equal(
      resolvePiRsiReplayCommand({
        dataDir: dir,
        env: {},
        cwd: dir,
        execPath: resolve(dir, "node.exe"),
        fileExists: () => false,
        warn: (message) => warnings.push(message),
      }),
      undefined,
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /improve\.piBin is set but not found/);
  });
});

test("PI_RSI_PI_BIN keeps its undefined hand-off", async () => {
  await withDir(async (dir) => {
    writeRsiFileConfig(dir, { improve: { piBin: "" } });
    assert.equal(
      resolvePiRsiReplayCommand({
        dataDir: dir,
        env: { PI_RSI_PI_BIN: "custom-pi" },
        cwd: dir,
        execPath: resolve(dir, "node.exe"),
        fileExists: () => true,
      }),
      undefined,
    );
  });
});

test("createPiWebRsiExtension passes file config and improve overrides to the factory", async () => {
  await withDir(async (dir) => {
    writeRsiFileConfig(dir, {
      config: { model: "file/model" },
      improve: { model: "file/judge" },
      maintenance: { autoRetryPending: true },
    });
    let captured;
    const handlers = [];
    const extension = createPiWebRsiExtension({
      env: { PI_RSI_DIR: dir },
      agentDir: dir,
      cwd: dir,
      warn: () => {},
      rsiFactory: (_pi, options) => {
        captured = options;
      },
    });
    extension.factory({ on: (event, handler) => handlers.push([event, handler]) });
    assert.equal(captured.dir, dir);
    assert.equal(captured.config.model, "file/model");
    assert.equal(captured.improve.model, "file/judge");
    // Default auto-learn rules (extract/consolidate/improve/solidify) are now active
    // out of the box, so the factory also wires agent_settled + session_shutdown.
    // Recall attribution adds a second `agent_settled` handler of its own: it reads
    // the `rsi-usage` entry the vendored hook appended, which requires running after
    // it rather than being merged into it. Session observation adds a third: it
    // records what each real session did with the bytes it was given, which is the
    // row the prompt-only rollback compares against.
    assert.deepEqual(handlers.map(([event]) => event).sort(), [
      "agent_settled",
      "agent_settled",
      "agent_settled",
      "before_agent_start",
      "session_shutdown",
    ]);
  });
});

test("autoRetryPending replays pending work once per session and records a report", async () => {
  await withDir(async (dir) => {
    writeRsiFileConfig(dir, { maintenance: { autoRetryPending: true, retryPendingMax: 2 } });
    await writePending(dir, {
      digest: "digest",
      errors: [],
      cwd: dir,
      reason: "network",
      origin: "test",
      createdAt: new Date().toISOString(),
    });
    const handlers = [];
    const extension = createPiWebRsiExtension({
      env: { PI_RSI_DIR: dir },
      agentDir: dir,
      cwd: dir,
      warn: () => {},
      rsiFactory: () => {},
    });
    extension.factory({ on: (event, handler) => handlers.push([event, handler]) });
    const handler = handlers.find(([event]) => event === "before_agent_start")?.[1];
    assert.ok(handler);

    let calls = 0;
    const model = { provider: "test", id: "model" };
    const ctx = {
      model,
      cwd: dir,
      modelRegistry: {
        hasConfiguredAuth: () => true,
        getAvailable: () => [model],
        complete: async () => {
          calls += 1;
          return { stopReason: "stop", content: [{ type: "text", text: '[{"kind":"procedure","tags":["replay"],"trigger":"replayed trigger","action":"replayed action","evidence":"","bounds":"only in replay"}]' }] };
        },
      },
    };
    await handler({}, ctx);
    await handler({}, ctx);

    assert.equal(calls, 1);
    const report = await readPendingReport(dir);
    assert.equal(report?.attempted, 1);
    assert.equal(report?.processed, 1);
    assert.equal(report?.kept, 0);
  });
});

test("an unrecognised authority mode fails closed instead of allowing writes", () => {
  const sanitized = sanitizeHarness({ authority: { mode: "Review" } });
  assert.equal(sanitized.authority?.mode, "review", "a typo is normalised to the strict mode");
  assert.equal(resolveHarnessSettings(sanitized).authority.mode, "review");
  assert.equal(resolveHarnessSettings({ authority: { mode: "ask" } }).authority.mode, "review");
  assert.equal(resolveHarnessSettings({ authority: { mode: "deny" } }).authority.mode, "deny");
  assert.equal(resolveHarnessSettings({ authority: { mode: "allow" } }).authority.mode, "allow");
  assert.equal(resolveHarnessSettings({}).authority.mode, "allow", "an absent mode keeps the default");
});

test("skillCwd is sanitized and survives a read/write round trip", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rsi-config-skillcwd-"));
  try {
    writeRsiFileConfig(dir, { skillCwd: "  D:/work/skills-home  " });
    const file = readRsiFileConfig(dir);
    assert.equal(file.skillCwd, "D:/work/skills-home");
    assert.equal(sanitizeRsiFileConfig({ skillCwd: 42 }).skillCwd, undefined);
    assert.equal(sanitizeRsiFileConfig({ skillCwd: "   " }).skillCwd, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skillScope switches skillsRootFor between project and global", () => {
  const sessionCwd = "D:/work/my-project";
  const projectFile = { skillCwd: "D:/work/skills-home" };
  assert.equal(skillsRootFor(sessionCwd, projectFile), join("D:/work/skills-home", ".pi", "skills"));
  assert.equal(skillsRootFor(sessionCwd, {}), join(sessionCwd, ".pi", "skills"));

  const globalRoot = skillsRootFor(sessionCwd, { skillScope: "global", ...projectFile });
  assert.equal(globalRoot, globalSkillsDir(), "global scope ignores skillCwd and uses the agent skills dir");
  assert.equal(globalRoot.endsWith(join("skills")), true);

  // Unknown values fall back to project scope.
  assert.equal(skillsRootFor(sessionCwd, { skillScope: "bogus" }), join(sessionCwd, ".pi", "skills"));
});

test("skillScope is sanitized to project|global only", () => {
  assert.equal(sanitizeRsiFileConfig({ skillScope: "global" }).skillScope, "global");
  assert.equal(sanitizeRsiFileConfig({ skillScope: "project" }).skillScope, "project");
  assert.equal(sanitizeRsiFileConfig({ skillScope: "GLOBAL" }).skillScope, undefined);
  assert.equal(sanitizeRsiFileConfig({ skillScope: 42 }).skillScope, undefined);
});

test("recursion depth and holdout floor are clamped, then resolved into effective settings", async () => {
  assert.equal(sanitizeRsiFileConfig({ recursionDepth: 0 }).recursionDepth, 1);
  assert.equal(sanitizeRsiFileConfig({ recursionDepth: 9 }).recursionDepth, 5);
  assert.equal(sanitizeRsiFileConfig({ recursionDepth: 2.7 }).recursionDepth, 2);
  assert.equal(sanitizeRsiFileConfig({ recursionDepth: "3" }).recursionDepth, undefined);
  assert.equal(sanitizeRsiFileConfig({ sealedFloor: 0 }).sealedFloor, 1);
  assert.equal(sanitizeRsiFileConfig({ sealedFloor: 100 }).sealedFloor, 32);

  await withDir(async (dir) => {
    const fallback = effectiveRsiSettings(dir, {});
    assert.equal(fallback.recursionDepth, 1, "an unconfigured loop stays single-round");
    assert.equal(fallback.sealedFloor, undefined);

    writeRsiFileConfig(dir, { recursionDepth: 3, sealedFloor: 2 });
    const effective = effectiveRsiSettings(dir, {});
    assert.equal(effective.recursionDepth, 3);
    assert.equal(effective.sealedFloor, 2);
    assert.equal(readRsiFileConfig(dir).recursionDepth, 3, "the file keeps the configured depth");
  });
});

test("an explicitly switched-off requireEvals survives write, read and the panel merge", async () => {
  await withDir(async (dir) => {
    writeRsiFileConfig(dir, {
      autoLearn: {
        rules: [
          {
            id: "improve-on-session",
            enabled: true,
            on: "session_end",
            action: "improve",
            cooldownMin: 120,
            requireEvals: false,
            proposalOnly: false,
          },
        ],
      },
    });
    const onDisk = JSON.parse(await readFile(rsiConfigPath(dir), "utf8"));
    const stored = onDisk.autoLearn.rules.find((rule) => rule.id === "improve-on-session");
    assert.equal(stored.requireEvals, false, "the writer must not erase an explicit false");
    assert.equal(stored.proposalOnly, false);

    // The engine tested `=== true` either way; the panel renders `!== false`,
    // so only an explicit false keeps the switch off after a reload.
    const effective = effectiveRsiSettings(dir, {});
    const engineRule = effective.autoLearn.rules.find((rule) => rule.id === "improve-on-session");
    assert.equal(engineRule.requireEvals, false);
    const panelRule = mergedAutoLearnRules(effective.autoLearn).find((rule) => rule.id === "improve-on-session");
    assert.equal(panelRule.requireEvals !== false, false, "the settings switch must read off");
  });
});
