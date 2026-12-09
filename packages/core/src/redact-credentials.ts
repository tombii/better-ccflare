const REDACTED = "[REDACTED]";

// Each entry is [pattern, replacement]; Bearer keeps its scheme prefix.
const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[
		/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
		REDACTED,
	],
	[
		/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
		REDACTED,
	],
	[/\bsk-ant-[A-Za-z0-9_-]{20,}/g, REDACTED],
	[/\bsk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{24,}/g, REDACTED],
	[/\b[rs]k_live_[A-Za-z0-9]{10,}/g, REDACTED],
	[/\b[rs]k_test_[A-Za-z0-9]{10,}/g, REDACTED],
	[/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED],
	[/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED],
	[/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
	[/\bhf_[A-Za-z0-9]{20,}\b/g, REDACTED],
	[/\bnpm_[A-Za-z0-9]{36}\b/g, REDACTED],
	[/\bglpat-[A-Za-z0-9_-]{20,}\b/g, REDACTED],
	[/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g, `$1${REDACTED}`],
];

const EXACT_SENSITIVE_KEYS = new Set([
	"apikey",
	"apisecret",
	"secret",
	"secretkey",
	"password",
	"passwd",
	"pwd",
	"authorization",
	"privatekey",
	"credential",
	"credentials",
	"clientsecret",
	"accesstoken",
	"refreshtoken",
	"idtoken",
	"authtoken",
	"sessiontoken",
	"securitytoken",
	"token",
	"accesstokenid",
	"keys",
]);

const SENSITIVE_KEY_SUFFIXES = [
	"apikey",
	"secret",
	"token",
	"accesskey",
	"accesskeyid",
	"privatekey",
];

function isCredentialKey(key: string): boolean {
	// Note: "input_tokens" normalizes to "inputtokens" (plural), which must not
	// satisfy the singular "token" suffix.
	const normalized = key.toLowerCase().replace(/[_\-\s]/g, "");
	return (
		EXACT_SENSITIVE_KEYS.has(normalized) ||
		SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
	);
}

export function redactCredentialString(text: string): string {
	let result = text;
	for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
		result = result.replace(pattern, replacement);
	}
	return result;
}

export function redactCredentialsText(text: string): string {
	return redactCredentialString(text);
}

function walk(value: unknown, seen: WeakSet<object>): boolean {
	if (value === null || typeof value !== "object") return false;
	if (seen.has(value)) return false;
	seen.add(value);

	let changed = false;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const item = value[i];
			if (typeof item === "string") {
				const next = redactCredentialString(item);
				if (next !== item) {
					value[i] = next;
					changed = true;
				}
			} else {
				changed = walk(item, seen) || changed;
			}
		}
		return changed;
	}

	const obj = value as Record<string, unknown>;
	for (const key of Object.keys(obj)) {
		const child = obj[key];
		if (typeof child === "string") {
			const next = isCredentialKey(key)
				? child === REDACTED
					? child
					: REDACTED
				: redactCredentialString(child);
			if (next !== child) {
				obj[key] = next;
				changed = true;
			}
		} else if (child !== null && typeof child === "object") {
			changed = walk(child, seen) || changed;
		}
	}
	return changed;
}

export function redactCredentialsInPlace(value: unknown): boolean {
	return walk(value, new WeakSet());
}

// Keys whose string values carry streamed model text, where a credential can be
// split across events and only becomes detectable once concatenated.
const STREAM_TEXT_KEYS = new Set([
	"text",
	"partial_json",
	"thinking",
	"arguments",
	"content",
	"input",
	"reasoning",
	"reasoning_content",
]);

type StringRef = {
	eventIndex: number;
	group: string;
	original: string;
	set: (value: string) => void;
};

