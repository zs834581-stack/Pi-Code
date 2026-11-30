import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (await readFile(new URL("./RsiImprovementsSection.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("both lists start with five rows and the rest stay behind a toggle", () => {
  assert.match(source, /const DEFAULT_VISIBLE = 5;/);
  assert.match(source, /const \[itemsExpanded, setItemsExpanded\] = useState\(false\);/);
  assert.match(source, /const \[lineageExpanded, setLineageExpanded\] = useState\(false\);/);
  assert.match(source, /const visibleItems = itemsExpanded \? items : items\.slice\(0, DEFAULT_VISIBLE\);/);
  assert.match(source, /const visibleLineage = lineageExpanded \? lineageRows : lineageRows\.slice\(0, DEFAULT_VISIBLE\);/);
  assert.match(source, /visibleItems\.map\(/, "the improvement list renders only the visible rows");
  assert.match(source, /visibleLineage\.map\(/, "the lineage tree renders only the visible rows");
  assert.doesNotMatch(source, /\{items\.map\(/, "the full list is never rendered while collapsed");
});

test("each toggle appears only when it can reveal something and uses the shared labels", () => {
  assert.match(source, /\{items\.length > DEFAULT_VISIBLE && \(/);
  assert.match(source, /\{lineageRows\.length > DEFAULT_VISIBLE && \(/);
  assert.match(source, /itemsExpanded \? t\("rsi\.showLess"\) : t\("rsi\.showMore", \{ count: String\(items\.length - DEFAULT_VISIBLE\) \}\)/);
  assert.match(
    source,
    /lineageExpanded\s*\? t\("rsi\.showLess"\)\s*:\s*t\("rsi\.showMore", \{ count: String\(lineageRows\.length - DEFAULT_VISIBLE\) \}\)/,
  );
  assert.doesNotMatch(source, /settings-rsi-show-all/, "reuse the panel's existing actions row instead of new chrome");
});

test("the lineage tree is flattened in depth-first order so depth stays intact", () => {
  assert.match(source, /function flattenLineage\(tree: readonly LineageTreeView\[\]\): LineageTreeView\[\]/);
  assert.match(source, /rows\.push\(node\);\s*\n\s*visit\(node\.children\);/);
  assert.match(source, /const lineageRows = lineage === null \? \[\] : flattenLineage\(lineage\.tree\);/);
});
