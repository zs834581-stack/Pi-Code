import { NextResponse } from "next/server";
import { experienceFilePath, loadArchive, loadExperiences } from "@/lib/pi-rsi/store";
import { resolvePiRsiDataDir } from "@/lib/rsi-extension";
import { exportBundle, exportFileName, serializeJsonl } from "@/lib/rsi-transfer";

export const dynamic = "force-dynamic";

/**
 * Export the experience store.
 *
 * `?format=jsonl` is what the panel downloads (one object per line, so two exports
 * diff cleanly); the default JSON envelope carries the version and the timestamp
 * that import checks. `?ids=` narrows to a selection and `?archived=1` adds the
 * archive — the whole store by default, because a machine move needs all of it.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const dir = resolvePiRsiDataDir({ env: process.env });
  const now = new Date();

  try {
    const active = await loadExperiences(experienceFilePath(dir));
    const archived = url.searchParams.get("archived") === "1" ? await loadArchive(dir) : [];
    const idsParam = url.searchParams.get("ids");
    const wanted = idsParam === null
      ? null
      : new Set(idsParam.split(",").map((value) => value.trim()).filter((value) => value.length > 0));
    const selected = wanted === null ? [...active, ...archived] : [...active, ...archived].filter((experience) => wanted.has(experience.id));

    const bundle = exportBundle(selected, now);
    if (url.searchParams.get("format") === "jsonl") {
      return new Response(serializeJsonl(bundle.experiences), {
        headers: {
          "content-type": "application/x-ndjson; charset=utf-8",
          "content-disposition": `attachment; filename="${exportFileName(now)}"`,
          "cache-control": "no-store",
        },
      });
    }
    return NextResponse.json(bundle);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
