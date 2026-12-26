import {
	type AccountUsageSnapshot,
	getCostTrackingEpoch,
	getModelRates,
	isCostTrackingEnabled,
	isCredentialMaskingEnabled,
	redactCredentialsInPlace,
	requestEvents,
	runForceAccountModelExempt,
	ServiceUnavailableError,
	type SpendLimitExceededEvt,
	spendLimitEvents,
	splitModelRouting,
	trackClientVersion,
} from "@better-ccflare/core";
import { DatabaseFactory } from "@better-ccflare/database";
import { Logger } from "@better-ccflare/logger";
import {
	deriveXaiConvId,
	getProvider,
	getReasoningEffortError,
	getRepresentativeUsageSnapshotForProvider,
	isOfficialXaiEndpoint,
	type RequestObservation,
	usageCache,
} from "@better-ccflare/providers";
import type {
	Account,
	ApiKeyLimit,
	ApiKeyLimitWindowMode,
	ApiKeyRestrictions,
	ApiKeySpendLimit,
} from "@better-ccflare/types";
import { cacheBodyStore } from "./cache-body-store";
import {
	createModelFamilyExhaustedResponse,
	createPoolExhaustedResponse,
	createRequestMetadata,
	createUsageThrottledResponse,
	ERROR_MESSAGES,
	getAccountUsageThrottleUntil,
	getApiKeyRestrictionDenial,
	getApiKeySpendCounter,
	getComboSlotInfo,
	getDeferredCandidates,
	getModelFamilyExhaustionInfo,
	getProviderExclusionDenial,
	interceptAndModifyRequest,
	isAccountAllowedForApiKey,
	isComboSessionFallbackDisabled,
	isForceAccountModelEnabled,
	isInternalProbe,
	isModelAllowedForApiKey,
	isRefreshTokenLikelyExpired,
	isVisionUnsupported,
	markTrustedNativeResponses,
	type ProviderExclusionDenial,
	type ProxyContext,
	prepareRequestBody,
	proxyUnauthenticated,
	proxyWithAccount,
	RequestBodyContext,
	type RequestJsonBody,
	recordSelectedOrder,
	recordXaiAffinitySuccess,
	requestCarriesImageContent,
	resolveEffectiveModel,
	restrictsModels,
	type SpendSnapshot,
	selectAccountsForRequest,
	setXaiConvId,
	tryGetApiKeySpendCounter,
	validateProviderPath,
} from "./handlers";
import { setApiKeyRoutedSpendCheck } from "./handlers/api-key-spend-routing";
import {
	COMPACT_BEFORE_LARGER_FALLBACK_ENV_VAR,
	claimCompactionRequest,
	createContextOverflowResponse,
	createContextWindowCheck,
	getHeaderSessionId,
} from "./handlers/context-window";
import { getModelCooldownUntil } from "./handlers/model-cooldown";
import {
	completeRateLimitProbe,
	getRateLimitProbeAdmission,
	wouldSuppressProbe,
} from "./handlers/rate-limit-cooldown";
import { extractProjectAttributionFromRequest } from "./project-attribution";
import {
	buildSessionRejectResponse,
	recordSessionRequest,
} from "./session-governor";
import {
	getUsageCollector,
	initUsageCollector,
	tryGetUsageCollector,
	type UsageCollectorHealth,
} from "./usage-collector";
import { maybeInterceptWebSearch } from "./web-tools/intercept";

export type { ProxyContext } from "./handlers";

/**
 * How long a larger model may stay unavailable before an oversized request is
 * answered as a context overflow. Shorter outages stay retryable, because
 * compacting a conversation loses detail and waiting does not.
 */
const LONG_OUTAGE_MS = 10 * 60 * 1000;

const log = new Logger("Proxy");

function createComboSessionFallbackDisabledResponse(
	comboName: string,
): Response {
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				// Listed in LOCAL_REFUSAL_ERROR_TYPES — the auto-refresh scheduler
				// recognises this shape as a local refusal, so keep the two in sync.
				type: "service_unavailable_error",
				message: "Service temporarily unavailable. Please try again later.",
				code: "combo_session_fallback_disabled",
				combo: comboName,
			},
		}),
		{
			status: 503,
			headers: { "Content-Type": "application/json" },
		},
	);
}

/**
 * No account can serve the model that was asked for, and "force account model"
 * forbids serving a different one.
 *
 * 503 rather than 400: the request is well formed, and the same model may well
 * be servable in a minute — an account may be rate-limited right now, or its
 * model listing not yet read. The model is named in the body because that is
 * the one thing the caller can act on.
 */
function createForceAccountModelResponse(model: string): Response {
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				// Listed in LOCAL_REFUSAL_ERROR_TYPES — the auto-refresh scheduler
				// recognises this shape as a local refusal, so keep the two in sync.
				type: "service_unavailable_error",
				message: `No available account can serve "${model}", and forcing the account model is enabled so no substitute was used.`,
				code: "force_account_model_no_account",
				model,
			},
		}),
		{
			status: 503,
			headers: { "Content-Type": "application/json" },
		},
	);
}

/**
 * The account named by `x-better-ccflare-account-id` uses a provider this
 * request excludes (e.g. the responses adapter excludes Anthropic OAuth for
 * Codex CLI traffic).
 *
 * 503 like the neighbouring refusals, but no Retry-After: waiting does not
 * make a pinned account's provider acceptable.
 */
function createProviderExcludedResponse(
	denial: ProviderExclusionDenial,
): Response {
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				// `service_unavailable_error` is listed in LOCAL_REFUSAL_ERROR_TYPES,
				// so the auto-refresh scheduler treats this as a local refusal
				// without any change on its side.
				type: "service_unavailable_error",
				code: "provider_excluded",
				message: `Account "${denial.accountName}" uses provider "${denial.provider}", which this request excludes.`,
				account: denial.accountName,
				provider: denial.provider,
			},
		}),
		{
			status: 503,
			headers: { "Content-Type": "application/json" },
		},
	);
}

/**
 * The Anthropic-compatible envelope for a refusal caused by an API key's own
 * restrictions.
 *
 * 403 with `type: "permission_error"`: that is the type the Anthropic Messages
 * API uses for 403, and these responses go straight back to Claude Code
 * clients, which read the envelope. (The repo's other 403, at
 * apps/server/src/server.ts, says `authorization_error` — but that one sits on
 * the management/authorization path guarding dashboard endpoints by key role,
 * not on `/v1/messages`, where the promise is to look like Anthropic.)
 *
 * 403 and not 503: nothing about this is temporary and no retry will change it,
 * so it must not carry the retry semantics the capacity refusals carry.
 */
function createApiKeyRestrictionResponse(
	code: "api_key_model_restricted" | "api_key_account_restricted",
	message: string,
	extra: Record<string, unknown> = {},
): Response {
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: "permission_error",
				code,
				message,
				...extra,
			},
		}),
		{
			status: 403,
			headers: { "Content-Type": "application/json" },
		},
	);
}

// Same numbers, same meaning, as handlers/model-capacity.ts's
// DEFAULT_RETRY_AFTER_SECONDS / MAX_RETRY_AFTER_SECONDS, which are module-
// private there. Re-declared rather than exported across the module boundary
// so the two refusals can be read side by side; if either moves, both should.
const SPEND_LIMIT_DEFAULT_RETRY_AFTER_SECONDS = 60;
const SPEND_LIMIT_MAX_RETRY_AFTER_SECONDS = 3600;

/**
 * The Anthropic-compatible envelope for a refusal caused by an API key's own
 * spend limit.
 *
 * 429 with `type: "rate_limit_error"`, NOT the 403 `permission_error` its
 * sibling above uses: a spend limit is a rate that resets, and a client that
 * waits does eventually get served again — which is exactly what 429 plus
 * Retry-After tells it. A 403 would tell a client to stop trying forever.
 *
 * The clamp on Retry-After is lifted verbatim from
 * handlers/model-capacity.ts's `createModelFamilyExhaustedResponse`, which
 * reuses those two constants: at least 1 second, at most an hour, and the
 * 60-second default when no reset is known. The upper clamp matters here —
 * a calendar-month window can be four weeks out, and handing a client a
 * `Retry-After: 2419200` is not a useful instruction.
 */
function createApiKeySpendLimitResponse(info: {
	limitUsd: number;
	spentUsd: number;
	reservedUsd?: number;
	window: string;
	resetMs: number | null;
	scopeModel?: string | null;
	fullRetryAfter?: boolean;
}): Response {
	const retryAfterSeconds =
		info.resetMs != null && info.resetMs > Date.now()
			? Math.max(
					1,
					Math.min(
						info.fullRetryAfter
							? 2_147_483_647
							: SPEND_LIMIT_MAX_RETRY_AFTER_SECONDS,
						Math.ceil((info.resetMs - Date.now()) / 1000),
					),
				)
			: SPEND_LIMIT_DEFAULT_RETRY_AFTER_SECONDS;

	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: "rate_limit_error",
				code: "api_key_limit_exceeded",
				message: `This API key has exceeded its spend limit of $${info.limitUsd} over its ${info.window} window${info.scopeModel ? ` for model scope "${info.scopeModel}"` : " for the whole key"} ($${info.spentUsd.toFixed(4)} spent).`,
				limit_usd: info.limitUsd,
				spent_usd: info.spentUsd,
				reserved_usd: info.reservedUsd ?? 0,
				window: info.window,
				scope_model: info.scopeModel ?? null,
				resets_at:
					info.resetMs != null ? new Date(info.resetMs).toISOString() : null,
			},
		}),
		{
			status: 429,
			headers: {
				"Content-Type": "application/json",
				"Retry-After": String(retryAfterSeconds),
			},
		},
	);
}

function createLimitCheckUnavailableResponse(): Response {
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: "service_unavailable_error",
				code: "api_key_limit_check_unavailable",
				message: "Spend limits could not be checked. Please retry shortly.",
			},
		}),
		{
			status: 503,
			headers: { "Content-Type": "application/json", "Retry-After": "60" },
		},
	);
}

/** Advisory reservation using prompt text, cache boundaries and the route's pricing. */
async function estimateApiKeyRequestCost(
	body: RequestJsonBody | null,
	model: string | null,
): Promise<number> {
	const rates = model ? await getModelRates(model) : null;
	// There is no image-pricing rule in the catalogue. Binary image data must
	// never masquerade as text; actual provider usage replaces this estimate.
	let inputBytes = 0;
	let cachedBytes = 0;
	const encoder = new TextEncoder();
	const visit = (value: unknown): void => {
		if (typeof value === "string") {
			inputBytes += encoder.encode(value).byteLength;
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) visit(item);
			return;
		}
		if (value == null || typeof value !== "object") return;
		const block = value as Record<string, unknown>;
		if (["image", "input_image", "image_url"].includes(String(block.type)))
			return;
		for (const [key, item] of Object.entries(block)) {
			if (key !== "cache_control") visit(item);
		}
		// A cache boundary applies to the prompt prefix, including preceding tools
		// and messages. Text following the last boundary retains the input rate.
		if (block.cache_control) cachedBytes = inputBytes;
	};
	visit(body?.tools);
	visit(body?.system);
	visit(body?.messages);
	if (body?.cache_control) cachedBytes = inputBytes;
	const inputTokens = Math.ceil((inputBytes - cachedBytes) / 3);
	const cachedTokens = Math.ceil(cachedBytes / 3);
	const maxTokens =
		typeof body?.max_tokens === "number" && Number.isFinite(body.max_tokens)
			? Math.max(0, body.max_tokens)
			: 4096;
	const outputTokens = Math.min(maxTokens, 4096);
	return (
		(inputTokens * (rates?.input ?? 0) +
			cachedTokens * (rates?.cacheRead ?? 0) +
			outputTokens * (rates?.output ?? 0)) /
		1_000_000
	);
}

// ===== USAGE COLLECTOR MANAGEMENT =====

export async function initProxy(
	getStorePayloads: () => boolean,
): Promise<void> {
	const dbOps = DatabaseFactory.getInstance();
	await initUsageCollector(
		getStorePayloads,
		(summary) => {
			requestEvents.emit("event", { type: "summary", payload: summary });
		},
		dbOps,
	);
	// Seed one spend total per key that has a limit, so the very first request
	// after a restart is checked against the real spend rather than zero. Keys
	// with no limit are not listed and get no counter. Failures inside seedAll
	// are logged and swallowed — a key that could not be seeded here seeds
	// lazily (and synchronously) the first time it is checked.
	await getApiKeySpendCounter(dbOps).seedAll();
}

