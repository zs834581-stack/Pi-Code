import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createPiWebRsiExtension } = await jiti.import("./rsi-extension.ts");
const { appendExperience, createExperience, experienceFilePath } = await jiti.import("./pi-rsi/store.ts");

const NOW = new Date("2026-01-01T00:00:00.000Z");

function makeExperience(overrides = {}) {
  const base = createExperience(
    {
      kind: "procedure",
      tags: [],
      trigger: "trigger",
      action: "action",
      evidence: "evidence",
      bounds: "bounds",
    },
    NOW,
  );
  return { ...base, ...overrides };
}

function fakePi() {
  const commands = new Map();
  const tools = new Map();
  return {
    commands,
    tools,
    on() {},
    registerCommand(name, spec) {
      commands.set(name, spec);
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
  };
}

async function withExtension(fn) {
  const dir = await mkdtemp(join(tmpdir(), "rsi-recall-"));
  try {
    const pi = fakePi();
    createPiWebRsiExtension({ env: { PI_RSI_DIR: dir }, agentDir: dir, cwd: dir }).factory(pi);
    await fn(dir, pi);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seed(dir, experiences) {
  for (const experience of experiences) await appendExperience(experienceFilePath(dir), experience);
}

function callTool(pi, name, params, cwd = tmpdir()) {
  const tool = pi.tools.get(name);
  assert.ok(tool, `missing tool ${name}`);
  return tool.execute("call-1", params, undefined, undefined, { cwd });
}

function textOf(result) {
  return result.content.map((block) => block.text).join("\n");
}

test("rsi_recall searches experiences from every project", async () => {
  await withExtension(async (dir, pi) => {
    const windows = makeExperience({
      trigger: "fix broken symlink on Windows",
      tags: ["windows"],
      action: "enable developer mode",
      originCwd: "C:\\project-a",
    });
    const design = makeExperience({
      trigger: "pick a color palette",
      tags: ["design"],
      originCwd: "C:\\project-b",
    });
    await seed(dir, [windows, design]);

    const result = await callTool(pi, "rsi_recall", { query: "symlink" }, "C:\\project-c");
    assert.equal(result.details.count, 1);
    assert.deepEqual(result.details.ids, [windows.id]);
    const text = textOf(result);
    assert.match(text, /When: fix broken symlink on Windows/);
    assert.match(text, /weight=1\.00/);
  });
});

test("rsi_recall falls back to substring matching for Chinese", async () => {
  await withExtension(async (dir, pi) => {
    const chinese = makeExperience({
      trigger: "修复 Windows 构建失败时先清理 .next",
      tags: ["windows"],
      originCwd: "C:\\project-a",
    });
    await seed(dir, [chinese]);

    const result = await callTool(pi, "rsi_recall", { query: "构建" });
    assert.deepEqual(result.details.ids, [chinese.id]);
  });
});

test("rsi_recall honors the limit and reports misses", async () => {
  await withExtension(async (dir, pi) => {
    const first = makeExperience({ trigger: "cache tip one", weight: 0.9 });
    const second = makeExperience({ trigger: "cache tip two", weight: 0.8 });
    const third = makeExperience({ trigger: "cache tip three", weight: 0.7 });
    await seed(dir, [first, second, third]);

    const limited = await callTool(pi, "rsi_recall", { query: "cache", limit: 2 });
    assert.equal(limited.details.count, 2);
    assert.deepEqual(limited.details.ids, [first.id, second.id]);

    const missing = await callTool(pi, "rsi_recall", { query: "no-such-topic" });
    assert.equal(missing.details.count, 0);
    assert.match(textOf(missing), /No matching experience/);
  });
});

test("rsi_remember redacts secrets before writing", async () => {
  await withExtension(async (dir, pi) => {
    const secret = "sk-abcdefghijklmnopqrstuvwx1234";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuvwxyz";
    await callTool(
      pi,
      "rsi_remember",
      {
        kind: "fact",
        tags: [`token-${secret}`],
        trigger: `Use ${secret} to authenticate`,
        action: `Authorization: Bearer ${secret}`,
        evidence: `saw jwt ${jwt}`,
        bounds: "only in tests",
      },
      dir,
    );

    const stored = await readFile(experienceFilePath(dir), "utf8");
    assert.ok(!stored.includes(secret));
    assert.ok(!stored.includes(jwt));
    assert.match(stored, /<redacted:key>/);
    assert.match(stored, /<redacted:jwt>/);
  });
});

test("/rsi-remember redacts secrets before writing", async () => {
  await withExtension(async (dir, pi) => {
    const secret = "sk-abcdefghijklmnopqrstuvwx1234";
    const handler = pi.commands.get("rsi-remember").handler;
    await handler(`fact | Use ${secret} | store ${secret} | verified | only in tests`, {
      cwd: dir,
      ui: { notify() {} },
    });

    const stored = await readFile(experienceFilePath(dir), "utf8");
    assert.ok(!stored.includes(secret));
    assert.match(stored, /<redacted:key>/);
  });
});
