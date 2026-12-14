import { NextResponse } from "next/server";
import { experienceFilePath, loadExperiences } from "@/lib/pi-rsi/store";
import { summarizeExperiences } from "@/lib/rsi-observe";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";

export const dynamic = "force-dynamic";

/**
 * Aggregated view of the experience store (conversion, decay, zombies).
 *
 * The panel could compute this in the browser from `/api/rsi`, but doing it
 * server-side keeps the definition in one place and lets the e2e compare the
 * rendered numbers against the same function the tests use.
 */
export async function GET() {
  const dir = resolvePiRsiDataDir({ env: process.env });
  try {
    const experiences = await loadExperiences(experienceFilePath(dir));
    return NextResponse.json(summarizeExperiences(experiences));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
