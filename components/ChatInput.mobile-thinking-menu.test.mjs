import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");

test("keeps the reasoning menu inside its chat window", () => {
  const start = source.indexOf("thinkingDropdownOpen &&");
  const end = source.indexOf("toolDropdownOpen &&");
  assert.ok(start >= 0 && end > start, "reasoning menu block exists");
  const block = source.slice(start, end);

  assert.match(block, /closest\("\.chat-window"\)/, "measures the containing chat window");
  assert.match(block, /Math\.min\(300, Math\.max\(0, \(winRect \? winRect\.width : vw\) - 16\)\)/, "caps the width to the window");
  assert.match(block, /Math\.min\(Math\.max\(preferred, minLeft\), maxLeft\)/, "clamps the left edge");
  assert.doesNotMatch(block, /isMobile \? \{ left: 0 \} : \{ right: 0 \}/, "does not pin to the wrapper edge");
});
