import { createHash } from "node:crypto";
import {
	type AccountUsageSnapshot,
	getModelFamily,
	getModelList,
	getOverloadRetryConfig,
	getServerErrorRetryEnabled,
	isUsageExhausted,
	logError,
	type ModelRouting,
	mapModelName,
	ProviderError,
	parseNightWindow,
	splitModelRouting,
	stripModelRouting,
	TIME_CONSTANTS,
} from "@better-ccflare/core";
import { withSanitizedProxyHeaders } from "@better-ccflare/http-common";
import { Logger } from "@better-ccflare/logger";
import {
	readClientReasoningEffort,
	stripCacheControlFromOpenAIRequest,
} from "@better-ccflare/openai-formats";
import {
	type AnyUsageData,
	applyMistralAffinityHeader,
	applyNightWindowHeader,
	applyXaiConvIdHeader,
	deriveMistralAffinityId,
	getProvider,
	isAnthropicExtraUsageExhausted,
	isAnthropicOrgPermissionDenied,
	isAnthropicOutOfCredits,
	isMistralEndpoint,
	type Provider,
	readCodeBuddyGatewayRejection,
	readRequestJson,
	reclampReasoningEffort,
	recoverCodexMessagesContinuation,
	restoreReasoningEffort,
	UPSTREAM_402_OUT_OF_CREDITS_REASON,
	usageCache,
} from "@better-ccflare/providers";
import type {
	Account,
	ApiKeyRestrictions,
	RateLimitReason,
	RequestMeta,
} from "@better-ccflare/types";
import { cacheBodyStore } from "../cache-body-store";
import { ensureCodexModelDefaults } from "../codex-model-catalog";
import { extractGatewayHintHeadersFromRequest } from "../gateway-hint-headers";
import {
	accountSupportsProviderRouting,
	applyModelAndRouting,
	patchModelAndRouting,
	RequestBodyContext,
	readOutgoingBody,
	resolveSlotRouting,
} from "../request-body-context";
import {
	forwardToClient as defaultForwardToClient,
	withServedResponseHeaders,
} from "../response-handler";
import { isModelRewrite } from "../worker-messages";
import { applyAccountRequestTransformer } from "./account-request-transformer";
import {
	getComboSlotInfo,
	getXaiConvId,
	isModelCooldownFallback,
} from "./account-selector";
import { isModelAllowedForApiKey } from "./api-key-restrictions";
import {
	ApiKeyRoutedSpendRefusal,
	getApiKeyRoutedSpendCheck,
} from "./api-key-spend-routing";
import { isSameModel, readContextOverflowMessage } from "./context-window";
import { markFamilyExhausted } from "./model-capacity";
import {
	DEFAULT_MODEL_COOLDOWN_TTL_MS,
	getModelCooldownUntil,
	markModelCooling,
	markWindowlessModelCooling,
	recoverWindowlessModel,
} from "./model-cooldown";
import { forwardObservedUpstream } from "./observed-upstream";
import {
	ERROR_MESSAGES,
	isInternalProbe,
	isTrustedNativeResponses,
	type ProxyContext,
} from "./proxy-types";
import { applyRateLimitCooldown } from "./rate-limit-cooldown";
import { makeProxyRequest, validateProviderPath } from "./request-handler";
import { handleProxyError, processProxyResponse } from "./response-processor";
import { isRetryable429 } from "./retryable-429";
import { getValidAccessToken } from "./token-manager";
import { collectWindows } from "./usage-throttling";
import { markVisionUnsupported } from "./vision-capability";
import { peekSseForZai1305 } from "./zai-1305";

const log = new Logger("ProxyOperations");

/** Internal control flow: skip a cooled pair without an upstream attempt. */
class ModelCooldownSkip extends Error {}

/** Failover attempts share metadata, so a second account can identify a
 * request-scoped refusal without penalizing any other request on this model. */
const windowlessRejections = new WeakMap<
	RequestMeta,
	{
		accounts: Set<string>;
		pairs: Set<string>;
		rollbacks: Array<() => void>;
		requestScoped: boolean;
	}
>();

function recordWindowlessModelRejection(
	meta: RequestMeta,
	accountId: string,
	model: string,
): void {
	model = stripModelRouting(model).trim();
	if (!model) return;
	let state = windowlessRejections.get(meta);
	if (!state) {
		state = {
			accounts: new Set(),
			pairs: new Set(),
			rollbacks: [],
			requestScoped: false,
		};
		windowlessRejections.set(meta, state);
	}
	if (state.requestScoped) return;
	state.accounts.add(accountId);
	if (state.accounts.size > 1) {
		state.requestScoped = true;
		for (const rollback of state.rollbacks) rollback();
		state.rollbacks = [];
		return;
	}
	const pair = `${accountId}:${model}`;
	if (state.pairs.has(pair)) return;
	state.pairs.add(pair);
	const rollback = markWindowlessModelCooling(accountId, model);
	if (rollback) state.rollbacks.push(rollback);
}

/**
 * Resolve the forwarding step for this context.
 *
 * Returns the real implementation unless a caller injected an override. The
 * override exists for tests: `forwardToClient` is bound at module-evaluation
 * time, so `mock.module` cannot replace it for this module, which previously
 * made the 5xx failover tests depend on which other test file ran first.
 * Production never sets the field, so this is a single property read.
 */
function resolveForwardToClient(ctx: ProxyContext) {
	return ctx.forwardToClient ?? defaultForwardToClient;
}

import { cancelDiscardedResponseBody } from "./discard-body-cancel";

const SYNTHETIC_RESPONSE_HEADER = "x-better-ccflare-synthetic-response";
const SYNTHETIC_STATUS_HEADER = "x-better-ccflare-synthetic-status";
const SYNTHETIC_RESPONSE_URL_PREFIX = "https://better-ccflare.local/";

/**
 * Diagnose-only lookup of the family's current weekly_scoped utilization
 * percent from cached usage telemetry, used purely to log what the last
 * poll knew when a reactive out_of_credits mark is recorded — never a gate.
 */
function currentScopedPercentForFamily(
	usageData: AnyUsageData | null,
	family: string,
): number | null {
	for (const window of collectWindows(usageData)) {
		if (window.scoped && window.modelFamily === family) {
			return window.utilization;
		}
	}
	return null;
}

/**
 * Determines the absolute epoch timestamp (ms since epoch) until which an account
 * should be marked rate-limited after model exhaustion. Priority:
 *   1. retry-after / x-ratelimit-reset response header (actual upstream backoff)
 *   2. providerResetTime — the reset the account's own provider parsed out of
 *      this response (provider.parseRateLimit). It ranks above the usage-API
 *      marker because it describes THIS refusal: a Codex 429 names the reset of
 *      the window it just refused on, which can be days out while the usage
 *      cache still holds the other window's reset (or nothing at all). Capped at
 *      MAX_PROVIDER_RESET_COOLDOWN_MS so a garbage header cannot bench an
 *      account for months.
 *   3. getRateLimitedUntil — usage-window reset time if known
 *   4. probe-cooldown default (TIME_CONSTANTS.DEFAULT_RATE_LIMIT_NO_RESET_COOLDOWN_MS,
 *      60s by default, overridable via CCFLARE_DEFAULT_COOLDOWN_NO_RESET_MS) as
 *      last resort. Was a 1-hour ban prior to v3.5.x — that locked accounts
 *      out unnecessarily when upstream returned a transient 429 without a
 *      reset hint, draining small pools to zero routable accounts on a
 *      single burst. Aligns with the same default used in
 *      response-processor.ts when 429s arrive without a reset header.
 *      Unreachable for a provider whose parseRateLimit always yields a reset on
 *      a 429 — Codex falls back to now+1h itself, so priority 2 never comes up
 *      empty there — and it stays the floor for the providers that can.
 *
 * The result is always clamped to at least 60 seconds in the future to avoid a
 * zero or negative value when a parsed timestamp is already in the past.
 *
 * What comes back is a CEILING, not the bench length. applyRateLimitCooldown
 * (rate-limit-cooldown.ts) still clamps an ordinary 429 to
 * min(reset, now + backoff) on its 30s->5min ramp, so a long provider reset
 * never stretches a bench beyond the ramp — it only stops the bench ending
 * EARLIER than the window that caused the refusal. The long exclusion of a
 * genuinely exhausted account comes from the usage-aware strategy over the
 * usage cache, not from this value.
 *
 * NOTE: getRateLimitedUntil is injected rather than called directly on usageCache
 * so that callers in production pass usageCache.getRateLimitedUntil.bind(usageCache)
 * and tests pass a plain stub — avoiding module-mock symlink issues with Bun.
 */
/**
 * Which precedence step produced a cooldown deadline. Callers need this to
 * know whether the chosen deadline is the upstream's own window or one of our
 * fallbacks — see `resetIsInferred` on `RateLimitInfo`.
 */
export type CooldownSource = "header" | "provider" | "usage_cache" | "default";

/**
 * Whether a `CooldownSource` names a window the account itself is known to be
 * inside — the only kind that may bench until the deadline.
 *
 * `default` is ccflare's own 60s probe-cooldown fallback, returned when the 429
 * named nothing; treating it as the account's window benched every header-less
 * 429 for a full minute and bypassed the backoff settings (#506). `usage_cache`
 * is a window learned from the account's own usage API, so it is not invented
 * and keeps the bench. `provider` is left to `resetIsInferred`, which the
 * provider sets when its value is its own default.
 */
export function isExplicitUpstreamCooldown(source: CooldownSource): boolean {
	return source !== "default";
}

export function extractCooldownUntil(
	response: Response,
	accountId: string,
	getRateLimitedUntil: (accountId: string) => number | null,
	providerResetTime?: number | null,
): number {
	return extractCooldownUntilWithSource(
		response,
		accountId,
		getRateLimitedUntil,
		providerResetTime,
	).until;
}

/**
 * `extractCooldownUntil`, plus which precedence step won. The deadline and its
 * provenance have to travel together: a provider can report a reset that is
 * merely its own default (`resetIsInferred`) while this function picks a real
 * `retry-after` deadline instead — pairing the selected deadline with the
 * provider's flag would wrongly downgrade a reported wait to the backoff ramp.
 */
export function extractCooldownUntilWithSource(
	response: Response,
	accountId: string,
	getRateLimitedUntil: (accountId: string) => number | null,
	providerResetTime?: number | null,
): { until: number; source: CooldownSource } {
	const MIN_COOLDOWN_MS = 60 * 1000; // 60 seconds floor
	// A weekly window plus slack: the longest reset any supported provider
	// reports today is seven days out, so anything beyond this is a malformed
	// or hostile header rather than a real window.
	const MAX_PROVIDER_RESET_COOLDOWN_MS = 8 * 24 * 60 * 60 * 1000;
	// Use `||` (not `??`) so empty-string and non-numeric env values
	// (Number("") === 0, Number("abc") === NaN) fall through to the
	// default — `??` would coalesce the empty string to 0 and silently
	// disable the cooldown entirely.
	const DEFAULT_COOLDOWN_MS =
		Number(process.env.CCFLARE_DEFAULT_COOLDOWN_NO_RESET_MS) ||
		TIME_CONSTANTS.DEFAULT_RATE_LIMIT_NO_RESET_COOLDOWN_MS;
	const now = Date.now();

	// 1. Check retry-after / x-ratelimit-reset headers
	const retryAfter =
		response.headers.get("retry-after") ??
		response.headers.get("x-ratelimit-reset");
	if (retryAfter) {
		const parsed = Number(retryAfter);
		if (!Number.isNaN(parsed) && parsed > 0) {
			// Unix timestamp (seconds) if value looks like an epoch (> 1 billion)
			const isUnixTimestamp = parsed > 1_000_000_000;
			const epochMs = isUnixTimestamp ? parsed * 1000 : now + parsed * 1000;
			if (epochMs > now) {
				return {
					until: Math.max(epochMs, now + MIN_COOLDOWN_MS),
					source: "header",
				};
			}
			// epochMs <= now: stale/already-past timestamp — fall through to next priority
		} else {
			// Try HTTP-date format (RFC 7231), e.g. "Wed, 21 Oct 2026 07:28:00 GMT"
			const dateMs = new Date(retryAfter).getTime();
			if (!Number.isNaN(dateMs) && dateMs > now) {
				return {
					until: Math.max(dateMs, now + MIN_COOLDOWN_MS),
					source: "header",
				};
			}
			// Invalid or past date — fall through to next priority
		}
	}

	// 2. Honor the reset the provider parsed out of this very response
	if (
		typeof providerResetTime === "number" &&
		Number.isFinite(providerResetTime) &&
		providerResetTime > now
	) {
		const capped = Math.min(
			providerResetTime,
			now + MAX_PROVIDER_RESET_COOLDOWN_MS,
		);
		return {
			until: Math.max(capped, now + MIN_COOLDOWN_MS),
			source: "provider",
		};
	}

	// 3. Fall back to usage-window reset time if available
	const rateLimitedUntil = getRateLimitedUntil(accountId);
	if (rateLimitedUntil !== null && rateLimitedUntil > now) {
		return {
			until: Math.max(rateLimitedUntil, now + MIN_COOLDOWN_MS),
			source: "usage_cache",
		};
	}

	// 4. Last resort: the probe-cooldown default
	return { until: now + DEFAULT_COOLDOWN_MS, source: "default" };
}

/**
 * Resolve the reset instant a provider declares for a 429. Some gateways name
 * the window in the response BODY rather than in a header (ZAI's `1308`,
 * CodeBuddy's `6004`), so the body parser wins when it yields a future
 * instant; otherwise the provider's header-based parse is used. Returns null
 * when neither reports one, leaving `extractCooldownUntil` on its normal
 * header / usage-cache / default precedence.
 *
 * `resetIsInferred` distinguishes a window the upstream actually reported from
 * a provider-side default (Codex's one hour, Anthropic's 60s). Only the former
 * is the account's own quota window — see RateLimitInfo.
 */
export async function resolveProviderResetTime(
	provider: Provider,
	response: Response,
): Promise<{ resetTime: number | null; resetIsInferred: boolean }> {
	const bodyParser = (
		provider as Provider & {
			parseRateLimitFromBody?: (
				response: Response,
			) => Promise<number | null | undefined>;
		}
	).parseRateLimitFromBody;
	if (typeof bodyParser === "function") {
		try {
			const bodyReset = await bodyParser.call(provider, response);
			if (
				typeof bodyReset === "number" &&
				Number.isFinite(bodyReset) &&
				bodyReset > Date.now()
			) {
				// A parsed body timestamp is always the upstream's own.
				return { resetTime: bodyReset, resetIsInferred: false };
			}
		} catch {
			// Fail open: fall through to the provider's header parse.
		}
	}

	const info = provider.parseRateLimit(response);
	return {
		resetTime: info.isRateLimited ? (info.resetTime ?? null) : null,
		resetIsInferred: info.resetIsInferred === true,
	};
}

/**
 * HTTP statuses treated as a transient upstream server error: the upstream (or
 * the organization behind the account) failed to serve the request, and a
 * different account may well succeed. 529 is deliberately absent — Anthropic's
 * overload has its own retry loop, cooldown and audit reason.
 */
const TRANSIENT_SERVER_ERROR_STATUSES = new Set([500, 502, 503, 504]);

function isTransientServerErrorStatus(status: number): boolean {
	return TRANSIENT_SERVER_ERROR_STATUSES.has(status);
}

/**
 * Answered by an upstream-error classification handler that has nothing to say
 * about the response it was given, so the caller keeps going.
 *
 * A sentinel rather than a `{ handled: boolean }` wrapper because BOTH other
 * outcomes are meaningful values the caller returns verbatim: `null` means
 * "already benched/recorded, fail over to the next account" and a `Response`
 * means "hand this to the client". Wrapping them would force every extracted
 * handler body to be rewritten around a new return shape; with the sentinel the
 * bodies are the code they replaced, character for character — including the
 * `cancelDiscardedResponseBody(rawResponse); return null;` pairs that the issue
 * #273 static call-site check in `bun-leak-273-regression.test.ts` greps for.
 */
const NOT_CLASSIFIED: unique symbol = Symbol("upstream-error-not-classified");

/**
 * What a handler in the upstream-error classification chain answers: a response
 * to return to the client, `null` to fail over, or {@link NOT_CLASSIFIED}.
 */
type UpstreamErrorClassification = Response | null | typeof NOT_CLASSIFIED;

/**
 * Absolute epoch (ms) a `Retry-After` header asks us to wait until, for both
 * RFC 7231 forms (delta-seconds and HTTP-date). Returns null when the header is
 * absent, unparseable, or already in the past — a stale value must not shorten
 * the caller's own cooldown to nothing.
 */
function parseRetryAfterUntil(
	response: Response,
	nowMs: number,
): number | null {
	const raw = response.headers.get("retry-after");
	if (!raw) return null;
	const seconds = Number(raw);
	if (Number.isFinite(seconds)) {
		if (seconds <= 0) return null;
		return nowMs + seconds * 1000;
	}
	const dateMs = new Date(raw).getTime();
	if (Number.isFinite(dateMs) && dateMs > nowMs) return dateMs;
	return null;
}

/**
 * Some providers return a synthetic Request containing the provider response
 * payload (instead of a real URL to fetch). Detect and unwrap those requests so
 * we don't try to fetch fake hosts. Bedrock's historical x-bedrock-response
 * marker is kept for compatibility; newer providers use the generic marker.
 */
function isSyntheticProviderResponse(request: Request): boolean {
	return (
		(request.headers.get("x-bedrock-response") === "true" &&
			request.url.startsWith("https://bedrock.aws/response")) ||
		(request.headers.get(SYNTHETIC_RESPONSE_HEADER) === "true" &&
			request.url.startsWith(SYNTHETIC_RESPONSE_URL_PREFIX))
	);
}

function parseSyntheticStatus(request: Request): number {
	const status = Number.parseInt(
		request.headers.get(SYNTHETIC_STATUS_HEADER) ?? "200",
		10,
	);
	return Number.isInteger(status) && status >= 200 && status <= 599
		? status
		: 200;
}

function materializeSyntheticResponse(request: Request): Response {
	const headers = new Headers();
	const contentType = request.headers.get("content-type");
	const cacheControl = request.headers.get("cache-control");
	if (contentType) headers.set("content-type", contentType);
	if (cacheControl) headers.set("cache-control", cacheControl);
	if (request.headers.get(SYNTHETIC_RESPONSE_HEADER) === "true") {
		headers.set(SYNTHETIC_RESPONSE_HEADER, "true");
	}

	return new Response(request.body, {
		status: parseSyntheticStatus(request),
		headers,
	});
}

/**
 * Filters thinking blocks from request body
 * Used when Claude rejects thinking blocks with invalid signatures from other providers
 * @param requestBodyBuffer - The original request body buffer
 * @returns New buffer with thinking blocks filtered out, or null if filtering fails
 */
function filterThinkingBlocks(
	requestBody: ArrayBuffer | RequestBodyContext | null,
): ArrayBuffer | null {
	const bodyContext =
		requestBody instanceof RequestBodyContext
			? requestBody
			: new RequestBodyContext(requestBody);
	const requestBodyBuffer = bodyContext.getBuffer();
	if (!requestBodyBuffer) return null;

	try {
		const body = bodyContext.getParsedJson();
		if (!body) return null;

		// Only process if there are messages
		if (!body.messages || !Array.isArray(body.messages)) {
			return requestBodyBuffer;
		}

		let hasChanges = false;

		// Filter out thinking blocks from message content and track which messages were modified
		const processedMessages = body.messages.map(
			(
				msg: {
					role: string;
					content: string | Array<{ type: string; [key: string]: unknown }>;
				},
				index: number,
			) => {
				// Only process assistant messages with array content
				if (msg.role !== "assistant" || !Array.isArray(msg.content)) {
					return { msg, isEmpty: false, hadThinking: false, index };
				}

				// Check if this message has thinking blocks
				const hadThinkingBlock = msg.content.some(
					(block: { type: string }) => block.type === "thinking",
				);

				// Filter out thinking blocks
				const filteredContent = msg.content.filter(
					(block: { type: string; [key: string]: unknown }) => {
						if (block.type === "thinking") {
							hasChanges = true;
							return false;
						}
						return true;
					},
				);

				// Check if message is now effectively empty
				const isEmpty =
					filteredContent.length === 0 ||
					(filteredContent.length === 1 &&
						filteredContent[0].type === "text" &&
						(!filteredContent[0].text || filteredContent[0].text === ""));

				return {
					msg: {
						...msg,
						content: filteredContent.length > 0 ? filteredContent : msg.content,
					},
					isEmpty,
					hadThinking: hadThinkingBlock,
					index,
				};
			},
		);

		// Just filter out thinking blocks and keep all messages
		const filteredMessages = processedMessages
			.filter(
				(item: {
					msg: {
						role: string;
						content: string | Array<{ type: string; [key: string]: unknown }>;
					};
					isEmpty: boolean;
					hadThinking: boolean;
					index: number;
				}) => {
					// Remove empty messages
					if (item.isEmpty) return false;
					return true;
				},
			)
			.map(
				(item: {
					msg: {
						role: string;
						content: string | Array<{ type: string; [key: string]: unknown }>;
					};
					isEmpty: boolean;
					hadThinking: boolean;
					index: number;
				}) => item.msg,
			);

		// Only create new buffer if we made changes
		if (hasChanges) {
			const warningMessage =
				"Disabled thinking mode due to incompatible thinking blocks from previous provider. Conversation context preserved.";
			log.info(warningMessage);

			const filteredBody = {
				...body,
				messages: filteredMessages,
				// Disable thinking mode since we removed thinking blocks
				// This prevents Claude from requiring the final message to start with thinking
				thinking: undefined,
			};
			return RequestBodyContext.fromParsed(
				requestBodyBuffer,
				filteredBody,
			).getBuffer();
		}

		return requestBodyBuffer;
	} catch (error) {
		log.warn("Failed to filter thinking blocks:", error);
		return null;
	}
}

/**
 * Checks if a response error is due to invalid thinking block signatures or thinking-related errors
 * @param response - The response to check
 * @returns True if the error is about invalid thinking blocks
 */
async function isInvalidThinkingSignatureError(
	response: Response,
): Promise<boolean> {
	if (response.status !== 400) return false;

	try {
		const contentType = response.headers.get("content-type");

		if (!contentType?.includes("application/json")) return false;

		// Cloned only here, after the content-type gate. Cloning before it teed
		// the body and then returned early for every non-JSON body, stranding
		// that copy unread — the tee keeps buffering for whoever consumes the
		// original. Reachable in normal operation: providers such as Qwen do
		// return non-JSON error bodies. See issue #356.
		const json = await response.clone().json();

		// Check for Claude's thinking-related errors
		if (json.error?.message && typeof json.error.message === "string") {
			const message = json.error.message;
			// Check for invalid signature error
			if (message.includes("Invalid `signature` in `thinking` block")) {
				return true;
			}
			// Check for final message must start with thinking block error
			if (
				message.includes(
					"final `assistant` message must start with a thinking block",
				)
			) {
				return true;
			}
		}
	} catch {
		// Ignore parse errors
	}

	return false;
}

