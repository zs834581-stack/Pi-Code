import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./[id]/route.ts", import.meta.url), "utf8");
const deleteBody = source.slice(source.indexOf("export async function DELETE"));

test("DELETE discovers subagent children without deserializing whole sibling files", () => {
  assert.match(deleteBody, /readSessionHeader\(childPath\)/);
  assert.match(deleteBody, /readSubagentRun\(readSessionRelationEntries\(childPath\)/);
  assert.doesNotMatch(deleteBody, /const lines = readFileSync\(childPath, "utf8"\)\.split\("\\n"\);\s*\n\s*const header = JSON\.parse/);
});

test("DELETE rewrites only direct children, after a bounded header check", () => {
  const reparent = deleteBody.slice(deleteBody.indexOf("Re-attach all direct children"));
  const headerCheck = reparent.indexOf("readSessionHeader(childPath)");
  const firstFullRead = reparent.indexOf("readFileSync(childPath");
  assert.ok(headerCheck >= 0, "the reparent pass needs a bounded header check");
  assert.ok(firstFullRead > headerCheck, "the whole-file read must come after the header check");
  assert.equal([...reparent.matchAll(/readFileSync\(childPath/g)].length, 1);
});
