import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  createPiWebRsiExtension,
  resolvePiRsiDataDir,
  resolvePiRsiReplayCommand,
} = await jiti.import("./rsi-extension.ts");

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
  assert.deepEqual(pi.tools, ["rsi_remember", "rsi_recall"]);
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