/**
 * In-memory set of (accountId, model) pairs known to reject cache_control.
 * Populated on first 400 rejection; cleared on server restart (fast re-learn).
 */
const cacheControlRejectors = new Set<string>();

function cacheControlRejectorKey(accountId: string, model: string): string {
	return `${accountId}:${model}`;
}

/**
 * Checks if a response is caused by an upstream provider rejecting the
 * cache_control field. Two shapes are seen in practice:
 *   - GLM-5.1 style: HTTP 400, a flat string message (e.g. "Extra inputs are
 *     not permitted: cache_control is not a valid field").
 *   - Mistral style: HTTP 422, `{object: "error", message: {detail: [...]}}`
 *     with pydantic `extra_forbidden` errors whose `loc` names the field.
 * `cache_control` is Anthropic-only - it is not part of the OpenAI
 * chat-completions schema - so a retry without it is the correct recovery for
 * either shape. Matching anything but `cache_control` in the loc array keeps
 * unrelated 422s (e.g. `thinking`, `output_config` - also Anthropic-only but
 * not fixed by stripping cache_control) from marking the pair as a rejector.
 */
export async function isCacheControlRejectionError(
	response: Response,
): Promise<boolean> {
	if (response.status !== 400 && response.status !== 422) return false;

	try {
		const contentType = response.headers.get("content-type");
		if (!contentType?.includes("application/json")) return false;

		// Cloned only here, after the content-type gate. Cloning before it teed
		// the body and then returned early for every non-JSON body, stranding
		// that copy unread — the tee keeps buffering for whoever consumes the
		// original. Reachable in normal operation: providers such as Qwen do
		// return non-JSON error bodies. See issue #356.
		const json = await response.clone().json();
		// Mistral nests the pydantic errors under a top-level `detail` array and
		// wraps the same array in `message` only on some paths; check both.
		const detail = Array.isArray(json.detail)
			? json.detail
			: (json.error?.message ?? json.message)?.detail;
		if (Array.isArray(detail) && detail.length > 0) {
			return hasCacheControlDetail(detail);
		}
		// Flat string message (GLM-style).
		const message = json.error?.message ?? json.message ?? "";
		if (typeof message === "string") {
			return (
				message.includes("cache_control") &&
				(message.includes("Extra inputs are not permitted") ||
					message.includes("unknown field"))
			);
		}
		return false;
	} catch {
		return false;
	}
}

/**
 * True when any pydantic validation entry is the strict-schema rejection of
 * `cache_control`. Two loc shapes carry the field: a short
 * `[... "cache_control"]` path, and the long union branch where the name sits
 * in `msg` instead - the retry strip is keyed on the field, not on where
 * pydantic reports it.
 */
function hasCacheControlDetail(detail: unknown[]): boolean {
	return detail.some((entry: unknown) => {
		if (typeof entry !== "object" || entry === null) return false;
		const { loc, msg } = entry as { loc?: unknown; msg?: unknown };
		const msgText = typeof msg === "string" ? msg : "";
		if (!msgText.includes("Extra inputs are not permitted")) return false;
		const locText = Array.isArray(loc) ? loc.join(".") : "";
		return (
			locText.includes("cache_control") || msgText.includes("cache_control")
		);
	});
}

/**
 * The two outbound fields that carry the client's reasoning effort to an
 * OpenAI-compatible upstream: the standard Chat Completions `reasoning_effort`
 * and OpenRouter's `reasoning: { effort }`.
 */
export type RejectedReasoningField = "reasoning_effort" | "reasoning";

/**
 * In-memory set of (accountId, model) pairs known to reject the reasoning
 * effort field. Populated on first 400/422 rejection; cleared on server
 * restart (fast re-learn). Learned rather than hardcoded because the field is
 * a legitimate, widely supported extension: Mistral accepts it on several
 * models, so stripping it up front would delete a working feature.
 */
const reasoningFieldRejectors = new Set<string>();

function reasoningFieldRejectorKey(accountId: string, model: string): string {
	return `${accountId}:${model}`;
}

/**
 * Matches a field name as a whole token, never as a substring.
 * `reasoning` is a substring of both `reasoning_effort` and
 * `reasoning_content`; the latter is a different field that the Mistral
 * transform rewrites on its own, so a rejection naming it must not be treated
 * as a rejection of the effort.
 */
function reasoningFieldToken(text: string): RejectedReasoningField | null {
	const tokens = text.split(/[^A-Za-z0-9_]+/);
	if (tokens.includes("reasoning_effort")) return "reasoning_effort";
	if (tokens.includes("reasoning")) return "reasoning";
	return null;
}

/**
 * The field a pydantic entry names. The short loc shape ends with the field
 * itself (`["body", "reasoning_effort"]`); the long union-branch shape puts
 * the name only in `msg`. Only the LAST loc element counts: e.g.
 * `["body", "messages", 0, "reasoning_content"]` does not name the effort.
 */
function reasoningFieldFromDetail(
	loc: unknown,
	msg: string,
): RejectedReasoningField | null {
	if (Array.isArray(loc) && loc.length > 0) {
		const last = String(loc[loc.length - 1]);
		if (last === "reasoning_effort" || last === "reasoning") return last;
	}
	return reasoningFieldToken(msg);
}

/**
 * True when any pydantic entry is the strict-schema rejection of one of the
 * reasoning fields. As with cache_control, the retry strip is keyed on the
 * field, not on where pydantic reports it.
 */
function findRejectedReasoningFieldInDetail(
	detail: unknown[],
): RejectedReasoningField | null {
	for (const entry of detail) {
		if (typeof entry !== "object" || entry === null) continue;
		const { loc, msg } = entry as { loc?: unknown; msg?: unknown };
		const msgText = typeof msg === "string" ? msg : "";
		if (!msgText.includes("Extra inputs are not permitted")) continue;
		const field = reasoningFieldFromDetail(loc, msgText);
		if (field) return field;
	}
	return null;
}

/**
 * The flat GLM-style message. `reasoning` is only accepted as a whole token,
 * so `reasoning_content` can never match. Markers are compared
 * case-insensitively (`Unknown field` is as common as `unknown field`); the
 * field token itself is a JSON key and is compared exactly.
 */
function findRejectedReasoningFieldInMessage(
	message: string,
): RejectedReasoningField | null {
	const lower = message.toLowerCase();
	if (
		!lower.includes("extra inputs are not permitted") &&
		!lower.includes("unknown field")
	) {
		return null;
	}
	return reasoningFieldToken(message);
}

/**
 * Checks if a response is caused by an upstream provider's strict schema
 * rejecting the client's reasoning effort. Two shapes are seen in practice,
 * the same two as cache_control:
 *   - GLM-style: HTTP 400, a flat string message (e.g. "Extra inputs are not
 *     permitted: reasoning_effort is not a valid field").
 *   - Mistral-style: HTTP 422, pydantic `extra_forbidden` errors whose `loc`
 *     (or, on the union branch, `msg`) names the field.
 *
 * A retry without the named field is the correct recovery for either shape:
 * unlike cache_control the field is a real optional extension, so it is only
 * removed after the upstream has actually rejected it. `reasoning_content` is
 * explicitly excluded - it is not the effort and stripping the effort would
 * leave that error in place.
 */
export async function getRejectedReasoningField(
	response: Response,
): Promise<RejectedReasoningField | null> {
	if (response.status !== 400 && response.status !== 422) return null;

	try {
		const contentType = response.headers.get("content-type");
		if (!contentType?.includes("application/json")) return null;

		// Cloned only here, after the content-type gate. Cloning before it teed
		// the body and then returned early for every non-JSON body, stranding
		// that copy unread — the tee keeps buffering for whoever consumes the
		// original. Reachable in normal operation: providers such as Qwen do
		// return non-JSON error bodies. See issue #356.
		const json = await response.clone().json();
		// Mistral nests the pydantic errors under a top-level `detail` array and
		// wraps the same array in `message` only on some paths; check both.
		const detail = Array.isArray(json.detail)
			? json.detail
			: (json.error?.message ?? json.message)?.detail;
		if (Array.isArray(detail) && detail.length > 0) {
			const field = findRejectedReasoningFieldInDetail(detail);
			if (field) return field;
		}
		// Flat string message (GLM-style).
		const message = json.error?.message ?? json.message ?? "";
		if (typeof message === "string") {
			return findRejectedReasoningFieldInMessage(message);
		}
		return null;
	} catch {
		return null;
	}
}

/** Words for the image input the request carried. */
const IMAGE_INPUT_NOUNS = [
	"image",
	"images",
	"image_url",
	"image url",
	"image input",
	"image content",
	"vision",
	"visual",
	"modality",
	"modalities",
	"multimodal",
	"file",
	"files",
	"attachment",
	"attachments",
] as const;

/**
 * Phrasings that state the *capability is absent*: "not supported",
 * "unsupported", "does not accept", "doesn't work with", ...
 */
const CAPABILITY_ABSENT_PATTERNS = [
	"not support",
	"n't support",
	// OpenRouter word order: "endpoints that support image input" (there is no
	// "not" before "support" — the absence is in "No endpoints found").
	"that support",
	"unsupported",
	"not supported",
	// A schema that rejects the image part outright — GLM-style "unknown field"
	// or pydantic "Extra inputs are not permitted" — means the gateway cannot
	// represent image input at all. This is a capability limit, not a malformed
	// payload; those are excluded earlier by NON_CAPABILITY_ERROR_PATTERNS.
	"unknown field",
	"extra inputs are not permitted",
	"extra_forbidden",
	"does not accept",
	"doesn't accept",
	"do not accept",
	"cannot accept",
	"can't accept",
	"not accept",
	"only supports",
	"only support",
	"only accepts",
	"only accept",
	"not available",
	"isn't available",
	"not enabled",
	"no support",
	"not a valid",
	"invalid content type",
] as const;

/**
 * Why a 400 is about the *content of the request*, not the model's ability.
 * A malformed or oversized image, a bad base64 payload, a content-policy hit or
 * an over-length conversation rejects the same way on every account, so failing
 * over would just repeat it and end in a generic error. These are left to the
 * client, which is the only party that can fix them.
 */
const NON_CAPABILITY_ERROR_PATTERNS = [
	"invalid base64",
	"base64",
	"malformed",
	"corrupt",
	"decode",
	"decode error",
	"too large",
	"too big",
	"exceeds",
	"maximum size",
	"max size",
	"file size",
	"dimensions",
	"resolution",
	"policy",
	"moderation",
	"content filter",
	"content_filter",
	"safety",
	"blocked",
	"not allowed",
	"too many",
	"exceeded the maximum",
] as const;

/**
 * True when `text` states that the model cannot accept image input.
 *
 * Requires BOTH halves: a word naming the image input the request carried, and
 * a phrasing that asserts the capability is missing. Requiring both is what
 * keeps malformed-image errors ("Invalid image_url: invalid base64 data") and
 * policy rejections from looking like "this model has no vision" — those name
 * an image but do not deny a capability, and are excluded explicitly too.
 */
function mentionsUnsupportedImageInput(text: string): boolean {
	const lower = text.toLowerCase();
	if (NON_CAPABILITY_ERROR_PATTERNS.some((p) => lower.includes(p))) {
		return false;
	}
	const namesImageInput = IMAGE_INPUT_NOUNS.some((p) => lower.includes(p));
	if (!namesImageInput) return false;
	return CAPABILITY_ABSENT_PATTERNS.some((p) => lower.includes(p));
}

/**
 * Checks if a 400 means the requested model cannot accept image input.
 *
 * better-ccflare converts Anthropic image blocks to OpenAI `image_url` parts
 * for every account, because it has no per-model vision capability data for
 * the gateways it fronts (most expose none). The contract is to assume vision
 * works and fail over when an upstream says otherwise: the caller treats a
 * match like an unavailable model, trying the next combo slot / account
 * instead of forwarding the 400 to the client.
 *
 * Only 400 is considered. Other 4xx shapes are either request-wide (auth,
 * billing) or already classified elsewhere.
 *
 * Callers MUST gate this on `requestCarriesImageContent`: the matcher reads the
 * upstream's wording, and image nouns include `file`, `attachment` and
 * `modality`, so a text-only request's unrelated 400 can name one of them with
 * a negation. Without the gate that request is replayed across every account
 * and terminates as `vision_unsupported` instead of reaching the client as the
 * 400 that explains it.
 */
export async function isVisionUnsupportedError(
	response: Response,
): Promise<boolean> {
	if (response.status !== 400) return false;

	try {
		const contentType = response.headers.get("content-type");
		if (!contentType?.includes("application/json")) return false;

		// Cloned only after the content-type gate, for the reason spelled out in
		// isCacheControlRejectionError: cloning earlier tees the body and strands
		// the copy for every non-JSON error. See issue #356.
		const json = await response.clone().json();

		// Candidate strings from the shapes in use: `error.message`,
		// `message.detail[].msg`, top-level `detail`, and `message` itself.
		const candidates: string[] = [];
		const push = (value: unknown) => {
			if (typeof value === "string") candidates.push(value);
		};

		push(json.error?.message);
		push(json.detail);
		push(json.message);
		const detail = Array.isArray(json.detail)
			? json.detail
			: Array.isArray(json.error?.message?.detail)
				? json.error.message.detail
				: Array.isArray(json.message?.detail)
					? json.message.detail
					: undefined;
		if (Array.isArray(detail)) {
			for (const entry of detail) {
				if (typeof entry === "object" && entry !== null) {
					const { msg, loc } = entry as { msg?: unknown; loc?: unknown };
					const msgText = typeof msg === "string" ? msg : "";
					const locText = Array.isArray(loc) ? loc.join(".") : "";
					// Each entry is scored on its OWN combined text, not as two
					// separate candidates: pydantic splits the two halves the matcher
					// needs — `loc` names `image_url`, `msg` says "Extra inputs are
					// not permitted" — so neither string alone can ever match. Joined,
					// the malformed-payload exclusion still applies per entry, since
					// "invalid base64" in one entry's msg is not rescued by another
					// entry naming an image.
					candidates.push(`${locText} ${msgText}`);
				}
			}
		}

		return candidates.some(mentionsUnsupportedImageInput);
	} catch {
		return false;
	}
}

/**
 * True when the request body actually carries image content.
 *
 * The gate `isVisionUnsupportedError` needs: that classifier reads an
 * upstream's wording, and its image nouns include `file`, `files`,
 * `attachment`, `modality` and `visual`. A text-only request can therefore trip
 * it on an unrelated 400 — "Unsupported parameter: 'modalities' is not supported
 * with this model", "The file 'file-abc' is not available for this
 * organization", "This endpoint does not accept attachments" — and would be
 * replayed across every combo slot and account, ending as `vision_unsupported`
 * when the client should have got the 400 that explains the failure.
 *
 * Walks the parsed body rather than scanning bytes: a Claude Code conversation
 * routinely contains the literal `"type":"image"` inside a text block (source
 * code, JSON samples, review threads), which a substring match would read as an
 * image the request never carried.
 *
 * Both wire shapes count — Anthropic `image` blocks (message level, and nested
 * in a `tool_result`, which is where a tool-produced screenshot lives) and
 * OpenAI `image_url` parts, for a request that arrives already converted.
 * A body that is absent or unparseable answers false: nothing was converted, so
 * nothing image-shaped went upstream.
 */
export function requestCarriesImageContent(
	context: RequestBodyContext | null | undefined,
): boolean {
	const body = context?.getParsedJson();
	if (!body) return false;
	const messages = (body as { messages?: unknown }).messages;
	if (!Array.isArray(messages)) return false;

	const blockCarriesImage = (block: unknown): boolean => {
		if (!block || typeof block !== "object") return false;
		const type = (block as { type?: unknown }).type;
		if (type === "image" || type === "image_url") return true;
		if (type === "tool_result") {
			const nested = (block as { content?: unknown }).content;
			return Array.isArray(nested) && nested.some(blockCarriesImage);
		}
		return false;
	};

	return messages.some((message) => {
		if (!message || typeof message !== "object") return false;
		const content = (message as { content?: unknown }).content;
		return Array.isArray(content) && content.some(blockCarriesImage);
	});
}

/**
 * Checks if a response error indicates the requested model is unavailable.
 * Covers Anthropic (not_found_error), OpenAI-compat (model_not_found),
 * generic messages, and Bedrock (ResourceNotFoundException).
 */
export async function isModelUnavailableError(
	response: Response,
): Promise<boolean> {
	if (
		response.status !== 404 &&
		response.status !== 400 &&
		response.status !== 429
	)
		return false;

	// 429s always trigger slot failover regardless of content-type.
	// Providers like Qwen return 429 without application/json bodies, and
	// the content-type guard below would otherwise short-circuit before reaching
	// this check, causing the 429 to be forwarded to the client instead of
	// failing over to the next combo slot.
	if (response.status === 429) {
		return true;
	}

	try {
		const contentType = response.headers.get("content-type");
		if (!contentType?.includes("application/json")) return false;

		// Cloned only here, after the content-type gate. Cloning before it teed
		// the body and then returned early for every non-JSON body, stranding
		// that copy unread — the tee keeps buffering for whoever consumes the
		// original. Reachable in normal operation: providers such as Qwen do
		// return non-JSON error bodies. See issue #356.
		const json = await response.clone().json();

		// Anthropic native format
		if (json.error?.type === "not_found_error") return true;

		// OpenAI-compat format
		if (json.error?.code === "model_not_found") return true;

		// Generic: message contains "model not found" or "does not exist"
		if (
			json.error?.message &&
			typeof json.error.message === "string" &&
			(json.error.message.toLowerCase().includes("model not found") ||
				json.error.message.toLowerCase().includes("does not exist"))
		) {
			return true;
		}

		// Bedrock: ResourceNotFoundException
		if (
			json.error?.message &&
			typeof json.error.message === "string" &&
			json.error.message.includes("ResourceNotFoundException")
		) {
			return true;
		}

		// Codex/ChatGPT-backend format: message sits on a top-level "detail"
		// field rather than under "error". See issue #393 — e.g.
		// {"detail": "The 'gpt-5.3-codex' model is not supported when using
		// Codex with a ChatGPT account."}
		if (
			typeof json.detail === "string" &&
			json.detail.toLowerCase().includes("model") &&
			(json.detail.toLowerCase().includes("not supported") ||
				json.detail.toLowerCase().includes("not found") ||
				json.detail.toLowerCase().includes("does not exist"))
		) {
			return true;
		}
	} catch {
		// Ignore parse errors
	}

	return false;
}

/**
 * Detects ZAI error 1305 ("service overloaded") inside an SSE stream.
 * ZAI returns HTTP 200 with content-type: text/event-stream, but the SSE body
 * contains an error event with code 1305. This function:
 *   1. Peeks at the leading bytes of the SSE stream (via clone, original preserved)
 *   2. If 1305 + "overloaded" found - retries the request with backoff (up to 2 attempts)
 *   3. If retries also return 1305 - converts to a synthetic 429 so isModelUnavailableError
 *      triggers model fallback (e.g. glm-5.2 -> glm-4.7)
 *   4. If no 1305 - returns the original response unchanged
 */
async function checkZai1305(
	response: Response,
	account: Account,
	requestClone: Request,
	log: Logger,
): Promise<Response> {
	if (
		response.status !== 200 ||
		account.provider !== "zai" ||
		!response.headers.get("content-type")?.includes("text/event-stream")
	) {
		return response;
	}

	const has1305 = await peekSseForZai1305(response);

	if (!has1305) {
		return response;
	}

	log.warn(
		`Account ${account.name}: detected 1305 overloaded in SSE stream, retrying`,
	);

	// The 1305 detection above only consumed a clone; drain the original
	// now that we've decided not to forward it, so its native backing
	// buffer is released instead of leaking (issue #382/#437).
	cancelDiscardedResponseBody(response);

	// Retry with backoff (same config as 529 retry)
	const retryCfg = getOverloadRetryConfig();
	if (retryCfg.enabled && retryCfg.maxAttempts > 1) {
		for (let attempt = 1; attempt < retryCfg.maxAttempts; attempt++) {
			const cap = Math.min(retryCfg.baseMs * 2 ** attempt, retryCfg.maxMs);
			const delayMs = Math.random() * cap;
			await new Promise<void>((resolve) => setTimeout(resolve, delayMs));

			log.info(
				`Account ${account.name}: 1305 retry ${attempt}/${retryCfg.maxAttempts - 1} after ${Math.round(delayMs)}ms`,
			);

			const retryRaw = await makeProxyRequest(requestClone.clone());
			const retryHeaders = new Headers(retryRaw.headers);
			retryHeaders.set(
				"x-better-ccflare-request-id",
				response.headers.get("x-better-ccflare-request-id") || "",
			);

			const retryResponse = new Response(retryRaw.body, {
				status: retryRaw.status,
				statusText: retryRaw.statusText,
				headers: retryHeaders,
			});

			// Check if retry succeeded (no 1305 in stream)
			if (!retryResponse.body) {
				return retryResponse;
			}
			if (!(await peekSseForZai1305(retryResponse))) {
				log.info(`Account ${account.name}: 1305 resolved on retry ${attempt}`);
				return retryResponse;
			}
			// Still 1305 — this retry response won't be forwarded (the loop
			// either retries again or falls through to the synthetic 429
			// below), so drain it now rather than abandoning it unread.
			cancelDiscardedResponseBody(retryResponse);
		}
	}

	log.warn(
		`Account ${account.name}: all 1305 retries exhausted, converting to 429 for model fallback`,
	);

	// Convert to synthetic 429 so isModelUnavailableError triggers model cycling
	return new Response(
		JSON.stringify({
			error: { type: "overloaded", message: "ZAI service overloaded (1305)" },
		}),
		{
			status: 429,
			statusText: "Too Many Requests",
			headers: { "content-type": "application/json" },
		},
	);
}

/**
 * Handles proxy request without authentication
 * @param req - The incoming request
 * @param url - The parsed URL
 * @param requestMeta - Request metadata
 * @param requestBodyBuffer - Buffered request body
 * @param createBodyStream - Function to create body stream
 * @param ctx - The proxy context
 * @returns Promise resolving to the response
 * @throws {ProviderError} If the unauthenticated request fails
 */
