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
	[/\b[r]?k_live_[A-Za-z0-9]{10,}/g, REDACTED],
	[/\b[r]?k_test_[A-Za-z0-9]{10,}/g, REDACTED],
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
		for (const item of value) {
			changed = walk(item, seen) || changed;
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
