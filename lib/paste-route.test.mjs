import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { choosePasteRoute, collectPastedClipboardFiles } = await jiti.import("./paste-route.ts");

const base = { compact: false, itemTypes: [], text: "", desktop: true };

test("empty items with text on the desktop shell paste the text (#294)", () => {
  assert.equal(choosePasteRoute({ ...base, text: "hello" }), "text");
  assert.equal(choosePasteRoute({ ...base, text: "x".repeat(5000) }), "text");
});

test("empty items and no text on the desktop shell read the native clipboard image (#40)", () => {
  assert.equal(choosePasteRoute(base), "native-image");
  assert.equal(choosePasteRoute({ ...base, desktop: false }), "text");
  assert.equal(choosePasteRoute({ ...base, compact: true }), "text");
});

test("HTML without plain text on the desktop shell is an image copied in a browser (#335)", () => {
  assert.equal(choosePasteRoute({ ...base, itemTypes: ["text/html"] }), "native-image");
  assert.equal(choosePasteRoute({ ...base, itemTypes: ["text/html"], text: "hi" }), "text");
  assert.equal(choosePasteRoute({ ...base, itemTypes: ["text/html"], desktop: false }), "text");
  // A copied file that is no image: nothing to read from the clipboard as one.
  assert.equal(choosePasteRoute({ ...base, itemTypes: ["application/pdf"] }), "text");
});

test("the normal items path is unchanged", () => {
  assert.equal(choosePasteRoute({ ...base, itemTypes: ["image/png"] }), "image-items");
  assert.equal(choosePasteRoute({ ...base, itemTypes: ["text/plain", "image/png"], text: "a" }), "image-items");
  assert.equal(choosePasteRoute({ ...base, itemTypes: ["text/plain"], text: "a" }), "text");
  assert.equal(choosePasteRoute({ ...base, itemTypes: ["text/plain"], desktop: false }), "text");
  assert.equal(choosePasteRoute({ ...base, compact: true, itemTypes: ["image/png"] }), "text");
});

test("collects OS clipboard files from files and kind=file items without duplicates", () => {
  const doc = new File(["hello"], "notes.md", { type: "text/markdown" });
  const image = new File(["png"], "shot.png", { type: "image/png" });
  assert.deepEqual(collectPastedClipboardFiles(null), []);
  assert.deepEqual(collectPastedClipboardFiles({ files: [], items: [] }), []);
  assert.deepEqual(
    collectPastedClipboardFiles({
      files: [doc],
      items: [
        { kind: "file", getAsFile: () => doc },
        { kind: "file", getAsFile: () => image },
        { kind: "string", getAsFile: () => null },
      ],
    }),
    [doc, image],
  );
  // Some WebViews populate only `items`, others only `files`.
  assert.deepEqual(collectPastedClipboardFiles({ items: [{ kind: "file", getAsFile: () => doc }] }), [doc]);
  assert.deepEqual(collectPastedClipboardFiles({ files: [doc] }), [doc]);
});
