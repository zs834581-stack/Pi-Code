/**
 * The export file name, in its own module so the settings panel can compute it.
 *
 * `lib/rsi-transfer.ts` imports `node:crypto` for id allocation and therefore cannot
 * be pulled into a client component; the name has to come from somewhere both sides
 * can reach, and it must be the same on both sides — the panel downloads a file the
 * import route is expected to accept back.
 */
export function exportFileName(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `pi-rsi-experiences-${stamp}.jsonl`;
}
