import { redact } from "./redact.ts";

export const EXTRACT_STATE = "rsi-extract-state";

const USER_MAX = 800;
const ASSISTANT_MAX = 400;
const ARG_MAX = 200;
const ERROR_MAX = 300;

export interface TranscriptMessage {
	role?: string;
	content?: unknown;
	toolName?: string;
	isError?: boolean;
	stopReason?: string;
}

export interface TranscriptEntry {
	id: string;
	type: string;
	parentId?: string | null;
	timestamp?: string;
	customType?: string;
	data?: unknown;
	message?: TranscriptMessage;
}

function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => typeof block === "object" && block !== null && (block as { type?: string }).type === "text")
		.map((block) => String((block as { text?: unknown }).text ?? ""))
		.join("\n");
}

function summarizeArgs(args: unknown): string {
	if (typeof args !== "object" || args === null) return "";
	const record = args as Record<string, unknown>;
	for (const key of ["command", "path", "file_path", "filePath", "pattern", "url", "query"]) {
		const value = record[key];
		if (typeof value === "string") return ` ${key}=${clip(redact(value), ARG_MAX)}`;
	}
	return "";
}

export function entriesAfterMarker(entries: readonly TranscriptEntry[]): TranscriptEntry[] {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index] as TranscriptEntry;
		if (entry.type === "custom" && entry.customType === EXTRACT_STATE) return entries.slice(index + 1);
	}
	return [...entries];
}

export function entriesAfterId(entries: readonly TranscriptEntry[], id: string): TranscriptEntry[] {
	const index = entries.findIndex((entry) => entry.id === id);
	return index < 0 ? [...entries] : entries.slice(index + 1);
}

function tailJoin(lines: readonly string[], maxChars: number): string {
	const kept: string[] = [];
	let size = 0;
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index] as string;
		if (size + line.length + 1 > maxChars) {
			if (kept.length === 0) kept.unshift(line.slice(-maxChars));
			else kept.unshift("[earlier entries omitted]");
			break;
		}
		kept.unshift(line);
		size += line.length + 1;
	}
	return kept.join("\n");
}

export function buildDigest(entries: readonly TranscriptEntry[], maxChars: number): string {
	const lines: string[] = [];
	for (const entry of entries) {
		const message = entry.message;
		if (entry.type !== "message" || message === undefined) continue;
		if (message.role === "user") {
			const text = clip(redact(textOfContent(message.content)), USER_MAX);
			if (text.length > 0) lines.push(`USER: ${text}`);
			continue;
		}
		if (message.role === "assistant") {
			if (typeof message.content === "string") {
				const text = clip(redact(message.content), ASSISTANT_MAX);
				if (text.length > 0) lines.push(`ASSISTANT: ${text}`);
				continue;
			}
			if (!Array.isArray(message.content)) continue;
			for (const block of message.content) {
				if (typeof block !== "object" || block === null) continue;
				const typed = block as { type?: string; text?: unknown; name?: unknown; arguments?: unknown };
				if (typed.type === "text") {
					const text = clip(redact(String(typed.text ?? "")), ASSISTANT_MAX);
					if (text.length > 0) lines.push(`ASSISTANT: ${text}`);
				} else if (typed.type === "toolCall") {
					lines.push(`TOOL ${String(typed.name ?? "?")}${summarizeArgs(typed.arguments)}`);
				}
			}
			continue;
		}
		if (message.role === "toolResult" && message.isError === true) {
			const name = message.toolName ?? "?";
			lines.push(`ERROR ${name}: ${clip(redact(textOfContent(message.content)), ERROR_MAX)}`);
		}
	}
	return tailJoin(lines, maxChars);
}

function messages(entries: readonly TranscriptEntry[]): TranscriptMessage[] {
	return entries
		.filter((entry) => entry.type === "message" && entry.message !== undefined)
		.map((entry) => entry.message as TranscriptMessage);
}

export function collectErrors(entries: readonly TranscriptEntry[]): Array<{ tool: string; text: string }> {
	const errors: Array<{ tool: string; text: string }> = [];
	for (const message of messages(entries)) {
		if (message.role === "toolResult" && message.isError === true) {
			errors.push({ tool: message.toolName ?? "?", text: textOfContent(message.content) });
		}
	}
	return errors;
}

export function hasSignal(entries: readonly TranscriptEntry[], injectedCount: number): boolean {
	if (injectedCount > 0) return true;
	let sawError = false;
	for (const message of messages(entries)) {
		if (message.role === "toolResult" && message.toolName === "rsi_remember") return true;
		if (message.role !== "toolResult") continue;
		if (message.isError === true) sawError = true;
		else if (sawError) return true;
	}
	return false;
}

export type RunOutcome = "completed" | "aborted" | "error";

export function inferOutcome(entries: readonly TranscriptEntry[], aborted: boolean): RunOutcome {
	if (aborted) return "aborted";
	const list = messages(entries);
	const lastAssistant = [...list].reverse().find((message) => message.role === "assistant");
	if (lastAssistant?.stopReason === "error") return "error";
	let lastError = -1;
	let lastSuccess = -1;
	list.forEach((message, index) => {
		if (message.role !== "toolResult") return;
		if (message.isError === true) lastError = index;
		else if (lastError >= 0) lastSuccess = index;
	});
	if (lastError >= 0 && lastSuccess < lastError) return "error";
	return "completed";
}

export function readSessionFile(text: string): { entries: TranscriptEntry[]; cwd?: string } {
	const entries: TranscriptEntry[] = [];
	let cwd: string | undefined;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const parsed = JSON.parse(trimmed) as TranscriptEntry & { cwd?: unknown };
			if (parsed.type === "session") {
				if (typeof parsed.cwd === "string") cwd = parsed.cwd;
				continue;
			}
			if (typeof parsed.id === "string" && typeof parsed.type === "string") entries.push(parsed);
		} catch {
			// A partially written session must not break manual extraction.
		}
	}
	return { entries, cwd };
}
