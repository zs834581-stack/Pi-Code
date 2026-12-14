import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(join(tmpdir(), "pi-rsi-approvals-route-"));
const originalDir = process.env.PI_RSI_DIR;
process.env.PI_RSI_DIR = dir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, POST } = await jiti.import("./route.ts");

after(async () => {
  if (originalDir === undefined) delete process.env.PI_RSI_DIR;
  else process.env.PI_RSI_DIR = originalDir;
  await rm(dir, { recursive: true, force: true });
});

const post = (body) => new Request("http://localhost/api/rsi/approvals", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

test("POST issues a one-shot pre-authorization token that GET reports", async () => {
  const before = await (await GET()).json();
  assert.equal(before.tokens, 0);
  assert.equal(before.mode, "allow");

  const response = await POST(post({ action: "approve" }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.match(body.token, /^preauth-/);
  assert.equal(body.status.evidence.approvals, 1);

  const tokens = (await readdir(join(dir, "approvals"))).filter((name) => name.endsWith(".approved"));
  assert.equal(tokens.length, 1);
  const after = await (await GET()).json();
  assert.equal(after.tokens, 1);
});

test("POST rejects unknown actions", async () => {
  const response = await POST(post({ action: "grant-everything" }));
  assert.equal(response.status, 400);
});
