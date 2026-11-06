import { NextResponse } from "next/server";
import { grantNextApproval, readRsiStatus, recordApprovalAudit } from "@/lib/rsi-status";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";

export const dynamic = "force-dynamic";

function rsiDir(): string {
  return resolvePiRsiDataDir({ env: process.env });
}

/** Review-mode state: historical denials and unused pre-authorization tokens. */
export async function GET() {
  const dir = rsiDir();
  const status = await readRsiStatus({ dir });
  return NextResponse.json({
    pending: status.pendingApprovals,
    tokens: status.evidence.approvals,
    mode: status.harness.authority.mode,
  });
}

/**
 * Pre-authorize one future write. The authority gate consumes an unused token
 * when a candidate passes every evidence check, so `review` mode no longer
 * deadlocks on per-run improvement ids.
 */
export async function POST(req: Request) {
  const dir = rsiDir();
  let body: unknown = null;
  try {
    body = await req.json();
  } catch {
    // An empty body is fine: approval needs no arguments.
  }
  const action = (body as { action?: unknown } | null)?.action;
  if (action !== undefined && action !== "approve") {
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }
  try {
    const result = await grantNextApproval(dir);
    await recordApprovalAudit(dir, result.token, "grant", "pre-authorized via settings");
    return NextResponse.json({ ...result, status: await readRsiStatus({ dir }) });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
