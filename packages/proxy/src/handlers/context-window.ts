/**
 * Per-model context windows, used to keep an oversized request away from a
 * substitute model that cannot hold it.
 *
 * Windows come from the operator (`CCFLARE_MODEL_CONTEXT_WINDOWS`, a JSON object
 * of model -> tokens). A model without an entry has an unknown window and is
 * never skipped. Token counts are estimates, so callers must not apply them to
 * the model the client asked for: its own upstream gives the exact answer.
 */
import { splitModelRouting } from "@better-ccflare/core";
import { Logger } from "@better-ccflare/logger";
import type {
	RequestBodyContext,
	RequestJsonBody,
} from "../request-body-context";

const log = new Logger("ContextWindow");

export const MODEL_CONTEXT_WINDOWS_ENV_VAR = "CCFLARE_MODEL_CONTEXT_WINDOWS";

/**
 * JSON bytes per token, at the high end of what was measured (2.4 for dense
 * JSON, 2.6-2.9 for agent transcripts, 3.3-4.0 for prose and code). Guessing low
 * costs one quick upstream rejection, which is exact and moves on to the next
 * candidate; guessing high refuses a request the model could have served.
 */
const BYTES_PER_TOKEN = 4;
const TOKENS_PER_IMAGE = 1_600;
const CODEX_PASSTHROUGH_FIELD = "__better_ccflare_codex_passthrough";

let parsedFrom: string | undefined;
let windows = new Map<string, number>();

function normalizeModel(model: string): string {
	const id = splitModelRouting(model).model.trim().toLowerCase();
	return id.slice(id.lastIndexOf("/") + 1);
}

function configuredWindows(): Map<string, number> {
	const raw = process.env[MODEL_CONTEXT_WINDOWS_ENV_VAR];
	if (raw === parsedFrom) return windows;
	parsedFrom = raw;
	windows = new Map();
	if (!raw?.trim()) return windows;
	try {
		for (const [model, tokens] of Object.entries(JSON.parse(raw))) {
			if (typeof tokens === "number" && tokens > 0) {
				windows.set(normalizeModel(model), tokens);
			} else {
				log.warn(
					`${MODEL_CONTEXT_WINDOWS_ENV_VAR}: ignoring "${model}", its window is not a positive number`,
				);
			}
		}
	} catch {
		log.warn(
			`${MODEL_CONTEXT_WINDOWS_ENV_VAR} must be a JSON object of model -> tokens; ignoring it`,
		);
	}
	return windows;
}

export function getModelContextWindow(model: string): number | null {
	return configuredWindows().get(normalizeModel(model)) ?? null;
}

export function isSameModel(a: string, b: string): boolean {
	return normalizeModel(a) === normalizeModel(b);
}

/** A low estimate of the request's input tokens. */
export function estimateInputTokens(body: RequestJsonBody): number {
	let images = 0;
	const json = JSON.stringify(body, (key, value) => {
		// A second copy of the conversation, for Codex accounts only.
		if (key === CODEX_PASSTHROUGH_FIELD) return undefined;
		if (value?.type === "base64" && typeof value.data === "string") {
			images++;
			return undefined;
		}
		if (typeof value === "string" && value.startsWith("data:image/")) {
			images++;
			return undefined;
		}
		return value;
	});
	return (
		Math.ceil(Buffer.byteLength(json) / BYTES_PER_TOKEN) +
		images * TOKENS_PER_IMAGE
	);
}

/**
 * Resolves, for one request, the window of a substitute model that is too small
 * for it. Null means the model may be tried.
 */
export function createContextWindowCheck(context: RequestBodyContext): {
	inputTokens: () => number;
	tooSmallWindow: (model: string) => number | null;
} {
	let estimate: number | undefined;
	const inputTokens = () =>
		(estimate ??= estimateInputTokens(context.getParsedJson() ?? {}));
	return {
		inputTokens,
		tooSmallWindow: (model) => {
			const window = getModelContextWindow(model);
			if (window === null || isSameModel(model, context.getModel() ?? "")) {
				return null;
			}
			return inputTokens() > window ? window : null;
		},
	};
}

export const COMPACT_BEFORE_LARGER_FALLBACK_ENV_VAR =
	"CCFLARE_COMPACT_BEFORE_LARGER_FALLBACK";

/** How long a session that was asked to compact may use a larger substitute. */
const COMPACTION_GRACE_MS = 10 * 60 * 1000;
const askedToCompact = new Map<string, number>();

/**
 * True when this session should be asked to compact now, at most once per
 * {@link COMPACTION_GRACE_MS}. The requests that follow, normally the client's
 * own summary of the full conversation, must reach a larger substitute.
 */
export function claimCompactionRequest(sessionId: string): boolean {
	const now = Date.now();
	for (const [id, until] of askedToCompact) {
		if (until <= now) askedToCompact.delete(id);
	}
	if (askedToCompact.has(sessionId)) return false;
	askedToCompact.set(sessionId, now + COMPACTION_GRACE_MS);
	return true;
}

export function resetCompactionRequestsForTests(): void {
	askedToCompact.clear();
}

export const SESSION_ID_HEADERS_ENV_VAR = "CCFLARE_SESSION_ID_HEADERS";

/** The session ID from the first operator-listed header the client sent. */
export function getHeaderSessionId(headers: Headers): string | null {
	for (const name of (process.env[SESSION_ID_HEADERS_ENV_VAR] ?? "").split(
		",",
	)) {
		const value = name.trim() && headers.get(name.trim());
		if (value) return value;
	}
	return null;
}

/**
 * The provider-standard "context window exceeded" error for the API format the
 * client used, so any client's own overflow handling recognises it.
 */
export function createContextOverflowResponse(
	format: "anthropic" | "openai",
	detail: string,
): Response {
	const message = `prompt is too long: ${detail}`;
	const body =
		format === "openai"
			? {
					error: {
						message,
						type: "invalid_request_error",
						param: null,
						code: "context_length_exceeded",
					},
				}
			: { type: "error", error: { type: "invalid_request_error", message } };
	return Response.json(body, { status: 400 });
}

const OVERFLOW_MESSAGE =
	/context_length_exceeded|(prompt|input|request) is too long|maximum (context|prompt) length|exceeds? the (model's )?(maximum )?context (window|length)/i;

/** The upstream's own overflow message, or null when the error is another one. */
export async function readContextOverflowMessage(
	response: Response,
): Promise<string | null> {
	if (response.status !== 400) return null;
	const text = await response.clone().text();
	if (!OVERFLOW_MESSAGE.test(text)) return null;
	try {
		const body = JSON.parse(text);
		const message = body.error?.message ?? body.error ?? body.message;
		return typeof message === "string" ? message : text;
	} catch {
		return text;
	}
}
