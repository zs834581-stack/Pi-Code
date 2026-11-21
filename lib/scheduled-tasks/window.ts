/**
 * Maintenance windows: a task may only *start* between two wall-clock times in
 * a named time zone, so an hourly job cannot wake the house at noon.
 *
 * Pure and free of server imports: the scheduler decides with it, the input
 * validator parses with it, and the tests pin it.
 */

export interface MaintenanceWindow {
  /** "HH:MM" read in `timezone`. */
  start: string;
  /** "HH:MM"; earlier than `start` means the window runs past midnight. */
  end: string;
  /** IANA zone, e.g. "Europe/Berlin". */
  timezone: string;
}

const CLOCK = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const MINUTES_PER_DAY = 24 * 60;

/** "HH:MM" to minutes since midnight, or null when it is not a 24-hour time. */
export function parseWindowClock(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = CLOCK.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function isValidTimezone(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Minutes since midnight at `instant`, as read in `timeZone`. */
export function minutesInZone(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(instant);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
  // Some ICU builds render midnight as 24:00.
  return ((hour % 24) * 60 + minute) % MINUTES_PER_DAY;
}

/**
 * Whether `instant` falls inside the window. `start === end` means the whole
 * day (an empty window is expressed by omitting it, so this only guards
 * hand-edited task files).
 */
export function isWithinWindow(window: MaintenanceWindow, instant: Date): boolean {
  const start = parseWindowClock(window.start);
  const end = parseWindowClock(window.end);
  if (start === null || end === null || start === end) return true;
  const now = minutesInZone(instant, window.timezone);
  return start < end ? now >= start && now < end : now >= start || now < end;
}

/** True when the window ends on the following day. */
export function windowCrossesMidnight(window: MaintenanceWindow): boolean {
  const start = parseWindowClock(window.start);
  const end = parseWindowClock(window.end);
  return start !== null && end !== null && start > end;
}