export async function drainUsageCollector(): Promise<void> {
	return tryGetUsageCollector()?.drain() ?? Promise.resolve();
}

export function getUsageCollectorHealth(): UsageCollectorHealth {
	return tryGetUsageCollector()?.getHealth() ?? { state: "ready" };
}

// ===== MAIN HANDLER =====

/**
 * Main proxy handler - orchestrates the entire proxy flow
 *
 * This function coordinates the proxy process by:
 * 1. Creating request metadata for tracking
 * 2. Validating the provider can handle the path
 * 3. Preparing the request body for reuse
 * 4. Selecting accounts based on load balancing strategy
 * 5. Attempting to proxy with each account in order
 * 6. Falling back to unauthenticated proxy if no accounts available
 *
 * @param req - The incoming request
 * @param url - The parsed URL
 * @param ctx - The proxy context containing strategy, database, and provider
 * @param apiKeyId - Optional API key ID for tracking
 * @param apiKeyName - Optional API key name for tracking
 * @returns Promise resolving to the proxied response
 * @throws {ValidationError} If the provider cannot handle the path
 * @throws {ServiceUnavailableError} If all accounts fail to proxy the request
 * @throws {ProviderError} If unauthenticated proxy fails
 */
/**
 * A verified internal probe runs with `force_account_model` treated as off for
 * its whole lifetime.
 *
 * The switch promises to serve the model the *client* named or nothing, and a
 * probe is not a client: the schedulers send a compiled-in list of Claude ids
 * to whatever account they are probing, because the point is to touch the
 * endpoint and read the answer. Mapping is what makes that land on a non-Claude
 * account, so leaving the switch on here would not honour the promise — it
 * would send `claude-haiku-4-5` to Codex, take the rejection as a refresh
 * failure, and pause a healthy account after five of them.
 *
 * `isInternalProbe` verifies the process-local probe secret, so a client that
 * copies the marker header out of a log gets nothing. Sibling of the exemptions
 * probes already have in usage throttling and in the forced-account model
 * check.
 */
export function handleProxy(
	req: Request,
	url: URL,
	ctx: ProxyContext,
	apiKeyId?: string | null,
	apiKeyName?: string | null,
	options?: {
		trustedNativeResponses?: boolean;
		/** Original Responses model supplied by the trusted translator, never a client header. */
		trustedRequestedModel?: string;
		/**
		 * The authenticated API key's account / model / provider allowlists,
		 * resolved by the caller (apps/server/src/server.ts) from the key
		 * record it already holds, so enforcement costs no extra DB read on the
		 * hot path. `null`/absent means unrestricted — which is also what
		 * zero-keys mode produces, since no key record exists there at all.
		 */
		restrictions?: ApiKeyRestrictions | null;
		/**
		 * The authenticated API key's spend limit, resolved by the caller from
		 * the same key record for the same reason. `null`/absent means no limit
		 * — which is also what zero-keys mode produces, since there is no key
		 * there at all and so nothing to charge a budget to.
		 */
		spendLimit?: ApiKeySpendLimit | null;
		limitWindowMode?: ApiKeyLimitWindowMode;
		familyComboOverrides?: Record<string, string> | null;
	},
): Promise<Response> {
	let observation: RequestObservation | undefined;
	try {
		if (url.pathname === "/v1/messages" || url.pathname === "/v1/responses") {
			// The protocol default can be Anthropic before account selection, even
			// in a dedicated Codex process. The registered observer gates itself
			// on the explicit process-wide diagnostics switch.
			const observerProvider = ctx.provider.observeRequest
				? ctx.provider
				: getProvider("codex");
			observation = observerProvider?.observeRequest?.(
				req.headers,
				options?.trustedNativeResponses === true,
			);
		}
	} catch {
		log.warn("Request observation failed", { capture_gap: true });
	}
	const reservationId = crypto.randomUUID();
	const reservationState = { hasLimits: false };
	const release = () => {
		tryGetApiKeySpendCounter()?.releaseReservation(reservationId);
		req.signal.removeEventListener("abort", release);
	};
	const finish = () => {
		// EOF can precede async usage pricing. Keep its estimate until real cost replaces it.
		if (!tryGetUsageCollector()?.hasPendingRequest?.(reservationId)) {
			tryGetApiKeySpendCounter()?.releaseReservation(reservationId);
		}
		req.signal.removeEventListener("abort", release);
	};
	req.signal.addEventListener("abort", release, { once: true });
	const run = () =>
		handleProxyRequest(
			req,
			url,
			ctx,
			apiKeyId,
			apiKeyName,
			options,
			observation,
			reservationId,
			reservationState,
		);
	const result = isInternalProbe(req.headers, ctx)
		? runForceAccountModelExempt(run)
		: run();
	const observed = observation
		? result.then(
				(response) => {
					try {
						observation.response(response);
					} catch {
						log.warn("Request observation failed", { capture_gap: true });
					}
					return response;
				},
				(error) => {
					try {
						observation.error(error);
					} catch {
						log.warn("Request observation failed", { capture_gap: true });
					}
					throw error;
				},
			)
		: result;
	return observed.then(
		(response) => {
			if (!reservationState.hasLimits) {
				release();
				return response;
			}
			if (response.status >= 400 || !response.body) {
				finish();
				return response;
			}
			const reader = response.body.getReader();
			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						const next = await reader.read();
						if (next.done) {
							finish();
							controller.close();
						} else controller.enqueue(next.value);
					} catch (error) {
						release();
						controller.error(error);
					}
				},
				async cancel(reason) {
					release();
					await reader.cancel(reason);
				},
			});
			return new Response(body, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			});
		},
		(error) => {
			release();
			throw error;
		},
	);
}

