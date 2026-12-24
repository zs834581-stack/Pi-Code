import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { startExternalRun, getExternalRun, listExternalRuns, loadExternalAgentConfigs, listExternalAgents } =
  await jiti.import("./external-agent-runner.ts");

async function withProject(agents, run) {
  const dir = await mkdtemp(join(tmpdir(), "pi-ext-"));
  await mkdir(join(dir, ".pi"), { recursive: true });
  await writeFile(join(dir, ".pi", "external-agents.json"), JSON.stringify(agents), "utf8");
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const nodeScript = (text) => [
  "-e",
  `console.log(JSON.stringify({type:'text',text:${JSON.stringify(text)}}))`,
];

async function waitFor(id, ms = 15000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const run = getExternalRun(id);
    if (run && (run.status === "completed" || run.status === "failed" || run.status === "aborted")) return run;
    await new Promise((r) => setTimeout(r, 120));
  }
  return getExternalRun(id);
}

test("loadExternalAgentConfigs: loads only user-configured agents", async () => {
  await withProject([{ name: "opencode", displayName: "My OC", args: ["run", "{task}"], output: "text" }], async (dir) => {
    const configs = loadExternalAgentConfigs(dir);
    assert.equal(configs.length, 1);
    const oc = configs.find((c) => c.name === "opencode");
    assert.equal(oc.displayName, "My OC");
    assert.equal(configs.some((c) => c.name === "codex"), false);
  });
});

test("startExternalRun: runs a real process and captures parsed output", async () => {
  await withProject([{
    name: "node-echo", displayName: "Node Echo",
    command: process.execPath, args: nodeScript("external ok"), output: "json", timeoutMs: 10000,
  }], async (dir) => {
    const started = startExternalRun({ profile: "ext:node-echo", task: "say hi", cwd: dir, parentSessionId: "root-1" });
    assert.equal(started.profile, "ext:node-echo");
    const done = await waitFor(started.id);
    assert.equal(done.status, "completed", done.error);
    assert.equal(done.output, "external ok");
    assert.equal(done.exitCode, 0);
  });
});

test("startExternalRun: non-zero exit is honest about failure", async () => {
  await withProject([{
    name: "node-fail", displayName: "Node Fail",
    command: process.execPath,
    args: ["-e", "process.stderr.write('boom'); process.exit(3)"],
    output: "text", timeoutMs: 10000,
  }], async (dir) => {
    const started = startExternalRun({ profile: "ext:node-fail", task: "fail", cwd: dir, parentSessionId: "root-1" });
    const done = await waitFor(started.id);
    assert.equal(done.status, "failed");
    assert.equal(done.exitCode, 3);
    assert.match(done.error ?? "", /boom/);
  });
});

test("listExternalRuns: filters by parent session", async () => {
  await withProject([{
    name: "node-echo2", displayName: "Echo2",
    command: process.execPath, args: nodeScript("x"), output: "json", timeoutMs: 10000,
  }], async (dir) => {
    const a = startExternalRun({ profile: "ext:node-echo2", task: "a", cwd: dir, parentSessionId: "root-A" });
    const b = startExternalRun({ profile: "ext:node-echo2", task: "b", cwd: dir, parentSessionId: "root-B" });
    await waitFor(a.id); await waitFor(b.id);
    assert.equal(listExternalRuns("root-A").every((r) => r.parentSessionId === "root-A"), true);
    assert.ok(listExternalRuns("root-A").some((r) => r.id === a.id));
    assert.ok(!listExternalRuns("root-A").some((r) => r.id === b.id));
  });
});

test("startExternalRun: unknown agent throws", async () => {
  await withProject([], async (dir) => {
    assert.throws(() => startExternalRun({ profile: "ext:nope", task: "x", cwd: dir, parentSessionId: "r" }), /Unknown external agent/);
  });
});

test("listExternalAgents: reports found for node executable", async () => {
  await withProject([{
    name: "node-hello", displayName: "NodeHello",
    command: process.execPath, args: nodeScript("hi"), output: "json",
  }], async (dir) => {
    const list = listExternalAgents(dir);
    const entry = list.find((a) => a.name === "node-hello");
    assert.equal(entry.found, true);
  });
});
