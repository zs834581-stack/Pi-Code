import { NextResponse } from "next/server";
import { readRsiStatus } from "@/lib/rsi-status";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";

export const dynamic = "force-dynamic";

/** Read-only closed-loop status: capabilities, evidence artifacts, autorun state. */
export async function GET(req: Request) {
  const cwd = new URL(req.url).searchParams.get("cwd") ?? undefined;
  const dir = resolvePiRsiDataDir({ env: process.env });
  try {
    const status = await readRsiStatus({
      dir,
      ...(cwd !== undefined && cwd.length > 0 ? { cwd } : {}),
    });
    return NextResponse.json(status);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
