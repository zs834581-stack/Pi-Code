import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	improvementPaths,
	validateImprovementId,
	writeJsonAtomic,
} from "./pi-rsi/improve/promote.ts";
import { readLedger } from "./rsi-ledger.ts";

/** Legacy single-skill rounds (`imp_*`) and the default harness rounds (`harness-*`). */
const IMPROVEMENT_ID_RE = /^(imp_[0-9]{14}_[0-9a-f]{8}|harness-[0-9]{12}-[0-9a-z]{4,8})$/;

/**
 * Newest live applied record across both record shapes.
 *
 * The vendored `findLastApplied` only accepts `imp_*` folders and its own
 * `{ appliedAt, skillPath }` shape, so on the default harness path (which writes
 * `harness-*` with `{ at, components }`) the lineage panel had no champion at
 * all — every promoted round stayed a non-champion node. Read both shapes here
 * without touching the vendored module.
 */
async function findLastAppliedRecord(dir: string): Promise<{ id: string } | undefined> {
	const root = join(dir, "improvements");
	let names: string[];
	try {
		names = await readdir(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const records: Array<{ id: string; at: number }> = [];
	for (const name of names) {
		if (!IMPROVEMENT_ID_RE.test(name)) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(await readFile(join(root, name, "applied.json"), "utf8"));
		} catch {
			continue;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
		const raw = parsed as Record<string, unknown>;
		// Both shapes mark a rollback with `rolledBack`/`rolledBackAt`; either
		// means the bytes are back to the pre-promotion state.
		if (raw.rolledBack === true || typeof raw.rolledBackAt === "string") continue;
		const legacyShape = typeof raw.skillPath === "string" && raw.skillPath.length > 0;
		const harnessShape = Array.isArray(raw.components) && raw.components.length > 0;
		if (!legacyShape && !harnessShape) continue;
		const stamp = typeof raw.appliedAt === "string" ? raw.appliedAt : typeof raw.at === "string" ? raw.at : undefined;
		if (stamp === undefined) continue;
		const at = Date.parse(stamp);
		records.push({ id: name, at: Number.isFinite(at) ? at : 0 });
	}
	records.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
	return records[0];
}

/**
 * R11 — candidate genealogy / versioned parent selection.
 *
 * The vendored engine keeps one `improvements/<id>/` folder per run but has no
 * parent link: promote simply overwrites the skill, so "continue from the
 * champion" and "branch from an older version" are impossible. This fork-glue
 * module maintains `<rsiDir>/lineage.json`: every run is a node with an optional
 * parentId, every *applied* node gets an incrementing skill version, and the
 * current champion is derived from the vendored `findLastApplied` (so rollback
 * moves the champion back automatically). No vendored file needs to change for
 * the bookkeeping — only the already-patched `run.ts` baseline hook.
 */

export const LINEAGE_FILE = "lineage.json";

export interface LineageNode {
	/** improvement id (`imp_...`). */
	id: string;
	/** Parent improvement id this proposal branched from, when selected. */
	parentId?: string;
	/** Skill version number, assigned to applied (promoted) nodes only. */
	version?: number;
	createdAt: string;
	status: string;
	gatePromote: boolean;
	candidateHash?: string;
}

export interface LineageFile {
	version: 1;
	nodes: LineageNode[];
}

export interface LineageTreeNode {
	node: LineageNode;
	depth: number;
	isChampion: boolean;
	children: LineageTreeNode[];
}

export interface LineageView {
	nodes: LineageNode[];
	tree: LineageTreeNode[];
	championId?: string;
	/** Highest assigned skill version (0 when nothing was ever applied). */
	currentVersion: number;
}

export interface RecordLineageInput {
	id: string;
	parentId?: string;
	status: string;
	gatePromote: boolean;
	candidateHash?: string;
	createdAt?: string;
}

export function lineagePath(dir: string): string {
	return join(dir, LINEAGE_FILE);
}

/** Legacy single-skill rounds use `imp_*`; harness rounds use `harness-*`. */
const LINEAGE_ID = /^(imp_[0-9]{14}_[0-9a-f]{8}|harness-[0-9]{12}-[0-9a-z]{4,8})$/;

function isValidNode(value: unknown): value is LineageNode {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const raw = value as Record<string, unknown>;
	return (
		typeof raw.id === "string" &&
		LINEAGE_ID.test(raw.id) &&
		typeof raw.createdAt === "string" &&
		typeof raw.status === "string" &&
		typeof raw.gatePromote === "boolean"
	);
}

/** Read the lineage file, tolerating a missing/corrupt one. */
export async function readLineage(dir: string): Promise<LineageFile> {
	try {
		const raw = JSON.parse(await readFile(lineagePath(dir), "utf8")) as Record<string, unknown>;
		if (raw.version !== 1 || !Array.isArray(raw.nodes)) return { version: 1, nodes: [] };
		const seen = new Set<string>();
		const nodes = raw.nodes.filter((node): node is LineageNode => {
			if (!isValidNode(node) || seen.has(node.id)) return false;
			seen.add(node.id);
			return true;
		});
		return { version: 1, nodes };
	} catch {
		return { version: 1, nodes: [] };
	}
}

export async function writeLineage(dir: string, file: LineageFile): Promise<void> {
	await writeJsonAtomic(lineagePath(dir), file);
}

function isPromoted(status: string): boolean {
	return status === "applied" || status === "applied-unrecorded";
}

/**
 * Record or refresh a run's node. Idempotent by id; an applied run receives the
 * next skill version exactly once (a later refresh keeps its version).
 */
export async function recordLineage(dir: string, input: RecordLineageInput): Promise<LineageFile> {
	const file = await readLineage(dir);
	const index = file.nodes.findIndex((node) => node.id === input.id);
	const previous = index >= 0 ? file.nodes[index] : undefined;
	let version = previous?.version;
	if (version === undefined && isPromoted(input.status)) {
		version = 1 + file.nodes.filter((node) => node.version !== undefined && node.id !== input.id).length;
	}
	const parentId = input.parentId ?? previous?.parentId;
	const node: LineageNode = {
		id: input.id,
		...(parentId === undefined ? {} : { parentId }),
		...(version === undefined ? {} : { version }),
		createdAt: input.createdAt ?? previous?.createdAt ?? new Date().toISOString(),
		status: input.status,
		gatePromote: input.gatePromote,
		...(input.candidateHash === undefined ? {} : { candidateHash: input.candidateHash }),
	};
	if (index >= 0) file.nodes[index] = node;
	else file.nodes.push(node);
	file.nodes.sort((a, b) => a.id.localeCompare(b.id));
	await writeLineage(dir, file);
	return file;
}

/** Build a forest from parent links; guards against accidental cycles. */
export function lineageTree(nodes: readonly LineageNode[], championId: string | undefined): LineageTreeNode[] {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const childrenOf = new Map<string, LineageNode[]>();
	const roots: LineageNode[] = [];
	for (const node of nodes) {
		const parent = node.parentId === undefined ? undefined : byId.get(node.parentId);
		if (parent === undefined) roots.push(node);
		else {
			const list = childrenOf.get(parent.id) ?? [];
			list.push(node);
			childrenOf.set(parent.id, list);
		}
	}
	const build = (node: LineageNode, depth: number, seen: Set<string>): LineageTreeNode => {
		const nextSeen = new Set(seen);
		nextSeen.add(node.id);
		const children = (childrenOf.get(node.id) ?? [])
			.filter((child) => !nextSeen.has(child.id))
			.sort((a, b) => a.id.localeCompare(b.id))
			.map((child) => build(child, depth + 1, nextSeen));
		return { node, depth, isChampion: node.id === championId, children };
	};
	return roots
		.sort((a, b) => a.id.localeCompare(b.id))
		.map((root) => build(root, 0, new Set<string>()));
}

/**
 * Rounds that predate `lineage.json` still exist in the ledger. Derive nodes
 * from it so the panel shows history instead of "no improvement runs" while the
 * file itself stays authoritative once it exists.
 */
async function ledgerNodes(dir: string): Promise<LineageNode[]> {
	try {
		const ledger = await readLedger(dir);
		const nodes: LineageNode[] = ledger
			.filter((entry) => entry.observation !== true && LINEAGE_ID.test(entry.id))
			.map((entry) => ({
				id: entry.id,
				status: entry.accepted ? "applied" : "rejected",
				gatePromote: entry.accepted,
				createdAt: entry.createdAt,
			}));
		let version = 0;
		for (const node of [...nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
			if (isPromoted(node.status)) node.version = (version += 1);
		}
		return nodes;
	} catch {
		return [];
	}
}

/** Full read view: nodes, forest, champion (from applied.json), current version. */
export async function listLineage(dir: string): Promise<LineageView> {
	const file = await readLineage(dir);
	const nodes = file.nodes.length > 0 ? file.nodes : await ledgerNodes(dir);
	const champion = await findLastAppliedRecord(dir);
	return {
		nodes,
		tree: lineageTree(nodes, champion?.id),
		...(champion === undefined ? {} : { championId: champion.id }),
		currentVersion: nodes.reduce((max, node) => Math.max(max, node.version ?? 0), 0),
	};
}

/**
 * Full skill text of a parent version, read from its `candidate.md`. Returns
 * undefined when the id is invalid or that run has no candidate (e.g. an early
 * rejection), so the caller can report a clear error instead of branching from
 * a phantom parent.
 */
export async function readParentBaseline(dir: string, parentId: string): Promise<string | undefined> {
	try {
		const safe = validateImprovementId(parentId);
		return await readFile(improvementPaths(dir, safe).candidatePath, "utf8");
	} catch {
		return undefined;
	}
}
