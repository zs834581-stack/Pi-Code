import { NextResponse } from "next/server";
import { effectiveRsiSettings, readRsiFileConfigResult, rsiConfigPath, writeRsiFileConfig } from "@/lib/rsi-config";
import { resolveHarnessSettings } from "@/lib/rsi-harness-surface";
import { resolvePiBinCandidates, resolvePiRsiDataDir } from "@/lib/rsi-extension";

export const dynamic = "force-dynamic";

function rsiDir(): string {
  return resolvePiRsiDataDir({ env: process.env });
}

function view(dir: string) {
  const read = readRsiFileConfigResult(dir);
  const effective = effectiveRsiSettings(dir);
  return {
    path: rsiConfigPath(dir),
    file: read.file,
    config: effective.config,
    improve: effective.improve,
    maintenance: effective.maintenance,
    autoLearn: effective.autoLearn,
    guardrail: effective.guardrail,
    harness: resolveHarnessSettings(effective.harness),
    piBinCandidates: resolvePiBinCandidates({ env: process.env, dataDir: dir }),
    ...(read.error === undefined ? {} : { error: read.error }),
  };
}

export async function GET() {
  return NextResponse.json(view(rsiDir()));
}

export async function PUT(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const dir = rsiDir();
  const existing = readRsiFileConfigResult(dir);
  if (existing.error !== undefined) {
    // Overwriting a corrupt file would hide the typo without telling the user.
    return NextResponse.json({ error: `Existing rsi-config.json is invalid: ${existing.error}` }, { status: 409 });
  }
  try {
    writeRsiFileConfig(dir, body);
    return NextResponse.json(view(dir));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export const POST = PUT;