export async function proxyUnauthenticated(
	req: Request,
	url: URL,
	requestMeta: RequestMeta,
	requestBodyBuffer: ArrayBuffer | null,
	createBodyStream: () => ReadableStream<Uint8Array> | undefined,
	ctx: ProxyContext,
	apiKeyId?: string | null,
	apiKeyName?: string | null,
): Promise<Response> {
	log.warn(ERROR_MESSAGES.NO_ACCOUNTS);

	const targetUrl = ctx.provider.buildUrl(url.pathname, url.search);
	const headers = ctx.provider.prepareHeaders(
		req.headers,
		undefined,
		undefined,
	);

	try {
		// Dedicated controller so a stuck-upstream drain deadline (see
		// anthropic-terminal-recovery.ts) can abort this specific fetch's
		// connection after the fact — a signal not part of `init.signal` at
		// fetch-creation time cannot retroactively attach to it.
		const drainAbortController = new AbortController();
		const signal = AbortSignal.any([req.signal, drainAbortController.signal]);
		// The opt-in empty-pool passthrough is still a real dispatch. Its
		// missing account must be visible rather than silently skipping capture.
		const wire = new Request(targetUrl, {
			method: req.method,
			headers,
			body: requestBodyBuffer ? new Uint8Array(requestBodyBuffer) : undefined,
			signal,
		});
		const response = await forwardObservedUpstream(
			ctx.provider,
			wire,
			{
				requestId: requestMeta.id,
				account: null,
				sourceBody: requestBodyBuffer,
				sourceHeaders: req.headers,
				nativeResponses: isTrustedNativeResponses(requestMeta),
				signal,
			},
			() =>
				makeProxyRequest(
					targetUrl,
					req.method,
					headers,
					createBodyStream,
					!!req.body,
					signal,
				),
		);

		return resolveForwardToClient(ctx)(
			{
				requestId: requestMeta.id,
				method: req.method,
				path: url.pathname,
				account: null,
				requestHeaders: req.headers,
				requestBody: requestBodyBuffer,
				project: requestMeta.project,
				clientSessionId: requestMeta.clientSessionId ?? null,
				query: url.search || null,
				projectAttributionSource: requestMeta.projectAttributionSource ?? null,
				response,
				timestamp: requestMeta.timestamp,
				costTrackingEpoch: requestMeta.costTrackingEpoch,
				retryAttempt: 0,
				failoverAttempts: 0,
				agentUsed: requestMeta.agentUsed,
				originalModel: requestMeta.originalModel,
				limitModel: requestMeta.limitModel,
				appliedModel: requestMeta.appliedModel,
				agentAttributionSource: requestMeta.agentAttributionSource ?? null,
				comboName: requestMeta.comboName,
				apiKeyId,
				apiKeyName,
				drainAbort: drainAbortController,
			},
			ctx,
		);
	} catch (error) {
		logError(error, log);
		throw new ProviderError(
			ERROR_MESSAGES.UNAUTHENTICATED_FAILED,
			ctx.provider.name,
			502,
			{
				originalError: error instanceof Error ? error.message : String(error),
			},
		);
	}
}

/**
 * Attempts to proxy a request with a specific account
 * @param req - The incoming request
 * @param url - The parsed URL
 * @param account - The account to use
 * @param requestMeta - Request metadata
 * @param requestBodyBuffer - Buffered request body
 * @param createBodyStream - Function to create body stream (buffered earlier)
 * @param failoverAttempts - Number of failover attempts
 * @param ctx - The proxy context
 * @returns Promise resolving to response or null if failed
 */
/**
 * Thinking modes ccflare knows about. `thinking.type` is client-controlled, so
 * the fingerprint maps it through this allow-list instead of echoing the raw
 * value: the text logger preserves newlines verbatim, and an unconstrained
 * string would let a caller inject fabricated log lines.
 */
const KNOWN_THINKING_TYPES = new Set(["adaptive", "enabled", "disabled"]);

function thinkingTypeLabel(thinking: unknown): string {
	if (thinking === undefined || thinking === null) return "none";
	if (typeof thinking !== "object") return "unknown";
	const type = (thinking as { type?: unknown }).type;
	if (typeof type !== "string") return "unknown";
	return KNOWN_THINKING_TYPES.has(type) ? type : "unknown";
}

/**
 * Cap on a buffered terminal-rejection body. CodeBuddy's gateway rejections
 * are small JSON envelopes; anything larger is not one.
 */
const MAX_TERMINAL_REJECTION_BYTES = 64 * 1024;

/**
 * Read a response body into a string, giving up (and cancelling the source)
 * as soon as it exceeds `maxBytes`. Returns null when the body is too large or
 * unreadable, so the caller can fall back to discarding.
 */
async function readBoundedBody(
	body: ReadableStream<Uint8Array> | null,
	maxBytes: number,
): Promise<string | null> {
	if (!body) return "";
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(merged);
}

/**
 * Compact, PII-free description of a request body, for diagnosing gateway
 * rejections whose payloads are never stored. Returns a fixed string on any
 * parse failure so the log line always renders. Every value is either a
 * number, a boolean derived from one, or drawn from a fixed vocabulary —
 * nothing client-supplied reaches the log verbatim.
 */
function requestShapeFingerprint(bodyText: string | undefined): string {
	if (bodyText === undefined) return "no-body";
	try {
		const body = JSON.parse(bodyText) as {
			stream?: unknown;
			messages?: unknown;
			tools?: unknown;
			system?: unknown;
			thinking?: unknown;
			metadata?: unknown;
		};
		const messages = Array.isArray(body.messages) ? body.messages.length : 0;
		const tools = Array.isArray(body.tools) ? body.tools.length : 0;
		const systemBlocks = Array.isArray(body.system)
			? body.system.length
			: typeof body.system === "string"
				? 1
				: 0;
		return `stream=${body.stream === true} msgs=${messages} tools=${tools} system_blocks=${systemBlocks} thinking=${thinkingTypeLabel(body.thinking)} metadata=${body.metadata !== undefined}`;
	} catch {
		return "unparseable";
	}
}

/**
 * Diagnostic aid for CodeBuddy 11128 ("Illegal API invocation from an
 * unapproved channel"). The gateway fingerprints client-identity text, and a
 * rejected attempt stores no payload, so a rejection is otherwise
 * undiagnosable after the fact. This reports which FIXED, known identity
 * terms still occur in the outgoing body — counts only, never raw request
 * text — so the next fingerprint can be identified from the journal alone.
 */
const SUSPECT_IDENTITY_TERMS: readonly string[] = [
	"official CLI for Claude",
	"Claude Code",
	"claude-cli",
	"claude-",
	"Anthropic",
	"Claude, an AI",
	"you are Claude",
	"powered by the model named",
	"knowledge cutoff",
	"Claude Agent SDK",
	"Model Context Protocol",
	"Pro subscription",
];

export function systemSuspectScan(bodyText: string | undefined): string {
	if (bodyText === undefined) return "no-body";
	try {
		const text = bodyText;
		const hits: string[] = [];
		for (const term of SUSPECT_IDENTITY_TERMS) {
			let count = 0;
			for (
				let i = text.indexOf(term);
				i !== -1;
				i = text.indexOf(term, i + term.length)
			) {
				count += 1;
			}
			if (count > 0) hits.push(`${term}=${count}`);
		}
		// "claude-" covers every claude-* model id; report it once, not per id.
		return hits.length > 0 ? hits.join(",") : "none";
	} catch {
		return "unreadable";
	}
}

/**
 * Whether this account has another combo slot, in the request's current
 * combo DEFINITION, carrying a DIFFERENT model than `model`. Only then is a 429
 * on this slot safe to scope to the (account, model) pair instead of benching
 * the account: the account still has a routable slot, and benching it would also
 * block that slot. A passthrough slot (empty modelOverride) is treated as
 * NOT different — it sends the request's own model, and the ambiguity
 * resolves in favour of the existing, better-tested account-wide bench.
 *
 * The check consults `info.definitionSlots` (the stable enabled-slot list from
 * the combo definition) rather than `info.slots` (the per-request routable
 * subset). `slots` shrinks as slots cool down, so after model A cools, the
 * next request's `slots` no longer contains A — and a 429 on a sibling model B
 * would then find no sibling and bench the whole account, blocking A too once
 * A's own cooldown expires. `definitionSlots` falls back to `slots` for any
 * caller that doesn't populate it.
 *
 * `meta.comboName != null` is the authoritative "this attempt is combo-routed"
 * signal, not the presence of a ComboSlotInfo: proxy.ts's step-10 combo
 * fallback clears comboName before re-selecting with SessionStrategy, leaving
 * a stale entry in the WeakMap that must not authorise the model-scoped branch.
 */
function comboHasSiblingModel(
	meta: RequestMeta,
	accountId: string,
	model: string | null,
): boolean {
	const info = getComboSlotInfo(meta);
	if (!info || meta.comboName == null) return false;
	const slots = info.definitionSlots ?? info.slots;
	const normalizedModel = model ? stripModelRouting(model).trim() : "";
	return slots.some(
		(s) =>
			s.accountId === accountId &&
			s.modelOverride.trim().length > 0 &&
			stripModelRouting(s.modelOverride).trim() !== normalizedModel,
	);
}

/**
 * What one account attempt actually sent upstream, read when the attempt
 * returns. `resolveModel` is set once the outgoing request exists and reads
 * the live `outgoing` descriptor, so every in-attempt recovery that changes
 * the model (model-list fallback) or rebuilds the request is reflected.
 */
interface ServedTarget {
	resolveModel?: () => string | null;
}

type ProxyWithAccountArgs =
	Parameters<typeof proxyWithAccountAttempt> extends [
		ServedTarget,
		...infer Rest,
	]
		? Rest
		: never;

/**
 * Proxies one request through one account, and stamps the response with the
 * served-model / served-account headers.
 *
 * Decorating here, around the whole attempt, rather than in forwardToClient
 * is deliberate: several upstream-error paths inside the attempt hand the
 * upstream response straight back without going through forwardToClient, and
 * they must carry the headers too. proxy.ts returns the first non-null
 * response of its candidate loop, so the response decorated here is always
 * the final attempt's. No headers are added when the attempt built no
 * outgoing request (nothing was served) or returned null (failover).
 */
export async function proxyWithAccount(
	...args: ProxyWithAccountArgs
): Promise<Response | null> {
	const served: ServedTarget = {};
	const response = await proxyWithAccountAttempt(served, ...args);
	if (!response || !served.resolveModel) return response;
	const account = args[2];
	return withServedResponseHeaders(
		response,
		account.name,
		served.resolveModel(),
	);
}