async function handleProxyRequest(
	req: Request,
	url: URL,
	ctx: ProxyContext,
	apiKeyId?: string | null,
	apiKeyName?: string | null,
	options?: {
		trustedNativeResponses?: boolean;
		/** Original Responses model supplied by the trusted translator, never a client header. */
		trustedRequestedModel?: string;
		restrictions?: ApiKeyRestrictions | null;
		spendLimit?: ApiKeySpendLimit | null;
		limitWindowMode?: ApiKeyLimitWindowMode;
		familyComboOverrides?: Record<string, string> | null;
	},
	observation?: RequestObservation,
	reservationId = crypto.randomUUID(),
	reservationState = { hasLimits: false },
): Promise<Response> {
	const costTrackingEpoch =
		(ctx.config.getCostTrackingEnabled?.() ?? isCostTrackingEnabled())
			? getCostTrackingEpoch()
			: null;
	const trackingEnabledForRequest = () =>
		(ctx.config.getCostTrackingEnabled?.() ?? true) &&
		costTrackingEpoch !== null &&
		costTrackingEpoch === getCostTrackingEpoch();
	// 0. Silently ignore Claude Code internal endpoints (non-critical, not supported by all providers)
	if (
		url.pathname === "/api/event_logging/batch" ||
		url.pathname === "/api/system/package-manager"
	) {
		return new Response(JSON.stringify({ success: true }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}

	// 1. Track client version from user-agent for use in auto-refresh
	trackClientVersion(req.headers.get("user-agent"));

	// 2. Validate provider can handle path
	validateProviderPath(ctx.provider, url.pathname);

	// 3. Prepare request body
	const { buffer: requestBodyBuffer } = await prepareRequestBody(req);
	const requestBodyContext = new RequestBodyContext(requestBodyBuffer);

	// 3a. Optionally mask credentials before anything else reads the body. The
	// mutated parsed body is re-serialized by getBuffer(), which every outbound
	// path below derives from (modifiedBody || requestBodyContext.getBuffer()).
	if (isCredentialMaskingEnabled()) {
		const body = requestBodyContext.getParsedJson();
		if (body && redactCredentialsInPlace(body)) requestBodyContext.markDirty();
	}

	// 3b. Optionally inject 1h TTL into system prompt cache_control blocks
	if (ctx.config.getSystemPromptCacheTtl1h() && requestBodyBuffer) {
		injectSystemCacheTtl(requestBodyContext);
	}

	// Extract model from request body for family detection (used by combo routing)
	// and reuse parsed body for /v1/messages validation (consolidate parses)
	const parsedBody = requestBodyContext.getParsedJson();
	const routingModel = requestBodyContext.getModel();
	const requestModel =
		splitModelRouting(
			(options?.trustedNativeResponses === true
				? (options.trustedRequestedModel ?? routingModel)
				: routingModel) ?? "",
		).model || null;
	const { project, projectAttributionSource } =
		extractProjectAttributionFromRequest(req.headers, parsedBody);

	// Check the client's plain model now, then every model rewrite below before
	// upstream contact. Internal probes retain their secret-gated exemption.
	const keyRestrictions =
		options?.restrictions && !isInternalProbe(req.headers, ctx)
			? options.restrictions
			: null;
	let modelRestrictionDenied =
		restrictsModels(keyRestrictions) &&
		!isModelAllowedForApiKey(requestModel, keyRestrictions);
	let deniedModel = requestModel;

	// Per-API-key spend limit — EVALUATED HERE, for the same reasons the model
	// allowlist above is: this is before any upstream contact and before any
	// routing work, and the refusal is EMITTED further down where
	// `returnRefusal` is in scope so it is recorded as a request.
	//
	// The same two carve-outs apply, verbatim:
	//   - internal probes are exempt (`keyRestrictions` is gated on
	//     `isInternalProbe` above; this reuses the same gate). A probe carries
	//     no API key, and refusing one counts as a refresh failure — five of
	//     those pause a healthy account.
	//   - zero-key mode is a no-op: with no active keys there is no auth, no
	//     key record and no `spendLimit`, so this is `null` and nothing runs.
	//
	// This awaits the counter, which awaits the database ONLY on the first
	// call for a key (see SPEND_RESYNC_TTL_MS). Every later call is answered
	// from memory with any refresh fired into the background.
	const keySpendLimit =
		trackingEnabledForRequest() &&
		options?.spendLimit &&
		!isInternalProbe(req.headers, ctx)
			? options.spendLimit
			: null;
	let spendSnapshot: SpendSnapshot | null = null;
	if (
		keySpendLimit &&
		apiKeyId &&
		typeof ctx.dbOps.getApiKeyLimits !== "function"
	) {
		try {
			spendSnapshot = await getApiKeySpendCounter(ctx.dbOps).getSnapshot(
				apiKeyId,
				keySpendLimit,
			);
		} catch (error) {
			// Fail OPEN on a counter error, unlike the restriction checks which
			// fail closed. A spend limit is a budget control, not an access
			// control: a database hiccup must not turn into a proxy-wide outage
			// for every key that has a budget. The next request re-tries the
			// sync, and the overshoot is bounded by how long the failure lasts.
			log.warn(
				`Spend limit check failed for key ${apiKeyName ?? apiKeyId}; allowing the request: ${(error as Error).message}`,
			);
		}
	}
	let blockingLimit: { limit: ApiKeyLimit; snapshot: SpendSnapshot } | null =
		null;
	let limitCheckUnavailable = false;
	let keyLimits: ApiKeyLimit[] = [];
	const warnedLimitIds = new Set<string>();
	const selectBlockingLimit = (
		checks: Array<{ limit: ApiKeyLimit; snapshot: SpendSnapshot }>,
	) => {
		let latest: { limit: ApiKeyLimit; snapshot: SpendSnapshot } | null = null;
		for (const check of checks) {
			if (!check.snapshot.exceeded) continue;
			if (check.limit.enforce === "block") {
				if (
					!latest ||
					(check.snapshot.resetMs ?? Infinity) >
						(latest.snapshot.resetMs ?? Infinity)
				)
					latest = check;
			} else if (!warnedLimitIds.has(check.limit.id)) {
				warnedLimitIds.add(check.limit.id);
				log.warn(
					`API key spend limit exceeded (warn only): key ${apiKeyName ?? apiKeyId}, scope ${check.limit.scopeModel ?? "whole key"}, ${check.limit.window}`,
				);
				spendLimitEvents.emit("event", {
					limitId: check.limit.id,
					apiKeyId: apiKeyId ?? "",
					apiKeyName: apiKeyName ?? null,
					spentUsd: check.snapshot.spentUsd,
					limitUsd: check.limit.limitUsd,
					window: `${check.limit.window}${check.limit.scopeModel ? ` (${check.limit.scopeModel})` : ""}`,
				} satisfies SpendLimitExceededEvt);
			}
		}
		return latest;
	};
	const checkModelSpend = async (servedModel: string | null) => {
		if (!trackingEnabledForRequest()) {
			tryGetApiKeySpendCounter()?.releaseReservation(reservationId);
			return null;
		}
		if (!apiKeyId || !keyLimits.length) return null;
		const estimatedUsd = await estimateApiKeyRequestCost(
			parsedBody,
			servedModel ?? requestModel ?? null,
		);
		if (!trackingEnabledForRequest()) return null;
		const checks = await getApiKeySpendCounter(ctx.dbOps).checkAndReserve(
			apiKeyId,
			reservationId,
			keyLimits,
			options?.limitWindowMode ?? "calendar",
			requestModel ?? null,
			servedModel,
			estimatedUsd,
			Date.now(),
			req.signal,
		);
		if (!trackingEnabledForRequest()) {
			tryGetApiKeySpendCounter()?.releaseReservation(reservationId);
			return null;
		}
		if (req.signal.aborted) {
			tryGetApiKeySpendCounter()?.releaseReservation(reservationId);
			throw req.signal.reason ?? new Error("Request aborted");
		}
		return selectBlockingLimit(checks);
	};
	if (
		trackingEnabledForRequest() &&
		apiKeyId &&
		!isInternalProbe(req.headers, ctx) &&
		typeof ctx.dbOps.getApiKeyLimits === "function"
	) {
		try {
			keyLimits = await getApiKeySpendCounter(ctx.dbOps).getLimitsForKey(
				apiKeyId,
				req.signal,
			);
			reservationState.hasLimits = keyLimits.length > 0;
			blockingLimit = await checkModelSpend(null);
		} catch (error) {
			const counter = getApiKeySpendCounter(ctx.dbOps);
			blockingLimit = selectBlockingLimit(
				counter.getCachedChecks(
					apiKeyId,
					keyLimits,
					options?.limitWindowMode ?? "calendar",
					requestModel ?? null,
					null,
					Date.now(),
					reservationId,
				),
			);
			limitCheckUnavailable =
				!blockingLimit &&
				counter.shouldFailClosed(
					apiKeyId,
					keyLimits,
					options?.limitWindowMode ?? "calendar",
					requestModel ?? null,
					null,
				);
			log.warn(
				`Spend limit check unavailable for key ${apiKeyName ?? apiKeyId}: ${String(error)}`,
			);
		}
	}

	const spendLimitExceeded = spendSnapshot?.exceeded === true;

	// 3a. Validate request body for /v1/messages endpoint
	if (url.pathname === "/v1/messages" && requestBodyBuffer) {
		if (parsedBody) {
			// Reject requests without messages field (e.g., Claude Code internal events)
			if (!parsedBody.messages || !Array.isArray(parsedBody.messages)) {
				log.warn(
					`Rejected invalid request to /v1/messages without messages field`,
					{
						event_type: parsedBody.event_type,
						event_name: (
							parsedBody.event_data as Record<string, unknown> | undefined
						)?.event_name,
					},
				);
				return new Response(
					JSON.stringify({
						type: "error",
						error: {
							type: "invalid_request_error",
							message:
								"messages: Field required for /v1/messages endpoint. Internal events should not be proxied.",
						},
					}),
					{
						status: 400,
						headers: { "Content-Type": "application/json" },
					},
				);
			}

			// Validate the client's reasoning effort before any account is tried.
			// The provider transform throws ValidationError for an invalid value,
			// which inside a per-account attempt becomes an "all accounts failed"
			// 503 after every account is retried. It is a client error: answer 400.
			// Claude's native `output_config.effort` is checked too: transforms
			// for non-Anthropic upstreams read it when `reasoning.effort` is absent.
			const effortSources: Array<[string, unknown]> = [
				["reasoning.effort", parsedBody.reasoning],
				["output_config.effort", parsedBody.output_config],
			];
			for (const [field, container] of effortSources) {
				if (
					!container ||
					typeof container !== "object" ||
					Array.isArray(container)
				) {
					continue;
				}
				const effort = (container as Record<string, unknown>).effort;
				if (effort !== undefined && effort !== null) {
					const effortError = getReasoningEffortError(effort, field);
					if (effortError) {
						log.warn(`Rejected invalid ${field}`, { effort });
						return new Response(
							JSON.stringify({
								type: "error",
								error: {
									type: "invalid_request_error",
									message: effortError,
								},
							}),
							{
								status: 400,
								headers: { "Content-Type": "application/json" },
							},
						);
					}
				}
			}
		} else {
			// If we can't parse the body, let it through and let the provider handle it
			log.debug("Could not parse request body for validation");
		}
	}

	// 4. Intercept and modify request for agent model preferences
	const {
		modifiedBody,
		agentUsed,
		originalModel,
		appliedModel,
		agentAttributionSource,
	} = await interceptAndModifyRequest(
		requestBodyContext,
		ctx.dbOps,
		req.headers,
		{
			frontmatterModelFallback: ctx.config.getAgentFrontmatterModelFallback(),
			forceAccountModel: isForceAccountModelEnabled(ctx),
		},
	);

	// Only an actual rewrite is re-checked. With no agent preference the
	// interceptor echoes the body's model, which on the Responses adapter is the
	// translated Claude alias rather than the client's `trustedRequestedModel`
	// that was authorized above.
	if (appliedModel !== originalModel) {
		const rewrittenModel = splitModelRouting(appliedModel ?? "").model || null;
		if (!isModelAllowedForApiKey(rewrittenModel, keyRestrictions)) {
			modelRestrictionDenied = true;
			deniedModel = rewrittenModel;
		}
	}

	// 4b. Serve `web_search` helper requests locally when a provider is configured.
	// A null result means "not a search request" or "no provider could serve it",
	// and the request continues upstream unchanged.
	//
	// Check after agent rewrites so a denied client or rewritten model, a
	// blocking spend limit, or an unavailable limit check cannot spend local
	// search-provider quota before the request is refused.
	const keyRefusalPending =
		modelRestrictionDenied ||
		blockingLimit !== null ||
		limitCheckUnavailable ||
		(spendLimitExceeded && keySpendLimit?.limitEnforce === "block");
	if (parsedBody && !keyRefusalPending) {
		const webSearchResponse = await maybeInterceptWebSearch({
			body: parsedBody,
			pathname: url.pathname,
			headers: req.headers,
			config: ctx.config,
			dbOps: ctx.dbOps,
			signal: req.signal,
			// No account is selected yet on this path, so accountId stays null
			// for every trace recorded here.
			project,
			log,
		});
		if (webSearchResponse) return webSearchResponse;
	}

	// Use modified body if available
	const finalBodyBuffer = modifiedBody || requestBodyContext.getBuffer();
	const finalCreateBodyStream = () => {
		if (!finalBodyBuffer) return undefined;
		return new Response(finalBodyBuffer).body ?? undefined;
	};

	if (agentUsed && originalModel !== appliedModel) {
		log.info(
			`Agent ${agentUsed} detected, model changed from ${originalModel} to ${appliedModel}`,
		);
	}

	// 5. Create request metadata with agent info
	const requestMeta = { ...createRequestMetadata(req, url), costTrackingEpoch };
	requestMeta.id = reservationId;
	try {
		observation?.bindRequestId(requestMeta.id);
	} catch {
		log.warn("Request observation failed", { capture_gap: true });
	}
	if (options?.trustedNativeResponses === true) {
		markTrustedNativeResponses(requestMeta);
	}
	requestMeta.agentUsed = agentUsed;
	requestMeta.agentAttributionSource = agentAttributionSource;
	requestMeta.project = project;
	requestMeta.projectAttributionSource = projectAttributionSource;
	requestMeta.clientSessionId = requestBodyContext.getClientId();
	requestMeta.originalModel = originalModel;
	requestMeta.limitModel = requestModel;
	requestMeta.appliedModel = appliedModel;

	// xAI cache-native conversation identity (issue #319 minimal slice):
	// derive once per request and stash on the RequestMeta-keyed side channel
	// (see account-selector.ts) rather than widening RequestMeta's shape.
	// deriveXaiConvId is a no-op (returns null) unless CCFLARE_XAI_CACHE_NATIVE
	// is exactly "1" and clientSessionId is a valid session UUID, so this is
	// byte-for-byte a no-op when the feature is disabled.
	const xaiConvId = deriveXaiConvId(requestMeta.clientSessionId);
	if (xaiConvId) {
		setXaiConvId(requestMeta, xaiConvId);
	}

	// 5b. Session volume circuit breaker: a runaway subagent storm shows up as
	// one client session hammering /v1/messages. Count it here and, when
	// enforcement is enabled, reject before account selection burns upstream
	// quota. All identified traffic is counted: header-based exemptions would
	// be client-forgeable, and internal synthetic requests either carry no
	// client session (refresh probes, anonymous and thus ungoverned) or spend
	// upstream quota like any other request (keepalive replays) and belong in
	// the budget. This is a runaway-loop breaker, not an authentication
	// boundary: a client that omits session metadata entirely is out of scope.
	if (url.pathname === "/v1/messages") {
		const verdict = recordSessionRequest(requestMeta.clientSessionId);
		if (verdict?.rejected) {
			return buildSessionRejectResponse(verdict);
		}
	}

	const applyUsageThrottling = (accounts: Account[]) => {
		const settings = {
			fiveHourEnabled: ctx.config.getUsageThrottlingFiveHourEnabled(),
			weeklyEnabled: ctx.config.getUsageThrottlingWeeklyEnabled(),
		};
		if (!settings.fiveHourEnabled && !settings.weeklyEnabled) {
			return { available: accounts, throttled: [] as Account[] };
		}

		// Internal synthetic probes (auto-refresh window-reset checks, cache
		// keepalive replays) must never be usage-throttled. They exist
		// specifically to hit the real endpoint and observe state changes
		// (window resets, recovered accounts) — the same reason
		// selectAccountsForRequest already lets them bypass pause/rate-limit
		// checks (see account-selector.ts's isAutoRefreshBypass). Without this
		// exemption, a throttled-but-healthy account's own synthetic probe gets
		// our own 529 back; the auto-refresh scheduler then misreads that as an
		// endpoint failure and counts it toward its consecutive-failure pause
		// threshold (recordRefreshFailure), auto-pausing a healthy account the
		// instant its usage window resets and the scheduler re-probes it.
		const isSyntheticProbe = isInternalProbe(req.headers, ctx);
		if (isSyntheticProbe) {
			return { available: accounts, throttled: [] as Account[] };
		}

		const now = Date.now();
		const available: Account[] = [];
		const throttled: Account[] = [];

		// Model-aware throttling: a per-model weekly cap should only throttle
		// requests for that model. Use the effective (post-intercept) request
		// model; combo-routed requests assign per-slot models later, so skip
		// scoped caps (null) and rely on the flat windows + reactive out_of_credits.
		// combo routing sets meta.comboName during selection and CLEARS it on the
		// step-10 fallback; use it (not the stale comboSlotInfo WeakMap, which the
		// fallback does not clear) so fallback routing still applies per-model scoped
		// throttling for its now-known single model.
		const comboRouted = requestMeta.comboName != null;
		const effectiveModel = appliedModel ?? requestModel ?? null;

		for (const account of accounts) {
			const throttleUntil = getAccountUsageThrottleUntil(
				account.provider ?? "anthropic",
				usageCache.get(account.id),
				settings,
				now,
				{
					requestModel: comboRouted ? null : effectiveModel,
					scopedMode: "match",
				},
			);
			if (throttleUntil && throttleUntil > now) {
				throttled.push(account);
				continue;
			}
			available.push(account);
		}

		if (throttled.length > 0) {
			log.info(
				`Usage-throttled ${throttled.length} account(s): ${throttled.map((account) => account.name).join(", ")}`,
			);
		}

		return { available, throttled };
	};

	// xAI cache-native affinity must be recorded only once a response is
	// actually served, never at selection time — see recordXaiAffinitySuccess.
	// A no-op for any non-xai / non-official-endpoint account, or when the
	// feature is disabled (getXaiConvId returns null and the callee no-ops).
	const recordXaiAffinityIfServed = (account: Account) => {
		if (account.provider === "xai" && isOfficialXaiEndpoint(account)) {
			recordXaiAffinitySuccess(requestMeta, account.id);
		}
	};

	/**
	 * Return a refusal that was decided before any upstream was contacted, and
	 * record it as a request all the same.
	 *
	 * Recording matters: a routing rule that silently drops requests would make
	 * the dashboard show a quiet, healthy proxy while clients get 503s. Shared
	 * by every deliberate refusal so they cannot drift in what they report.
	 */
	const returnRefusal = async (
		refusalResponse: Response,
		errorCode: string,
		failoverAttempts: number,
		comboName: string | null,
	): Promise<Response> => {
		const disabledFallbackResponse = refusalResponse;
		const collector = tryGetUsageCollector();
		if (collector) {
			collector.handleStart({
				type: "start",
				messageId: crypto.randomUUID(),
				requestId: requestMeta.id,
				accountId: null,
				method: req.method,
				path: url.pathname,
				timestamp: requestMeta.timestamp,
				costTrackingEpoch: requestMeta.costTrackingEpoch,
				requestHeaders: Object.fromEntries(req.headers.entries()),
				requestBody: null,
				project: project ?? null,
				projectAttributionSource: projectAttributionSource ?? "none",
				agentAttributionSource: agentAttributionSource ?? "none",
				// The refusal's own status, not a hard-coded 503: every other refusal
				// routed through here is a 503, but `vision_unsupported` is a
				// request-level 400, and recording a 503 would put a status in the
				// request log that the client never received.
				responseStatus: refusalResponse.status,
				responseHeaders: Object.fromEntries(
					disabledFallbackResponse.headers.entries(),
				),
				isStream: false,
				providerName: ctx.provider.name,
				accountBillingType: null,
				accountAutoPauseOnOverageEnabled: 0,
				accountName: null,
				agentUsed: agentUsed || null,
				clientSessionId: requestMeta.clientSessionId ?? null,
				originalModel: originalModel || null,
				appliedModel: appliedModel || null,
				comboName,
				apiKeyId: apiKeyId || null,
				apiKeyName: apiKeyName || null,
				retryAttempt: 0,
				failoverAttempts,
			});
			try {
				await collector.handleEnd({
					type: "end",
					requestId: requestMeta.id,
					success: false,
					error: errorCode,
				});
			} catch (err) {
				log.error(
					`handleEnd failed for refused request ${requestMeta.id} (${errorCode})`,
					err,
				);
			}
		}
		cacheBodyStore.discardStaged(requestMeta.id);
		return disabledFallbackResponse;
	};

	const returnComboSessionFallbackDisabled = (
		comboName: string,
		failoverAttempts: number,
	): Promise<Response> =>
		returnRefusal(
			createComboSessionFallbackDisabledResponse(comboName),
			"combo_session_fallback_disabled",
			failoverAttempts,
			comboName,
		);

	// Record the pre-selection model refusal in request history.
	if (modelRestrictionDenied) {
		log.warn(
			`API key restrictions: refusing model "${deniedModel}" — key ${apiKeyName ?? apiKeyId ?? "(unknown)"} is limited to a model allowlist`,
		);
		return await returnRefusal(
			createApiKeyRestrictionResponse(
				"api_key_model_restricted",
				`This API key is not permitted to use the model "${deniedModel}".`,
				{ model: deniedModel ?? null },
			),
			"api_key_model_restricted",
			0,
			null,
		);
	}

	if (trackingEnabledForRequest() && limitCheckUnavailable) {
		return await returnRefusal(
			createLimitCheckUnavailableResponse(),
			"api_key_limit_check_unavailable",
			0,
			null,
		);
	}

	if (trackingEnabledForRequest() && blockingLimit) {
		const { limit, snapshot } = blockingLimit;
		return await returnRefusal(
			createApiKeySpendLimitResponse({
				limitUsd: limit.limitUsd,
				spentUsd: snapshot.spentUsd,
				reservedUsd: snapshot.reservedUsd,
				window: limit.window,
				scopeModel: limit.scopeModel,
				resetMs: snapshot.resetMs,
				fullRetryAfter: true,
			}),
			"api_key_limit_exceeded",
			0,
			null,
		);
	}

	// Spend limit, emitted. Decided above from the in-memory counter; recorded
	// through returnRefusal so a refused request lands in request history and
	// the dashboard fail-rate rather than silently vanishing.
	//
	// It sits AFTER the model allowlist and BEFORE account selection. After,
	// because a model this key may never use is the more fundamental denial
	// and reporting a budget problem for it would send the caller after the
	// wrong fix; before, because a request that is over budget should cost no
	// routing work at all.
	//
	// `warn` NEVER refuses. It falls through to the alert below and the
	// request proceeds exactly as it would with no limit set.
	if (trackingEnabledForRequest() && spendLimitExceeded && spendSnapshot) {
		if (keySpendLimit?.limitEnforce === "block") {
			log.warn(
				`API key spend limit: refusing request — key ${apiKeyName ?? apiKeyId ?? "(unknown)"} has spent ${spendSnapshot.spentUsd.toFixed(4)} of its ${spendSnapshot.limitUsd} limit`,
			);
			return await returnRefusal(
				createApiKeySpendLimitResponse({
					limitUsd: spendSnapshot.limitUsd,
					spentUsd: spendSnapshot.spentUsd,
					window: keySpendLimit.limitWindow,
					resetMs: spendSnapshot.resetMs,
				}),
				"api_key_limit_exceeded",
				0,
				null,
			);
		}
		// warn mode. The overage still has to be VISIBLE, or "warn" means
		// "silently ignore": the dashboard gauge shows it on every key row, and
		// this raises an alert through the existing alerts subsystem. The event
		// bus is the established seam for exactly this (auth-failure-events.ts
		// does the same thing from the refresh scheduler) — the alert service
		// lives in http-api, which depends on this package and not the other
		// way round, so the proxy emits and AlertService listens. No new
		// notification mechanism, and AlertService's own cooldown bucketing
		// stops a busy key from emitting one alert per request.
		log.warn(
			`API key spend limit exceeded (warn only) — key ${apiKeyName ?? apiKeyId ?? "(unknown)"} has spent ${spendSnapshot.spentUsd.toFixed(4)} of its ${spendSnapshot.limitUsd} limit`,
		);
		spendLimitEvents.emit("event", {
			apiKeyId: apiKeyId ?? "",
			apiKeyName: apiKeyName ?? null,
			spentUsd: spendSnapshot.spentUsd,
			limitUsd: spendSnapshot.limitUsd,
			window: keySpendLimit?.limitWindow ?? "rolling_30d",
		} satisfies SpendLimitExceededEvt);
	}

	// 6. Select accounts. Route on the model that will actually be sent
	// upstream (post-interceptor-rewrite), not the model the client asked
	// for — otherwise combo routing and family-based selection see a model
	// that no longer matches the outgoing request.
	const effectiveModel = resolveEffectiveModel(appliedModel, routingModel);
	const selectedAccounts = await selectAccountsForRequest(
		requestMeta,
		ctx,
		effectiveModel ?? undefined,
		{
			restrictions: keyRestrictions,
			familyComboOverrides: options?.familyComboOverrides,
		},
	);

	const { available: accounts, throttled: throttledAccounts } =
		applyUsageThrottling(selectedAccounts);

	// 7. Handle no accounts case
	if (accounts.length === 0) {
		// The API key's own account / provider allowlist emptied the pool
		// (recorded by account-selector.ts — seams 1 and 2). This is a policy
		// decision, not capacity, so it gets its own branch and must not fall
		// through to the pool_exhausted 503 below: that answer advertises a
		// Retry-After and invites a retry that can never succeed.
		//
		// It comes FIRST among the distinct branches on purpose. When the pool
		// was emptied by policy, every other diagnosis below is wrong by
		// construction — there was no capacity question to answer.
		const restrictionDenial = getApiKeyRestrictionDenial(requestMeta);
		if (restrictionDenial) {
			const detail =
				restrictionDenial.scope === "forced account"
					? "The account requested via x-better-ccflare-account-id is not permitted for this API key."
					: restrictionDenial.scope === "models"
						? "This API key is not permitted to use any model this request's combo routes to."
						: `This API key is restricted to specific ${restrictionDenial.scope}, and none of them can serve this request.`;
			const code =
				restrictionDenial.scope === "models"
					? "api_key_model_restricted"
					: "api_key_account_restricted";
			log.warn(`API key restrictions: ${detail}`);
			return await returnRefusal(
				createApiKeyRestrictionResponse(code, detail, {
					restricted_by: restrictionDenial.scope,
				}),
				code,
				0,
				null,
			);
		}

		// A pinned account whose provider this request excludes is another policy
		// decision, so it must not fall through to pool_exhausted below: that 503
		// advertises a Retry-After for a condition no amount of waiting changes.
		const providerExclusion = getProviderExclusionDenial(requestMeta);
		if (providerExclusion) {
			return await returnRefusal(
				createProviderExcludedResponse(providerExclusion),
				"provider_excluded",
				0,
				null,
			);
		}

		if (requestMeta.comboName && isComboSessionFallbackDisabled(ctx)) {
			return await returnComboSessionFallbackDisabled(requestMeta.comboName, 0);
		}

		// Model-scoped capacity filter (account-selector.ts) emptied the
		// candidate pool because every account is exhausted for this request's
		// model family — a structured, actionable response instead of the
		// generic pool_exhausted 503 or exhausting failover against accounts
		// already known to reject this model family.
		const exhaustionInfo = getModelFamilyExhaustionInfo(requestMeta);
		if (exhaustionInfo) {
			return createModelFamilyExhaustedResponse(exhaustionInfo);
		}

		if (throttledAccounts.length > 0) {
			return createUsageThrottledResponse(throttledAccounts);
		}

		// Nothing can serve the model that was asked for, and substituting one
		// is exactly what this setting forbids. Answering here — rather than
		// letting the generic pool_exhausted 503 answer — is what tells the
		// caller which model went unserved.
		//
		// This comes *after* the exhaustion and throttling branches on purpose.
		// An account that speaks the requested model but is out of quota right
		// now is a temporary, actionable state, and those branches carry the
		// `resetAt`/`Retry-After` that says when to come back. Answering
		// "nothing can serve this model" over them would replace a fact with a
		// falsehood and drop the retry time on the floor. What is left here is
		// the case this setting is actually about: the pool emptied because the
		// compatibility filter removed every candidate.
		if (effectiveModel && isForceAccountModelEnabled(ctx)) {
			return await returnRefusal(
				createForceAccountModelResponse(effectiveModel),
				"force_account_model_no_account",
				0,
				null,
			);
		}

		// Check feature flag for backwards compatibility. Internal probes are
		// exempt: passing one through unauthenticated earns a 401 from upstream,
		// which the auto-refresh scheduler reads as dead credentials for an
		// account this request never carried. A probe always gets the 503.
		if (
			process.env.CCFLARE_PASSTHROUGH_ON_EMPTY_POOL === "1" &&
			!isInternalProbe(req.headers, ctx)
		) {
			log.warn(ERROR_MESSAGES.NO_ACCOUNTS);
			return proxyUnauthenticated(
				req,
				url,
				requestMeta,
				finalBodyBuffer,
				finalCreateBodyStream,
				ctx,
				apiKeyId,
				apiKeyName,
			);
		}

		// Return 503 pool_exhausted response (default behavior)
		log.error(ERROR_MESSAGES.POOL_EXHAUSTED);

		// Log to request history via worker
		// Re-fetch from DB — selectedAccounts is empty here (strategy already
		// filtered out unavailable accounts), so we need fresh data to populate
		// per-account cooldown info in the 503 body.
		const allAccounts = (await ctx.dbOps.getAllAccounts()).filter(
			(a) =>
				(a.provider ?? "anthropic") === ctx.provider.name &&
				isAccountAllowedForApiKey(a, keyRestrictions),
		);

		// Build a usage snapshot map (id → snapshot) so createPoolExhaustedResponse
		// can surface `usage_exhausted` reasons and derive next_available_at /
		// Retry-After from the same telemetry the strategy just consulted.
		// Without this, accounts at 100% utilization with no rate_limited_until
		// fall through to the catch-all `unavailable` branch with a default
		// Retry-After of 60s — see incident 2026-07-30T20:24-22:20Z.
		//
		// The snapshot MUST pair utilization with the reset belonging to the SAME
		// window that produced the max — picking them independently (as the
		// pre-fix code did) pairs e.g. Zai's time_limit.max with tokens_limit's
		// reset and lies to clients about when capacity returns (Greptile review
		// on PR #365). The paired helper returns null when no telemetry exists.
		const usageSnapshots = new Map<string, AccountUsageSnapshot>();
		for (const account of allAccounts) {
			const cached = usageCache.get(account.id);
			if (!cached) continue;
			const provider = account.provider ?? "anthropic";
			const snapshot = getRepresentativeUsageSnapshotForProvider(
				cached,
				provider,
			);
			if (snapshot === null) continue;
			usageSnapshots.set(account.id, snapshot);
		}

		const poolExhaustedResponse = createPoolExhaustedResponse(
			allAccounts,
			usageSnapshots,
			"pool_exhausted",
			effectiveModel,
		);

		// Skip request-log staging for synthetic auto-refresh probes that
		// refuse because their target account is on a known cooldown. Logging
		// these as user-facing failures inflates the dashboard fail-rate without
		// reflecting any real client impact (issue #199, bug 2). The keepalive
		// scheduler already gets the equivalent treatment via its loop-prevention
		// header path; this brings auto-refresh in line.
		const isAutoRefreshProbe = isInternalProbe(
			req.headers,
			ctx,
			"auto-refresh",
		);
		if (!isAutoRefreshProbe) {
			// Log to request history via usage collector
			getUsageCollector().handleStart({
				type: "start",
				messageId: crypto.randomUUID(),
				requestId: requestMeta.id,
				accountId: null,
				method: req.method,
				path: url.pathname,
				timestamp: requestMeta.timestamp,
				costTrackingEpoch: requestMeta.costTrackingEpoch,
				requestHeaders: Object.fromEntries(req.headers.entries()),
				requestBody: null,
				project: project ?? null,
				projectAttributionSource: projectAttributionSource ?? "none",
				agentAttributionSource: agentAttributionSource ?? "none",
				responseStatus: poolExhaustedResponse.status,
				responseHeaders: Object.fromEntries(
					poolExhaustedResponse.headers.entries(),
				),
				isStream: false,
				providerName: ctx.provider.name,
				accountBillingType: null,
				accountAutoPauseOnOverageEnabled: 0,
				accountName: null,
				agentUsed: agentUsed || null,
				clientSessionId: requestMeta.clientSessionId ?? null,
				originalModel: originalModel || null,
				appliedModel: appliedModel || null,
				comboName: null,
				apiKeyId: apiKeyId || null,
				apiKeyName: apiKeyName || null,
				retryAttempt: 0,
				failoverAttempts: 0,
			});

			getUsageCollector()
				.handleEnd({
					type: "end",
					requestId: requestMeta.id,
					success: false,
					error: "pool_exhausted",
				})
				.catch((err: unknown) => {
					log.error(
						`handleEnd failed for pool_exhausted request ${requestMeta.id}`,
						err,
					);
				});
		}

		return poolExhaustedResponse;
	}

	// 8. Log selected accounts
	log.info(
		`Selected ${accounts.length} accounts: ${accounts.map((a) => a.name).join(", ")}`,
	);
	// Record the routing decision the proxy just made for the dashboard's
	// "observed routing order" display -- display-only telemetry, never fed
	// back into selection (see routing-observations.ts). Uses the same
	// effectiveModel the capacity filter (selectAccountsForRequest ->
	// getModelFamily) already routed on, so the family attribution can't
	// drift from what actually happened. Not the final word, though: the
	// combo-fallback re-selection below calls recordSelectedOrder again for
	// the same family when it actually runs, and that later call wins
	// (last-write-wins) since it reflects the accounts that really served
	// the request.
	recordSelectedOrder(effectiveModel, accounts, Date.now());
	if (
		process.env.DEBUG?.includes("proxy") ||
		process.env.DEBUG === "true" ||
		process.env.NODE_ENV === "development"
	) {
		log.info(`Request: ${req.method} ${url.pathname}`);
	}

	// 9. Try each account
	const comboInfo = getComboSlotInfo(requestMeta);
	const allowedAccountIds = new Set(accounts.map((account) => account.id));
	const filteredComboInfo = comboInfo
		? {
				...comboInfo,
				slots: comboInfo.slots.filter((slot) =>
					allowedAccountIds.has(slot.accountId),
				),
			}
		: null;
	let response: Response | null = null;
	let anyAccountAttempted = false;
	/**
	 * How many candidates this request skipped because their (account, model)
	 * pair is already known to refuse image input.
	 *
	 * Read by `everyEligibleRouteIsBlind` below, which is what makes the terminal
	 * `vision_unsupported` verdict possible at all: a skip is proof that a
	 * candidate is blind WITHOUT an attempt, so a pool where every route was
	 * skipped from the cache — zero upstream calls, zero refusals to count — is
	 * still a pool where nothing can read the image. Counting attempts alone, the
	 * way the reverted first attempt did, sees `0 === 0` there and has nothing to
	 * say. Counted per candidate (not per skip decision: the ungated retries below
	 * decline to re-ask a candidate the loop already counted).
	 */
	let visionSkips = 0;

	/**
	 * Candidates this request actually handed to `proxyWithAccount`, and how many
	 * of those had their upstream refuse the image.
	 *
	 * An attempt that refused is the other way a route becomes *known* blind —
	 * the first-hand way, and the one that writes the cache entry a later request
	 * skips on. An attempt that failed for any other reason proves nothing about
	 * the image, so it must hold the verdict open.
	 */
	let attempted = 0;
	let visionRejections = 0;

	/**
	 * Whether THIS request carries image content — resolved lazily, at most once
	 * per request and shared by every candidate, mirroring the thunk
	 * proxy-operations.ts uses on the response path.
	 *
	 * Walking the parsed body is O(messages x blocks) and a long conversation
	 * makes that non-trivial, so it must never run for a request that has no
	 * chance of being skipped. It only ever runs behind a cache hit — see
	 * `visionSkipModel`.
	 */
	let requestCarriesImagesResolved: boolean | null = null;
	const requestCarriesImages = () =>
		(requestCarriesImagesResolved ??=
			requestCarriesImageContent(requestBodyContext));

	/**
	 * Whether the request's own body carries a `provider` routing object.
	 * Resolved at most once, like {@link requestCarriesImages}: the parsed body
	 * is already standing by then (`visionKeyModelFor` reads the model off it),
	 * so this is one property read.
	 *
	 * The body is UNPATCHED here — slot overrides patch a copy inside
	 * `proxyWithAccount` — so a `provider` on it is the client's, not routing
	 * the selector applied.
	 */
	let clientProviderRoutingResolved: boolean | null = null;
	const clientProviderRouting = () =>
		(clientProviderRoutingResolved ??=
			requestBodyContext.getParsedJson()?.provider != null);

	/**
	 * Whether the vision capability cache may speak for a (account, keyModel)
	 * pair ON THIS REQUEST. It may not when the request carries a client
	 * `provider` the key does not represent: the key is the (account, model)
	 * pair, suffix included, so a key model WITHOUT a routing suffix says
	 * nothing about which upstream the client's `provider` selects — an entry
	 * under it was learned under some other routing (or none) and must neither
	 * skip a candidate nor prove a deferred one blind.
	 *
	 * A key model WITH a suffix is the opposite case: when a slot override
	 * carries one, `resolveSlotRouting` overwrites `body.provider` from it, so
	 * the effective routing IS the suffix already in the key, and the cache
	 * speaks for the pair exactly as it does without a client `provider`.
	 *
	 * The write side suppresses the mark under the same condition (see
	 * `visionRoutingUnrepresentedInKey` in proxy-operations.ts), so learn and
	 * skip stay symmetric: a suffixed slot pin learns and skips normally under
	 * a client `provider`, and a client `provider` with no suffix does neither.
	 */
	const cacheSpeaksForKeyModel = (keyModel: string): boolean =>
		!clientProviderRouting() || splitModelRouting(keyModel).routing != null;

	/**
	 * The model half of the vision capability key for a candidate: its combo
	 * slot's model override when one applied, otherwise the request's own model,
	 * with any provider-routing suffix left intact.
	 *
	 * ONE expression, shared by the skip decision, by the deferred-candidate
	 * check and by the attempted-pair key, because it has to be byte-identical to
	 * the one `proxyWithAccount` records a refusal under (`visionKeyModel` in
	 * proxy-operations.ts). A read that differs from the write by one character is
	 * a different key: the cache never hits, and the verdict silently loses every
	 * piece of evidence the cache was supposed to supply. The suffix stays in the
	 * key because it selects which upstream answers, so the same model id pinned to
	 * two providers is two capability questions.
	 */
	const visionKeyModelFor = (
		slotModelOverride: string | null | undefined,
	): string =>
		(slotModelOverride ? slotModelOverride : requestBodyContext.getModel()) ??
		"";

	/** Identity of an (account, model) capability question, for the sets below. */
	const candidatePairKey = (
		accountId: string,
		slotModelOverride: string | null | undefined,
	): string => `${accountId}\u0000${visionKeyModelFor(slotModelOverride)}`;

	/**
	 * Candidates that were eligible for this request but never reached an attempt,
	 * keyed by {@link candidatePairKey}: probe-gate suppressions in the loops
	 * below, combo slots the selector dropped, and accounts usage throttling held
	 * back. The selector's own drops are recorded separately, on `requestMeta` —
	 * see {@link getDeferredCandidates}, read at verdict time because the Step-10
	 * fallback re-selects and appends to that list.
	 *
	 * Each is a reason the verdict must stay retryable UNLESS the cache already
	 * knows the pair blind, which is checked in `everyEligibleRouteIsBlind`.
	 */
	const deferredCandidates = new Map<
		string,
		{ accountId: string; modelOverride: string | null }
	>();

	/**
	 * Pairs actually handed to `proxyWithAccount`. A deferred pair that was later
	 * attempted is no longer deferred — which is what keeps the ungated retries
	 * honest: they cover exactly one suppressed candidate, so a pool of two
	 * suppressed candidates still has one that was never asked.
	 */
	const attemptedPairs = new Set<string>();

	const noteDeferred = (
		accountId: string,
		modelOverride: string | null,
	): void => {
		deferredCandidates.set(candidatePairKey(accountId, modelOverride), {
			accountId,
			modelOverride,
		});
	};

	const noteAttempted = (
		accountId: string,
		modelOverride: string | null,
	): void => {
		attempted++;
		attemptedPairs.add(candidatePairKey(accountId, modelOverride));
		// proxyWithAccount stamps visionRejected per attempt; read it back after.
		requestMeta.visionRejected = false;
		requestMeta.contextOverflow = undefined;
	};

	/**
	 * The key model when this candidate must be skipped as known-blind, or null
	 * when it must be attempted.
	 *
	 * Evaluation order is the point of this function:
	 *
	 *     isVisionUnsupported(...)   one Map lookup — every candidate pays it
	 *       && requestCarriesImages()  the body walk — only a hit pays it
	 *
	 * A cache entry can only exist for a pair that refused an *image* request, so
	 * a hit is already strong evidence this request carries an image: the walk is
	 * a confirmation, not a filter. Text-only traffic — the overwhelming majority
	 * — never reaches it and pays one Map lookup per candidate, nothing else.
	 * The confirmation is still needed because the same (account, model) pair can
	 * serve a text-only request perfectly well, and the image gate (not this
	 * cache) governs whether an image is forwarded at all.
	 */
	const visionSkipModel = (
		candidate: Account,
		slotModelOverride: string | null | undefined,
	): string | null => {
		const keyModel = visionKeyModelFor(slotModelOverride);
		if (!isVisionUnsupported(candidate.id, keyModel)) return null;
		// A client `provider` the key does not represent (see
		// `cacheSpeaksForKeyModel`): still cheaper than the body walk below, and
		// the pair must be asked, not skipped.
		if (!cacheSpeaksForKeyModel(keyModel)) return null;
		return requestCarriesImages() ? keyModel : null;
	};

	/**
	 * Usage throttling — applied here, AFTER selection — is the one deferral the
	 * selector cannot see, so it is recorded here: an account held back for a
	 * usage window is out for minutes, not for good, which is exactly the
	 * time-bound kind of deferral that needs no eligibility filter.
	 *
	 * Keyed by what that account would have been asked for: under combo routing,
	 * its own slot's pin — an account can hold several slots, each pin is its own
	 * capability question, and deferring the request's own model instead would
	 * record a pair that was never on offer. Under pool routing, the request's
	 * own model (null resolves against the body in the verdict).
	 *
	 * The selector's own drops — pool accounts the strategy benched and combo
	 * slots it could not route — are recorded THERE, in account-selector.ts
	 * (`notePoolDeferrals` and the combo-slot recording beside it), where the
	 * account rows already live and the indefinite hold-out filter
	 * (`isIndefinitelyHeldOut`) can be applied without a DB read on this path.
	 * That filter is why the recording moved out of proxy.ts: a combo diff
	 * computed here sees only (accountId, modelOverride), so a manually paused
	 * or dead-token slot was indistinguishable from a cooling one and held the
	 * verdict open forever.
	 */
	if (comboInfo?.definitionSlots) {
		for (const account of throttledAccounts) {
			for (const slot of comboInfo.slots) {
				if (slot.accountId === account.id) {
					noteDeferred(slot.accountId, slot.modelOverride);
				}
			}
		}
	} else {
		for (const account of throttledAccounts) {
			noteDeferred(account.id, null);
		}
	}

	/**
	 * True only when every candidate that was ELIGIBLE for this request is known
	 * unable to serve its image — which is the one state in which "no model can
	 * read this image" is a permanent fact rather than a snapshot of who happened
	 * to be available.
	 *
	 * "Known" is either of:
	 *
	 *   - it was attempted and its upstream refused the image (`visionRejections`);
	 *   - it was never attempted because the capability cache already records it
	 *     blind (`visionSkips`) — the case availability-counting cannot see, and
	 *     the reason this predicate is built on the cache.
	 *
	 * and there is nothing left over. A candidate deferred for a temporary reason —
	 * probe-suppressed in a loop, dropped by the selector for a cooldown, a
	 * rate-limit window, a usage or capacity cap, or held back by usage throttling
	 * — blocks the verdict UNLESS the cache already knows that exact pair blind.
	 * The consequence is the point of the design: a cooling slot that is known
	 * blind no longer holds the verdict open, because knowledge survives cooldowns,
	 * probes and capacity filters and availability does not.
	 *
	 * A refusal the model-cycling fallback suppressed never reaches
	 * `visionRejections` (see `modelCycledTo` in proxy-operations.ts), so an attempt
	 * whose refusal belongs to a fallback alias counts as unknown capability and
	 * keeps the request retryable.
	 *
	 * Expressed as two sums rather than a chain of early returns so that the
	 * partition is the code: the three groups are disjoint by construction, since a
	 * candidate the loop reached was either skipped from the cache, suppressed by
	 * the probe gate, or handed to proxyWithAccount, and a candidate the selector
	 * dropped never reached the loop at all. `visionSkips` cancels out of the
	 * equality but not out of `eligible > 0`, which is exactly the case it exists
	 * for — an all-skipped pool has no attempts and no refusals to compare, so
	 * without those skips counted there is nothing to say the verdict is about.
	 */
	const everyEligibleRouteIsBlind = (): boolean => {
		const isKnownBlind = (deferred: {
			accountId: string;
			modelOverride: string | null;
		}): boolean => {
			const keyModel = visionKeyModelFor(deferred.modelOverride);
			// Same gate as the skip read: an entry the key does not represent
			// cannot prove a deferred pair blind either, or a client `provider`
			// would let a refusal learned under other routing answer a permanent
			// 400 for a pair that was never asked under this routing.
			return (
				cacheSpeaksForKeyModel(keyModel) &&
				isVisionUnsupported(deferred.accountId, keyModel)
			);
		};

		let eligible = attempted + visionSkips;
		let knownBlind = visionRejections + visionSkips;

		// A deferred pair that WAS attempted later in the same request is not
		// deferred at all — that is what each ungated retry does to exactly one
		// suppressed candidate. Skipping it here is what keeps the two sums over a
		// disjoint partition. It is deliberately not left to the cache: a refusal
		// writes the same pair a moment earlier, so the two usually agree, but the
		// first-hand fact is that this request asked, and that must not depend on
		// the entry still being there when the verdict runs (an invalidation or a
		// TTL expiry can land in between).
		const count = (
			deferred: { accountId: string; modelOverride: string | null },
			key: string,
		): void => {
			if (attemptedPairs.has(key)) return;
			eligible++;
			if (isKnownBlind(deferred)) knownBlind++;
		};

		for (const [key, deferred] of deferredCandidates) {
			count(deferred, key);
		}
		// The selector's own drops, read here rather than before the loops: the
		// Step-10 fallback re-selects and appends to that list.
		for (const deferred of getDeferredCandidates(requestMeta)) {
			count(
				deferred,
				candidatePairKey(deferred.accountId, deferred.modelOverride),
			);
		}

		// `eligible > 0` is what stops a request with no evidence at all from
		// satisfying the equality at zero and answering a permanent 400 about an
		// image no upstream was ever asked to read. `knownBlind === eligible`
		// subsumes "every attempt refused": with visionRejections <= attempted and
		// the blind deferrals <= all of them, the equality can only hold when both
		// are tight.
		return eligible > 0 && knownBlind === eligible;
	};

	/** The permanent, non-retryable answer for an image no eligible route can read. */
	const visionRefusal = () =>
		returnRefusal(
			createPoolExhaustedResponse([], undefined, "vision_unsupported"),
			"vision_unsupported",
			// Attempts past the first are failovers; the dashboard reads this to
			// show how far down the combo/pool the request got. Zero when every
			// candidate was skipped from the cache, which is honest — no upstream
			// was contacted at all.
			Math.max(0, attempted - 1),
			requestMeta.comboName ?? null,
		);

	const contextCheck = createContextWindowCheck(requestBodyContext);
	const skippedWindows: number[] = [];
	const overflowedPairs = new Set<string>();
	let upstreamOverflow: string | undefined;
	const tooSmallWindow = (modelOverride: string | null): number | null =>
		modelOverride && !url.pathname.endsWith("/count_tokens")
			? contextCheck.tooSmallWindow(modelOverride)
			: null;
	const contextOverflowResponse = (detail: string) =>
		createContextOverflowResponse(
			options?.trustedNativeResponses ||
				url.pathname.endsWith("/chat/completions")
				? "openai"
				: "anthropic",
			detail,
		);

	/** The candidates not known to be too small for this request. */
	const pairsThatCouldHoldRequest = (): string[] => {
		const pairs = new Set([...attemptedPairs, ...deferredCandidates.keys()]);
		for (const deferred of getDeferredCandidates(requestMeta)) {
			pairs.add(candidatePairKey(deferred.accountId, deferred.modelOverride));
		}
		return [...pairs].filter(
			(pair) =>
				!overflowedPairs.has(pair) &&
				tooSmallWindow(pair.slice(pair.indexOf("\u0000") + 1)) === null,
		);
	};

	/** Whether every pair is out for longer than {@link LONG_OUTAGE_MS}. */
	const allInLongOutage = async (pairs: string[]): Promise<boolean> => {
		if (pairs.length === 0) return true;
		const current = new Map(
			(await ctx.dbOps.getAllAccounts()).map((acc) => [acc.id, acc]),
		);
		const longOutageFrom = Date.now() + LONG_OUTAGE_MS;
		return pairs.every((pair) => {
			const separator = pair.indexOf("\u0000");
			const accountId = pair.slice(0, separator);
			const until = Math.max(
				current.get(accountId)?.rate_limited_until ?? 0,
				getModelCooldownUntil(accountId, pair.slice(separator + 1)) ?? 0,
			);
			return until >= longOutageFrom;
		});
	};

	const refuseAsOverflow = (detail: string): Promise<Response> =>
		returnRefusal(
			contextOverflowResponse(detail),
			"context_length_exceeded",
			Math.max(0, attempted - 1),
			requestMeta.comboName ?? null,
		);

	/**
	 * The overflow answer when size is what stopped this request: a candidate was
	 * too small (skipped, or its upstream said so), and every candidate that could
	 * hold the request is in a long outage. Null keeps the retryable answer.
	 */
	const contextOverflowVerdict = async (): Promise<Response | null> => {
		if (skippedWindows.length === 0 && !upstreamOverflow) return null;
		if (!(await allInLongOutage(pairsThatCouldHoldRequest()))) return null;
		return refuseAsOverflow(
			upstreamOverflow ??
				`${contextCheck.inputTokens()} tokens > ${Math.max(...skippedWindows)} maximum`,
		);
	};

	/**
	 * Asks the client to compact when the best available substitute is too small,
	 * so the conversation stays on it instead of moving down to a larger one.
	 *
	 * Null lets the next slot take the full request: the operator did not opt in,
	 * the session is unknown or was
	 * just asked (this is then usually its summary request), or a slot ahead of
	 * this one returns soon enough that compacting would lose detail for nothing.
	 */
	const requestCompaction = async (
		accountId: string,
		modelOverride: string | null,
		detail: string,
	): Promise<Response | null> => {
		if (process.env[COMPACT_BEFORE_LARGER_FALLBACK_ENV_VAR] !== "1")
			return null;
		const sessionId =
			requestMeta.clientSessionId ?? getHeaderSessionId(req.headers);
		if (!sessionId || url.pathname.endsWith("/count_tokens")) return null;
		const order = (comboInfo?.definitionSlots ?? []).map((slot) =>
			candidatePairKey(slot.accountId, slot.modelOverride),
		);
		const ahead = new Set(
			order.slice(0, order.indexOf(candidatePairKey(accountId, modelOverride))),
		);
		const largerAhead = pairsThatCouldHoldRequest().filter((pair) =>
			ahead.has(pair),
		);
		if (!(await allInLongOutage(largerAhead))) return null;
		if (!claimCompactionRequest(sessionId)) return null;
		log.info(
			`Asking session ${sessionId} to compact for model "${modelOverride}": ${detail}`,
		);
		return refuseAsOverflow(detail);
	};

	// A terminal CodeBuddy gateway rejection (11128) is the only failover
	// outcome that carries a client-meaningful explanation, so it is kept
	// across later attempts. If every candidate fails, the *last* such
	// rejection is returned to the client instead of the generic
	// "all accounts failed" 503 — otherwise the caller has to read server
	// logs to know why CodeBuddy refused. Sticky rather than last-wins: a
	// later attempt failing for an unrelated reason (429, 5xx) must not
	// erase the explanation.
	let terminalRejection: (() => Promise<Response | null>) | undefined;

	/**
	 * How the combo loop resolves the model override for index `index`: the
	 * slot's pin when the slot exists and its account matches the candidate at
	 * that index, null otherwise — the loop body's own expression, minus its
	 * desync log, factored out so the last-attempt look-ahead below can resolve
	 * a TAIL candidate's key the same way the loop will when it gets there.
	 */
	const slotOverrideFor = (index: number): string | null => {
		const slot = filteredComboInfo?.slots[index];
		return slot && slot.accountId === accounts[index].id
			? slot.modelOverride
			: null;
	};

	const routedSpendRefusal = async (
		modelOverride: string | null | undefined,
	): Promise<Response | null> => {
		if (!trackingEnabledForRequest()) return null;
		try {
			const model = splitModelRouting(
				modelOverride || effectiveModel || requestModel || "",
			).model;
			const blocked = await checkModelSpend(model || null);
			if (!blocked) return null;
			return await returnRefusal(
				createApiKeySpendLimitResponse({
					limitUsd: blocked.limit.limitUsd,
					spentUsd: blocked.snapshot.spentUsd,
					reservedUsd: blocked.snapshot.reservedUsd,
					window: blocked.limit.window,
					scopeModel: blocked.limit.scopeModel,
					resetMs: blocked.snapshot.resetMs,
					fullRetryAfter: true,
				}),
				"api_key_limit_exceeded",
				0,
				requestMeta.comboName ?? null,
			);
		} catch (error) {
			log.warn(`Routed spend limit check unavailable: ${String(error)}`);
			if (!trackingEnabledForRequest()) return null;
			const model = splitModelRouting(
				modelOverride || effectiveModel || requestModel || "",
			).model;
			if (!apiKeyId) return null;
			const counter = getApiKeySpendCounter(ctx.dbOps);
			const blocked = selectBlockingLimit(
				counter.getCachedChecks(
					apiKeyId,
					keyLimits,
					options?.limitWindowMode ?? "calendar",
					requestModel ?? null,
					model || null,
					Date.now(),
					reservationId,
				),
			);
			if (blocked)
				return await returnRefusal(
					createApiKeySpendLimitResponse({
						limitUsd: blocked.limit.limitUsd,
						spentUsd: blocked.snapshot.spentUsd,
						reservedUsd: blocked.snapshot.reservedUsd,
						window: blocked.limit.window,
						scopeModel: blocked.limit.scopeModel,
						resetMs: blocked.snapshot.resetMs,
						fullRetryAfter: true,
					}),
					"api_key_limit_exceeded",
					0,
					requestMeta.comboName ?? null,
				);
			if (
				!counter.shouldFailClosed(
					apiKeyId,
					keyLimits,
					options?.limitWindowMode ?? "calendar",
					requestModel ?? null,
					model || null,
				)
			)
				return null;
			return await returnRefusal(
				createLimitCheckUnavailableResponse(),
				"api_key_limit_check_unavailable",
				0,
				requestMeta.comboName ?? null,
			);
		}
	};

	if (keyLimits.length)
		setApiKeyRoutedSpendCheck(requestMeta, routedSpendRefusal);

	for (let i = 0; i < accounts.length; i++) {
		// For combo routing: enrich metadata with slot index and look up model override
		let modelOverride: string | null = null;
		if (filteredComboInfo?.slots[i]) {
			const slot = filteredComboInfo.slots[i];
			if (slot.accountId !== accounts[i].id) {
				log.error(
					`Combo slot/account desync: slot ${i} expects account ${slot.accountId} but got ${accounts[i].id}`,
				);
			} else {
				modelOverride = slot.modelOverride;
			}
			requestMeta.comboSlotIndex = i;
			log.info(
				`Attempting combo slot ${i}/${accounts.length - 1} on account ${accounts[i].name} with model "${modelOverride}"`,
			);
		}

		// Skip a route whose upstream already refused image input for this exact
		// model. Checked BEFORE the probe gate below, for two reasons: it is the
		// cheaper test, and `getRateLimitProbeAdmission` takes the single-flight
		// lease when it admits — a lease taken for a candidate we then skip would
		// hold a recovering account's probe open for a request that was never
		// going to be sent to it.
		const blindModel = visionSkipModel(accounts[i], modelOverride);
		if (blindModel !== null) {
			visionSkips++;
			log.debug(
				`Skipping account ${accounts[i].name} for model "${blindModel}": ` +
					`its upstream already refused image input for this pair, so the round-trip is not spent re-asking`,
			);
			continue;
		}

		const smallWindow = tooSmallWindow(modelOverride);
		if (smallWindow !== null) {
			skippedWindows.push(smallWindow);
			log.info(
				`Skipping account ${accounts[i].name} for model "${modelOverride}": the request has about ${contextCheck.inputTokens()} tokens and its window is ${smallWindow}`,
			);
			// A candidate held by the probe gate is not available to compact for.
			if (!wouldSuppressProbe(accounts[i])) {
				const compaction = await requestCompaction(
					accounts[i].id,
					modelOverride,
					`${contextCheck.inputTokens()} tokens > ${smallWindow} maximum`,
				);
				if (compaction) return compaction;
			}
			continue;
		}

		// Combo pins change the logical model before provider-native account
		// mappings. Those mappings retain the authorized logical identity.
		// Selection already drops pins the key may not use; this is the backstop.
		// Without a pin the model is the one authorized before selection.
		const routedModel = modelOverride
			? splitModelRouting(modelOverride).model
			: null;
		if (routedModel && !isModelAllowedForApiKey(routedModel, keyRestrictions)) {
			return returnRefusal(
				createApiKeyRestrictionResponse(
					"api_key_model_restricted",
					`This API key is not permitted to use the model "${routedModel}".`,
					{ model: routedModel },
				),
				"api_key_model_restricted",
				0,
				requestMeta.comboName ?? null,
			);
		}
		const spendRefusal = await routedSpendRefusal(modelOverride);
		if (spendRefusal) return spendRefusal;

		const probeAdmission = getRateLimitProbeAdmission(accounts[i]);
		if (probeAdmission === "suppressed") {
			// A mature cooldown just expired for this account and another
			// concurrent request is already probing it. Skip straight to the
			// next account instead of stampeding the recovering account.
			//
			// Record it as deferred: a suppressed account is only *temporarily*
			// unavailable, so unless the cache already knows this pair blind it
			// could read the image the moment the other request's probe finishes,
			// and the terminal verdict below must not claim otherwise.
			noteDeferred(accounts[i].id, modelOverride);
			continue;
		}

		anyAccountAttempted = true;
		noteAttempted(accounts[i].id, modelOverride);
		// The last actually-attempted candidate is not always the last pool
		// index: a probe-suppressed OR vision-skipped tail account gets skipped
		// via `continue` above rather than attempted. Look ahead at the
		// remaining candidates' CURRENT suppression state (without taking a
		// lease) to find out whether any of them would still be attempted after
		// this one. `visionSkipModel` is memoised and side-effect free, so
		// asking it here is safe — and necessary: a cached-blind tail that the
		// probe gate would happily admit used to read as "still to come", so
		// this account looked non-terminal, its persistent 502/529 was
		// discarded for a failover that then skipped the tail, and the client
		// got a generic 503 instead of the upstream's own status.
		const isLastAttemptedCandidate = accounts
			.slice(i + 1)
			.every(
				(candidate, offset) =>
					wouldSuppressProbe(candidate) ||
					visionSkipModel(candidate, slotOverrideFor(i + 1 + offset)) !==
						null ||
					tooSmallWindow(slotOverrideFor(i + 1 + offset)) !== null,
			);
		try {
			response = await proxyWithAccount(
				req,
				url,
				accounts[i],
				requestMeta,
				finalBodyBuffer,
				finalCreateBodyStream,
				i,
				ctx,
				modelOverride,
				apiKeyId,
				apiKeyName,
				requestBodyContext,
				!filteredComboInfo?.comboName && isLastAttemptedCandidate,
				(capture: () => Promise<Response | null>) => {
					terminalRejection = capture;
				},
				keyRestrictions,
			);
		} finally {
			if (probeAdmission === "admitted") {
				completeRateLimitProbe(accounts[i], "abandoned");
			}
		}

		if (response) {
			recordXaiAffinityIfServed(accounts[i]);
			return response;
		}

		if (requestMeta.visionRejected) visionRejections++;
		if (requestMeta.contextOverflow) {
			upstreamOverflow = requestMeta.contextOverflow;
			overflowedPairs.add(candidatePairKey(accounts[i].id, modelOverride));
			const compaction = await requestCompaction(
				accounts[i].id,
				modelOverride,
				upstreamOverflow,
			);
			if (compaction) return compaction;
		}

		// Log combo slot failure
		if (filteredComboInfo) {
			log.info(
				`Combo slot ${i} failed on account ${accounts[i].name}${i < accounts.length - 1 ? ", trying next slot" : ", all combo slots exhausted"}`,
			);
		}
	}

	// Every candidate was single-flight probe-gate suppressed — no account was
	// ever actually attempted. The gate's purpose is to prefer another account
	// over stampeding one that just recovered, not to drop the request when
	// there is no other account to prefer: retry the highest-priority
	// candidate once, bypassing the gate, instead of falling through to a hard
	// 503 against what may be a perfectly healthy account.
	const ungatedIndex = accounts.findIndex(
		(_, index) => tooSmallWindow(slotOverrideFor(index)) === null,
	);
	if (!anyAccountAttempted && ungatedIndex !== -1) {
		const i = ungatedIndex;
		let modelOverride: string | null = null;
		if (filteredComboInfo?.slots[i]?.accountId === accounts[i].id) {
			modelOverride = filteredComboInfo.slots[i].modelOverride;
		}
		// This retry was written for probe suppression, and it keeps that
		// behaviour untouched: a candidate that is merely mid-recovery is still
		// retried ungated. It must not, however, become a second door onto a route
		// the loop just skipped as known-blind — when every candidate was skipped
		// for refusing image input, `anyAccountAttempted` is false too, and
		// re-issuing here would spend exactly the round-trip the skip exists to
		// save. So the same test runs again on the one account this block would
		// use, and a hit falls through to the normal exhaustion path instead.
		// (`visionSkips` is not incremented: the loop already counted this
		// candidate, since it checks vision before the probe gate.)
		const retryBlindModel = visionSkipModel(accounts[i], modelOverride);
		if (retryBlindModel !== null) {
			log.debug(
				`Not retrying account ${accounts[i].name} ungated for model "${retryBlindModel}": ` +
					`it is known to refuse image input (${visionSkips} candidate(s) already skipped), ` +
					`so this request falls through to the exhaustion path instead of re-asking a blind route`,
			);
		} else {
			log.info(
				`All ${accounts.length} candidate account(s) were probe-gate suppressed; retrying account ${accounts[i].name} ungated`,
			);
			// This retry IS the request's terminal attempt by construction — the
			// loop above already exhausted every candidate before falling through
			// here. Unlike the loop's own `i === accounts.length - 1` check (which
			// tracks whether the CURRENT iteration is the last one), `i` is always
			// 0 in this block regardless of pool size, so that comparison would be
			// a constant `false` for any pool with more than one candidate — the
			// flag must instead depend only on whether this is combo routing.
			//
			// Counted like any other attempt, and the pair marked attempted so it
			// stops counting as deferred: this block covers exactly ONE of the
			// suppressed candidates, so a pool of two suppressed candidates still
			// leaves one that was never asked, and the verdict below stays
			// retryable for it.
			noteAttempted(accounts[i].id, modelOverride);
			const spendRefusal = await routedSpendRefusal(modelOverride);
			if (spendRefusal) return spendRefusal;
			response = await proxyWithAccount(
				req,
				url,
				accounts[i],
				requestMeta,
				finalBodyBuffer,
				finalCreateBodyStream,
				i,
				ctx,
				modelOverride,
				apiKeyId,
				apiKeyName,
				requestBodyContext,
				!filteredComboInfo?.comboName,
				(capture: () => Promise<Response | null>) => {
					terminalRejection = capture;
				},
				keyRestrictions,
			);

			if (response) {
				recordXaiAffinityIfServed(accounts[i]);
				return response;
			}
			if (requestMeta.visionRejected) visionRejections++;
		}
	}

	// 10. Combo fallback: if combo routing was active and all slots failed,
	//     fall back to normal SessionStrategy routing (REQ-14)
	let fallbackAccounts: Account[] | null = null;
	if (filteredComboInfo?.comboName) {
		if (isComboSessionFallbackDisabled(ctx)) {
			log.warn(
				`All combo slots failed for combo "${filteredComboInfo.comboName}", session fallback disabled by the Combo Session Fallback setting (Settings → Advanced)`,
			);
			// When every eligible route is known blind, the image-specific cause
			// outranks the config-level one: this response is a 503 saying "please
			// try again later", which is wrong when no slot can ever read the image
			// and would have the client retry forever. The WARN above still tells
			// the operator which setting kept the pool untried, so nothing is lost
			// by answering the more accurate cause.
			//
			// Note what makes this safe where the reverted first attempt was not:
			// the untried pool is not assumed blind, it is checked. Its candidates
			// are in `deferredCandidates` / `getDeferredCandidates` unless the
			// capability cache already knows them blind, so a pool that might have
			// served the image keeps the retryable config-level answer.
			if (everyEligibleRouteIsBlind()) return await visionRefusal();
			const overflow = await contextOverflowVerdict();
			if (overflow) return overflow;
			return await returnComboSessionFallbackDisabled(
				filteredComboInfo.comboName,
				accounts.length,
			);
		}

		log.warn(
			`All combo slots failed for combo "${filteredComboInfo.comboName}", falling back to SessionStrategy routing`,
		);
		// Clear combo info and retry with normal routing. Pass the effective
		// model + skipCombo:true so this re-selection (a) applies the same
		// model-scoped capacity filter as the initial selection instead of
		// blindly re-attempting the just-failed combo accounts unfiltered, and
		// (b) does not re-trigger the same combo lookup — the combo lookup is
		// keyed on the model's family, not on requestMeta.comboName, so clearing
		// comboName alone would not make it inert.
		requestMeta.comboName = null;
		requestMeta.comboSlotIndex = null;
		const selectedFallbackAccounts = await selectAccountsForRequest(
			requestMeta,
			ctx,
			effectiveModel ?? undefined,
			// The key's allowlist has to be repeated here: this re-selection is
			// what actually serves the request when a combo falls back, and
			// dropping it would make a combo failure a restriction bypass.
			{ skipCombo: true, restrictions: keyRestrictions },
		);
		const {
			available: filteredFallbackAccounts,
			throttled: throttledFallbackAccounts,
		} = applyUsageThrottling(selectedFallbackAccounts);
		fallbackAccounts = filteredFallbackAccounts;
		// Same usage-throttling deferral as the initial selection. This one is
		// unconditional: the fallback re-selection cleared comboName and passed
		// skipCombo, so it is pool routing and every candidate here would have been
		// asked for the request's own model.
		for (const account of throttledFallbackAccounts) {
			noteDeferred(account.id, null);
		}
		// This re-selection is what actually serves the request when a combo
		// falls back to SessionStrategy routing, so it must overwrite the
		// dashboard's "observed routing order" entry the initial selection
		// recorded above -- otherwise the table would keep showing the failed
		// combo order as the (stale, never-served) last decision for this
		// family. recordSelectedOrder's last-write-wins semantics make this
		// safe to call unconditionally.
		recordSelectedOrder(effectiveModel, fallbackAccounts, Date.now());

		if (fallbackAccounts.length > 0) {
			log.info(
				`Fallback: trying ${fallbackAccounts.length} SessionStrategy accounts`,
			);
			let anyFallbackAttempted = false;
			for (let i = 0; i < fallbackAccounts.length; i++) {
				// Same known-blind skip as the main loop, and ahead of the probe gate
				// for the same two reasons. The fallback path is never combo-routed
				// (comboName was cleared before the re-selection), so there is no slot
				// override and the key model is the request's own — which is a
				// DIFFERENT key from the one a combo slot's pin produced, so a slot
				// skipped above does not skip the same account here. Correct: without
				// the pin a different upstream may answer, and that upstream has not
				// refused anything yet.
				const blindModel = visionSkipModel(fallbackAccounts[i], null);
				if (blindModel !== null) {
					visionSkips++;
					log.debug(
						`Skipping fallback account ${fallbackAccounts[i].name} for model "${blindModel}": ` +
							`its upstream already refused image input for this pair, so the round-trip is not spent re-asking`,
					);
					continue;
				}

				const spendRefusal = await routedSpendRefusal(null);
				if (spendRefusal) return spendRefusal;
				const probeAdmission = getRateLimitProbeAdmission(fallbackAccounts[i]);
				if (probeAdmission === "suppressed") {
					// As in the main loop: temporarily unavailable, so it holds the
					// terminal verdict open unless the cache already knows it blind.
					noteDeferred(fallbackAccounts[i].id, null);
					continue;
				}

				anyFallbackAttempted = true;
				noteAttempted(fallbackAccounts[i].id, null);
				// Same rationale as the main loop above: a probe-suppressed tail
				// candidate is skipped via `continue`, so the last pool index is
				// not necessarily the last one actually attempted — and the same
				// goes for a tail the vision cache will skip. The fallback path is
				// never combo-routed (comboName was cleared before the
				// re-selection), so there is no slot pin to resolve: the key model
				// is the request's own.
				const isLastAttemptedFallback = fallbackAccounts
					.slice(i + 1)
					.every(
						(candidate) =>
							wouldSuppressProbe(candidate) ||
							visionSkipModel(candidate, null) !== null,
					);
				try {
					response = await proxyWithAccount(
						req,
						url,
						fallbackAccounts[i],
						requestMeta,
						finalBodyBuffer,
						finalCreateBodyStream,
						i,
						ctx,
						undefined, // No model override for fallback path
						apiKeyId,
						apiKeyName,
						requestBodyContext,
						isLastAttemptedFallback,
						(capture: () => Promise<Response | null>) => {
							terminalRejection = capture;
						},
						keyRestrictions,
					);
				} finally {
					if (probeAdmission === "admitted") {
						completeRateLimitProbe(fallbackAccounts[i], "abandoned");
					}
				}

				if (response) {
					recordXaiAffinityIfServed(fallbackAccounts[i]);
					return response;
				}
				if (requestMeta.visionRejected) visionRejections++;
			}

			// Same rationale as the main account loop above: an entirely
			// suppressed fallback pool must not fall through to a hard failure.
			if (!anyFallbackAttempted && fallbackAccounts.length > 0) {
				const i = 0;
				// And the same guard as the main loop's ungated retry: it exists for
				// probe suppression, not as a second door onto a route the fallback
				// loop just skipped as known-blind.
				const retryBlindModel = visionSkipModel(fallbackAccounts[i], null);
				if (retryBlindModel !== null) {
					log.debug(
						`Not retrying fallback account ${fallbackAccounts[i].name} ungated for model "${retryBlindModel}": ` +
							`it is known to refuse image input (${visionSkips} candidate(s) already skipped), ` +
							`so this request falls through to the exhaustion path instead of re-asking a blind route`,
					);
				} else {
					log.info(
						`All ${fallbackAccounts.length} fallback candidate(s) were probe-gate suppressed; retrying account ${fallbackAccounts[i].name} ungated`,
					);
					// Same rationale as the main-loop block above: this retry is the
					// terminal attempt by construction (the fallback loop already
					// exhausted every candidate), and the fallback path is never
					// combo-routed (comboName was cleared before re-selection), so the
					// flag is unconditionally true here.
					//
					// Counted, and its pair marked attempted so it stops counting as
					// deferred — as in the main loop's ungated retry, this covers one
					// suppressed candidate and no more.
					noteAttempted(fallbackAccounts[i].id, null);
					const spendRefusal = await routedSpendRefusal(null);
					if (spendRefusal) return spendRefusal;
					response = await proxyWithAccount(
						req,
						url,
						fallbackAccounts[i],
						requestMeta,
						finalBodyBuffer,
						finalCreateBodyStream,
						i,
						ctx,
						undefined,
						apiKeyId,
						apiKeyName,
						requestBodyContext,
						true,
						(capture: () => Promise<Response | null>) => {
							terminalRejection = capture;
						},
						keyRestrictions,
					);

					if (response) {
						recordXaiAffinityIfServed(fallbackAccounts[i]);
						return response;
					}
					if (requestMeta.visionRejected) visionRejections++;
				}
			}
		} else {
			const overflow = await contextOverflowVerdict();
			if (overflow) return overflow;
			// Same no-accounts resolver order as the initial selection (Step 7):
			// capacity-exhaustion first (structured, actionable response instead
			// of falling through to a generic failure), then usage-throttling.
			const fallbackExhaustionInfo = getModelFamilyExhaustionInfo(requestMeta);
			if (fallbackExhaustionInfo) {
				cacheBodyStore.discardStaged(requestMeta.id);
				return createModelFamilyExhaustedResponse(fallbackExhaustionInfo);
			}
			if (throttledFallbackAccounts.length > 0) {
				cacheBodyStore.discardStaged(requestMeta.id);
				return createUsageThrottledResponse(throttledFallbackAccounts);
			}
		}
	}

	// 11. All accounts failed - check if OAuth token issues are the cause
	const allAttemptedAccounts = filteredComboInfo
		? [...accounts, ...(fallbackAccounts ?? [])]
		: accounts;
	const oauthAccounts = allAttemptedAccounts.filter((acc) => acc.refresh_token);
	const needsReauth = oauthAccounts.filter((acc) =>
		isRefreshTokenLikelyExpired(acc),
	);

	// Every candidate eligible for this request is known unable to serve its
	// image: each was either attempted and refused, or is recorded in the
	// capability cache as blind, and nothing was deferred for a temporary reason
	// with its capability still unknown. No account is benched and nothing is
	// cooling down, so answering as an exhausted pool ("503, come back later")
	// would be wrong twice over — the same image fails the same way forever, and
	// nothing here is actually exhausted.
	//
	// Placed before the needsReauth throw and terminalRejection: both would
	// otherwise claim the request with a less accurate cause. An account needing
	// re-authentication cannot rescue an image no route can read, and a sticky
	// gateway rejection is an explanation of one attempt, not of the image.
	// `everyEligibleRouteIsBlind` already keeps a reauth-needing account it never
	// asked holding the verdict open, so this cannot pre-empt a reauth message
	// that would actually have been the actionable one.
	if (everyEligibleRouteIsBlind()) return await visionRefusal();
	const overflow = await contextOverflowVerdict();
	if (overflow) return overflow;

	if (needsReauth.length > 0) {
		// Quote account names to prevent command injection (defense-in-depth)
		const reauthCommands = needsReauth
			.map(
				(acc) =>
					`bun run cli --reauthenticate "${acc.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
			)
			.join("\n  ");
		cacheBodyStore.discardStaged(requestMeta.id);
		throw new ServiceUnavailableError(
			`All accounts failed to proxy the request. OAuth tokens have expired for accounts: ${needsReauth.map((acc) => acc.name).join(", ")}.\n\nPlease re-authenticate:\n  ${reauthCommands}`,
			ctx.provider.name,
		);
	}

	if (terminalRejection !== undefined) {
		// The replay bypasses forwardToClient, the path that normally lets
		// usage-collector's onSummary delete this request's staged body. Drop it
		// here, or repeated all-candidates-rejected failures would sit in the
		// 64 MiB staging allowance and evict bodies of active requests.
		cacheBodyStore.discardStaged(requestMeta.id);
		const rejectionResponse = await terminalRejection();
		if (rejectionResponse) return rejectionResponse;
	}

	cacheBodyStore.discardStaged(requestMeta.id);
	throw new ServiceUnavailableError(
		`${ERROR_MESSAGES.ALL_ACCOUNTS_FAILED} (${allAttemptedAccounts.length} attempted)`,
		ctx.provider.name,
	);
}

/**
 * Injects `ttl: "1h"` into system-level cache_control blocks that are missing a TTL.
 * ArrayBuffer overload: returns modified buffer or null (no changes).
 * RequestBodyContext overload: mutates in-place via markDirty(); return value unused.
 */
export function injectSystemCacheTtl(buf: ArrayBuffer): ArrayBuffer | null;
export function injectSystemCacheTtl(context: RequestBodyContext): void;
export function injectSystemCacheTtl(
	input: ArrayBuffer | RequestBodyContext,
): ArrayBuffer | null {
	const bodyContext =
		input instanceof RequestBodyContext ? input : new RequestBodyContext(input);
	try {
		const body = bodyContext.getParsedJson() as
			| (RequestJsonBody & {
					system?: Array<{ cache_control?: { type?: string; ttl?: string } }>;
			  })
			| null;
		if (!body) return null;
		if (!Array.isArray(body.system)) return null;
		const blocksToUpdate = body.system.filter(
			(block) =>
				block.cache_control?.type === "ephemeral" && !block.cache_control.ttl,
		);
		if (blocksToUpdate.length === 0) return null;
		bodyContext.mutateParsedJson((b) => {
			const typedBody = b as RequestJsonBody & {
				system: Array<{ cache_control?: { type?: string; ttl?: string } }>;
			};
			for (const block of typedBody.system) {
				if (
					block.cache_control?.type === "ephemeral" &&
					!block.cache_control.ttl
				) {
					block.cache_control.ttl = "1h";
				}
			}
		});
		return bodyContext.getBuffer();
	} catch {
		return null;
	}
}
