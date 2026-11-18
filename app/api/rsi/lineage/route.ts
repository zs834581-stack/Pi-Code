import { NextResponse } from "next/server";
import { listLineage } from "@/lib/rsi-genealogy";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";

export const dynamic = "force-dynamic";

/** R11 — candidate genealogy: nodes, evolution tree, current champion/version. */
export async function GET() {
	try {
		const dir = resolvePiRsiDataDir({ env: process.env });
		return NextResponse.json(await listLineage(dir));
	} catch (error) {
		return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}