async function proxyWithAccountAttempt(
	served: ServedTarget,
	req: Request,
	url: URL,
	account: Account,
	requestMeta: RequestMeta,
	requestBodyBuffer: ArrayBuffer | null,
	_createBodyStream: () => ReadableStream<Uint8Array> | undefined,
	failoverAttempts: number,
	ctx: ProxyContext,
	modelOverride?: string | null,
	apiKeyId?: string | null,
	apiKeyName?: string | null,
	requestBodyContext?: RequestBodyContext | null,
	returnRateLimitedResponseOnExhaustion = false,
	/**
	 * Receives a replay of this attempt's terminal CodeBuddy gateway
	 * rejection. The attempt itself still returns `null` so the caller keeps
	 * failing over; the caller invokes the capture only if *every* candidate
	 * fails, turning the generic "all accounts failed" 503 into the gateway's
	 * own explanation. The response cannot be returned directly here because
	 * returning it would stop failover.
	 */
	onTerminalRejection?: (capture: () => Promise<Response | null>) => void,
	/**
	 * The calling API key's restrictions. Only the model allowlist is consulted
	 * here, and only for per-account fallback entries: a key allowed exactly
	 * `claude-haiku-4-5` must not be served `gpt-4o` just because the account's
	 * `model_mappings` lists it as a fallback. The primary entry (what the
	 * client asked for, or its slot override) was already authorized by the
	 * caller, so it is not re-checked. `null`/`undefined` means unrestricted and
	 * makes the guard inert.
	 */
	keyRestrictions?: ApiKeyRestrictions | null,
): Promise<Response | null> {
	try {
		// Extracted once for the whole call: every direct `saveRequest` audit
		// site below (403/429/400 classification exits that never reach the
		// UsageCollector) threads these through, matching what the collector
		// itself does from the `StartMessage` header map (usage-collector.ts).
		const gatewayHint = extractGatewayHintHeadersFromRequest(req.headers);

		// Dedicated controller so a stuck-upstream drain deadline (see
		// anthropic-terminal-recovery.ts) can abort this request's fetch
		// connection after the fact — a signal not part of `init.signal` at
		// fetch-creation time cannot retroactively attach to it.
		const drainAbortController = new AbortController();

		// Every upstream call stays tied to the client connection: when the client
		// disconnects, the upstream fetch must be aborted instead of running on.
		// The signal is passed explicitly instead of relying on the Request object
		// to carry it, because provider body transforms rebuild the Request from
		// its URL and drop the signal (see providers/src/utils/model-mapping.ts and
		// the openai/codex providers). One guarantee at the call site beats an
		// invariant that every provider has to remember. Merged with
		// drainAbortController so the terminal-recovery drain deadline can also
		// abort this same fetch later.
		const forwardUpstream = async (target: Request) => {
			const checkSpend = getApiKeyRoutedSpendCheck(requestMeta);
			// The buffered descriptor avoids another clone/parse on the healthy path.
			// Rebuilt fallback requests may not have been adopted yet, so inspect
			// their own body safely; a non-JSON endpoint still passes through.
			const model =
				target === outgoing.request
					? outgoing.model
					: target.body
						? (
								await readRequestJson<{ model?: unknown }>(target).catch(
									() => null,
								)
							)?.model
						: null;
			if (target.body && typeof model === "string") {
				if (
					model.trim().length > 0 &&
					!isInternalProbe(req.headers, ctx) &&
					getModelCooldownUntil(account.id, model) !== null &&
					!isModelCooldownFallback(requestMeta, account.id, model)
				) {
					throw new ModelCooldownSkip();
				}
				const refusal = await checkSpend?.(model);
				if (refusal) throw new ApiKeyRoutedSpendRefusal(refusal);
			}
			const signal = AbortSignal.any([req.signal, drainAbortController.signal]);
			return forwardObservedUpstream(
				provider,
				target,
				{
					requestId: requestMeta.id,
					account,
					sourceBody: effectiveBodyBuffer,
					sourceHeaders: req.headers,
					nativeResponses: isTrustedNativeResponses(requestMeta),
					signal,
				},
				(wire) =>
					makeProxyRequest(
						wire,
						undefined,
						undefined,
						undefined,
						undefined,
						signal,
					),
			);
		};
		if (
			process.env.DEBUG?.includes("proxy") ||
			process.env.DEBUG === "true" ||
			process.env.NODE_ENV === "development"
		) {
			log.info(
				`Attempting request with account: ${account.name} (provider: ${account.provider})`,
			);
		}

		// Apply model override from combo slot (per D-04, REQ-12)
		const baseBodyContext =
			requestBodyContext ?? new RequestBodyContext(requestBodyBuffer);
		let effectiveBodyContext = baseBodyContext;
		let effectiveBodyBuffer = baseBodyContext.getBuffer();
		// The slot's routing pin, when it applied. It is the account-level
		// default for this slot's model: a model-list fallback entry WITHOUT its
		// own suffix inherits it (an entry with a suffix overrides it for that
		// entry). Without this, the fallback loop would delete the operator's
		// pin — or worse, an `ignore` pin would be violated.
		let slotRouting: ModelRouting | null = null;
		// Capability of the upstream THIS account actually talks to, from the
		// provider instance that will serve (and transform) the request — a
		// host-aware adapter (NanoGPT on a custom endpoint) answers per account,
		// and the provider-name list alone would wrongly let routing through.
		const provider = getProvider(account.provider) || ctx.provider;
		const supportsProviderRoutingFor =
			provider.supportsProviderRoutingFor?.bind(provider);
		const accountSupportsRouting = () =>
			accountSupportsProviderRouting(
				account,
				supportsProviderRoutingFor
					? () => supportsProviderRoutingFor(account)
					: undefined,
			);
		if (modelOverride && effectiveBodyBuffer) {
			// A slot model may carry a provider-routing suffix. The model goes
			// upstream stripped; the routing becomes body.provider only for a
			// provider that accepts it (the same rule providers'
			// transformRequestBodyModel applies). Leaving it in the model id would
			// hand a provider that does not understand routing a garbage name.
			const overrideSplit = splitModelRouting(modelOverride);
			const overriddenContext = baseBodyContext.withPatchedModel(
				overrideSplit.model,
			);
			if (overriddenContext && overrideSplit.routing) {
				const accepted = resolveSlotRouting(
					account,
					overrideSplit.routing,
					accountSupportsRouting,
				);
				if (accepted) {
					overriddenContext.mutateParsedJson((body) => {
						body.provider = accepted;
					});
					slotRouting = accepted;
				} else {
					log.debug(
						`Combo model override for account ${account.name} carries provider routing, but provider "${account.provider}" does not support it; routing ignored`,
					);
				}
			}
			if (overriddenContext) {
				effectiveBodyContext = overriddenContext;
				effectiveBodyBuffer = overriddenContext.getBuffer();

				if (
					process.env.DEBUG?.includes("proxy") ||
					process.env.DEBUG === "true" ||
					process.env.NODE_ENV === "development"
				) {
					log.info(
						`Combo model override: applying model "${modelOverride}" for account ${account.name}`,
					);
				}
			} else {
				log.warn(
					"Failed to patch request body with model override, using original body",
				);
				effectiveBodyBuffer = baseBodyContext.getBuffer();
			}
		}

		/**
		 * The model half of the (account, model) key this attempt's image
		 * verdict is recorded under. It has to be the exact string proxy.ts
		 * computes before it decides whether to skip a candidate — a write and a
		 * read that disagree by one character are two keys for one route, and the
		 * cache never hits.
		 *
		 * Both sides therefore use the same expression over the same inputs: the
		 * combo slot's model override when one applied, otherwise the request's
		 * own model, read from the very same `RequestBodyContext` the caller
		 * handed in (`baseBodyContext` IS `requestBodyContext` whenever a context
		 * is passed, which every routing call site does).
		 *
		 * Deliberately NOT `effectiveBodyContext.getModel()`: that is the model
		 * AFTER `withPatchedModel` stripped a provider-routing suffix off the
		 * override, so a suffixed slot pin would be written under the bare id and
		 * read back under the suffixed one. The suffix stays in the key because it
		 * selects which upstream answers, so `m {"only":["a"]}` and `m` are two
		 * different capability questions even on the same account (see
		 * vision-capability.ts, constraint 3).
		 *
		 * The truthiness test mirrors the override guard above exactly, so an
		 * override that did NOT apply — an empty-string passthrough slot — falls
		 * back to the body's model on both sides. With no body at all this is blank
		 * unless a slot override named a model, and either way nothing is recorded:
		 * a body-less request cannot carry an image, so the gate below never lets it
		 * reach a write, and `markVisionUnsupported` treats a blank model as a no-op
		 * anyway.
		 */
		const visionKeyModel =
			(modelOverride ? modelOverride : baseBodyContext.getModel()) ?? "";

		/**
		 * Whether this attempt's image refusal must NOT reach the vision
		 * capability cache: the effective outgoing body carries a `provider`
		 * routing object that did not come from the slot's routing suffix.
		 *
		 * The cache key is the (account, model) pair — suffix included — and
		 * represents provider routing ONLY through that suffix. Routing can also
		 * travel as a body field: on the anthropic-compatible family a
		 * client-supplied `provider` passes through untouched, so the same key
		 * would serve two different upstream choices, and a refusal learned
		 * under one would sideline the other for a full TTL.
		 *
		 * Suppression rather than widening the key: a `provider` value is an
		 * arbitrarily shaped object, and normalising it into a key string is
		 * more surface than declining to use the cache when the routing is not
		 * represented in it. `slotRouting` is non-null exactly when the suffix
		 * in `visionKeyModel` produced the body's `provider` (the
		 * `resolveSlotRouting` acceptance above), so a slot-pinned routing IS
		 * represented in the key and still learns; only a provider the client
		 * sent suppresses the write. Read at `visionKeyModel` time — the
		 * model-cycling fallback below patches a fresh context and never
		 * mutates this one, so the answer cannot go stale between here and the
		 * two call sites that consume it.
		 */
		const visionRoutingUnrepresentedInKey =
			effectiveBodyContext.getParsedJson()?.provider != null && !slotRouting;

		// Stage the original request body + headers for cache keepalive replay.
		// Uses the pre-transform body (effectiveBodyBuffer may have a model override
		// patched in, so use the original requestBodyBuffer for a faithful replay).
		// Headers are stored because Anthropic's prepareHeaders() copies incoming
		// client headers (anthropic-version, anthropic-beta, x-stainless-*, etc.)
		// and augments them — providers that build headers from scratch ignore them.
		// Skip staging for internal synthetic requests:
		//   - keepalive replays — prevent infinite loop
		//   - auto-refresh probes — same loop-prevention concern, plus these
		//     hit known-cooled accounts and shouldn't pollute the staged-body cache
		//     (issue #199, bug 2).
		const isSyntheticInternal = isInternalProbe(req.headers, ctx);
		if (!isSyntheticInternal) {
			cacheBodyStore.stageRequest(
				requestMeta.id,
				account.id,
				baseBodyContext.getBuffer(),
				req.headers,
				url.pathname,
			);
		}

		const transformRequestForAccount = async (
			request: Request,
		): Promise<Request> => {
			const providerRequest = provider.transformRequestBody
				? await provider.transformRequestBody(request, account)
				: request;
			return applyAccountRequestTransformer(providerRequest, account);
		};

		// Validate that the account-specific provider can handle this path
		validateProviderPath(provider, url.pathname);

		const isSyntheticCodexCountTokens =
			provider.name === "codex" && url.pathname === "/v1/messages/count_tokens";

		// Synthetic Codex count_tokens never calls upstream, so it should not require
		// or refresh OAuth credentials just to return an advisory local estimate.
		const accessToken = isSyntheticCodexCountTokens
			? ""
			: await getValidAccessToken(account, ctx);

		// Pre-process request if provider supports it (e.g., to extract model for URL).
		// The returned state is this attempt's only: the account object is shared
		// by concurrent requests, so per-request data must never live there.
		const providerState = provider.prepareRequest?.(
			req,
			effectiveBodyBuffer,
			account,
		);

		// Prepare request using account-specific provider
		const headers = provider.prepareHeaders(
			req.headers,
			accessToken,
			account.api_key || undefined,
		);
		// Codex continuation is prepared while transformRequestBody still has the
		// native input. Make the proxy-owned correlation ID available at that seam;
		// the provider consumes and strips it before the request leaves ccflare.
		// Never trust or reuse a caller-supplied copy.
		if (provider.name === "codex") {
			headers.set("x-better-ccflare-request-id", requestMeta.id);
			// This identity comes from front-door authentication, never a client header.
			const caller = apiKeyId;
			headers.delete("x-better-ccflare-authenticated-caller");
			if (caller)
				headers.set(
					"x-better-ccflare-authenticated-caller",
					createHash("sha256")
						.update("better-ccflare:caller-api-key:v1\0")
						.update(caller)
						.digest("hex"),
				);
			if (isTrustedNativeResponses(requestMeta)) {
				headers.set("x-better-ccflare-native-responses", "true");
			}
		}
		// Synthetic-response markers are internal provider-to-proxy signals. Strip
		// client-supplied copies before providers transform the outbound request.
		headers.delete(SYNTHETIC_RESPONSE_HEADER);
		headers.delete(SYNTHETIC_STATUS_HEADER);

		// xAI cache-native conversation identity (issue #319 minimal slice).
		// Applied here rather than via Provider.prepareHeaders: that hook only
		// receives (headers, accessToken, apiKey) — no account or RequestMeta —
		// so the conv id derived in proxy.ts isn't reachable there without
		// widening the shared Provider interface for one provider's feature.
		// A no-op for every non-xai request and whenever the feature is
		// disabled (getXaiConvId returns null — see account-selector.ts).
		applyXaiConvIdHeader(
			headers,
			provider.name,
			account,
			getXaiConvId(requestMeta),
		);

		// Mistral pod-affinity routing hint. Mistral's prompt cache lives on
		// individual inference pods, so a conversation that lands on a different pod
		// misses a byte-identical prefix. Mirrors Mistral's own CLI, which stamps
		// x-affinity with the session's root id on every request. Same reasoning as
		// the xAI conv id above for living here rather than in prepareHeaders.
		applyMistralAffinityHeader(
			headers,
			account,
			deriveMistralAffinityId(requestMeta.clientSessionId),
		);

		// Night-window completion tier (providers with a registered TierAdapter).
		// Applied here for the same reason as the conv id above: the window
		// depends on the selected account's opt-in flag, which prepareHeaders
		// never sees. The window is resolved from config on every build, so a
		// failover to another account re-evaluates it, while an in-place retry
		// (reissueRequestInPlace) keeps the tier resolved at first build. A
		// no-op for providers without an adapter, for accounts without the
		// flag, and outside the window; any client-supplied tier header is
		// stripped by applyNightWindowHeader.
		// Config is a real Config instance in production; the optional-call
		// guard only tolerates partial config doubles in tests.
		applyNightWindowHeader(
			headers,
			provider.name,
			account,
			parseNightWindow(
				ctx.config.getNightWindow?.() ?? "",
				ctx.config.getNightTz?.() ?? "",
			),
		);
		const targetUrl = provider.buildUrl(
			url.pathname,
			url.search,
			account,
			providerState,
		);
		// Captured right after buildUrl, which reads the same per-attempt state:
		// a provider that removes body.model (Vertex) addresses the model in the
		// URL, so the state — not the outgoing body — is the only record of it.
		const providerTargetModel =
			provider.getTargetModel?.(account, providerState) ?? null;

		const requestInit: RequestInit & { duplex?: "half" } = {
			method: req.method,
			headers,
			// Tie the upstream fetch to the client connection. When the client goes
			// away mid-stream (idle-watchdog abort, Ctrl-C, network drop) the
			// upstream request must be aborted too, instead of streaming on
			// unattended and holding the connection open.
			signal: req.signal,
		};
		if (effectiveBodyBuffer) {
			requestInit.body = new Uint8Array(effectiveBodyBuffer);
			requestInit.duplex = "half";
		}

		const providerRequest = new Request(targetUrl, requestInit);

		// The provider is about to translate the Claude family into one of its
		// own models, and only this account's listing knows which. Loading it
		// here costs one await on the account's first request in this process;
		// after that it is memory. Codex only: an openai-compatible account's
		// derived defaults are never consumed for family mapping (each endpoint
		// is arbitrary, so guessing sonnet/haiku from list position is not a
		// call this proxy makes), so warming them here would only add latency.
		await ensureCodexModelDefaults(account, ctx);

		const initialTransformedRequest =
			await transformRequestForAccount(providerRequest);

		// Pre-strip cache_control for (account, model) pairs known to reject it.
		// Also doubles as the buffered body for in-place 529 retries below —
		// cloning the Request for retries tees the body into a branch nothing
		// reads on the no-retry path, retaining its native buffer per request
		// (#382).
		const outgoingBody = await readOutgoingBody(
			initialTransformedRequest,
			providerRequest,
			effectiveBodyContext,
			effectiveBodyBuffer,
		);
		const transformedBodyText = outgoingBody.text;
		const transformedModel = outgoingBody.model;

		/**
		 * The single source of truth for "the request currently in flight on this
		 * account": what an in-place 529/5xx retry replays, what downstream
		 * replays (checkZai1305) re-issue, and which model the response is
		 * attributed to.
		 *
		 * It exists because three recovery paths change the request in flight and
		 * each used to update a different subset of the three variables this
		 * replaces (`transformedRequest`, `retryBodyText`, `responseModelFallback`).
		 * The model-fallback loop recorded only the model, the cache-control
		 * recovery only the Request, the thinking-signature recovery neither — so a
		 * retry after any of them re-sent a request the upstream had just rejected.
		 * One descriptor with one setter is what keeps them from drifting again.
		 */
		const outgoing: {
			request: Request;
			bodyText: string | undefined;
			model: string;
		} = {
			request: initialTransformedRequest,
			bodyText: transformedBodyText,
			model: transformedModel,
		};

		/**
		 * Adopts a rebuilt request as the one in flight. `bodyText` is what a
		 * replay re-sends and must be this request's own body — never the previous
		 * one. `model` is only passed when the recovery changed which model the
		 * upstream is being asked for.
		 */
		const adoptOutgoingRequest = (
			request: Request,
			bodyText: string | undefined,
			model?: string,
		): void => {
			outgoing.request = request;
			outgoing.bodyText = bodyText;
			if (model !== undefined) outgoing.model = model;
		};

		/**
		 * Rebuilds the in-flight request around a mutated JSON body, reusing its
		 * url/method/headers. Returns the new request and the exact text it
		 * carries; the caller decides when to adopt it (the retry paths adopt
		 * only after their await, so a throw leaves the descriptor with the
		 * response actually in hand). A URL-based rebuild drops the signal, so
		 * it is carried over from the client request.
		 */
		const rebuildOutgoingRequest = (
			bodyJson: Record<string, unknown>,
		): { request: Request; bodyText: string } => {
			const bodyText = JSON.stringify(bodyJson);
			return {
				request: new Request(outgoing.request.url, {
					method: outgoing.request.method,
					headers: outgoing.request.headers,
					body: bodyText,
					signal: req.signal,
				}),
				bodyText,
			};
		};
		// The model this account is being asked for, for the served-model
		// response header. Read lazily so the final value of `outgoing` wins.
		// The body's model can be absent for providers that address the model in
		// the URL; the effective (post-override) request model is the best
		// remaining answer there.
		served.resolveModel = () =>
			outgoing.model ||
			providerTargetModel ||
			effectiveBodyContext.getModel() ||
			null;

		/**
		 * Retry without the reasoning effort field if the upstream's strict
		 * schema rejected it (Mistral-style 422, GLM-style 400), and return the
		 * response the client should see. Mark (accountId, `model`) so later
		 * requests for that pair pre-strip it instead of spending another failed
		 * round trip. `model` is the model the response belongs to — the
		 * transformed primary model on the first response, the fallback model
		 * inside the model-fallback loop — so the learned pair is the one that
		 * actually rejected the field.
		 *
		 * Performs at most ONE bounded retry per response and never loops.
		 */
		const recoverRejectedReasoningField = async (
			response: Response,
			model: string,
		): Promise<Response> => {
			const rejectedReasoningField = await getRejectedReasoningField(response);
			if (!rejectedReasoningField) return response;

			const rejectorKey = reasoningFieldRejectorKey(account.id, model);
			if (!reasoningFieldRejectors.has(rejectorKey)) {
				// Mark before retry so subsequent requests pre-strip without a
				// round-trip. The current caller still receives the retried
				// response (or the original error if the retry also fails).
				reasoningFieldRejectors.add(rejectorKey);
				log.info(
					`Provider rejected ${rejectedReasoningField} for account=${account.name} model=${model}, retrying without it`,
				);
			}

			try {
				// Strip from the body CURRENTLY in flight, not from the original
				// transform: the cache_control recovery may already have replaced
				// it. The fallback keeps the pre-descriptor behaviour for the
				// (unreachable) case of a recovery that could not buffer its own
				// body.
				const retryBodyJson = JSON.parse(
					outgoing.bodyText ?? transformedBodyText,
				);
				delete retryBodyJson[rejectedReasoningField];
				const { request: retryRequest, bodyText: strippedBodyText } =
					rebuildOutgoingRequest(retryBodyJson);
				// The original response stays untouched until the retry has
				// produced its replacement: a throwing send is swallowed below and
				// leaves the original in hand, so its error body must still be
				// readable for the client.
				const discarded = response;
				const replaced = isSyntheticProviderResponse(retryRequest)
					? materializeSyntheticResponse(retryRequest)
					: await forwardUpstream(retryRequest);
				cancelDiscardedResponseBody(discarded);
				// The replacement belongs to retryRequest, whose body is missing
				// the rejected field. Anything downstream that replays must
				// re-issue THIS body.
				adoptOutgoingRequest(retryRequest, strippedBodyText);
				return replaced;
			} catch (err) {
				log.warn(`Failed to retry without ${rejectedReasoningField}:`, err);
				return response;
			}
		};

		const knownCacheControlRejector =
			Boolean(transformedModel) &&
			cacheControlRejectors.has(
				cacheControlRejectorKey(account.id, transformedModel as string),
			);
		// Mistral's strict schema never accepts Anthropic's cache_control (HTTP 422),
		// so strip it up front instead of spending a failed request to learn it.
		const transformedBodyJson =
			knownCacheControlRejector || isMistralEndpoint(account)
				? outgoingBody.getJson()
				: null;
		if (transformedBodyJson) {
			stripCacheControlFromOpenAIRequest(
				transformedBodyJson as unknown as Parameters<
					typeof stripCacheControlFromOpenAIRequest
				>[0],
			);
			const preStrippedBodyText = JSON.stringify(transformedBodyJson);
			adoptOutgoingRequest(
				new Request(outgoing.request.url, {
					method: outgoing.request.method,
					headers: outgoing.request.headers,
					body: preStrippedBodyText,
					// A URL-based rebuild drops the signal — carry it over.
					signal: req.signal,
				}),
				preStrippedBodyText,
			);
			log.debug(
				`Pre-stripped cache_control: account=${account.name} model=${transformedModel} mistral=${isMistralEndpoint(account)}`,
			);
		}

		// Reasoning effort is only stripped once this pair has actually rejected
		// it. Unlike cache_control it is a real optional extension, so a working
		// upstream must keep receiving it; the learned set is what separates the
		// two. Runs after the cache_control block so it sees the body that block
		// adopted (getJson() returns the same mutated object on that path).
		// A pair learned from a fallback model is stripped in the fallback loop
		// instead (it has to leave the primary's body alone).
		const knownReasoningFieldRejector =
			Boolean(transformedModel) &&
			reasoningFieldRejectors.has(
				reasoningFieldRejectorKey(account.id, transformedModel as string),
			);
		/** Remove whatever effort field `bodyJson` carries, in place. */
		const stripReasoningEffortFields = (
			bodyJson: Record<string, unknown>,
		): boolean => {
			if (!("reasoning_effort" in bodyJson || "reasoning" in bodyJson)) {
				return false;
			}
			delete bodyJson.reasoning_effort;
			delete bodyJson.reasoning;
			return true;
		};
		if (knownReasoningFieldRejector) {
			const reasoningBodyJson = outgoingBody.getJson();
			if (reasoningBodyJson && stripReasoningEffortFields(reasoningBodyJson)) {
				const { request: preStrippedRequest, bodyText: preStrippedBodyText } =
					rebuildOutgoingRequest(reasoningBodyJson);
				adoptOutgoingRequest(preStrippedRequest, preStrippedBodyText);
				log.debug(
					`Pre-stripped reasoning effort: account=${account.name} model=${transformedModel}`,
				);
			}
		}

		// Make the request (or unwrap a synthetic provider response)
		let rawResponse = isSyntheticProviderResponse(outgoing.request)
			? materializeSyntheticResponse(outgoing.request)
			: await forwardUpstream(outgoing.request);

		if (provider.name === "codex" && [400, 404].includes(rawResponse.status)) {
			const recovered = await recoverCodexMessagesContinuation(
				provider,
				rawResponse,
				new Request(targetUrl, requestInit),
				account,
			);
			if (recovered) {
				// Exactly one retry on the same provider/account/model. Refresh the
				// buffered body too so a later 529 retry cannot resend the old suffix.
				const accountTransformedRecovery = await applyAccountRequestTransformer(
					recovered,
					account,
				);
				const recoveredBodyText = await accountTransformedRecovery.text();
				adoptOutgoingRequest(
					new Request(accountTransformedRecovery.url, {
						method: accountTransformedRecovery.method,
						headers: accountTransformedRecovery.headers,
						body: recoveredBodyText,
						signal: req.signal,
					}),
					recoveredBodyText,
				);
				cancelDiscardedResponseBody(rawResponse);
				rawResponse = await forwardUpstream(outgoing.request);
			}
		}

		// Check if this is a Claude provider and we got an invalid thinking signature error
		const isClaudeProvider =
			provider.name === "anthropic" || account.provider === "claude-oauth";
		if (
			isClaudeProvider &&
			(await isInvalidThinkingSignatureError(rawResponse))
		) {
			log.info(
				`Detected invalid thinking block signature error for account ${account.name}, retrying with thinking blocks filtered`,
			);

			// Filter thinking blocks from the request body
			const filteredBodyBuffer = filterThinkingBlocks(effectiveBodyContext);

			if (filteredBodyBuffer && filteredBodyBuffer !== effectiveBodyBuffer) {
				// Retry the request with filtered body
				const retryRequestInit: RequestInit & { duplex?: "half" } = {
					method: req.method,
					headers,
					body: new Uint8Array(filteredBodyBuffer),
					duplex: "half",
					signal: req.signal,
				};

				const retryProviderRequest = new Request(targetUrl, retryRequestInit);

				const retryTransformedRequest =
					await transformRequestForAccount(retryProviderRequest);

				// Adopt before sending: a later in-place retry must replay THIS
				// request. Re-sending the unfiltered body would hand the upstream
				// back the thinking signature it just rejected.
				let retryTransformedBodyText: string | undefined;
				try {
					retryTransformedBodyText = await retryTransformedRequest
						.clone()
						.text();
				} catch (err) {
					// Unreachable for a Request built from a byte buffer; if it ever
					// happens, keeping the previous descriptor is the pre-existing
					// behaviour and strictly safer than pairing this request's URL and
					// headers with the previous request's body.
					log.warn("Failed to buffer the thinking-filtered retry body:", err);
				}
				if (retryTransformedBodyText !== undefined) {
					adoptOutgoingRequest(
						retryTransformedRequest,
						retryTransformedBodyText,
					);
				}

				// Make the retry request (or unwrap a synthetic provider response).
				// The original response is discarded only once the replacement
				// exists, so a throwing send leaves it readable. Unlike the
				// cache_control and reasoning recoveries below, this block has no
				// local catch: a throwing send unwinds to the attempt's outer catch,
				// which returns null without draining. Release the original here
				// then, or its native buffer is retained for a request nobody will
				// read (#273).
				const discarded = rawResponse;
				let replaced: Response;
				try {
					replaced = isSyntheticProviderResponse(retryTransformedRequest)
						? materializeSyntheticResponse(retryTransformedRequest)
						: await forwardUpstream(retryTransformedRequest);
				} catch (err) {
					cancelDiscardedResponseBody(discarded);
					throw err;
				}
				cancelDiscardedResponseBody(discarded);
				rawResponse = replaced;
			} else {
				log.warn(
					"Failed to filter thinking blocks or no changes made, proceeding with original error response",
				);
			}
		}

		// Retry without cache_control if provider rejected it (e.g. GLM-5.1 strict validation).
		// Mark (accountId, model) so subsequent requests skip cache_control immediately.
		if (await isCacheControlRejectionError(rawResponse)) {
			const rejectorKey = cacheControlRejectorKey(account.id, transformedModel);
			if (!cacheControlRejectors.has(rejectorKey)) {
				// Mark before retry so subsequent requests pre-strip without a round-trip.
				// The current caller still receives the retried response (or the original
				// 400 if the retry also fails).
				cacheControlRejectors.add(rejectorKey);
				log.info(
					`Provider rejected cache_control for account=${account.name} model=${transformedModel}, retrying without it`,
				);
			}

			try {
				// Strip from the body CURRENTLY in flight, not from the original
				// transform. The thinking-signature recovery above may already have
				// replaced it; rebuilding from `transformedBodyText` there would
				// strip cache_control off the unfiltered body and hand the upstream
				// back the thinking signature it rejected one response ago. The
				// fallback keeps the pre-descriptor behaviour for the (unreachable)
				// case of a recovery that could not buffer its own body.
				const retryBodyJson = JSON.parse(
					outgoing.bodyText ?? transformedBodyText,
				);
				stripCacheControlFromOpenAIRequest(retryBodyJson);
				const strippedBodyText = JSON.stringify(retryBodyJson);
				const retryRequest = new Request(outgoing.request.url, {
					method: outgoing.request.method,
					headers: outgoing.request.headers,
					body: strippedBodyText,
					// A URL-based rebuild drops the signal — carry it over.
					signal: req.signal,
				});
				// The original response stays untouched until the retry has
				// produced its replacement: a throwing send is swallowed below and
				// leaves the original in hand, so its body must still be readable
				// for the client instead of having been discarded up front.
				const discarded = rawResponse;
				const replaced = isSyntheticProviderResponse(retryRequest)
					? materializeSyntheticResponse(retryRequest)
					: await forwardUpstream(retryRequest);
				cancelDiscardedResponseBody(discarded);
				rawResponse = replaced;
				// rawResponse now belongs to retryRequest (cache_control stripped),
				// not to the request that was rejected — anything downstream that
				// replays (checkZai1305, the in-place 529/5xx retries) must re-issue
				// this request, BODY INCLUDED. Adopting only the Request, as this
				// line used to, left the buffered body still carrying the rejected
				// field for every replay.
				adoptOutgoingRequest(retryRequest, strippedBodyText);
			} catch (err) {
				log.warn("Failed to retry without cache_control:", err);
			}
		}

		// Retry without the reasoning effort field if the upstream's strict schema
		// rejected it (Mistral-style 422, GLM-style 400). Kept after the
		// cache_control recovery so a body carrying both fields is fixed one
		// rejected field at a time, each step seeing what the previous one left.
		// The model-fallback loop runs the same recovery on its own response.
		rawResponse = await recoverRejectedReasoningField(
			rawResponse,
			transformedModel,
		);

		// ── Upstream-error classification ───────────────────────────────────
		// Each handler below was inline on the first-response path and is now a
		// named closure so the in-place 529/5xx retry loops can put the response a
		// RETRY produced through exactly the same classification. A retry can
		// answer 403 `permission_error` or 429 `out_of_credits` just as the first
		// attempt can, and before this extraction those answers were handed to the
		// client unclassified, with the account left unbenched and still at the
		// front of the priority order.
		//
		// The bodies are the code they replaced, unchanged. The only edits: the
		// response to classify arrives as a parameter instead of being read from
		// the enclosing `rawResponse`, and each handler ends in NOT_CLASSIFIED
		// instead of falling out of an `if`. The parameter keeps the name
		// `rawResponse` so the bodies stay byte-identical; inside a handler that
		// name always means the argument, never the outer first-response variable.

		/** 400 `invalid_request_error` for depleted Anthropic extra-usage credit. */
		const classifyExtraUsageExhausted = async (
			rawResponse: Response,
		): Promise<UpstreamErrorClassification> => {
			// ── extra_usage_exhausted: billing-policy rejection, NOT a rate limit (issue #293) ──
			// Anthropic returns 400 invalid_request_error when a Claude OAuth account's
			// "extra usage" credit balance is depleted for third-party-app traffic (e.g.
			// OpenCode). This is a billing rejection, not account exhaustion — we do NOT
			// bench the account and we do NOT change what's returned to the client; the
			// 400 is passed through unchanged. We only log/record it for dashboard visibility.
			// Checked before isModelUnavailableError since this 400 shape (invalid_request_error
			// mentioning "extra usage") is not a "model unavailable" condition and would
			// otherwise never be reached — isModelUnavailableError only matches not_found_error,
			// model_not_found, "model not found"/"does not exist", or ResourceNotFoundException.
			// Gated to Anthropic/Claude-OAuth accounts only — the body-shape match
			// (invalid_request_error + "extra usage") is specific enough for Anthropic's
			// API but could otherwise coincidentally match an arbitrary OpenAI-compatible
			// provider's error text and mislabel its billing state.
			if (
				isClaudeProvider &&
				rawResponse.status === 400 &&
				(await isAnthropicExtraUsageExhausted(rawResponse.clone()))
			) {
				let requestedModel: string | null = null;
				if (effectiveBodyBuffer)
					requestedModel = effectiveBodyContext.getModel();

				const reason: RateLimitReason = "extra_usage_exhausted";
				log.warn(
					`Account ${account.name} extra_usage_exhausted (400${requestedModel ? `, model=${requestedModel}` : ""}) — ` +
						`Anthropic extra-usage credits depleted for this OAuth account; NOT benching, response passed through to client`,
				);
				const responseTime = Date.now() - requestMeta.timestamp;
				const modelRewrite = isModelRewrite(
					requestMeta.originalModel,
					requestMeta.appliedModel,
				);
				ctx.asyncWriter.enqueue(() =>
					ctx.dbOps.saveRequest(
						crypto.randomUUID(),
						req.method,
						url.pathname,
						account.id,
						400,
						false,
						reason,
						responseTime,
						failoverAttempts,
						requestedModel ? { model: requestedModel } : undefined,
						requestMeta.agentUsed ?? undefined,
						apiKeyId ?? undefined,
						apiKeyName ?? undefined,
						requestMeta.project ?? null,
						undefined,
						requestMeta.comboName ?? null,
						modelRewrite ? (requestMeta.originalModel ?? null) : null,
						modelRewrite ? (requestMeta.appliedModel ?? null) : null,
						requestMeta.projectAttributionSource ?? null,
						requestMeta.agentAttributionSource ?? null,
						null,
						requestMeta.clientSessionId ?? null,
						gatewayHint.requestClass,
						gatewayHint.agentType,
						gatewayHint.prevToolDurations,
						gatewayHint.compaction,
						gatewayHint.contextCompacted,
					),
				);
				// Do not bench the account or fail over — pass Anthropic's real error
				// through to the client unchanged, same as any other 400 today.
				return withSanitizedProxyHeaders(rawResponse);
			}
			return NOT_CLASSIFIED;
		};

		/** 403 `permission_error`: the account's organization forbids this access. */
		const classifyOrgPermissionDenied = async (
			rawResponse: Response,
		): Promise<UpstreamErrorClassification> => {
			// ── org_permission_denied: the ORGANIZATION forbids this account ──
			// Anthropic answers 403 `permission_error` when an account's org has
			// OAuth — or Claude Code specifically — turned off by an admin. Measured
			// on a live pool: three accounts of one organization returned it 25 times
			// within the hour, every one carrying `x-should-retry: false`, while the
			// usage poller had independently racked up 49 consecutive failures per
			// account. That signal existed in-process the whole time and never
			// reached the router.
			//
			// Before this branch, a 403 matched none of the failover guards (401 /
			// 429 / 529 / model-unavailable) and fell through to forwardToClient, so
			// the client saw the error even with healthy accounts still in the pool.
			// Worse, `processProxyResponse` classifies any non-429 as "not rate
			// limited" and unconditionally clears `rate_limited_until`, so the
			// offending account also lost any existing bench and stayed pinned at the
			// front of the priority order for every following request. Returning null
			// here short-circuits both halves of that.
			//
			// The account is benched exactly like an exhausted quota window: it
			// cannot serve anything at all, so it must leave the rotation, and the
			// exponential ramp plus the single-flight recovery probe (see
			// rate-limit-cooldown.ts) means at most one request per cooldown expiry
			// is spent rediscovering a block only an admin can lift.
			//
			// POOL-WIDE DRAIN CAVEAT: if every account in the pool belongs to the
			// same org and that org has disabled access, every account benches in
			// turn and the pool goes fully dark — bench, cooldown expiry,
			// single-flight probe, re-bench, repeat — until an admin changes the
			// org setting. There is no pool-wide/provider-wide circuit here, only
			// this per-account exponential cooldown, so nothing short-circuits
			// that loop early. The warn log below fires on every account as it
			// benches, so an "all accounts benched with org_permission_denied"
			// pattern across the pool in a short window is the signal to look for
			// when debugging a fully-dark pool.
			if (
				isClaudeProvider &&
				rawResponse.status === 403 &&
				// Passed un-cloned on purpose: the predicate clones internally and
				// never consumes its argument, so wrapping it in another clone here
				// would strand a tee branch for every non-matching 403 (issue #356).
				// Off `/v1/messages` only the error_code counts: a code-less 403 there
				// may reject just that endpoint, identically on every account, and
				// failing over on it would bench the whole pool.
				(await isAnthropicOrgPermissionDenied(rawResponse, {
					requireErrorCode: url.pathname !== "/v1/messages",
				}))
			) {
				let requestedModel: string | null = null;
				if (effectiveBodyBuffer)
					requestedModel = effectiveBodyContext.getModel();

				const reason: RateLimitReason = "org_permission_denied";
				log.warn(
					`Account ${account.name} org_permission_denied (403${requestedModel ? `, model=${requestedModel}` : ""}) — ` +
						`organization forbids OAuth/Claude Code access for this account; ` +
						`benching account and failing over to next account`,
				);

				// Benched even for synthetic probes. Unlike a 429 — where a keepalive
				// burst can trip Anthropic's per-IP limit and produce a cooldown no
				// real user earned — a 403 from the organization is authoritative
				// regardless of who asked, so learning it from a probe is genuine
				// information and throwing it away would only delay the bench until a
				// real request pays for it.
				applyRateLimitCooldown(account, { reason }, ctx);

				// The audit row, however, stays real-traffic-only: a synthetic probe's
				// rejection was never a client-visible request, and recording it would
				// just be history noise. Same rationale as the out_of_credits path.
				if (!isSyntheticInternal) {
					const responseTime = Date.now() - requestMeta.timestamp;
					const modelRewrite = isModelRewrite(
						requestMeta.originalModel,
						requestMeta.appliedModel,
					);
					ctx.asyncWriter.enqueue(() =>
						ctx.dbOps.saveRequest(
							crypto.randomUUID(),
							req.method,
							url.pathname,
							account.id,
							403,
							false,
							reason,
							responseTime,
							failoverAttempts,
							requestedModel ? { model: requestedModel } : undefined,
							requestMeta.agentUsed ?? undefined,
							apiKeyId ?? undefined,
							apiKeyName ?? undefined,
							requestMeta.project ?? null,
							undefined,
							requestMeta.comboName ?? null,
							modelRewrite ? (requestMeta.originalModel ?? null) : null,
							modelRewrite ? (requestMeta.appliedModel ?? null) : null,
							requestMeta.projectAttributionSource ?? null,
							requestMeta.agentAttributionSource ?? null,
							null,
							requestMeta.clientSessionId ?? null,
							gatewayHint.requestClass,
							gatewayHint.agentType,
							gatewayHint.prevToolDurations,
							gatewayHint.compaction,
							gatewayHint.contextCompacted,
						),
					);
				}
				cancelDiscardedResponseBody(rawResponse);
				return null;
			}
			return NOT_CLASSIFIED;
		};

		/** HTTP 402 from any provider: the account is out of credits upstream. */
		const classifyOutOfCredits402 = async (
			rawResponse: Response,
		): Promise<UpstreamErrorClassification> => {
			// ── upstream_402_out_of_credits: money/quota exhausted upstream ──
			// Any provider can answer 402 when the account's funding is gone:
			// Mistral (balance / included monthly usage), OpenRouter and
			// NanoGPT-style resellers (no credits). The request itself is fine,
			// so a same-account retry is pointless — fail over to the next
			// account. The account is NOT benched: credits can come back at any
			// moment via a top-up, or at a month rollover we cannot observe, so
			// any bench length would be a guess that could lock the account out
			// past a reset. Returning `null` (fail over) also short-circuits
			// processProxyResponse, which is exactly what we want here: the
			// account keeps whatever state it already had.
			//
			// Matched on status alone, for every provider. 402 is not a status
			// any supported upstream uses for anything other than "payment
			// required", and a missed match only costs the client the upstream
			// error, whereas a body-shape probe would clone every 402 body.
			if (rawResponse.status === 402) {
				let requestedModel: string | null = null;
				if (effectiveBodyBuffer)
					requestedModel = effectiveBodyContext.getModel();

				const reason: RateLimitReason = UPSTREAM_402_OUT_OF_CREDITS_REASON;
				log.warn(
					`Account ${account.name} upstream_402_out_of_credits (402${requestedModel ? `, model=${requestedModel}` : ""}) — ` +
						`account is out of credits upstream; NOT benching account, failing over to next account`,
				);
				// Synthetic probes still learn something real here, but their
				// rejection was never a client-visible request — the audit row,
				// like the other classification paths', is real-traffic-only.
				if (!isSyntheticInternal) {
					const responseTime = Date.now() - requestMeta.timestamp;
					const modelRewrite = isModelRewrite(
						requestMeta.originalModel,
						requestMeta.appliedModel,
					);
					ctx.asyncWriter.enqueue(() =>
						ctx.dbOps.saveRequest(
							crypto.randomUUID(),
							req.method,
							url.pathname,
							account.id,
							402,
							false,
							reason,
							responseTime,
							failoverAttempts,
							requestedModel ? { model: requestedModel } : undefined,
							requestMeta.agentUsed ?? undefined,
							apiKeyId ?? undefined,
							apiKeyName ?? undefined,
							requestMeta.project ?? null,
							undefined,
							requestMeta.comboName ?? null,
							modelRewrite ? (requestMeta.originalModel ?? null) : null,
							modelRewrite ? (requestMeta.appliedModel ?? null) : null,
							requestMeta.projectAttributionSource ?? null,
							requestMeta.agentAttributionSource ?? null,
							null,
							requestMeta.clientSessionId ?? null,
							gatewayHint.requestClass,
							gatewayHint.agentType,
							gatewayHint.prevToolDurations,
							gatewayHint.compaction,
							gatewayHint.contextCompacted,
						),
					);
				}
				cancelDiscardedResponseBody(rawResponse);
				return null;
			}
			return NOT_CLASSIFIED;
		};

		/** 429 carrying `overage-disabled-reason: out_of_credits`. */
		const classifyOutOfCredits429 = async (
			rawResponse: Response,
			requestedModel: string | null,
		): Promise<UpstreamErrorClassification> => {
			// ── out_of_credits: model/beta-scoped depletion, NOT account-wide (issue #261) ──
			// Anthropic returns 429 + `overage-disabled-reason: out_of_credits` with no reset
			// header. This is scoped to a specific model/beta (e.g. context-1m), not the
			// account — opus/haiku/plain-sonnet still succeed on the same account. So we do
			// NOT bench the account (no applyRateLimitCooldown, no consecutive increment):
			// fail over per-request and leave the account in rotation for other models.
			if (rawResponse.status === 429 && isAnthropicOutOfCredits(rawResponse)) {
				// Feed the model-scoped capacity negative cache (model-capacity.ts):
				// this account is confirmed exhausted for the requested model's
				// family right now, even before usageCache's next poll would reflect
				// it — regardless of whether this is a real client request or a
				// keepalive probe, the observed 429 is an equally real signal. The
				// mark always uses the fixed default TTL (no resetAt seeding — see
				// model-capacity.ts) and is recorded with "recent_upstream_rejection"
				// provenance since it is never corroborated by telemetry here.
				if (requestedModel) {
					const family = getModelFamily(requestedModel);
					if (family) {
						// Diagnose-only: log the family's last-known scoped percent from
						// cached telemetry to correlate this reactive mark against the
						// most recent poll — purely for attribution, not a gate. Lives
						// here (not in model-capacity.ts) so that module never depends
						// on the usageCache singleton.
						const scopedPercent = currentScopedPercentForFamily(
							usageCache.get(account.id),
							family,
						);
						log.debug(
							`Marking ${account.name} exhausted for model family "${family}" via out_of_credits ` +
								`(last known weekly_scoped percent: ${scopedPercent ?? "unknown"})`,
						);
						markFamilyExhausted(
							account.id,
							family,
							undefined,
							undefined,
							"recent_upstream_rejection",
						);
					}
				}

				const isKeepalive = isInternalProbe(req.headers, ctx, "keepalive");
				if (isKeepalive) {
					cancelDiscardedResponseBody(rawResponse);
					return null;
				}
				const reason: RateLimitReason = "out_of_credits";
				log.warn(
					`Account ${account.name} out_of_credits (429${requestedModel ? `, model=${requestedModel}` : ""}) — ` +
						`model/beta-scoped, NOT benching account; failing over to next account`,
				);
				const responseTime = Date.now() - requestMeta.timestamp;
				const modelRewrite = isModelRewrite(
					requestMeta.originalModel,
					requestMeta.appliedModel,
				);
				ctx.asyncWriter.enqueue(() =>
					ctx.dbOps.saveRequest(
						crypto.randomUUID(),
						req.method,
						url.pathname,
						account.id,
						429,
						false,
						reason,
						responseTime,
						failoverAttempts,
						requestedModel ? { model: requestedModel } : undefined,
						requestMeta.agentUsed ?? undefined,
						apiKeyId ?? undefined,
						apiKeyName ?? undefined,
						requestMeta.project ?? null,
						undefined,
						requestMeta.comboName ?? null,
						modelRewrite ? (requestMeta.originalModel ?? null) : null,
						modelRewrite ? (requestMeta.appliedModel ?? null) : null,
						requestMeta.projectAttributionSource ?? null,
						requestMeta.agentAttributionSource ?? null,
						null,
						requestMeta.clientSessionId ?? null,
						gatewayHint.requestClass,
						gatewayHint.agentType,
						gatewayHint.prevToolDurations,
						gatewayHint.compaction,
						gatewayHint.contextCompacted,
					),
				);
				cancelDiscardedResponseBody(rawResponse);
				return null;
			}
			return NOT_CLASSIFIED;
		};

		/**
		 * The 429 branch taken when this account has no fallback model to cycle
		 * to: keepalive burst, windowless (model-scoped) 429, or a genuine
		 * window that benches the account. Answers NOT_CLASSIFIED for any other
		 * status so the caller can fall through to its model-not-found handling.
		 */
		const classifyNoFallback429 = async (
			rawResponse: Response,
			requestedModel: string | null,
		): Promise<UpstreamErrorClassification> => {
			if (rawResponse.status === 429) {
				// Skip cooldown on synthetic cache-keepalive replays. The
				// keepalive scheduler fires parallel requests to every
				// cached account; a burst of 4+ simultaneous requests
				// trips Anthropic's per-IP burst limit and 429s every
				// account at the same instant. Applying real cooldowns
				// here drains the pool to zero routable accounts even
				// though no real user-facing rate limit was hit.
				const isKeepalive = isInternalProbe(req.headers, ctx, "keepalive");
				if (isKeepalive) {
					log.warn(
						`Keepalive replay for ${account.name} got 429 — skipping cooldown (synthetic burst, not a real per-account rate limit)`,
					);
					cancelDiscardedResponseBody(rawResponse);
					return null;
				}

				// No quota window was reported. Cool only the upstream model
				// this account was asked for; other models remain healthy.
				if (isRetryable429(rawResponse, isClaudeProvider)) {
					const reason: RateLimitReason = "windowless_429";
					recordWindowlessModelRejection(
						requestMeta,
						account.id,
						outgoing.model ||
							(requestedModel ? mapModelName(requestedModel, account) : ""),
					);
					const responseTime = Date.now() - requestMeta.timestamp;
					const modelRewrite = isModelRewrite(
						requestMeta.originalModel,
						requestMeta.appliedModel,
					);
					ctx.asyncWriter.enqueue(() =>
						ctx.dbOps.saveRequest(
							crypto.randomUUID(),
							req.method,
							url.pathname,
							account.id,
							429,
							false,
							reason,
							responseTime,
							failoverAttempts,
							requestedModel ? { model: requestedModel } : undefined,
							requestMeta.agentUsed ?? undefined,
							apiKeyId ?? undefined,
							apiKeyName ?? undefined,
							requestMeta.project ?? null,
							undefined,
							requestMeta.comboName ?? null,
							modelRewrite ? (requestMeta.originalModel ?? null) : null,
							modelRewrite ? (requestMeta.appliedModel ?? null) : null,
							requestMeta.projectAttributionSource ?? null,
							requestMeta.agentAttributionSource ?? null,
							null,
							requestMeta.clientSessionId ?? null,
							gatewayHint.requestClass,
							gatewayHint.agentType,
							gatewayHint.prevToolDurations,
							gatewayHint.compaction,
							gatewayHint.contextCompacted,
						),
					);
					cancelDiscardedResponseBody(rawResponse);
					return null;
				}

				// The provider's own read of this response outranks the usage-API
				// marker and the default: it names the window that just refused
				// the request. Providers that publish the window in the body
				// (ZAI, CodeBuddy) get it parsed here; the body read is gated on
				// a JSON error body inside the provider's parser.
				//
				// Hoisted above the combo branch below so a combo-routed 429 and
				// the account-wide bench share one body read and one resolved
				// deadline rather than reading the body twice.
				const providerReset = await resolveProviderResetTime(
					provider,
					rawResponse,
				);
				// Provenance travels with the deadline: the provider's inferred
				// flag only applies when its own value is what won. A real
				// `retry-after` header outranks it, and must keep its full wait.
				// Our own `default` fallback is never an upstream window (#506).
				const cooldown = extractCooldownUntilWithSource(
					rawResponse,
					account.id,
					usageCache.getRateLimitedUntil.bind(usageCache),
					providerReset.resetTime,
				);
				const reason: RateLimitReason = "model_fallback_429";
				// A reset we invented rather than one the upstream named: our own
				// `default` 60s probe cooldown, or a provider's own default when no
				// real header outranked it. Both exits below share this so the
				// account-wide bench and the model-scoped cooldown agree on
				// provenance, and so the model cooldown can defer to the store's
				// 5-minute fallback rather than the invented deadline.
				const resetIsInferred =
					!isExplicitUpstreamCooldown(cooldown.source) ||
					(cooldown.source === "provider" && providerReset.resetIsInferred);
				// Shared by both exits below so the account-wide bench and the
				// model-scoped cooldown cannot drift in the audit row they write.
				const saveNoFallback429AuditRow = () => {
					const responseTime = Date.now() - requestMeta.timestamp;
					const modelRewrite = isModelRewrite(
						requestMeta.originalModel,
						requestMeta.appliedModel,
					);
					ctx.asyncWriter.enqueue(() =>
						ctx.dbOps.saveRequest(
							crypto.randomUUID(),
							req.method,
							url.pathname,
							account.id,
							429,
							false,
							reason,
							responseTime,
							failoverAttempts,
							requestedModel ? { model: requestedModel } : undefined,
							requestMeta.agentUsed ?? undefined,
							apiKeyId ?? undefined,
							apiKeyName ?? undefined,
							requestMeta.project ?? null,
							undefined,
							requestMeta.comboName ?? null,
							modelRewrite ? (requestMeta.originalModel ?? null) : null,
							modelRewrite ? (requestMeta.appliedModel ?? null) : null,
							requestMeta.projectAttributionSource ?? null,
							requestMeta.agentAttributionSource ?? null,
							null,
							requestMeta.clientSessionId ?? null,
							gatewayHint.requestClass,
							gatewayHint.agentType,
							gatewayHint.prevToolDurations,
							gatewayHint.compaction,
							gatewayHint.contextCompacted,
						),
					);
				};

				// ── combo slot 429: model-scoped, NOT account-wide ──
				// A combo routes one request through ordered (account, model)
				// slots, so a 429 from ONE slot says nothing about the account's
				// other slots. When the combo definition proves this account
				// still has a different-model slot to route to, cool only the
				// (account, model) pair and fail over: benching the account
				// would also block that healthy slot (the CodeBuddy free
				// deepseek-v4.1-flash vs paid deepseek-v4.1-flash-sg incident).
				// `applyRateLimitCooldown` is deliberately NOT called here — no
				// consecutive_rate_limits bump, no RateLimitError, no
				// circuit-breaker failure, all correct for a model-scoped reason.
				if (
					requestedModel != null &&
					comboHasSiblingModel(requestMeta, account.id, requestedModel)
				) {
					markModelCooling(
						account.id,
						outgoing.model || mapModelName(requestedModel, account),
						resetIsInferred ? null : cooldown.until,
					);
					log.warn(
						`Account ${account.name} 429 on combo slot model "${requestedModel}" — model-scoped cooldown ${
							resetIsInferred
								? `for the store's ${DEFAULT_MODEL_COOLDOWN_TTL_MS / 60_000}min fallback TTL (no upstream reset named)`
								: `until ${new Date(cooldown.until).toISOString()}`
						} (account NOT benched: it has another combo slot with a different model)`,
					);
					saveNoFallback429AuditRow();
					cancelDiscardedResponseBody(rawResponse);
					return null;
				}

				log.warn(
					`Account ${account.name} rate-limited (429), no model fallbacks — failing over to next account`,
				);
				applyRateLimitCooldown(
					account,
					{
						resetTime: cooldown.until,
						resetIsInferred,
						reason,
					},
					ctx,
				);
				saveNoFallback429AuditRow();
				cancelDiscardedResponseBody(rawResponse);
				return null;
			}
			return NOT_CLASSIFIED;
		};

		// ── codebuddy_gateway_rejection: 400 code 11128 from CodeBuddy's gateway ──
		// The flat {code, msg} body matches none of the model-unavailable
		// patterns below, so before this branch the 400 was forwarded to the
		// client as terminal — a combo's remaining slots (often a different
		// provider entirely) were never tried. Channel verification (observed
		// live 2026-10-29: "Illegal API invocation from an unapproved channel")
		// and first-message-shape rejections are both CodeBuddy-specific, so
		// failing over to the next account is always the right move. No bench:
		// the cause is upstream gateway policy that can clear on its own, and
		// benching would hide the failure behind an ever-growing cooldown.
		// The rejected attempt keeps its audit row (same saveRequest pattern as
		// the org_permission_denied path) so the pattern stays diagnosable from
		// the dashboard.
		const classifyCodeBuddyChannelRejection = async (
			response: Response,
			terminal: boolean,
		): Promise<UpstreamErrorClassification> => {
			if (provider.name !== "codebuddy" || response.status !== 400)
				return NOT_CLASSIFIED;
			// The reader clones internally only after the content-type gate
			// (issue #356); pass the response un-cloned.
			const rejection = await readCodeBuddyGatewayRejection(response);
			if (rejection === null) return NOT_CLASSIFIED;
			let requestedModel: string | null = null;
			if (effectiveBodyBuffer) requestedModel = effectiveBodyContext.getModel();
			// The gateway reuses 11128 for channel verification AND for
			// request-shape rejections, so the upstream msg is the only way
			// to tell a client-identity block from a malformed request in
			// the journal. Keep it in the log, not the audit row, so the
			// dashboard's error grouping stays stable. The shape fingerprint
			// answers the follow-up no payload can (rejected attempts store
			// none): which client requests does the gateway accept?
			log.warn(
				`codebuddy_gateway_rejection shape: ${requestShapeFingerprint(outgoing.bodyText)} system_suspects: ${systemSuspectScan(outgoing.bodyText)}`,
			);
			log.warn(
				`Account ${account.name} codebuddy_gateway_rejection (400 code ${rejection.code}${requestedModel ? `, model=${requestedModel}` : ""}) — ${rejection.msg}; failing over to next account`,
			);
			// The audit row stays real-traffic-only, same rationale as the
			// org_permission_denied path: a synthetic probe's rejection was
			// never a client-visible request.
			if (!isSyntheticInternal) {
				const responseTime = Date.now() - requestMeta.timestamp;
				const modelRewrite = isModelRewrite(
					requestMeta.originalModel,
					requestMeta.appliedModel,
				);
				ctx.asyncWriter.enqueue(() =>
					ctx.dbOps.saveRequest(
						crypto.randomUUID(),
						req.method,
						url.pathname,
						account.id,
						400,
						false,
						"codebuddy_gateway_rejection",
						responseTime,
						failoverAttempts,
						requestedModel ? { model: requestedModel } : undefined,
						requestMeta.agentUsed ?? undefined,
						apiKeyId ?? undefined,
						apiKeyName ?? undefined,
						requestMeta.project ?? null,
						undefined,
						requestMeta.comboName ?? null,
						modelRewrite ? (requestMeta.originalModel ?? null) : null,
						modelRewrite ? (requestMeta.appliedModel ?? null) : null,
						requestMeta.projectAttributionSource ?? null,
						requestMeta.agentAttributionSource ?? null,
						null,
						requestMeta.clientSessionId ?? null,
						gatewayHint.requestClass,
						gatewayHint.agentType,
						gatewayHint.prevToolDurations,
						gatewayHint.compaction,
						gatewayHint.contextCompacted,
					),
				);
			}
			if (terminal) {
				// Nothing left to fail over to in this attempt's own view, but the
				// caller may still have other accounts: hand it a replay instead
				// of discarding the explanation.
				//
				// The body is read NOW, bounded, rather than left on the
				// response for the replay to consume later (#273). The caller
				// may abandon the replay without ever invoking it — for example
				// handleProxyRequest throws its OAuth-expiry error before
				// reaching the replay — and an unread native body in that case
				// is exactly the leak class cancelDiscardedResponseBody exists
				// for. A gateway rejection is a small JSON envelope, so an
				// over-cap body is not a real rejection: it is discarded and
				// treated as an ordinary failover instead of being buffered.
				let terminalBody: string | null = null;
				try {
					terminalBody = await readBoundedBody(
						response.body,
						MAX_TERMINAL_REJECTION_BYTES,
					);
				} catch {
					terminalBody = null;
				}
				if (terminalBody === null) {
					cancelDiscardedResponseBody(response);
					return null;
				}
				const capturedStatus = response.status;
				const capturedStatusText = response.statusText;
				const capturedHeaders = new Headers(response.headers);
				// The replay is rebuilt from a string, not the original response,
				// so it misses the tags added further down the normal path (which
				// this branch returns before reaching). Restore the ones providers
				// read off the response: CodeBuddy's logModerationBlockIfPresent
				// takes the request id from this header, and processResponse
				// branches on the request path.
				capturedHeaders.set("x-better-ccflare-request-id", requestMeta.id);
				capturedHeaders.set("x-better-ccflare-request-path", requestMeta.path);
				const capturedModel = effectiveBodyContext.getModel();
				onTerminalRejection?.(async () => {
					const replayed = await provider.processResponse(
						new Response(terminalBody, {
							status: capturedStatus,
							statusText: capturedStatusText,
							headers: capturedHeaders,
						}),
						account,
						req.headers,
						drainAbortController,
						{ requestModel: capturedModel, providerState },
					);
					// The caller returns this to the client when every candidate
					// failed, and it never passes through proxyWithAccount's
					// decoration (the attempt returned null), so stamp it here.
					return replayed
						? withServedResponseHeaders(
								replayed,
								account.name,
								served.resolveModel?.() ?? capturedModel,
							)
						: replayed;
				});
				return null;
			}
			cancelDiscardedResponseBody(response);
			return null;
		};

		const codeBuddyRejectionOutcome = await classifyCodeBuddyChannelRejection(
			rawResponse,
			returnRateLimitedResponseOnExhaustion,
		);
		if (codeBuddyRejectionOutcome !== NOT_CLASSIFIED)
			return codeBuddyRejectionOutcome;

		// Whether THIS request actually carried image content — resolved lazily,
		// at most once, and shared by the first-response classification below and
		// the retried-response one in `classifyRetriedUpstreamResponse`.
		//
		// `isVisionUnsupportedError` reads only the upstream's wording, so without
		// this gate an unrelated 400 that happens to name a file, an attachment or
		// a modality would replay a text-only request across every account. But
		// walking the parsed body is O(messages x blocks) and this code sits on the
		// response path of EVERY request, 200s included — a long Claude Code
		// conversation would pay it per request for an image it never sent. So
		// callers test the classifier first (a status comparison for anything but
		// a JSON 400) and consult this only on a match.
		// See requestCarriesImageContent.
		let requestCarriesImagesResolved: boolean | null = null;
		const requestCarriesImages = () =>
			(requestCarriesImagesResolved ??=
				requestCarriesImageContent(effectiveBodyContext));

		/**
		 * Whether the model-cycling fallback below has re-issued this attempt
		 * against one of the account's OTHER configured models. Declared here,
		 * before the closure that reads it, because `classifyRetriedUpstreamResponse`
		 * is defined above that loop and invoked long after it.
		 *
		 * It exists to keep the vision cache honest. The cache key is the model the
		 * request ASKED for, so a refusal is only evidence about that key when the
		 * response being classified is a response to that model. After cycling, the
		 * response belongs to a fallback alias reached through a transient 429/404 on
		 * the requested one: recording it would sideline a route whose primary may
		 * read images perfectly well the moment that transient clears — a capability
		 * claim the evidence does not support, for up to a full TTL.
		 */
		let modelCycledTo = false;

		/**
		 * The classification chain as a retry response has to see it: every
		 * handler above, in the first-response order, minus the model-cycling
		 * fallback loop.
		 *
		 * The fallback loop is excluded on purpose. It exists to answer "the model
		 * this account was asked for is unavailable"; a model that the upstream
		 * accepted on the first attempt has not become unavailable because a
		 * retry was needed, and re-entering the loop here would re-issue the
		 * request against a second model on an account we are about to leave. For
		 * the same reason, when the account DOES have fallback models configured
		 * (`modelList.length > 1`) a retried 429 is left to the downstream
		 * handling it gets today rather than benched by `classifyNoFallback429`.
		 *
		 * `checkZai1305` is likewise not re-run: it is a body peek that rewrites a
		 * 200 into a synthetic 429, not a classification of an error the upstream
		 * reported, and the retry loops never fed it before.
		 *
		 * The debug dump of a 429's rate-limit headers is first-path-only for the
		 * same reason: it sits inside the fallback loop's guard rather than in a
		 * handler. A retried 429 is therefore classified identically but not
		 * logged — harmless, since the bench and the audit row both record it.
		 */
		const classifyRetriedUpstreamResponse = async (
			retried: Response,
		): Promise<UpstreamErrorClassification> => {
			const extraUsage = await classifyExtraUsageExhausted(retried);
			if (extraUsage !== NOT_CLASSIFIED) return extraUsage;

			const orgDenied = await classifyOrgPermissionDenied(retried);
			if (orgDenied !== NOT_CLASSIFIED) return orgDenied;

			const outOfCredits402 = await classifyOutOfCredits402(retried);
			if (outOfCredits402 !== NOT_CLASSIFIED) return outOfCredits402;

			const codeBuddyRejected = await classifyCodeBuddyChannelRejection(
				retried,
				returnRateLimitedResponseOnExhaustion,
			);
			if (codeBuddyRejected !== NOT_CLASSIFIED) return codeBuddyRejected;

			// An in-place retry can reject image input just as the first attempt
			// did (a 429 that later answers 400, say). The first-pass short-circuit
			// only covers the initial response, so without this the retried 400
			// falls through to `processProxyResponse` and reaches the client
			// instead of the next account / combo slot. Checked before the
			// `status !== 429` narrowing below, which exists for the 429-only
			// handlers and would discard it.
			// Classifier first: for anything but a JSON 400 it is a status
			// comparison, whereas the gate walks the parsed request body.
			if ((await isVisionUnsupportedError(retried)) && requestCarriesImages()) {
				log.warn(
					`Account ${account.name} rejected image input on an in-place retry — failing over to next model/account`,
				);
				// Second confirmed-rejection site: an in-place retry can refuse the
				// image just as the first attempt did, and its `return null` fails
				// over exactly the same way, so it has to teach the cache too —
				// otherwise a pair that only ever refuses on the retried response
				// would be re-probed on every image request forever. Same key as the
				// first-response site: the retry replays the same body against the
				// same account and the same requested model, so it is the same
				// (account, model) capability question — unless the model-cycling
				// fallback had already swapped that model out, in which case the
				// refusal is a fallback alias's and says nothing about the key. See
				// `modelCycledTo`.
				//
				// `visionRejected` is guarded by `modelCycledTo` and by nothing
				// else, matching the first-response site: it is first-hand evidence
				// about THIS request, which asked under its own routing, so it
				// counts toward this request's verdict whatever the body carried.
				// A cycled alias's refusal is the one thing that must not count —
				// it is not evidence about the requested pair, and leaving the flag
				// unset makes this attempt read as "capability unknown", which keeps
				// the request retryable instead of answering a permanent 400 on the
				// strength of an alias's opinion.
				//
				// The CACHE write is the half that `visionRoutingUnrepresentedInKey`
				// gates, and only that half: a refusal under a client-supplied
				// `provider` says nothing about the bare (account, model) pair, so
				// recording it would suppress a different provider's route on every
				// later request for a whole TTL. Suppressing the flag too — the bug
				// this replaces — cost the opposite error: a confirmed refusal on an
				// in-place retry under a client `provider` left the route counted as
				// unknown, so a request every eligible route had refused still
				// answered a retryable 503.
				if (!modelCycledTo) {
					requestMeta.visionRejected = true;
					if (!visionRoutingUnrepresentedInKey) {
						markVisionUnsupported(account.id, visionKeyModel);
					}
				}
				// Drain the response being abandoned: the `retried` argument, not the
				// outer `response` binding it aliases at today's only call site. The
				// classifier read a clone, so this body is still unread, and draining
				// any other object would leave it holding native memory (#273).
				cancelDiscardedResponseBody(retried);
				return null;
			}

			// Everything below lived under `isModelUnavailableError`, which is
			// unconditionally true for a 429 and only reachable for 404/400
			// otherwise — and 404/400 is the fallback loop's business, not ours.
			if (retried.status !== 429) return NOT_CLASSIFIED;

			let requestedModel: string | null = null;
			if (effectiveBodyBuffer) requestedModel = effectiveBodyContext.getModel();

			const outOfCredits = await classifyOutOfCredits429(
				retried,
				requestedModel,
			);
			if (outOfCredits !== NOT_CLASSIFIED) return outOfCredits;

			// A body with no model diverges from the first path, which skips the
			// `if (requestedModel)` block and lands on the "All models exhausted"
			// bench (`all_models_exhausted_429`) while this leaves the response to
			// the generic `processProxyResponse` bench. Deliberate, and the same
			// narrowing as the `modelList.length > 1` exclusion below: the
			// first-path bench is the fallback loop's terminal state, and the loop
			// is not re-entered here. Practically unreachable anyway — /v1/messages
			// rejects a body without `model`.
			if (!requestedModel) return NOT_CLASSIFIED;
			if (isRetryable429(retried, isClaudeProvider)) {
				return classifyNoFallback429(retried, requestedModel);
			}
			const modelList = getModelList(requestedModel, account);
			if (modelList && modelList.length > 1) return NOT_CLASSIFIED;
			return classifyNoFallback429(retried, requestedModel);
		};

		const extraUsageOutcome = await classifyExtraUsageExhausted(rawResponse);
		if (extraUsageOutcome !== NOT_CLASSIFIED) return extraUsageOutcome;

		// Check for ZAI 1305 overloaded error in SSE stream and retry/fallback
		rawResponse = await checkZai1305(
			rawResponse,
			account,
			outgoing.request,
			log,
		);

		const orgPermissionOutcome = await classifyOrgPermissionDenied(rawResponse);
		if (orgPermissionOutcome !== NOT_CLASSIFIED) return orgPermissionOutcome;

		const outOfCredits402Outcome = await classifyOutOfCredits402(rawResponse);
		if (outOfCredits402Outcome !== NOT_CLASSIFIED)
			return outOfCredits402Outcome;

		// On model unavailable / rate-limited: cycle through the model list for
		// this account. getModelList returns [primary, ...fallbacks] merged from
		// model_mappings arrays and legacy model_fallbacks. We already tried index 0
		// (the primary), so start at index 1.
		let zai1305AlreadyChecked = false;

		// A substitute model that is too small is not the client's concern while
		// another candidate may hold the request. The requested model's own
		// overflow error is, so that one is forwarded.
		if (
			modelOverride &&
			!isSameModel(modelOverride, requestBodyContext?.getModel() ?? "")
		) {
			const overflow = await readContextOverflowMessage(rawResponse);
			if (overflow !== null) {
				log.warn(
					`Account ${account.name} (model=${modelOverride}) cannot hold this request, failing over to next model/account: ${overflow}`,
				);
				requestMeta.contextOverflow = overflow;
				cancelDiscardedResponseBody(rawResponse);
				return null;
			}
		}

		// The request carried images and this model cannot read them. Classified
		// separately from `isModelUnavailableError`: that predicate answers only
		// for 429s and model-not-found 400/404s, so an image rejection matches
		// neither and would otherwise be forwarded to the client. The flag is
		// consumed below to reach the same model/slot fallback a rate-limited
		// model gets, so the next combo slot / account is tried and this one is
		// not benched.
		//
		// Gated on the request actually carrying image content: the matcher reads
		// the upstream's wording only, so a text-only request whose 400 happens to
		// name a file, an attachment or a modality would otherwise be replayed
		// across every account. The classifier is tested first — a status
		// comparison for anything but a JSON 400 — so the gate's walk of the
		// parsed request body runs only on a match, never on the text-only
		// majority and never on a 200.
		const visionUnsupported =
			(await isVisionUnsupportedError(rawResponse)) && requestCarriesImages();
		if (visionUnsupported) {
			let rejectedModel: string | null = null;
			if (effectiveBodyBuffer) rejectedModel = effectiveBodyContext.getModel();
			log.warn(
				`Account ${account.name}${rejectedModel ? ` (model=${rejectedModel})` : ""} ` +
					`rejected image input — failing over to next model/account`,
			);
			// Learn the refusal: this is the first of the two confirmed-rejection
			// sites to run (the other is `classifyRetriedUpstreamResponse` above,
			// which only sees a response that needed an in-place retry), and both end
			// in the `return null` that fails the image over to the next slot /
			// account. Recording the pair here is what lets routing skip it on the
			// NEXT image request instead of paying the same round-trip — body
			// uploaded, 400 read, response drained — every time. Keyed on
			// `visionKeyModel`, not on `rejectedModel` above: the log wants the
			// stripped model that actually went upstream, the cache wants the
			// string the skip site computes.
			//
			// Also stamp the per-attempt signal the caller loop reads back: this
			// site always answers for the model that was asked for (the
			// model-cycling fallback runs later), so it needs none of the
			// `modelCycledTo` guard the retried-response site above carries.
			//
			// `visionRejected` is stamped unconditionally — the refusal happened
			// under THIS request's own routing, so it is first-hand evidence for
			// this request's verdict whatever the body carried. The cache write
			// is not: an entry keyed on the bare pair would suppress a different
			// provider's route on every later request for a whole TTL. See
			// `visionRoutingUnrepresentedInKey`.
			requestMeta.visionRejected = true;
			if (!visionRoutingUnrepresentedInKey) {
				markVisionUnsupported(account.id, visionKeyModel);
			}
		}

		// Windowless errors fail over immediately even when this account has a
		// model fallback list. A fallback success says nothing about the failed pair.
		if (isRetryable429(rawResponse, isClaudeProvider)) {
			const windowlessOutcome = await classifyNoFallback429(
				rawResponse,
				effectiveBodyContext.getModel(),
			);
			if (windowlessOutcome !== NOT_CLASSIFIED) return windowlessOutcome;
		}

		if (visionUnsupported || (await isModelUnavailableError(rawResponse))) {
			// Log 429 response headers for debugging upstream rate-limit info
			if (rawResponse.status === 429) {
				const rlHeaders: Record<string, string> = {};
				rawResponse.headers.forEach((v, k) => {
					const lk = k.toLowerCase();
					if (
						lk.includes("rate") ||
						lk.includes("retry") ||
						lk.includes("limit") ||
						lk.includes("reset") ||
						lk.includes("x-") ||
						lk.includes("quota")
					) {
						rlHeaders[k] = v;
					}
				});
				log.debug(
					`Account ${account.name} received 429 — headers: ${JSON.stringify(rlHeaders)}`,
				);
			}
			let requestedModel: string | null = null;
			if (effectiveBodyBuffer) requestedModel = effectiveBodyContext.getModel();

			// Quota classification reads response headers; an image rejection is a
			// 400 with no rate-limit metadata, so skip it rather than risk a
			// misclassification, and go straight to the fallback decision below.
			if (!visionUnsupported) {
				const outOfCreditsOutcome = await classifyOutOfCredits429(
					rawResponse,
					requestedModel,
				);
				if (outOfCreditsOutcome !== NOT_CLASSIFIED) return outOfCreditsOutcome;
			}

			// An image rejection always fails over to the next account / combo
			// slot. Unlike model-not-found, there is no model-list cycling to try
			// here: the model list is per-account and re-trying the same gateway
			// with a different alias of the same model would just be rejected
			// again, and `classifyNoFallback429` below would forward the 400 and
			// end the request. This covers both shapes — no model on the body, and
			// an account whose model list has a single entry (the alias case,
			// where `modelList.length <= 1` still holds).
			//
			// The classifier read a clone, so this response's body is still unread;
			// drain it before abandoning it (#273 / #382), as every other
			// discard-then-fail-over site does.
			if (visionUnsupported) {
				cancelDiscardedResponseBody(rawResponse);
				return null;
			}

			if (requestedModel) {
				const modelList = getModelList(requestedModel, account);
				if (!modelList || modelList.length <= 1) {
					// No fallback models configured — fail over to the next account.
					// 429s should never be forwarded to the client when other
					// accounts are available; only genuine model-not-found
					// errors (404/400) warrant returning the upstream response.
					const noFallback429Outcome = await classifyNoFallback429(
						rawResponse,
						requestedModel,
					);
					if (noFallback429Outcome !== NOT_CLASSIFIED)
						return noFallback429Outcome;
					// Model-not-found (404/400) is forwarded to the client so it can
					// surface the real error. Strip content-encoding/content-length
					// first: Bun's fetch already decompressed the body, so leaving the
					// upstream `content-encoding: gzip` header makes the client try to
					// gunzip plaintext → "Decompression error: ZlibError".
					return withSanitizedProxyHeaders(rawResponse);
				}

				for (let i = 1; i < modelList.length; i++) {
					const nextModel = modelList[i];
					log.info(
						`Model '${modelList[i - 1]}' unavailable/rate-limited on account ${account.name}, ` +
							`retrying with: ${nextModel} (${i}/${modelList.length - 1})`,
					);

					// Patch the original request body with the next model name, then let
					// transformRequestBody handle format conversion (e.g. Anthropic→OpenAI).
					// After that, re-patch the model name because transformRequestBody calls
					// mapModelName internally which remaps non-Claude names back to the primary
					// model (no family match → sonnet fallback). We always want nextModel to
					// reach the upstream provider verbatim.
					//
					// Routing is PER LIST ENTRY: an entry may carry a ` {...}` suffix
					// pinning upstream providers for THAT model. The model is sent
					// stripped, and body.provider becomes this entry's routing — or is
					// removed when the entry has none. Leaving the previous entry's
					// pin in place would send the new model to the old model's
					// provider.
					const nextSplit = splitModelRouting(nextModel);
					const nextBareModel = nextSplit.model;
					// The allowlist has to gate fallback entries too. A key pinned to an
					// exact model id would otherwise be served a different model from
					// this account's fallback list the moment the primary 429s. The
					// primary (index 0 / the slot override) was already authorized by
					// the caller, so this deliberately starts at the first fallback.
					// A skipped entry mutates nothing: `rawResponse` still belongs to
					// the previous attempt, so if every entry is skipped the loop falls
					// through to the post-loop exhaustion path and fails over to the
					// next account exactly as an exhausted list does.
					if (!isModelAllowedForApiKey(nextBareModel, keyRestrictions)) {
						log.info(
							`Skipping fallback model '${nextBareModel}' on account ${account.name}: not permitted for this API key`,
						);
						continue;
					}
					const patchedContext = patchModelAndRouting(
						effectiveBodyContext,
						nextBareModel,
						nextSplit.routing,
						slotRouting,
						accountSupportsRouting,
					);
					const patchedBody = patchedContext?.getBuffer() ?? null;
					if (!patchedBody) {
						log.warn("Failed to patch request body for model retry");
						break;
					}

					// The client's reasoning effort as it entered the transform (the
					// internal `reasoning.effort` carrier), read from the pre-transform
					// body. The transform clamps it against the model MAPPING produces,
					// but the re-patch below sends `nextBareModel`, so the effort is
					// re-resolved from this original value against that model. A
					// client-native `output_config.effort` is passed through verbatim
					// by the Anthropic-shaped transform and must stay untouched; every
					// other transform converts it like `reasoning.effort` (see
					// readClientReasoningEffort), so there it is the original value.
					const preTransformBody = patchedContext?.getParsedJson() as
						| Record<string, unknown>
						| null
						| undefined;
					const preReasoning = preTransformBody?.reasoning;
					const carrierEffort =
						preReasoning &&
						typeof preReasoning === "object" &&
						!Array.isArray(preReasoning)
							? (preReasoning as Record<string, unknown>).effort
							: undefined;
					const preOutputConfig = preTransformBody?.output_config;
					const clientSentNativeOutputEffort =
						!!preOutputConfig &&
						typeof preOutputConfig === "object" &&
						!Array.isArray(preOutputConfig) &&
						(preOutputConfig as Record<string, unknown>).effort !== undefined;
					const fallbackEffortTarget =
						provider.reasoningEffortTarget?.(account);

					const retryRequestInit: RequestInit & { duplex?: "half" } = {
						method: req.method,
						headers,
						body: new Uint8Array(patchedBody),
						duplex: "half",
						signal: req.signal,
					};

					const retryProviderRequest = new Request(targetUrl, retryRequestInit);
					let retryTransformedRequest =
						await transformRequestForAccount(retryProviderRequest);

					// Re-patch model after transformRequestBody — the provider's conversion
					// (e.g. convertAnthropicRequestToOpenAI) calls mapModelName which can
					// remap nextModel back to the primary model if it has no Claude family
					// pattern. Force nextModel into the final request body.
					//
					// The body text is kept because it is what an in-place retry has to
					// replay: before this, the loop recorded only `nextModel` and a
					// following 5xx/529 retry re-sent the model the upstream had just
					// declared unavailable.
					let retryTransformedBodyText: string | undefined;
					try {
						retryTransformedBodyText = await retryTransformedRequest
							.clone()
							.text();
					} catch (err) {
						log.warn("Failed to buffer the model-fallback retry body:", err);
					}
					if (retryTransformedBodyText !== undefined) {
						try {
							const transformedBody = JSON.parse(retryTransformedBodyText);
							// Anthropic-shaped transforms (OpenRouter's included, whose
							// effort target is `reasoning`) pass a client-native
							// `output_config.effort` through verbatim, so it is still on
							// the outbound body. Any other transform converted it, and
							// then it is the client's original effort.
							const outboundOutputConfig = transformedBody.output_config;
							const nativeEffortPassesThrough =
								clientSentNativeOutputEffort &&
								!!outboundOutputConfig &&
								typeof outboundOutputConfig === "object" &&
								!Array.isArray(outboundOutputConfig) &&
								outboundOutputConfig.effort !== undefined;
							const originalEffort =
								carrierEffort ??
								(nativeEffortPassesThrough
									? undefined
									: readClientReasoningEffort(preTransformBody));
							const routingChanged = applyModelAndRouting(
								transformedBody,
								nextBareModel,
								nextSplit.routing,
								slotRouting,
								accountSupportsRouting,
							);
							// Always re-clamp, even when the re-patch changed nothing: the
							// transform may have clamped against a different (mapped)
							// model while the body already names `nextBareModel`.
							let effortChanged = false;
							try {
								effortChanged = reclampReasoningEffort(
									transformedBody,
									nextBareModel,
									originalEffort,
									{ preserveOutputConfigEffort: clientSentNativeOutputEffort },
								);
							} catch (err) {
								// The transform already validated the effort; keep the
								// transformed value rather than dropping the re-patch.
								log.warn(
									"Failed to re-clamp reasoning effort for model fallback:",
									err,
								);
							}
							// The transform clamps against the model the ACCOUNT MAPPING
							// produced, which may reject the parameter outright (e.g. a
							// Haiku 4.5 mapping): the field then never reached the body,
							// and the re-clamp above can only rewrite an existing one.
							// Put the client's effort back in the provider's native shape
							// for the model actually sent. A client-native
							// `output_config.effort` is still on the body (the transform
							// passes it through verbatim), so its "already present" check
							// no-ops there — same guarantee as preserveOutputConfigEffort.
							if (originalEffort !== undefined) {
								const effortTarget = fallbackEffortTarget;
								if (effortTarget) {
									try {
										// OR, not assign: the re-clamp above may already have
										// changed the body, and its change must still trigger
										// the rebuild when the restore is a no-op.
										effortChanged ||= restoreReasoningEffort(
											transformedBody,
											effortTarget,
											originalEffort,
											nextBareModel,
										);
									} catch (err) {
										log.warn(
											"Failed to restore reasoning effort for model fallback:",
											err,
										);
									}
								}
							}
							// The fallback pair may already be a known rejector (learned
							// from an earlier request): strip up front instead of
							// spending the failed round trip the recovery exists to
							// avoid. Skipped when the client's native effort is passed
							// through verbatim (Anthropic-shaped upstreams).
							if (
								!nativeEffortPassesThrough &&
								reasoningFieldRejectors.has(
									reasoningFieldRejectorKey(account.id, nextBareModel),
								) &&
								stripReasoningEffortFields(transformedBody)
							) {
								effortChanged = true;
							}
							if (routingChanged || effortChanged) {
								const repatchedBodyText = JSON.stringify(transformedBody);
								const repatchedHeaders = new Headers(
									retryTransformedRequest.headers,
								);
								retryTransformedRequest = new Request(
									retryTransformedRequest.url,
									{
										method: retryTransformedRequest.method,
										headers: repatchedHeaders,
										body: repatchedBodyText,
										// A URL-based rebuild drops the signal — carry it over.
										signal: req.signal,
									},
								);
								retryTransformedBodyText = repatchedBodyText;
							}
						} catch {
							// If re-patching fails, proceed with the transformed request as-is
						}
					}

					cancelDiscardedResponseBody(rawResponse);
					rawResponse = isSyntheticProviderResponse(retryTransformedRequest)
						? materializeSyntheticResponse(retryTransformedRequest)
						: await forwardUpstream(retryTransformedRequest);
					if (retryTransformedBodyText === undefined) {
						// Body unreadable — unreachable for a buffer-backed Request.
						// Record the model and leave the replay on the previous request
						// rather than pairing this URL and headers with a body we do not
						// have.
						//
						// `model` is attribution-only in this branch, and deliberately
						// still `nextBareModel`: `rawResponse` above came from
						// `retryTransformedRequest`, so `nextBareModel` is the model that
						// actually produced the response `processResponse` is about to
						// read `requestModel` for. Recording it unconditionally is also
						// what the pre-descriptor `responseModelFallback = nextModel`
						// did, so response metadata is unchanged. The cost is that a
						// replay from here re-sends the PREVIOUS model's body under the
						// next model's name — still better than replaying a body that
						// was never read.
						adoptOutgoingRequest(
							outgoing.request,
							outgoing.bodyText,
							nextBareModel,
						);
					} else {
						adoptOutgoingRequest(
							retryTransformedRequest,
							retryTransformedBodyText,
							nextBareModel,
						);
					}
					// From here on, every response belongs to `nextModel`, not to the
					// model the request asked for. See `modelCycledTo`.
					modelCycledTo = true;

					// The fallback model can reject the effort field just as the
					// primary could (strict schema, 422/400). The first-response
					// recovery never saw this response, so run it here, keyed on the
					// fallback model the response belongs to, and let it re-issue the
					// adopted request with the field stripped. Runs before
					// checkZai1305 so that peek reads the response the client will
					// actually get, and adopts its own request/body when it retries.
					rawResponse = await recoverRejectedReasoningField(
						rawResponse,
						nextBareModel,
					);

					rawResponse = await checkZai1305(
						rawResponse,
						account,
						retryTransformedRequest,
						log,
					);
					zai1305AlreadyChecked = true;
					if (isRetryable429(rawResponse, isClaudeProvider)) {
						const windowlessOutcome = await classifyNoFallback429(
							rawResponse,
							outgoing.model,
						);
						if (windowlessOutcome !== NOT_CLASSIFIED) return windowlessOutcome;
					}
					if (!(await isModelUnavailableError(rawResponse.clone()))) {
						break; // Success — stop cycling
					}
				}
			}

			// If still unavailable/rate-limited after exhausting the model list,
			// failover to the next account. OpenAI-compatible providers never set
			// isRateLimited:true in parseRateLimit, so we must handle it here.
			// Skip the peek if the model-cycling loop above already classified
			// this exact rawResponse via its own checkZai1305 call — re-peeking
			// would add up to another SSE_PEEK_TIMEOUT_MS of latency and drain
			// an already-drained clone for nothing.
			if (!zai1305AlreadyChecked) {
				rawResponse = await checkZai1305(
					rawResponse,
					account,
					outgoing.request,
					log,
				);
			}
			if (await isModelUnavailableError(rawResponse)) {
				log.warn(
					`All models exhausted on account ${account.name}, failing over to next account`,
				);
				// Mark account rate-limited for 1 hour so that isAccountAvailable()
				// excludes it from future requests until the cooldown expires.
				// Without this write the DB state stays stale (rate_limited_until = null)
				// and the same account is retried on every subsequent request.
				// Only fire for genuine rate-limit responses (429); model-not-found
				// (404/400) is a configuration issue, not account exhaustion.
				if (rawResponse.status === 429) {
					// Same keepalive-skip as the no-fallback path above: synthetic
					// keepalive bursts can trip Anthropic's per-IP limit even when
					// individual accounts are healthy.
					const isKeepalive = isInternalProbe(req.headers, ctx, "keepalive");
					if (isKeepalive) {
						log.warn(
							`Keepalive replay for ${account.name} got 429 (post-model-list) — skipping cooldown`,
						);
					} else {
						// Same precedence as the no-fallback 429 above: the window
						// the provider parsed off this response beats the usage-API
						// marker and the 60s default.
						const providerReset = await resolveProviderResetTime(
							provider,
							rawResponse,
						);
						// Same provenance rule as the no-fallback path above.
						const cooldown = extractCooldownUntilWithSource(
							rawResponse,
							account.id,
							usageCache.getRateLimitedUntil.bind(usageCache),
							providerReset.resetTime,
						);
						const reason: RateLimitReason = "all_models_exhausted_429";
						applyRateLimitCooldown(
							account,
							{
								resetTime: cooldown.until,
								resetIsInferred:
									!isExplicitUpstreamCooldown(cooldown.source) ||
									(cooldown.source === "provider" &&
										providerReset.resetIsInferred),
								reason,
							},
							ctx,
						);
						const responseTime = Date.now() - requestMeta.timestamp;
						const modelRewrite = isModelRewrite(
							requestMeta.originalModel,
							requestMeta.appliedModel,
						);
						ctx.asyncWriter.enqueue(() =>
							ctx.dbOps.saveRequest(
								crypto.randomUUID(),
								req.method,
								url.pathname,
								account.id,
								429,
								false,
								reason,
								responseTime,
								failoverAttempts,
								requestedModel ? { model: requestedModel } : undefined,
								requestMeta.agentUsed ?? undefined,
								apiKeyId ?? undefined,
								apiKeyName ?? undefined,
								requestMeta.project ?? null,
								undefined,
								requestMeta.comboName ?? null,
								modelRewrite ? (requestMeta.originalModel ?? null) : null,
								modelRewrite ? (requestMeta.appliedModel ?? null) : null,
								requestMeta.projectAttributionSource ?? null,
								requestMeta.agentAttributionSource ?? null,
								null,
								requestMeta.clientSessionId ?? null,
								gatewayHint.requestClass,
								gatewayHint.agentType,
								gatewayHint.prevToolDurations,
								gatewayHint.compaction,
								gatewayHint.contextCompacted,
							),
						);
					}
				}
				cancelDiscardedResponseBody(rawResponse);
				return null;
			}

			// A model-fallback retry can answer 402 even though the primary did not
			// (it was 404/429, say). That response left the cycling loop and reaches
			// here, past the first-response check and without setting
			// `retriedInPlace`, so it would otherwise be forwarded to the client
			// instead of failing over. Same classification as a primary 402: record
			// the reason, do not bench, fail over.
			const fallbackOutOfCredits402 =
				await classifyOutOfCredits402(rawResponse);
			if (fallbackOutOfCredits402 !== NOT_CLASSIFIED)
				return fallbackOutOfCredits402;
		}

		// Inject request metadata into response headers so providers can read
		// stream intent and request ID without needing the original request object.
		const responseHeaders = new Headers(rawResponse.headers);
		responseHeaders.set("x-better-ccflare-request-id", requestMeta.id);
		const internalRequestStream = outgoing.request.headers.get(
			"x-better-ccflare-request-stream",
		);
		if (internalRequestStream === "true" || internalRequestStream === "false") {
			responseHeaders.set(
				"x-better-ccflare-request-stream",
				internalRequestStream,
			);
		}
		const internalCustomTools = outgoing.request.headers.get(
			"x-better-ccflare-codex-custom-tools",
		);
		if (internalCustomTools === "true" || internalCustomTools === "false") {
			responseHeaders.set(
				"x-better-ccflare-codex-custom-tools",
				internalCustomTools,
			);
		}
		const internalNativeResponses = outgoing.request.headers.get(
			"x-better-ccflare-native-responses",
		);
		if (
			internalNativeResponses === "true" ||
			internalNativeResponses === "false"
		) {
			responseHeaders.set(
				"x-better-ccflare-native-responses",
				internalNativeResponses,
			);
		}
		// Inject the original request path so providers can identify the
		// response type (e.g. /v1/models vs /v1/messages) in processResponse
		// without needing the original request object.
		responseHeaders.set("x-better-ccflare-request-path", requestMeta.path);
		const taggedRawResponse = new Response(rawResponse.body, {
			status: rawResponse.status,
			statusText: rawResponse.statusText,
			headers: responseHeaders,
		});

		// Process response (transform format, sanitize headers, etc.) using account-specific provider
		let response = await provider.processResponse(
			taggedRawResponse,
			account,
			req.headers,
			drainAbortController,
			{ requestModel: outgoing.model || null, providerState },
		);

		// Failover to next account on upstream 401 — credentials are invalid/expired
		if (response.status === 401) {
			log.warn(
				`Authentication failed (401) for account ${account.name}, failing over to next account`,
			);
			cancelDiscardedResponseBody(response);
			return null;
		}

		// Re-issues this request on the same account, once. Shared by the 529
		// overload retry loop and the transient-5xx retry loop below so the two
		// cannot drift apart — every metadata detail here was a bug fixed once
		// already and must not be re-derived per call site.
		const reissueRequestInPlace = async (): Promise<Response> => {
			// Rebuild from the buffered body text instead of a pre-cloned
			// Request — an unread clone branch retains its native buffer (#382).
			const retryRequest = new Request(outgoing.request.url, {
				method: outgoing.request.method,
				headers: outgoing.request.headers,
				body: outgoing.bodyText || undefined,
				signal: req.signal,
			});
			const retryRaw = isSyntheticProviderResponse(retryRequest)
				? materializeSyntheticResponse(retryRequest)
				: await forwardUpstream(retryRequest);

			// Mirror the first response's metadata tagging: providers read
			// stream intent / custom-tool state from these headers, and the
			// map fallback behind them has a 30s TTL a long backoff can
			// outlive — the request ID alone is not enough.
			const retryTaggedHeaders = new Headers(retryRaw.headers);
			retryTaggedHeaders.set("x-better-ccflare-request-id", requestMeta.id);
			for (const forwarded of [
				"x-better-ccflare-request-stream",
				"x-better-ccflare-codex-custom-tools",
				"x-better-ccflare-native-responses",
			]) {
				const value = outgoing.request.headers.get(forwarded);
				if (value === "true" || value === "false") {
					retryTaggedHeaders.set(forwarded, value);
				}
			}
			retryTaggedHeaders.set("x-better-ccflare-request-path", requestMeta.path);
			const retryTaggedRaw = new Response(retryRaw.body, {
				status: retryRaw.status,
				statusText: retryRaw.statusText,
				headers: retryTaggedHeaders,
			});
			return provider.processResponse(
				retryTaggedRaw,
				account,
				req.headers,
				drainAbortController,
				{ requestModel: outgoing.model || null, providerState },
			);
		};

		// True once either in-place retry loop has replaced `response` with the
		// response a retry produced. The upstream-error classification chain ran
		// on the FIRST response only, so a retry that answers 403/429 still has to
		// be put through it — see the reclassification after the loops.
		let retriedInPlace = false;

		// In-place retry for reset-less 529 (overloaded_error) — bounded attempts with
		// full-jitter exponential backoff before applying account cooldown. This prevents
		// all accounts cooling simultaneously under concurrency spikes. Skipped for
		// synthetic (keepalive / auto-refresh) requests to avoid loop amplification.
		if (response.status === 529 && !isSyntheticInternal) {
			// No clone: parseRateLimit is synchronous (providers/types.ts) and
			// reads only headers and status, so it cannot touch the body. Cloning
			// here teed the body into a second stream that nothing ever read or
			// disposed of — one orphan per 529, plus one per in-place retry
			// below. See issue #354.
			const rlInfo = provider.parseRateLimit(response);
			// Do NOT gate on rlInfo.isRateLimited: ZaiProvider.parseRateLimit
			// returns isRateLimited only for 429, so on a 529 it always answers
			// false and this whole branch was dead for zai accounts — the very
			// overload case it exists for. We are already inside `status === 529`;
			// resetTime alone decides in-place retry vs. cooldown.
			if (!rlInfo.resetTime) {
				const retryCfg = getOverloadRetryConfig();
				if (retryCfg.enabled && retryCfg.maxAttempts > 1) {
					for (let attempt = 1; attempt < retryCfg.maxAttempts; attempt++) {
						// Full-jitter backoff: sleep in [0, min(base * 2^attempt, max)]
						const cap = Math.min(
							retryCfg.baseMs * 2 ** attempt,
							retryCfg.maxMs,
						);
						const delayMs = Math.random() * cap;
						await new Promise<void>((resolve) => setTimeout(resolve, delayMs));

						log.info(
							`Account ${account.name}: in-place retry ${attempt}/${retryCfg.maxAttempts - 1} after ${Math.round(delayMs)}ms for 529 overloaded_error`,
						);

						// Drain BEFORE re-issuing, not after: the decision to retry
						// has already made this body dead, and a re-issue that
						// rejects (connection reset on the second call is the
						// common one) unwinds straight to the outer catch, which
						// fails over without ever reaching a drain placed after
						// the await. That left the whole 529 body holding its
						// off-heap backing store until GC — issue #273.
						cancelDiscardedResponseBody(response);
						const retryResponse = await reissueRequestInPlace();
						response = retryResponse;
						retriedInPlace = true;

						// If credentials expired mid-retry, break out and let the 401
						// failover guard below handle it (return null → try next account).
						if (retryResponse.status === 401) {
							break;
						}

						if (retryResponse.status !== 529) {
							log.info(
								`Account ${account.name}: 529 resolved on retry ${attempt} (status ${retryResponse.status})`,
							);
							break;
						}

						// Header-only read, see the note on the first parseRateLimit
						// call above — the retry response must not be teed either.
						const retryRlInfo = provider.parseRateLimit(retryResponse);
						// Same reason as the entry guard above: isRateLimited is
						// always false here for zai, so this broke out after a
						// single retry and silently capped the budget at 1.
						// Status is known to be 529 here — only a reset hint stops us.
						if (retryRlInfo.resetTime) {
							// Got a reset hint on retry — stop; let processProxyResponse apply cooldown
							break;
						}
					}
					if (response.status === 529) {
						log.warn(
							`Account ${account.name}: all ${retryCfg.maxAttempts - 1} in-place 529 retries exhausted, applying cooldown and failing over`,
						);
					}
				}
			}
		}

		// Transient upstream server error (500/502/503/504) — retry once in place,
		// then bench the account briefly and fail over. Production (2026-09-13):
		// Anthropic returned 500 for one organization after 36-60s of processing,
		// four times in 20 minutes, while a sibling account served the same
		// traffic normally. Every one was forwarded straight to the client with
		// failover_attempts=0, and because the session strategy pins a session to
		// one account, every session of that operator kept landing on the broken
		// org until they paused the account by hand.
		//
		// Status precedes the body, so nothing has reached the client yet: this
		// is safe for streaming and non-streaming requests alike. Skipped for
		// synthetic (keepalive / auto-refresh) requests, like the 529 path — a
		// probe must not amplify an upstream outage into extra traffic, and its
		// failure is not a client-visible request.
		//
		// BUDGET STACKING WITH THE 529 BLOCK ABOVE — the two loops have separate
		// budgets, not a shared counter, and only one order stacks:
		//
		//   529 → retry → 500: the 529 loop breaks on `status !== 529`, then this
		//     block enters with a full, fresh budget. At the defaults that is up
		//     to three upstream calls on one account (original + one 529 retry +
		//     one 5xx retry) before the bench and the failover.
		//   500 → retry → 529: this loop stops (529 is deliberately not a
		//     transient-5xx status), no 5xx bench is applied, and the 529 block
		//     cannot run again because it already did. The overload cooldown is
		//     applied downstream by processProxyResponse instead. Two calls, one
		//     budget.
		//
		// With N = CCFLARE_OVERLOAD_RETRY_MAX_ATTEMPTS the worst case in the first
		// order is 1 + (N-1) + (N-1) = 2N-1 upstream calls on one account, so
		// raising N grows that count linearly with a factor of two, and each
		// call can take as long as the slow 5xx that triggered it.
		// True once the block below has benched this account for a transient 5xx
		// AND fallen through instead of failing over (terminal candidate
		// account). Consumed by processProxyResponse, which must not re-classify
		// an already-classified server error as a quota rate limit.
		let terminalServerErrorBenched = false;
		if (
			isTransientServerErrorStatus(response.status) &&
			!isSyntheticInternal &&
			getServerErrorRetryEnabled()
		) {
			const retryCfg = getOverloadRetryConfig();
			let attemptsMade = 1;

			if (retryCfg.enabled && retryCfg.maxAttempts > 1) {
				for (let attempt = 1; attempt < retryCfg.maxAttempts; attempt++) {
					// `x-should-retry: false` is the upstream telling us the
					// response in hand is deterministic for this request.
					// Anthropic sends it on the 500s that a replay cannot fix;
					// re-issuing then just burns another 36-60s of upstream
					// processing before the same answer comes back.
					//
					// Re-read at the top of every iteration, not once before the
					// loop: with a budget above 2 (CCFLARE_OVERLOAD_RETRY_MAX_
					// ATTEMPTS >= 3) a retry response carrying the header has to
					// stop the loop too, not just the original response.
					if (response.headers.get("x-should-retry") === "false") break;

					// Full-jitter backoff, identical to the 529 loop: sleep in
					// [0, min(base * 2^attempt, max)].
					const cap = Math.min(retryCfg.baseMs * 2 ** attempt, retryCfg.maxMs);
					const delayMs = Math.random() * cap;
					await new Promise<void>((resolve) => setTimeout(resolve, delayMs));

					log.info(
						`Account ${account.name}: in-place retry ${attempt}/${retryCfg.maxAttempts - 1} after ${Math.round(delayMs)}ms for upstream ${response.status}`,
					);

					// Drain before the re-issue, for the reason spelled out in the
					// 529 loop above: a rejecting re-issue must not strand this
					// body. Only the body is consumed — the `x-should-retry`
					// header read at the top of the next iteration still works.
					cancelDiscardedResponseBody(response);
					const retryResponse = await reissueRequestInPlace();
					response = retryResponse;
					retriedInPlace = true;
					attemptsMade++;

					// A 401 mid-retry means the credentials died, not the upstream:
					// let the 401 guard below fail over without a server-error bench.
					if (retryResponse.status === 401) break;

					if (!isTransientServerErrorStatus(retryResponse.status)) {
						log.info(
							`Account ${account.name}: upstream server error resolved on retry ${attempt} (status ${retryResponse.status})`,
						);
						break;
					}
				}
			}

			if (isTransientServerErrorStatus(response.status)) {
				// A Retry-After shorter than the fixed bench is honored literally;
				// applyRateLimitCooldown clamps anything longer to the cooldown.
				const retryAfterUntil = parseRetryAfterUntil(response, Date.now());
				const reason: RateLimitReason = "upstream_5xx_server_error";
				applyRateLimitCooldown(
					account,
					retryAfterUntil != null
						? { reason, resetTime: retryAfterUntil }
						: { reason },
					ctx,
				);
				// Report the bench that was actually applied — the forward guard
				// in applyRateLimitCooldown keeps a longer active cooldown instead
				// of this one, and the log should say what is true.
				const benchMs = Math.max(
					0,
					(account.rate_limited_until ?? Date.now()) - Date.now(),
				);
				// On the last candidate account, fall through instead of failing
				// over: the account loop has nowhere left to go, and the client
				// learns more from the real upstream status than from a synthetic
				// pool_exhausted. Mirrors the terminal-529 handling below — the
				// bench still applies, and response-processor.ts deliberately does
				// not clear it on a 5xx.
				const isTerminalAttempt = returnRateLimitedResponseOnExhaustion;
				log.warn(
					`Account ${account.name}: upstream ${response.status} after ${attemptsMade} attempt(s), benching for ${benchMs} ms and ${
						isTerminalAttempt
							? "forwarding the upstream response (last candidate account)"
							: "failing over"
					}`,
				);

				if (!isTerminalAttempt) {
					// Audit row for the attempt that failed here. The whole block
					// already runs only for real traffic (`!isSyntheticInternal`
					// gates it above), so no second synthetic check is needed —
					// unlike the org_permission_denied branch, which benches
					// probes too and therefore guards its own row.
					//
					// Without this row the attempt disappears: the account that
					// picks the request up next writes the only history entry, and
					// it carries neither the 5xx status nor the seconds burned
					// here. That is exactly the data the 2026-09-13 incident was
					// diagnosed from.
					let requestedModel: string | null = null;
					if (effectiveBodyBuffer)
						requestedModel = effectiveBodyContext.getModel();
					const responseTime = Date.now() - requestMeta.timestamp;
					const modelRewrite = isModelRewrite(
						requestMeta.originalModel,
						requestMeta.appliedModel,
					);
					const failedStatus = response.status;
					ctx.asyncWriter.enqueue(() =>
						ctx.dbOps.saveRequest(
							crypto.randomUUID(),
							req.method,
							url.pathname,
							account.id,
							failedStatus,
							false,
							reason,
							responseTime,
							failoverAttempts,
							requestedModel ? { model: requestedModel } : undefined,
							requestMeta.agentUsed ?? undefined,
							apiKeyId ?? undefined,
							apiKeyName ?? undefined,
							requestMeta.project ?? null,
							undefined,
							requestMeta.comboName ?? null,
							modelRewrite ? (requestMeta.originalModel ?? null) : null,
							modelRewrite ? (requestMeta.appliedModel ?? null) : null,
							requestMeta.projectAttributionSource ?? null,
							requestMeta.agentAttributionSource ?? null,
							null,
							requestMeta.clientSessionId ?? null,
							gatewayHint.requestClass,
							gatewayHint.agentType,
							gatewayHint.prevToolDurations,
							gatewayHint.compaction,
							gatewayHint.contextCompacted,
						),
					);
					cancelDiscardedResponseBody(response);
					return null;
				}
				terminalServerErrorBenched = true;
			}
		}

		// Re-check 401 after an in-place retry — credentials might have been revoked
		// between the initial 529/5xx and a retry response. The guard above only
		// covered the initial response; a retry 401 would have updated `response` and
		// broken out of the loop, so we need to catch it here before forwarding to
		// the client.
		if (response.status === 401) {
			log.warn(
				`Authentication failed (401) on in-place retry for account ${account.name}, failing over to next account`,
			);
			cancelDiscardedResponseBody(response);
			return null;
		}

		// A retry can answer something the first attempt did not, and every
		// upstream-error classification in this function ran before the loops.
		// Without this, `500 → 403 permission_error` handed the client the 403
		// with the account unbenched and still first in the priority order,
		// while the identical 403 on the first attempt benched and failed over;
		// `500 → 429 out_of_credits` took a generic quota bench with a streak
		// bump instead of the model-scoped, bench-free handling it has earned.
		//
		// Statuses the loops themselves own are excluded by construction: a 5xx
		// or a 529 in hand here is a response the loop already gave up on, and
		// its own bench/cooldown is the classification. Nothing below can start
		// another retry loop either — every handler in the chain returns.
		if (
			retriedInPlace &&
			!isTransientServerErrorStatus(response.status) &&
			response.status !== 529
		) {
			const retryOutcome = await classifyRetriedUpstreamResponse(response);
			if (retryOutcome !== NOT_CLASSIFIED) {
				if (retryOutcome !== null) {
					// A classification that returns the response hands it to the
					// client directly, bypassing the three client-bound exits in
					// response-handler.ts that delete this header. On the first
					// response that is harmless — the raw upstream response was
					// never tagged — but `reissueRequestInPlace` tags every retry
					// response with it so `processResponse` can tell /v1/models
					// from /v1/messages. Without this delete the internal path
					// leaks to the client on `5xx → 400 extra_usage_exhausted`.
					retryOutcome.headers.delete("x-better-ccflare-request-path");
				}
				return retryOutcome;
			}
		}

		if (response.ok && !isSyntheticInternal) {
			recoverWindowlessModel(account.id, outgoing.model);
		}

		// Check for rate limit using account-specific provider.
		//
		// The clone exists only for the terminal-529 path, where `response`
		// itself still has to reach the client afterwards. It cannot be dropped
		// like the header-only parseRateLimit calls above, because
		// processProxyResponse may read the body (updateAccountMetadata's usage
		// extraction). Whatever it does not read stays an open tee branch that
		// keeps buffering for the client-facing twin, so it is disposed of via
		// drainBody right after — not body.cancel(), which is a measured no-op
		// leak on Bun (see discard-body-cancel.ts). See issue #354.
		const needsRateLimitCheckClone =
			returnRateLimitedResponseOnExhaustion && response.status === 529;
		const responseForRateLimitCheck = needsRateLimitCheckClone
			? response.clone()
			: response;
		const isRateLimited = await processProxyResponse(
			responseForRateLimitCheck,
			account,
			{
				...ctx,
				provider,
			},
			requestMeta.id,
			requestMeta,
			// Terminal transient 5xx: the bench above is this response's
			// classification, and processProxyResponse must not replace it with
			// a quota cooldown just because the provider found a rate-limit
			// header on it. Reporting "not rate-limited" also routes the
			// response into the ordinary forwardToClient below, so the client
			// sees the real upstream status and body — which is why the
			// terminal-529 branch (and its clone) needs no counterpart here:
			// that branch exists to forward a response processProxyResponse
			// classified as rate-limited, and this one never is.
			{ serverErrorBenchApplied: terminalServerErrorBenched },
		);
		if (needsRateLimitCheckClone) {
			cancelDiscardedResponseBody(responseForRateLimitCheck);
		}
		if (isRateLimited) {
			if (returnRateLimitedResponseOnExhaustion && response.status === 529) {
				log.warn(
					`Account ${account.name} returned final 529 overload response — forwarding upstream response instead of pool_exhausted`,
				);
				return resolveForwardToClient(ctx)(
					{
						requestId: requestMeta.id,
						method: req.method,
						path: url.pathname,
						account,
						requestHeaders: req.headers,
						requestBody: effectiveBodyBuffer,
						project: requestMeta.project,
						clientSessionId: requestMeta.clientSessionId ?? null,
						query: url.search || null,
						projectAttributionSource:
							requestMeta.projectAttributionSource ?? null,
						response,
						timestamp: requestMeta.timestamp,
						costTrackingEpoch: requestMeta.costTrackingEpoch,
						retryAttempt: 0,
						failoverAttempts,
						agentUsed: requestMeta.agentUsed,
						originalModel: requestMeta.originalModel,
						limitModel: requestMeta.limitModel,
						appliedModel: requestMeta.appliedModel,
						agentAttributionSource: requestMeta.agentAttributionSource ?? null,
						comboName: requestMeta.comboName,
						apiKeyId,
						apiKeyName,
						drainAbort: drainAbortController,
					},
					{ ...ctx, provider },
				);
			}
			cancelDiscardedResponseBody(response);
			return null; // Signal to try next account
		}

		// Forward response to client
		return resolveForwardToClient(ctx)(
			{
				requestId: requestMeta.id,
				method: req.method,
				path: url.pathname,
				account,
				requestHeaders: req.headers,
				requestBody: effectiveBodyBuffer,
				project: requestMeta.project,
				clientSessionId: requestMeta.clientSessionId ?? null,
				query: url.search || null,
				projectAttributionSource: requestMeta.projectAttributionSource ?? null,
				response,
				timestamp: requestMeta.timestamp,
				costTrackingEpoch: requestMeta.costTrackingEpoch,
				retryAttempt: 0,
				failoverAttempts,
				agentUsed: requestMeta.agentUsed,
				originalModel: requestMeta.originalModel,
				limitModel: requestMeta.limitModel,
				appliedModel: requestMeta.appliedModel,
				agentAttributionSource: requestMeta.agentAttributionSource ?? null,
				comboName: requestMeta.comboName,
				apiKeyId,
				apiKeyName,
				drainAbort: drainAbortController,
			},
			{ ...ctx, provider },
		);
	} catch (err) {
		if (err instanceof ModelCooldownSkip) return null;
		if (err instanceof ApiKeyRoutedSpendRefusal) return err.response;
		// A client disconnect now aborts the upstream fetch by design. That is
		// not an account failure: returning null would send the proxy through
		// every remaining account and every fallback route for a request nobody
		// is listening to, and report "all accounts failed" at the end.
		// `req.signal` is the discriminator — the header-phase timeout aborts
		// only the internal controller and never touches it, so genuine timeouts
		// still fail over. 499 mirrors nginx's "Client Closed Request"; the
		// socket is gone, so the status matters only for the log and the record.
		if (req.signal.aborted) {
			log.info(
				`Client disconnected during request to ${account.name} — ending instead of failing over`,
			);
			return new Response(null, { status: 499 });
		}
		handleProxyError(err, account, log);
		return null;
	}
}

/**
 * Floor for `Retry-After` when no recovery time is known (cooldown cleared and
 * usage reset unknown). Tuned to the UsageCache TTL (10 minutes — see
 * providers/src/usage-fetcher.ts:1065) so a client that respects this header
 * is guaranteed to see fresh usage telemetry on retry. Pre-fix this was the
 * optimistic 60s that triggered CLAUDE_CODE_MAX_RETRIES=5 clients to die in
 * 300s during an approximately two-hour outage (production trace).
 */
export const POOL_EXHAUSTED_UNKNOWN_RESET_RETRY_AFTER_SECONDS = 600;

/** Upper bound on Retry-After so clients don't sleep through a recovery. */
export const POOL_EXHAUSTED_MAX_RETRY_AFTER_SECONDS = 3600;

/**
 * Top-level error.type values produced by createPoolExhaustedResponse.
 *
 * `pool_exhausted` means "every account is genuinely exhausted (rate-limited,
 * usage-capped, paused, requires reauth, or otherwise filtered out)".
 * `circuit_open` means "the circuit breaker is refusing this account". By
 * default those two keep an identical wire shape — only `error.type` and
 * `accounts[].reason` differ — so SDK clients treat the response as a 503
 * transient; `pool_exhausted` may opt into a 429 (see
 * POOL_EXHAUSTED_STATUS_ENV_VAR). Downstream consumers that need to
 * differentiate (e.g. the AO fleet reaper) read the JSON body.
 *
 * `vision_unsupported` means every candidate ELIGIBLE for this request is known
 * unable to serve its image: each was either attempted and refused, or is
 * recorded in the vision capability cache as blind. It is NOT an exhaustion
 * state — no account is benched, nothing is cooling down, and retrying the same
 * request cannot succeed — so it is a 400 and carries no `Retry-After` and no
 * `next_available_at`. It rides this envelope because that is what tells a
 * client "this is a routing outcome, not a mid-stream failure". The caller that
 * decides when the predicate holds is proxy.ts; see `everyEligibleRouteIsBlind`
 * there for why it is built on the cache rather than on availability.
 */
export type PoolExhaustionKind =
	| "pool_exhausted"
	| "circuit_open"
	| "vision_unsupported";

/** Client-facing message for the one cause a wait cannot fix. */
export const VISION_UNSUPPORTED_MESSAGE =
	"Image input is not supported by any model eligible for this request. " +
	"Remove the image, or route the request to a model that accepts image input.";

/**
 * Per-account reason values emitted in `accounts[].reason`.
 *
 * `circuit_open` is distinct from the other values: it means the breaker
 * refused this account, NOT that the account's cooldown is expired. Reporting
 * a circuit-open account as `rate_limited` would mislead the reaper into
 * pausing session spawns for the wrong reason.
 *
 * `vision_unsupported` is distinct for the same kind of reason: the account is
 * healthy and either was tried or is already known blind. Reporting a cooldown
 * reason there would send the reaper off to pause session spawns for a state
 * that will not recover.
 */
export type PoolExhaustionAccountReason =
	| "requires_reauth"
	| "paused"
	| "usage_exhausted"
	| "rate_limited"
	| "model_cooling"
	| "circuit_open"
	| "vision_unsupported"
	| "unavailable";

/**
 * Default Retry-After (seconds) for the `circuit_open` response. Matches the
 * breaker's `OPEN_COOLDOWN_MS` so a polite client that respects Retry-After
 * will retry exactly when the breaker is most likely to admit a half-open
 * probe. Only used as a floor when no usage/cooldown recovery time is known
 * or is sooner than this — see `retryAfterSeconds` below.
 */
const CIRCUIT_OPEN_RETRY_AFTER_SECONDS = 30;

/**
 * Opt-in: set to `429` to answer genuine pool exhaustion as a rate-limit
 * response. Read per request (like CCFLARE_PASSTHROUGH_ON_EMPTY_POOL); only
 * the literal trimmed value `"429"` enables it.
 */
export const POOL_EXHAUSTED_STATUS_ENV_VAR = "CCFLARE_POOL_EXHAUSTED_STATUS";

/**
 * Create the pool-exhausted refusal: 503 by default, or 429 when
 * {@link POOL_EXHAUSTED_STATUS_ENV_VAR} is `429` (then `error.type` becomes
 * `rate_limit_error` with `code: "pool_exhausted"` and Anthropic unified
 * rate-limit headers describe the reset). All accounts are paused,
 * rate-limited, usage-exhausted, circuit-open, or filtered out.
 *
 * Usage-aware: `usageSnapshots` (keyed by account.id) lets the function surface
 * a `usage_exhausted` reason for accounts with no `rate_limited_until` cooldown
 * — otherwise those would fall through to the `unavailable` bucket and the
 * client would receive an optimistic `Retry-After: 60`, never reaching the
 * upstream reset. The caller is responsible for sourcing snapshots from
 * `usageCache` (or its own snapshot provider); the function itself stays pure
 * and testable without touching I/O.
 *
 * `kind: "circuit_open"` overrides every per-account reason to `circuit_open`
 * — the account's own state (paused, rate-limited, usage-exhausted) is
 * irrelevant when the breaker itself is the gate refusing the request. The
 * Retry-After is still the longer of the breaker's cooldown and any known
 * usage/rate-limit recovery time: a 30s breaker hint on an account that is
 * also usage-capped for hours would otherwise lie to the client about when
 * capacity actually returns.
 *
 * `kind: "vision_unsupported"` overrides every per-account reason the same way
 * and additionally drops BOTH wait signals — `Retry-After` and
 * `next_available_at` — and answers 400 instead of 503. There is nothing to
 * wait for: the accounts listed are not recovering, they simply cannot read the
 * image, and a client that respects `Retry-After` would sleep and then fail
 * identically forever.
 *
 * @param accounts - All accounts that were considered but are unavailable
 * @param usageSnapshots - Per-account usage telemetry (id → snapshot), used
 *   to identify usage_exhausted accounts and to derive `next_available_at` /
 *   `Retry-After` when an upstream reset time is known.
 * @param kind - Which top-level cause to report. Defaults to `"pool_exhausted"`.
 * @returns 503 response with the pool-exhausted JSON shape and Retry-After
 *   header (429 when `CCFLARE_POOL_EXHAUSTED_STATUS=429`), or a 400 with
 *   neither for `"vision_unsupported"`.
 */
export function createPoolExhaustedResponse(
	accounts: Account[],
	usageSnapshots?: ReadonlyMap<string, AccountUsageSnapshot>,
	kind: PoolExhaustionKind = "pool_exhausted",
	requestedModel?: string | null,
): Response {
	const now = Date.now();
	const isCircuitOpen = kind === "circuit_open";
	const isVisionUnsupported = kind === "vision_unsupported";
	const answersRateLimited =
		kind === "pool_exhausted" &&
		process.env[POOL_EXHAUSTED_STATUS_ENV_VAR]?.trim() === "429";

	// Build account info list — usage-exhausted outranks cooldown because the
	// client needs the longer reset horizon (weekly vs minutes-long cooldowns)
	// to avoid retrying an account upstream will reject immediately.
	// `circuit_open` outranks everything else: the breaker was the gate, so
	// the account's own state is irrelevant to why this request was refused.
	const accountInfos = accounts.map((account) => {
		const usage = usageSnapshots?.get(account.id);
		const modelCooldown = requestedModel
			? getModelCooldownUntil(
					account.id,
					mapModelName(requestedModel, account),
					now,
				)
			: null;
		const usageExhausted =
			usage !== undefined &&
			isUsageExhausted(
				usage.utilization,
				usage.resetMs,
				now,
				usage.extraUsageAvailable,
			);

		const reason: PoolExhaustionAccountReason = isVisionUnsupported
			? // The account is healthy; it simply could not read the image. It was
				// either attempted and refused, or is already recorded as blind.
				"vision_unsupported"
			: isCircuitOpen
				? "circuit_open"
				: account.requires_reauth
					? "requires_reauth"
					: account.paused
						? "paused"
						: usageExhausted
							? "usage_exhausted"
							: account.rate_limited_until && account.rate_limited_until > now
								? "rate_limited"
								: modelCooldown !== null
									? "model_cooling"
									: "unavailable";

		let availableAt: string | null = null;
		// Neither override kind advertises a recovery time: the breaker's own
		// cooldown floors `Retry-After` instead, and a blind route has no recovery
		// at all — pairing a `vision_unsupported` reason with an `available_at`
		// would contradict the reason in the same object.
		if (!isCircuitOpen && !isVisionUnsupported) {
			if (usageExhausted && usage?.resetMs && usage.resetMs > now) {
				availableAt = new Date(usage.resetMs).toISOString();
			} else if (
				account.rate_limited_until &&
				account.rate_limited_until > now
			) {
				availableAt = new Date(account.rate_limited_until).toISOString();
			} else if (modelCooldown !== null) {
				availableAt = new Date(modelCooldown).toISOString();
			}
			if (modelCooldown !== null && availableAt !== null) {
				availableAt = new Date(
					Math.max(Date.parse(availableAt), modelCooldown),
				).toISOString();
			}
		}

		return {
			name: account.name,
			reason,
			available_at: availableAt,
		};
	});

	// next_available_at / Retry-After = earliest of (active cooldown) and
	// (future usage reset). Both signals have to be considered — a
	// usage-capped account with `rate_limited_until = null` would otherwise be
	// ignored and leak an optimistic Retry-After to the client. For
	// circuit_open, the breaker's own cooldown floors the wait — but if the
	// account is ALSO usage-capped or rate-limited past that, the longer,
	// more honest wait wins (a 30s breaker hint must never undercut an hours-long
	// usage cap).
	const recoveryCandidates: number[] = [];
	for (const account of accounts) {
		const modelCooldown = requestedModel
			? getModelCooldownUntil(
					account.id,
					mapModelName(requestedModel, account),
					now,
				)
			: null;
		// Every gate on this pair must recover before it is available. Choose
		// the later gate within a route, then the earliest route across accounts.
		if (modelCooldown !== null) {
			const usage = usageSnapshots?.get(account.id);
			const usageReset =
				usage &&
				isUsageExhausted(
					usage.utilization,
					usage.resetMs,
					now,
					usage.extraUsageAvailable,
				)
					? (usage.resetMs ?? 0)
					: 0;
			recoveryCandidates.push(
				Math.max(modelCooldown, account.rate_limited_until ?? 0, usageReset),
			);
			continue;
		}
		if (account.rate_limited_until && account.rate_limited_until > now) {
			recoveryCandidates.push(account.rate_limited_until);
		}
		const usage = usageSnapshots?.get(account.id);
		if (
			usage &&
			isUsageExhausted(
				usage.utilization,
				usage.resetMs,
				now,
				usage.extraUsageAvailable,
			) &&
			usage.resetMs &&
			usage.resetMs > now
		) {
			recoveryCandidates.push(usage.resetMs);
		}
	}
	const earliestRecoveryMs =
		recoveryCandidates.length > 0 ? Math.min(...recoveryCandidates) : null;

	const nextAvailableAt =
		!isCircuitOpen && !isVisionUnsupported && earliestRecoveryMs !== null
			? new Date(earliestRecoveryMs).toISOString()
			: null;

	// Retry-After: clamped to [1, MAX], with a defensible floor when no
	// recovery time is known. Mirrors model-capacity.ts's clamp semantics; the
	// floor (600s = UsageCache TTL) ensures a client retry can observe fresh
	// telemetry rather than retrying blindly against a stale snapshot.
	const usageAwareRetryAfterSeconds =
		earliestRecoveryMs !== null
			? Math.max(
					1,
					Math.min(
						POOL_EXHAUSTED_MAX_RETRY_AFTER_SECONDS,
						Math.ceil((earliestRecoveryMs - now) / 1000),
					),
				)
			: POOL_EXHAUSTED_UNKNOWN_RESET_RETRY_AFTER_SECONDS;

	// For circuit_open, take the longer of the breaker's own cooldown and any
	// KNOWN usage/rate-limit recovery — "the longer, more honest wait wins".
	// The 600s POOL_EXHAUSTED_UNKNOWN_RESET_RETRY_AFTER_SECONDS floor is a
	// pool_exhausted-specific fallback for "no telemetry at all"; it must not
	// leak into circuit_open's own 30s floor when no other recovery signal
	// is known (earliestRecoveryMs === null).
	const retryAfterSeconds = isCircuitOpen
		? earliestRecoveryMs !== null
			? Math.max(CIRCUIT_OPEN_RETRY_AFTER_SECONDS, usageAwareRetryAfterSeconds)
			: CIRCUIT_OPEN_RETRY_AFTER_SECONDS
		: usageAwareRetryAfterSeconds;

	// vision_unsupported is the one kind a wait cannot fix, so it carries no
	// Retry-After and no next_available_at and answers 400. Everything else keeps
	// the 503 transient shape SDK clients already treat as retryable, unless the
	// opt-in 429 answers a genuine pool exhaustion.
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		// Wire shape stays identical regardless of kind — the cause lives
		// in `error.type` (plus `error.code` for the opt-in 429). Downstream
		// consumers that need to differentiate (fleet reaper, capacity-state
		// consumers) read the JSON body.
		"x-better-ccflare-pool-status": isVisionUnsupported
			? "vision_unsupported"
			: "exhausted",
	};
	if (!isVisionUnsupported) {
		headers["Retry-After"] = String(retryAfterSeconds);
	}
	if (answersRateLimited) {
		// Anthropic's unified rate-limit headers, so clients that honour them
		// wait for the reset instead of treating this as an outage. No reset
		// header when none is known — sending 0/null would mean "reset now".
		headers["anthropic-ratelimit-unified-status"] = "rejected";
		// The measured upstream exhausted-window 429 carried this header (derivation: retryable-429.ts).
		headers["x-should-retry"] = "true";
		if (earliestRecoveryMs !== null) {
			headers["anthropic-ratelimit-unified-reset"] = String(
				Math.floor(earliestRecoveryMs / 1000),
			);
		}
	}

	const message = isVisionUnsupported
		? VISION_UNSUPPORTED_MESSAGE
		: ERROR_MESSAGES.POOL_EXHAUSTED;

	return new Response(
		JSON.stringify({
			type: "error",
			error: answersRateLimited
				? {
						type: "rate_limit_error",
						code: "pool_exhausted",
						message,
						next_available_at: nextAvailableAt,
						accounts: accountInfos,
					}
				: {
						type: kind,
						message,
						next_available_at: nextAvailableAt,
						accounts: accountInfos,
					},
		}),
		{
			status: isVisionUnsupported ? 400 : answersRateLimited ? 429 : 503,
			headers,
		},
	);
}
