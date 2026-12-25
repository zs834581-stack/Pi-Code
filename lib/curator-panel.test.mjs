import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const {
  CURATOR_PANEL_BUS_EVENT,
  emitCuratorPanelChange,
  getCuratorPanelBus,
  isLocalCuratorUrl,
  parseCuratorPanelBusDetail,
} = await jiti.import("./curator-panel.ts");

const url = "http://localhost:43127/?session=123e4567-e89b-12d3-a456-426614174000";

test("only local curator session URLs may be embedded", () => {
  assert.equal(isLocalCuratorUrl(url), true);
  assert.equal(isLocalCuratorUrl("http://127.0.0.1:1234/?session=abc"), true);
  assert.equal(isLocalCuratorUrl("https://localhost:1234/?session=abc"), false);
  assert.equal(isLocalCuratorUrl("http://evil.example/?session=abc"), false);
  assert.equal(isLocalCuratorUrl("http://localhost:1234/other?session=abc"), false);
  assert.equal(isLocalCuratorUrl("http://localhost:1234/?session=abc&x=1"), false);
  assert.equal(isLocalCuratorUrl("not a url"), false);
});

test("curator bus delivers open and close updates with session affinity and URL validation", () => {
  const bus = getCuratorPanelBus();
  assert.equal(getCuratorPanelBus(), bus, "bus is a shared global singleton");
  const seen = [];
  const onChange = (event) => seen.push(parseCuratorPanelBusDetail(event));
  bus.addEventListener(CURATOR_PANEL_BUS_EVENT, onChange);
  try {
    emitCuratorPanelChange("", url);
    emitCuratorPanelChange("s1", "https://evil.example/?session=x");
    emitCuratorPanelChange("s1", url);
    emitCuratorPanelChange("s1", null);
  } finally {
    bus.removeEventListener(CURATOR_PANEL_BUS_EVENT, onChange);
  }
  assert.deepEqual(seen, [
    { sessionId: "s1", url: null },
    { sessionId: "s1", url },
    { sessionId: "s1", url: null },
  ]);
  assert.equal(parseCuratorPanelBusDetail(new CustomEvent(CURATOR_PANEL_BUS_EVENT, { detail: { url } })), null);
});
