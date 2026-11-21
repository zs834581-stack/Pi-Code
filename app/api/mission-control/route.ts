import { NextResponse } from "next/server";
import { buildMissionControlData, productionMissionControlDeps } from "@/lib/mission-control";
import { getLiveSubagentStatus } from "@/lib/subagent-runtime";

export const dynamic = "force-dynamic";

/** One-shot snapshot of all dispatch families for the Mission Control board. */
export async function GET() {
  try {
    const data = await buildMissionControlData(
      productionMissionControlDeps((id) => getLiveSubagentStatus(id)),
    );
    return NextResponse.json(data);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
