import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-config-route-test-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, PUT } = await jiti.import("./route.ts");
const { rsiConfigPath } = await jiti.import("@/lib/rsi-config.ts");

after(async () => {
  if (originalDir === undefined) delete process.env.PI_RSI_DIR;
  else process.env.PI_RSI_DIR = originalDir;
  await rm(dir, { recursive: true, force: true });
});

const put = (body) => new Request("http://localhost/api/rsi/config", {
  method: "PUT",
  headers: { "Content-Type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

test("GET reports defaults and the config path without a file", async () => {
  const body = await (await GET()).json();
  assert.equal(body.path, rsiConfigPath(dir));
  assert.deepEqual(body.file, {});
  assert.equal(body.config.autoExtract, "signal");
  assert.equal(body.maintenance.autoRetryPending, false);
  assert.ok(Array.isArray(body.piBinCandidates));
});

test("PUT persists sanitized settings that GET then reports as effective", async () => {
  const response = await PUT(put({
    config: { autoExtract: "off", maxActive: 120, mergeThreshold: 0.5, unknown: true },
    improve: { piBin: "/opt/pi", runs: 2 },
    maintenance: { autoRetryPending: true, retryPendingMax: 4 },
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.config.autoExtract, "off");
  assert.equal(body.config.maxActive, 120);
  assert.equal(body.improve.piBin, "/opt/pi");
  assert.equal(body.maintenance.autoRetryPending, true);
  assert.equal(body.maintenance.retryPendingMax, 4);

  const written = JSON.parse(await readFile(rsiConfigPath(dir), "utf8"));
  assert.deepEqual(written, {
    config: { autoExtract: "off", maxActive: 120, mergeThreshold: 0.5 },
    improve: { piBin: "/opt/pi", runs: 2 },
    maintenance: { autoRetryPending: true, retryPendingMax: 4 },
  });

  const reread = await (await GET()).json();
  assert.deepEqual(reread.file, written);
  assert.ok(reread.piBinCandidates.includes("/opt/pi"), "the configured piBin is offered as a suggestion");
});

test("PUT persists autoLearn rules that GET then reports", async () => {
  const response = await PUT(put({
    config: { autoExtract: "signal" },
    autoLearn: {
      rules: [
        { id: "improve-on-session", enabled: true, on: "session_end", action: "improve", requireEvals: true, cooldownMin: 120 },
        { id: "solidify-on-session", enabled: false, on: "session_end", action: "eval_solidify" },
      ],
      defaultCooldownMin: 15,
    },
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  // GET reports the *effective* rule set: presets are product defaults, and the
  // stored rows override only the ids they contain. A preset added in a later
  // version therefore still runs without the user re-saving the panel.
  assert.equal(body.autoLearn.rules.length, 7);
  const ids = body.autoLearn.rules.map((r) => r.id);
  for (const id of [
    "extract-on-task",
    "consolidate-on-task",
    "skill-on-session",
    "improve-on-session",
    "solidify-on-session",
    "improve-on-task",
    "solidify-on-task",
  ]) {
    assert.ok(ids.includes(id), `effective rules include ${id}`);
  }
  const imp = body.autoLearn.rules.find((r) => r.id === "improve-on-session");
  assert.equal(imp.enabled, true);
  assert.equal(imp.requireEvals, true);
  assert.equal(body.autoLearn.defaultCooldownMin, 15);

  // The file itself still holds only what was sent: effective != persisted.
  const written = JSON.parse(await readFile(rsiConfigPath(dir), "utf8"));
  assert.deepEqual(written.autoLearn, {
    rules: [
      { id: "improve-on-session", enabled: true, on: "session_end", action: "improve", requireEvals: true, cooldownMin: 120 },
      { id: "solidify-on-session", enabled: false, on: "session_end", action: "eval_solidify" },
    ],
    defaultCooldownMin: 15,
  });

  const reread = await (await GET()).json();
  assert.equal(reread.autoLearn.rules.length, 7);
  assert.equal(
    reread.autoLearn.rules.find((r) => r.id === "solidify-on-session").enabled,
    false,
    "the stored override disables a preset",
  );
  assert.equal(
    reread.autoLearn.rules.find((r) => r.id === "skill-on-session").enabled,
    true,
    "a preset the file predates still runs",
  );
});

test("GET reports effective harness settings and PUT persists the harness section", async () => {
  const defaults = await (await GET()).json();
  assert.equal(defaults.harness.enabled, true);
  assert.equal(defaults.harness.authority.mode, "allow");
  assert.equal(defaults.harness.components.length, 3);

  const response = await PUT(put({
    config: { autoExtract: "signal" },
    harness: {
      enabled: true,
      authority: { mode: "review" },
      noise: { enabled: true, delta: 0.1, controlRuns: 3 },
      leakage: { enabled: false },
    },
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.harness.authority.mode, "review");
  assert.equal(body.harness.noise.delta, 0.1);
  assert.equal(body.harness.noise.controlRuns, 3);
  assert.equal(body.harness.leakage.enabled, false);
  assert.equal(body.harness.cost.enabled, true, "unspecified sections keep their defaults");

  const written = JSON.parse(await readFile(rsiConfigPath(dir), "utf8"));
  assert.equal(written.harness.authority.mode, "review");
  assert.equal(written.harness.noise.delta, 0.1);
  const reread = await (await GET()).json();
  assert.equal(reread.harness.authority.mode, "review");
});

test("PUT rejects malformed bodies and refuses to overwrite a corrupt file", async () => {
  assert.equal((await PUT(put("{"))).status, 400);

  await writeFile(rsiConfigPath(dir), "{ not json", "utf8");
  const conflict = await PUT(put({ config: { autoExtract: "signal" } }));
  assert.equal(conflict.status, 409);
  const error = await conflict.json();
  assert.match(error.error, /Existing rsi-config\.json is invalid/);
  assert.equal(await readFile(rsiConfigPath(dir), "utf8"), "{ not json");
});