function collectStreamTextRefs(
	value: unknown,
	eventIndex: number,
	groupPrefix: string,
	path: string[],
	refs: StringRef[],
	seen: WeakSet<object>,
): void {
	if (value === null || typeof value !== "object") return;
	if (seen.has(value)) return;
	seen.add(value);

	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const item = value[i];
			const itemPath = [...path, String(i)];
			if (typeof item === "string") {
				refs.push({
					eventIndex,
					group: groupPrefix + itemPath.join("."),
					original: item,
					set: (next) => {
						value[i] = next;
					},
				});
			} else {
				collectStreamTextRefs(
					item,
					eventIndex,
					groupPrefix,
					itemPath,
					refs,
					seen,
				);
			}
		}
		return;
	}

	const obj = value as Record<string, unknown>;
	for (const key of Object.keys(obj)) {
		const child = obj[key];
		const childPath = [...path, key];
		if (typeof child === "string") {
			if (STREAM_TEXT_KEYS.has(key)) {
				refs.push({
					eventIndex,
					group: groupPrefix + childPath.join("."),
					original: child,
					set: (next) => {
						obj[key] = next;
					},
				});
			}
		} else {
			collectStreamTextRefs(
				child,
				eventIndex,
				groupPrefix,
				childPath,
				refs,
				seen,
			);
		}
	}
}

function maskSse(text: string): string {
	const lines = text.split("\n");
	const events: Array<{ lineIndex: number; obj: unknown }> = [];
	let rewroteUnparseable = false;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line.startsWith("data:")) continue;
		const payload = line.slice(5).trim();
		if (payload === "[DONE]") continue;
		try {
			events.push({ lineIndex: i, obj: JSON.parse(payload) });
		} catch {
			// A truncated final event cannot be parsed, but its raw payload can
			// still contain a complete credential.
			const masked = redactCredentialString(payload);
			if (masked !== payload) {
				lines[i] = (line.startsWith("data: ") ? "data: " : "data:") + masked;
				rewroteUnparseable = true;
			}
		}
	}

	if (events.length === 0) return redactCredentialString(text);

	const dirty = new Set<number>();
	for (let i = 0; i < events.length; i++) {
		if (redactCredentialsInPlace(events[i].obj)) dirty.add(i);
	}

	const refs: StringRef[] = [];
	const seen = new WeakSet<object>();
	for (let i = 0; i < events.length; i++) {
		const root = events[i].obj as Record<string, unknown> | null;
		const rootIndex = typeof root?.index === "number" ? root.index : null;
		collectStreamTextRefs(
			events[i].obj,
			i,
			`${rootIndex ?? ""}|`,
			[],
			refs,
			seen,
		);
	}

	// Concatenating across streams would let a credential's replacement length
	// shift text into a later event of a different stream, so mask per group.
	const groups = new Map<string, StringRef[]>();
	for (const ref of refs) {
		const group = groups.get(ref.group);
		if (group) {
			group.push(ref);
		} else {
			groups.set(ref.group, [ref]);
		}
	}

	for (const groupRefs of groups.values()) {
		const originalConcat = groupRefs.map((ref) => ref.original).join("");
		const maskedConcat = redactCredentialString(originalConcat);
		if (maskedConcat === originalConcat) continue;
		let previous = 0;
		for (let i = 0; i < groupRefs.length; i++) {
			const boundary =
				i === groupRefs.length - 1
					? maskedConcat.length
					: Math.min(
							previous + groupRefs[i].original.length,
							maskedConcat.length,
						);
			groupRefs[i].set(maskedConcat.slice(previous, boundary));
			dirty.add(groupRefs[i].eventIndex);
			previous = boundary;
		}
	}

	if (dirty.size === 0 && !rewroteUnparseable) return text;

	for (const eventIndex of dirty) {
		const event = events[eventIndex];
		const prefix = lines[event.lineIndex].startsWith("data: ")
			? "data: "
			: "data:";
		lines[event.lineIndex] = prefix + JSON.stringify(event.obj);
	}
	return lines.join("\n");
}

export function redactCredentialsResponseText(text: string): string {
	const trimmed = text.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(text);
			return redactCredentialsInPlace(parsed) ? JSON.stringify(parsed) : text;
		} catch {
			// Not valid JSON; fall through to the text/SSE paths.
		}
	}
	if (text.startsWith("data:") || text.includes("\ndata:"))
		return maskSse(text);
	return redactCredentialString(text);
}
