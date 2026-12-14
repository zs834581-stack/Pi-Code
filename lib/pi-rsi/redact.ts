interface Replacement {
	pattern: RegExp;
	replacement: string;
}

const REPLACEMENTS: readonly Replacement[] = [
	{
		pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
		replacement: "<redacted:pem>",
	},
	{ pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: "<redacted:jwt>" },
	{ pattern: /\b(?:sk|rk)-[A-Za-z0-9_-]{16,}/g, replacement: "<redacted:key>" },
	{ pattern: /\bghp_[A-Za-z0-9]{20,}/g, replacement: "<redacted:key>" },
	{ pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replacement: "<redacted:key>" },
	{ pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, replacement: "<redacted:key>" },
	{ pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "<redacted:key>" },
	{ pattern: /\bAIza[0-9A-Za-z_-]{30,}/g, replacement: "<redacted:key>" },
	{ pattern: /Authorization\s*:\s*Bearer\s+\S+/gi, replacement: "Authorization: Bearer <redacted>" },
	{ pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, replacement: "$1<redacted>@" },
	{
		pattern:
			/\b(PASSWORD|PASSWD|PWD|SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY)(\s*[=:]\s*)["']?[^\s"']+["']?/gi,
		replacement: "$1$2<redacted>",
	},
	{ pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: "<email>" },
	{ pattern: /\b\d{1,3}(?:\.\d{1,3}){3}\b/g, replacement: "<ip>" },
	{ pattern: /\b(?:[A-Za-z0-9-]+\.)+(?:local|internal|corp|lan)\b/gi, replacement: "<host>" },
	{ pattern: /([A-Za-z]:\\Users\\)[^\\\s]+/gi, replacement: "$1<user>" },
	{ pattern: /(\/(?:home|Users)\/)[^/\s]+/g, replacement: "$1<user>" },
];

function entropy(value: string): number {
	const counts = new Map<string, number>();
	for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
	let result = 0;
	for (const count of counts.values()) {
		const probability = count / value.length;
		result -= probability * Math.log2(probability);
	}
	return result;
}

function isHighEntropy(token: string): boolean {
	if (!/\d/.test(token) || !/[A-Za-z]/.test(token)) return false;
	return entropy(token) >= 4.2;
}

export function redact(text: string): string {
	let output = text;
	for (const { pattern, replacement } of REPLACEMENTS) output = output.replace(pattern, replacement);
	return output.replace(/[A-Za-z0-9+/_=-]{32,}/g, (token) =>
		isHighEntropy(token) ? "<redacted:high-entropy>" : token,
	);
}
