import { readFile } from "node:fs/promises";
import { decidePromotion, type EvalResult } from "./gate.ts";

const path = process.argv[2];
if (path === undefined) {
	console.error("usage: npm run gate -- <results.json>");
	process.exit(2);
}

const text = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
const raw: unknown = JSON.parse(text);
if (!Array.isArray(raw)) {
	console.error("results.json must be an array of EvalResult");
	process.exit(2);
}

let rejected = false;
for (const item of raw as EvalResult[]) {
	const decision = decidePromotion(item);
	console.log(`${item.name}: ${decision.promote ? "PROMOTE" : "REJECT"} (${decision.reason})`);
	if (!decision.promote) rejected = true;
}
process.exit(rejected ? 1 : 0);
