import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { isWithinWindow, isValidTimezone, minutesInZone, parseWindowClock, windowCrossesMidnight } =
  await createJiti(import.meta.url).import("./window.ts");

const at = (iso) => new Date(iso);

test("only 24-hour times parse", () => {
  assert.equal(parseWindowClock("00:00"), 0);
  assert.equal(parseWindowClock("2:05"), 125);
  assert.equal(parseWindowClock("23:59"), 1439);
  for (const bad of ["24:00", "12:60", "2am", "", "  ", 7, null, undefined, "02:00:00"]) {
    assert.equal(parseWindowClock(bad), null, String(bad));
  }
});

test("unknown zones are refused instead of silently falling back to UTC", () => {
  assert.equal(isValidTimezone("UTC"), true);
  assert.equal(isValidTimezone("Asia/Shanghai"), true);
  assert.equal(isValidTimezone("Mars/Olympus"), false);
  assert.equal(isValidTimezone(""), false);
  assert.equal(isValidTimezone(7), false);
});

test("the clock is read in the window's own zone", () => {
  // 03:00 UTC is 11:00 in Shanghai and 23:00 the previous day in New York.
  const instant = at("2026-10-07T03:00:00Z");
  assert.equal(minutesInZone(instant, "UTC"), 3 * 60);
  assert.equal(minutesInZone(instant, "Asia/Shanghai"), 11 * 60);
  assert.equal(minutesInZone(instant, "America/New_York"), 23 * 60);
  // Midnight must read as 00:00, not 24:00.
  assert.equal(minutesInZone(at("2026-10-07T00:00:00Z"), "UTC"), 0);
});

test("a same-day window is half-open: start included, end excluded", () => {
  const window = { start: "08:00", end: "10:00", timezone: "UTC" };
  assert.equal(isWithinWindow(window, at("2026-10-07T08:00:00Z")), true);
  assert.equal(isWithinWindow(window, at("2026-10-07T09:59:00Z")), true);
  assert.equal(isWithinWindow(window, at("2026-10-07T10:00:00Z")), false);
  assert.equal(isWithinWindow(window, at("2026-10-07T07:59:00Z")), false);
  assert.equal(isWithinWindow(window, at("2026-10-07T12:00:00Z")), false);
});

test("a window that crosses midnight wraps around", () => {
  const window = { start: "22:00", end: "02:00", timezone: "UTC" };
  assert.equal(isWithinWindow(window, at("2026-10-07T22:00:00Z")), true);
  assert.equal(isWithinWindow(window, at("2026-10-07T23:30:00Z")), true);
  assert.equal(isWithinWindow(window, at("2026-10-08T01:59:00Z")), true);
  assert.equal(isWithinWindow(window, at("2026-10-08T02:00:00Z")), false);
  assert.equal(isWithinWindow(window, at("2026-10-07T12:00:00Z")), false);
  assert.equal(windowCrossesMidnight(window), true);
  assert.equal(windowCrossesMidnight({ start: "08:00", end: "10:00", timezone: "UTC" }), false);
});

test("an empty or unreadable window never blocks a run", () => {
  // Equal times and garbage are treated as "any time": a hand-edited task file
  // must not silently stop running.
  assert.equal(isWithinWindow({ start: "08:00", end: "08:00", timezone: "UTC" }, at("2026-10-07T03:00:00Z")), true);
  assert.equal(isWithinWindow({ start: "nope", end: "10:00", timezone: "UTC" }, at("2026-10-07T03:00:00Z")), true);
});
