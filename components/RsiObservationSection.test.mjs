import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (await readFile(new URL("./RsiObservationSection.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("collapses the recalled-but-unused list and both conversion tables to three rows", () => {
  // The observe panel rendered every memory and every conversion row at once,
  // which buried the rest of the settings page. Each of the three blocks now has
  // its own expand/collapse toggle and shows three rows by default.
  assert.match(source, /const DEFAULT_VISIBLE = 3;/);
  assert.match(
    source,
    /const visibleZombies = zombiesExpanded \? zombies : zombies\.slice\(0, DEFAULT_VISIBLE\)/,
  );
  assert.match(
    source,
    /const visibleBest = bestExpanded \? best : best\.slice\(0, DEFAULT_VISIBLE\)/,
  );
  assert.match(
    source,
    /const visibleWorst = worstExpanded \? worst : worst\.slice\(0, DEFAULT_VISIBLE\)/,
  );

  assert.match(source, /\{visibleZombies\.map/);
  assert.match(source, /\{visibleBest\.map/);
  assert.match(source, /\{visibleWorst\.map/);
  assert.doesNotMatch(source, /\{report\.zombies\.map/);
  assert.doesNotMatch(source, /\{report\.best\.map/);
  assert.doesNotMatch(source, /\{report\.worst\.map/);

  for (const list of ["zombies", "best", "worst"]) {
    assert.match(source, new RegExp(`${list}\\.length > DEFAULT_VISIBLE`), list);
  }
  assert.match(source, /setZombiesExpanded\(\(value\) => !value\)/);
  assert.match(source, /setBestExpanded\(\(value\) => !value\)/);
  assert.match(source, /setWorstExpanded\(\(value\) => !value\)/);
  assert.match(source, /t\("rsi\.showMore", \{ count: String\(zombies\.length - DEFAULT_VISIBLE\) \}\)/);
  assert.match(source, /t\("rsi\.showMore", \{ count: String\(best\.length - DEFAULT_VISIBLE\) \}\)/);
  assert.match(source, /t\("rsi\.showMore", \{ count: String\(worst\.length - DEFAULT_VISIBLE\) \}\)/);
  assert.match(source, /t\("rsi\.showLess"\)/);
});
