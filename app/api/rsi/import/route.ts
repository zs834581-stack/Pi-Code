import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NextResponse } from "next/server";
import { withStoreLock } from "@/lib/pi-rsi/lock";
import { experienceFilePath, loadExperiences, rewriteExperiences } from "@/lib/pi-rsi/store";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";
import { planMerge, readImportRows, summarize } from "@/lib/rsi-transfer";

export const dynamic = "force-dynamic";

/** An export of 500 experiences is under a megabyte; anything this size is a mistake. */
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResponse(message: string, status = 400): NextResponse {
  return NextResponse.json({ error: message }, { status });
}

/**
 * Copy the store aside before `replace` overwrites it, so "replace" is reversible.
 *
 * Deliberately not `archive/experience.jsonl`: that file is the graveyard of
 * experiences that were tried and did not work (the panel counts it). A snapshot of
 * a whole store is a backup, so it gets its own name next to it.
 */
async function snapshotStore(dir: string, now: Date): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(experienceFilePath(dir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (text.trim().length === 0) return undefined;
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const target = join(dir, "archive", `replaced-${stamp}.jsonl`);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text, "utf8");
  return target;
}

/**
 * Import experiences from another machine.
 *
 * `mode: "merge"` (default) folds the rows into the store — same id + same content
 * keeps the higher weight, same id + different content is renamed so neither side
 * loses a lesson. `mode: "replace"` snapshots the current store to `archive/` and
 * rebuilds it from the file. `dryRun` returns the counts without touching anything,
 * which is what the panel's preview is.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body");
  }
  if (!isRecord(body)) return errorResponse("Expected a JSON object");

  const mode = body.mode === undefined ? "merge" : body.mode;
  if (mode !== "merge" && mode !== "replace") return errorResponse(`Unknown mode: ${String(mode)}`);

  const raw = typeof body.text === "string" ? body.text : body.experiences;
  if (raw === undefined) return errorResponse("Expected { text } or { experiences }");
  if (typeof raw === "string" && raw.length > MAX_IMPORT_BYTES) {
    return errorResponse(`Import is larger than ${MAX_IMPORT_BYTES} bytes`, 413);
  }

  const dir = resolvePiRsiDataDir({ env: process.env });
  const now = new Date();

  let rows: unknown[];
  let skippedInvalid: number;
  try {
    ({ rows, skippedInvalid } = readImportRows(raw));
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : String(error), 415);
  }

  try {
    const current = await loadExperiences(experienceFilePath(dir));
    const before = current.length;
    const plan = planMerge(mode === "replace" ? [] : current, rows);
    const summary = { ...summarize(plan), skippedInvalid: plan.skippedInvalid + skippedInvalid };

    if (body.dryRun === true) {
      return NextResponse.json({
        dryRun: true,
        mode,
        ...summary,
        before,
        after: plan.next.length,
      });
    }

    const archivedTo = await withStoreLock(dir, async () => {
      const snapshot = mode === "replace" ? await snapshotStore(dir, now) : undefined;
      await rewriteExperiences(experienceFilePath(dir), plan.next);
      return snapshot;
    });

    return NextResponse.json({
      dryRun: false,
      mode,
      ...summary,
      before,
      after: plan.next.length,
      ...(archivedTo === undefined ? {} : { archivedTo }),
    });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : String(error), 500);
  }
}
