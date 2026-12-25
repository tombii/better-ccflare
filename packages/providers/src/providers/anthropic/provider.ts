import {
	BUFFER_SIZES,
	mapModelName,
	readCacheCreation1hInputTokens,
	validateEndpointUrl,
} from "@better-ccflare/core";
import { sanitizeProxyHeaders } from "@better-ccflare/http-common";
import { Logger } from "@better-ccflare/logger";
import type { Account } from "@better-ccflare/types";
import { BaseProvider } from "../../base";
import type { RateLimitInfo, TokenRefreshResult } from "../../types";
import { transformRequestBodyModel } from "../../utils/model-mapping";
import {
	applyAnthropicReasoningEffort,
	type ReasoningEffortTarget,
} from "../../utils/reasoning-effort";
import { drainReader } from "../../utils/stream-drain";

// Hard rate limit statuses that should block account usage
const HARD_LIMIT_STATUSES = new Set([
	"rate_limited",
	"blocked",
	"queueing_hard",
	"payment_required",
]);

// Maximum allowed reset time: 24 hours from now.
// Prevents a pathological Retry-After value from keeping an account
// cooled down for days (or effectively forever with "Infinity").
const MAX_RESET_MS = 24 * 60 * 60 * 1000;

/**
 * Clamp a candidate reset-time epoch-ms value.
 *
 * Returns:
 *   - `undefined` if the input is NaN, not finite, or <= now (already in the past).
 *   - `Math.min(input, now + MAX_RESET_MS)` otherwise — capped at 24 h from now.
 */
function clampResetTime(candidateMs: number, now: number): number | undefined {
	if (!Number.isFinite(candidateMs) || candidateMs <= now) {
		return undefined;
	}
	return Math.min(candidateMs, now + MAX_RESET_MS);
}

// Soft warning statuses that should not block account usage
const _SOFT_WARNING_STATUSES = new Set(["allowed_warning", "queueing_soft"]);

/**
 * Anthropic returns this header value (via
 * `anthropic-ratelimit-unified-overage-disabled-reason`) when credits/overage
 * are depleted for a specific model or beta (e.g. context-1m). This is
 * model/beta-scoped, NOT account-wide — other models on the same account still
 * succeed — so the account must NOT be benched; the proxy fails over per-request.
 */
export const OUT_OF_CREDITS_REASON = "out_of_credits";

/**
 * Returns true iff the response carries the exact (case-sensitive)
 * `anthropic-ratelimit-unified-overage-disabled-reason: out_of_credits` header.
 * This signals model/beta-scoped credit depletion, not an account-wide block —
 * callers should fail over without benching the account.
 */
export function isAnthropicOutOfCredits(response: Response): boolean {
	return (
		response.headers.get(
			"anthropic-ratelimit-unified-overage-disabled-reason",
		) === OUT_OF_CREDITS_REASON
	);
}

/**
 * Anthropic returns this 400 `invalid_request_error` when a Claude OAuth
 * account's "extra usage" credit balance is depleted for third-party-app
 * traffic (e.g. OpenCode), as opposed to the plan's included quota. This is
 * a billing-policy rejection, not a rate limit — callers must NOT bench the
 * account, since some models/routes may still succeed; this exists purely
 * for labeling in request history / the dashboard.
 */
export const EXTRA_USAGE_EXHAUSTED_REASON = "extra_usage_exhausted";

/**
 * Any provider's HTTP 402: the account's money/quota upstream is exhausted —
 * a Mistral balance or included monthly usage, or an OpenRouter/NanoGPT-style
 * reseller's credit balance. The request itself is fine, so callers fail over
 * to the next account instead of retrying; the account is never benched
 * (credits can return at any moment via a top-up, or at a billing rollover
 * we cannot observe) and the condition does not count as a circuit failure.
 * Recorded on the request for dashboard visibility only.
 */
export const UPSTREAM_402_OUT_OF_CREDITS_REASON = "upstream_402_out_of_credits";

export async function isAnthropicExtraUsageExhausted(
	response: Response,
): Promise<boolean> {
	if (response.status !== 400) return false;
	try {
		// Clone only after the content-type gate. Cloning first teed the body
		// and then returned early for every non-JSON 400 (gateway error pages,
		// plain-text upstream errors), leaving that copy unread forever — the
		// tee then keeps buffering for whoever consumes the original. See #356.
		const contentType = response.headers.get("content-type");
		if (!contentType?.includes("application/json")) return false;
		const json = await response.clone().json();
		return (
			json?.error?.type === "invalid_request_error" &&
			typeof json?.error?.message === "string" &&
			json.error.message.toLowerCase().includes("extra usage")
		);
	} catch {
		return false;
	}
}

/**
 * Anthropic returns 403 `permission_error` when the account's ORGANIZATION —
 * not the account's quota — forbids the request: OAuth disabled org-wide,
 * Claude Code subscription access turned off by an admin, and the like. The
 * account cannot serve ANY request until someone changes a setting upstream,
 * so it must be benched and the request failed over, exactly like an exhausted
 * quota window. Distinct from `out_of_credits` / `extra_usage_exhausted`,
 * which are scoped to a model or surface and leave the account routable.
 */
export const ORG_PERMISSION_DENIED_REASON = "org_permission_denied";

/**
 * The only `details.error_code` value observed alongside `permission_error`
 * for this condition. Not every observed body carries `details` at all (see
 * below), so this is an allow-when-present check, not a required match.
 */
const ORG_PERMISSION_DENIED_ERROR_CODE = "oauth_not_allowed_for_organization";

/**
 * Returns true iff the response is a 403 carrying Anthropic's
 * `error.type: "permission_error"`, narrowed to the org-block condition this
 * predicate exists to detect (see below) rather than every possible cause of
 * a `permission_error` 403.
 *
 * KEYED ON `error.type`, DELIBERATELY NOT ON THE MESSAGE. Two different
 * wordings of the same condition were observed on one organization within the
 * same hour — `/api/oauth/usage` answers "OAuth authentication is currently
 * not allowed for this organization." (with
 * `details.error_code: oauth_not_allowed_for_organization`), while
 * `/v1/messages` tells Claude Code "Your organization has disabled Claude
 * subscription access for Claude Code…" with no `details` object at all.
 * Anthropic owns that copy and can reword it without notice; `error.type` is
 * the machine-readable field and the only part stable enough to route on.
 * `x-should-retry: false` accompanied every observed instance and
 * corroborates the classification, but is not required here: gating on it
 * would fail closed — straight back to forwarding the 403 to the client —
 * the moment a variant omits it.
 *
 * `details.error_code` is checked the same way: REQUIRED to equal
 * `oauth_not_allowed_for_organization` when present, but not required to be
 * present at all, since the Claude-Code-specific wording never included a
 * `details` object in the observed sample. This means a `permission_error`
 * 403 that carries a *different*, unrecognized `error_code` — e.g. a
 * scoped/per-request permission rejection Anthropic hasn't been observed to
 * send yet — does NOT match and falls through to the pre-existing
 * pass-through behavior instead of benching the account on an unproven
 * cause. Only a body with no error_code, or the one known code, matches.
 *
 * `requireErrorCode` drops the no-error_code form. The proxy sets it for every
 * path except `/v1/messages`, the only one the code-less body was observed on:
 * elsewhere such a 403 cannot be told apart from "this endpoint is not enabled
 * for you", which every account answers identically, so benching on it drains
 * the pool (issue #301 again). Accepted trade-off: a real org block answering
 * another path without a code is passed through to the client, and the account
 * is benched only on its next `/v1/messages` request.
 *
 * Narrow by construction in two more ways:
 *   - A non-JSON 403 (edge/WAF block page) does NOT match. Such a block
 *     usually rejects every account identically, and benching the pool one
 *     account per attempt is the pool-drain failure mode of issue #301.
 *   - The content-type gate runs BEFORE `.clone()`. Cloning first tees the
 *     body and then returns early for every non-JSON 403, stranding that copy
 *     unread while the tee keeps buffering for whoever consumes the original
 *     (issue #356) — same ordering as `isAnthropicExtraUsageExhausted` above.
 */
export async function isAnthropicOrgPermissionDenied(
	response: Response,
	options: { requireErrorCode?: boolean } = {},
): Promise<boolean> {
	if (response.status !== 403) return false;
	try {
		const contentType = response.headers.get("content-type");
		if (!contentType?.includes("application/json")) return false;
		const json = await response.clone().json();
		if (json?.error?.type !== "permission_error") return false;
		const errorCode = json?.error?.details?.error_code;
		return (
			(errorCode === undefined && !options.requireErrorCode) ||
			errorCode === ORG_PERMISSION_DENIED_ERROR_CODE
		);
	} catch {
		return false;
	}
}

const log = new Logger("AnthropicProvider");

export class AnthropicProvider extends BaseProvider {
	name = "anthropic";

	canHandle(_path: string): boolean {
		// Handle all paths for now since this is Anthropic-specific
		return true;
	}

	/** The transform writes the native `output_config.effort`. */
	reasoningEffortTarget(): ReasoningEffortTarget {
		return "output_config";
	}

	async refreshToken(
		account: Account,
		clientId: string,
	): Promise<TokenRefreshResult> {
		// Debug: Log account classification
		log.debug(`Account classification for ${account.name}:`, {
			hasApiKey: !!account.api_key,
			hasAccessToken: !!account.access_token,
			hasRefreshToken: !!account.refresh_token,
			provider: account.provider,
		});

		// Determine account type based on token presence (same logic as re-authentication)
		const isConsoleMode = !!account.api_key;
		const accountType = isConsoleMode ? "Console (API key)" : "CLI (OAuth)";
		log.debug(`Account type: ${accountType}`);

		if (isConsoleMode) {
			// For console API key accounts, return the API key directly
			if (!account.api_key) {
				throw new Error(
					`No API key available for console account ${account.name}`,
				);
			}

			log.info(`Using API key for console account ${account.name}`);

			return {
				accessToken: account.api_key,
				expiresAt: Date.now() + 24 * 60 * 60 * 1000, // API keys don't expire, but set a reasonable time
				refreshToken: "", // Empty string prevents DB update for console mode
			};
		}

		// For OAuth accounts (claude-oauth), use the OAuth refresh flow
		if (!account.refresh_token) {
			throw new Error(`No refresh token available for account ${account.name}`);
		}

		log.info(
			`Refreshing OAuth token for account ${account.name} with client ID: ${clientId}`,
		);

		// Metadata only: the refresh token is a long-lived credential and must
		// never be written to the log, not even a preview.
		log.debug(`Token refresh attempt for ${account.name}:`, {
			clientId,
			refreshTokenLength: account.refresh_token.length,
			hasRefreshToken: true,
		});

		const requestBody = {
			grant_type: "refresh_token",
			refresh_token: account.refresh_token,
			client_id: clientId,
		};

		const response = await fetch("https://platform.claude.com/v1/oauth/token", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify(requestBody),
		});

		log.debug(`Response status: ${response.status} ${response.statusText}`, {
			headers: Object.fromEntries(response.headers.entries()),
		});

		if (!response.ok) {
			let errorMessage = response.statusText;
			let errorData: unknown = null;
			try {
				const responseText = await response.text();
				log.debug("Error response body:", responseText);
				errorData = JSON.parse(responseText);
				const errorObj = errorData as {
					error?: string;
					error_description?: string;
					message?: string;
				};
				// Preserve the machine-readable RFC-6749 error code (e.g.
				// "invalid_grant") ahead of any human-readable description. When only
				// error_description is surfaced the code is discarded, and the
				// token-manager's requires_reauth detection — which keys on that code —
				// silently misses a dead refresh token (the exact 43h-undetected
				// incident this feature exists for).
				errorMessage =
					[errorObj.error, errorObj.error_description || errorObj.message]
						.filter(Boolean)
						.join(": ") || errorMessage;

				// Log specific OAuth authentication errors
				if (response.status === 401 && typeof errorMessage === "string") {
					if (
						errorMessage.includes(
							"OAuth authentication is currently not supported",
						)
					) {
						log.error(
							`OAuth authentication not supported for ${account.name} - the refresh token may be revoked or invalid. Account may need re-authentication.`,
						);
					} else if (
						errorMessage.includes("invalid_grant") ||
						errorMessage.includes("invalid_refresh_token")
					) {
						log.error(
							`Refresh token invalid or expired for ${account.name} - account needs re-authentication`,
						);
					}
				}
			} catch {
				// If we can't parse the error response, use the status text
				log.error(
					`Failed to parse token refresh error response for ${account.name}: ${response.statusText}`,
				);
			}
			log.error(
				`Token refresh failed for ${account.name}: Status ${response.status}, Error: ${errorMessage}`,
				errorData,
			);
			throw new Error(
				`Failed to refresh token for account ${account.name}: ${errorMessage}`,
			);
		}

		const json = (await response.json()) as {
			access_token: string;
			expires_in: number;
			refresh_token?: string;
		};

		log.debug(`token response for ${account.name}:`, {
			expiresIn: json.expires_in,
			hasRefreshToken: !!json.refresh_token,
			responseKeys: Object.keys(json),
		});
		// Ensure we always return a refresh token
		const refreshToken = json.refresh_token || account.refresh_token;

		if (!json.refresh_token) {
			log.warn(
				`Anthropic refresh endpoint did not return a refresh_token for ${account.name} - continuing with previous one`,
			);
		} else {
			log.info(
				`Token refresh successful for ${account.name}, new refresh token provided`,
			);
		}

		return {
			accessToken: json.access_token,
			expiresAt: Date.now() + json.expires_in * 1000,
			refreshToken: refreshToken,
		};
	}

	async transformRequestBody(
		request: Request,
		account?: Account,
	): Promise<Request> {
		return transformRequestBodyModel(
			request,
			account,
			(model, acc) => {
				if (acc) {
					return mapModelName(model, acc);
				}
				return model;
			},
			{
				// Claude Code never sends the internal `reasoning` key, so its
				// bodies are unchanged; a /v1/responses request routed to an API-key
				// account gets the client's effort as native output_config.effort
				// instead of an unknown field the Messages API rejects.
				rewriteBody: (body) =>
					applyAnthropicReasoningEffort(body, "output_config"),
			},
		);
	}

	buildUrl(path: string, query: string, account?: Account): string {
		const defaultEndpoint = "https://api.anthropic.com";

		if (account?.custom_endpoint) {
			try {
				// Validate and sanitize the custom endpoint
				const validatedEndpoint = validateEndpointUrl(
					account.custom_endpoint,
					"custom_endpoint",
				);
				return `${validatedEndpoint}${path}${query}`;
			} catch (error) {
				log.warn(
					`Invalid custom endpoint for account ${account.name}: ${account.custom_endpoint}. Using default.`,
					error,
				);
				return `${defaultEndpoint}${path}${query}`;
			}
		}

		return `${defaultEndpoint}${path}${query}`;
	}

	prepareHeaders(
		headers: Headers,
		accessToken?: string,
		apiKey?: string,
	): Headers {
		const newHeaders = new Headers(headers);

		// SECURITY: Remove client's authorization headers when we have provider credentials
		// to prevent credential leakage. If no credentials provided (passthrough mode),
		// preserve client's authorization for direct API access.
		// Use explicit undefined checks to handle empty strings correctly.
		if (accessToken !== undefined || apiKey !== undefined) {
			newHeaders.delete("authorization");
			newHeaders.delete("x-api-key");
		}

		// Set authentication header
		if (accessToken) {
			newHeaders.set("Authorization", `Bearer ${accessToken}`);
			// Add required OAuth beta header for OAuth accounts
			// This is needed when clients (like Claude Code with API key auth) don't include it
			const betaHeader = newHeaders.get("anthropic-beta");
			if (betaHeader) {
				// Header exists, check if oauth value is already present
				if (!betaHeader.includes("oauth-2025-04-20")) {
					newHeaders.set("anthropic-beta", `${betaHeader},oauth-2025-04-20`);
				}
			} else {
				// Header doesn't exist, create it
				newHeaders.set("anthropic-beta", "oauth-2025-04-20");
			}
		} else if (apiKey) {
			newHeaders.set("x-api-key", apiKey);
		}

		// Remove host header
		newHeaders.delete("host");

		return newHeaders;
	}

	parseRateLimit(response: Response): RateLimitInfo {
		// Check for unified rate limit headers
		const statusHeader = response.headers.get(
			"anthropic-ratelimit-unified-status",
		);
		const resetHeader = response.headers.get(
			"anthropic-ratelimit-unified-reset",
		);
		const remainingHeader = response.headers.get(
			"anthropic-ratelimit-unified-remaining",
		);

		if (statusHeader || resetHeader) {
			const now = Date.now();
			const remaining = remainingHeader ? Number(remainingHeader) : undefined;

			// Only mark as rate limited for hard limit statuses, 429, or 529 (overloaded).
			// A 529 is an overload even when the unified-status header says "allowed" —
			// the overload condition takes precedence over the header value.
			const isRateLimited =
				HARD_LIMIT_STATUSES.has(statusHeader || "") ||
				response.status === 429 ||
				response.status === 529;

			// For 529 with a unified-reset header: clamp the reset time.
			// If clamping rejects the value (past/NaN/infinite), fall through
			// to the 529 block below to try Retry-After and x-ratelimit-reset.
			if (response.status === 529 && resetHeader) {
				const clamped = clampResetTime(Number(resetHeader) * 1000, now);
				if (clamped === undefined) {
					// Fall through to the 529 block for better header candidates.
					// (handled below)
				} else {
					return {
						isRateLimited,
						resetTime: clamped,
						statusHeader: statusHeader || undefined,
						remaining,
					};
				}
			} else if (response.status !== 529) {
				// Non-529: use resetHeader as-is (existing behaviour for 429 / 200).
				const resetTime = resetHeader ? Number(resetHeader) * 1000 : undefined;
				return {
					isRateLimited,
					resetTime,
					statusHeader: statusHeader || undefined,
					remaining,
				};
			}
			// 529 with no usable resetHeader — fall through to 529 block below.
		}

		// Handle 529 (overloaded_error) — try Retry-After, then x-ratelimit-reset
		if (response.status === 529) {
			const now = Date.now();
			const retryAfterHeader = response.headers.get("retry-after");
			if (retryAfterHeader) {
				const parsed = Number(retryAfterHeader);
				if (Number.isFinite(parsed) && parsed > 0) {
					// Positive finite number → treat as delta-seconds
					const clamped = clampResetTime(now + parsed * 1000, now);
					if (clamped !== undefined) {
						return {
							isRateLimited: true,
							resetTime: clamped,
							statusHeader: undefined,
							remaining: undefined,
						};
					}
				}
				// Try HTTP-date format
				const dateMs = new Date(retryAfterHeader).getTime();
				const clampedDate = clampResetTime(dateMs, now);
				if (clampedDate !== undefined) {
					return {
						isRateLimited: true,
						resetTime: clampedDate,
						statusHeader: undefined,
						remaining: undefined,
					};
				}
			}

			// Fall back to x-ratelimit-reset (unix epoch seconds → ms)
			const rateLimitReset = response.headers.get("x-ratelimit-reset");
			if (rateLimitReset) {
				const resetMs = parseInt(rateLimitReset, 10) * 1000;
				const clamped = clampResetTime(resetMs, now);
				if (clamped !== undefined) {
					return {
						isRateLimited: true,
						resetTime: clamped,
						statusHeader: undefined,
						remaining: undefined,
					};
				}
			}

			// No usable reset time — return without resetTime so the no-reset cooldown path fires
			return {
				isRateLimited: true,
				resetTime: undefined,
				statusHeader: undefined,
				remaining: undefined,
			};
		}

		// Fall back to 429 status with x-ratelimit-reset header
		if (response.status !== 429) {
			return { isRateLimited: false };
		}

		const now429 = Date.now();
		const rateLimitReset = response.headers.get("x-ratelimit-reset");
		// Apply clampResetTime to both the upstream-provided reset header and the
		// no-header default, matching the 529 path. Header values that are invalid,
		// in the past, or beyond the 24h cap fall back to the 60s default.
		const DEFAULT_429_COOLDOWN_MS = 60_000;
		const parsedReset = rateLimitReset
			? clampResetTime(parseInt(rateLimitReset, 10) * 1000, now429)
			: undefined;
		const resetTime = parsedReset ?? now429 + DEFAULT_429_COOLDOWN_MS;

		return {
			isRateLimited: true,
			resetTime,
			// No header named a window: this 60s value is our own default, not
			// the account's reset, so it must not drive a full-window bench.
			resetIsInferred: parsedReset === undefined,
		};
	}

	/**
	 * Transform Anthropic SSE stream to add OpenAI-compatible finish_reason.
	 * Anthropic uses stop_reason on message_delta events; OpenAI clients expect
	 * finish_reason. This maps between them without breaking native Anthropic clients
	 * since both fields are present in the transformed output.
	 */
	private async transformStreamToOpenAIFormat(
		response: Response,
		requestHeaders?: Headers,
	): Promise<Response> {
		// Native Anthropic SDK clients always send anthropic-version; skip transform for them
		if (requestHeaders?.has("anthropic-version")) {
			return response;
		}

		const contentType = response.headers.get("content-type");

		// Only transform streaming responses
		if (!contentType?.includes("text/event-stream")) {
			return response;
		}

		const reader = response.body?.getReader();
		if (!reader) return response;

		const encoder = new TextEncoder();
		const decoder = new TextDecoder();

		// stopReasonMap defined once outside the loop for performance
		const stopReasonMap: Record<string, string> = {
			end_turn: "stop",
			max_tokens: "length",
			stop_sequence: "stop",
			tool_use: "tool_calls",
		};

		const stream = new ReadableStream({
			async start(controller) {
				// lineBuffer carries incomplete lines across chunk boundaries
				let lineBuffer = "";
				try {
					while (true) {
						const { done, value } = await reader.read();
						if (done) {
							// Flush any remaining buffered content
							if (lineBuffer) {
								controller.enqueue(encoder.encode(lineBuffer));
							}
							break;
						}

						// Accumulate decoded bytes into lineBuffer, split on newlines
						lineBuffer += decoder.decode(value, { stream: true });
						const lines = lineBuffer.split("\n");
						// Last element may be an incomplete line — keep it in the buffer
						lineBuffer = lines.pop() ?? "";

						for (const line of lines) {
							// Pass through non-data lines (empty lines, event:, id:, comment:)
							// SSE allows both "data:" and "data: " prefixes
							if (!line.startsWith("data:")) {
								controller.enqueue(encoder.encode(`${line}\n`));
								continue;
							}

							const data = line.replace(/^data:\s?/, "");

							// Pass through [DONE] marker
							if (data === "[DONE]") {
								controller.enqueue(encoder.encode(`${line}\n`));
								continue;
							}

							try {
								const event = JSON.parse(data);

								// Map Anthropic stop_reason -> OpenAI finish_reason on message_delta
								if (
									event.type === "message_delta" &&
									event.delta?.stop_reason
								) {
									event.finish_reason =
										stopReasonMap[event.delta.stop_reason] ?? "stop";
								}

								controller.enqueue(
									encoder.encode(`data: ${JSON.stringify(event)}\n`),
								);
							} catch {
								// Non-JSON data line — pass through unchanged
								controller.enqueue(encoder.encode(`${line}\n`));
							}
						}
					}
				} catch (error) {
					controller.error(error);
				} finally {
					// Guard close() — stream may already be errored
					try {
						controller.close();
					} catch {
						// ignore: stream is already in errored state
					}
				}
			},
			cancel() {
				// reader.cancel() is a no-op on Bun and leaks the native buffer;
				// drain to `done` instead — see drainReader() above (#382).
				void drainReader(reader);
			},
		});

		return new Response(stream, {
			headers: response.headers,
			status: response.status,
			statusText: response.statusText,
		});
	}

	async processResponse(
		response: Response,
		_account: Account | null,
		requestHeaders?: Headers,
	): Promise<Response> {
		// Sanitize headers by removing hop-by-hop headers
		const headers = sanitizeProxyHeaders(response.headers);

		const sanitizedResponse = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});

		// Add OpenAI-compatible finish_reason alongside Anthropic's stop_reason
		return this.transformStreamToOpenAIFormat(
			sanitizedResponse,
			requestHeaders,
		);
	}

	async extractTierInfo(response: Response): Promise<number | null> {
		try {
			const clone = response.clone();
			const json = (await clone.json()) as {
				type?: string;
				usage?: {
					rate_limit_tokens?: number;
				};
			};

			// Check for tier information in response
			if (json.type === "message" && json.usage?.rate_limit_tokens) {
				const rateLimit = json.usage.rate_limit_tokens;
				if (rateLimit >= 800000) return 20;
				if (rateLimit >= 200000) return 5;
				return 1;
			}
		} catch {
			// Ignore JSON parsing errors
		}

		return null;
	}

	async extractUsageInfo(response: Response): Promise<{
		model?: string;
		promptTokens?: number;
		completionTokens?: number;
		totalTokens?: number;
		costUsd?: number;
		inputTokens?: number;
		cacheReadInputTokens?: number;
		cacheCreationInputTokens?: number;
		cacheCreation1hInputTokens?: number;
		outputTokens?: number;
	} | null> {
		try {
			const clone = response.clone();
			const contentType = response.headers.get("content-type");

			// Handle streaming responses (SSE)
			if (contentType?.includes("text/event-stream")) {
				// Use bounded reader to avoid consuming entire stream
				const reader = clone.body?.getReader();
				if (!reader) return null;

				let buffered = "";
				const maxBytes = BUFFER_SIZES.ANTHROPIC_STREAM_CAP_BYTES;
				const decoder = new TextDecoder();
				let foundMessageStart = false;
				const READ_TIMEOUT_MS = 10000; // 10 second timeout for stream reads
				const startTime = Date.now();

				try {
					while (buffered.length < maxBytes) {
						// Check for timeout — the enclosing `finally` drains the
						// reader on every exit path, including this throw.
						if (Date.now() - startTime > READ_TIMEOUT_MS) {
							throw new Error(
								"Stream read timeout while extracting usage info",
							);
						}

						// Read with timeout
						const readPromise = reader.read();
						let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
						const timeoutPromise = new Promise<{
							value?: Uint8Array;
							done: boolean;
						}>((_, reject) => {
							timeoutHandle = setTimeout(
								() => reject(new Error("Read operation timeout")),
								5000,
							);
						});

						let value: Uint8Array | undefined, done: boolean;
						try {
							({ value, done } = await Promise.race([
								readPromise,
								timeoutPromise,
							]));
						} finally {
							// A read that wins the race must not leave its timer
							// armed: every completed read would otherwise hold a
							// live timer (and the event loop) for 5s.
							if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
						}

						if (done) break;

						buffered += decoder.decode(value, { stream: true });

						// Check if we have the message_start event
						if (buffered.includes("event: message_start")) {
							foundMessageStart = true;
							// Read a bit more to ensure we get the data line
							const nextReadPromise = reader.read();
							let nextTimeoutHandle: ReturnType<typeof setTimeout> | undefined;
							const nextTimeoutPromise = new Promise<{
								value?: Uint8Array;
								done: boolean;
							}>((_, reject) => {
								nextTimeoutHandle = setTimeout(
									() => reject(new Error("Read operation timeout")),
									5000,
								);
							});

							let nextValue: Uint8Array | undefined, nextDone: boolean;
							try {
								({ value: nextValue, done: nextDone } = await Promise.race([
									nextReadPromise,
									nextTimeoutPromise,
								]));
							} finally {
								// Independent race — needs its own handle and its own
								// cleanup, exactly like the read above.
								if (nextTimeoutHandle !== undefined)
									clearTimeout(nextTimeoutHandle);
							}

							if (!nextDone && nextValue) {
								buffered += decoder.decode(nextValue, { stream: true });
							}
							break;
						}
					}
				} finally {
					// Drain the reader to prevent hanging and release the native buffer
					void drainReader(reader);
				}

				if (!foundMessageStart) return null;

				// Parse the buffered content
				const lines = buffered.split("\n");

				// Parse SSE events
				for (let i = 0; i < lines.length; i++) {
					const line = lines[i];
					if (line.startsWith("event: message_start")) {
						// Next line should be the data
						const dataLine = lines[i + 1];
						if (dataLine?.startsWith("data: ")) {
							try {
								const jsonStr = dataLine.slice(6); // Remove "data: " prefix
								const data = JSON.parse(jsonStr) as {
									message?: {
										model?: string;
										usage?: {
											input_tokens?: number;
											output_tokens?: number;
											cache_creation_input_tokens?: number;
											cache_read_input_tokens?: number;
										};
									};
								};

								if (data.message?.usage) {
									const usage = data.message.usage;
									const inputTokens = usage.input_tokens || 0;
									const cacheCreationInputTokens =
										usage.cache_creation_input_tokens || 0;
									const cacheReadInputTokens =
										usage.cache_read_input_tokens || 0;
									const outputTokens = usage.output_tokens || 0;
									const promptTokens =
										inputTokens +
										cacheCreationInputTokens +
										cacheReadInputTokens;
									const completionTokens = outputTokens;
									const totalTokens = promptTokens + completionTokens;

									// Extract cost from header if available
									const costHeader = response.headers.get(
										"anthropic-billing-cost",
									);
									const costUsd = costHeader
										? parseFloat(costHeader)
										: undefined;

									return {
										model: data.message.model,
										promptTokens,
										completionTokens,
										totalTokens,
										costUsd,
										inputTokens,
										cacheReadInputTokens,
										cacheCreationInputTokens,
										cacheCreation1hInputTokens:
											readCacheCreation1hInputTokens(usage),
										outputTokens,
									};
								}
							} catch {
								// Ignore parse errors
							}
						}
					}
				}

				// For streaming responses, we only extract initial usage
				// Output tokens will be accumulated during streaming but we can't capture that here
				return null;
			} else {
				// Handle non-streaming JSON responses
				const json = (await clone.json()) as {
					model?: string;
					usage?: {
						input_tokens?: number;
						output_tokens?: number;
						cache_creation_input_tokens?: number;
						cache_read_input_tokens?: number;
					};
				};

				if (!json.usage) return null;

				const inputTokens = json.usage.input_tokens || 0;
				const cacheCreationInputTokens =
					json.usage.cache_creation_input_tokens || 0;
				const cacheReadInputTokens = json.usage.cache_read_input_tokens || 0;
				const outputTokens = json.usage.output_tokens || 0;
				const promptTokens =
					inputTokens + cacheCreationInputTokens + cacheReadInputTokens;
				const completionTokens = outputTokens;
				const totalTokens = promptTokens + completionTokens;

				// Extract cost from header if available
				const costHeader = response.headers.get("anthropic-billing-cost");
				const costUsd = costHeader ? parseFloat(costHeader) : undefined;

				return {
					model: json.model,
					promptTokens,
					completionTokens,
					totalTokens,
					costUsd,
					inputTokens,
					cacheReadInputTokens,
					cacheCreationInputTokens,
					cacheCreation1hInputTokens: readCacheCreation1hInputTokens(
						json.usage,
					),
					outputTokens,
				};
			}
		} catch {
			// Ignore parsing errors
			return null;
		}
	}

	/**
	 * Check if this provider supports OAuth
	 */
	supportsOAuth(): boolean {
		return true;
	}

	/**
	 * Get the OAuth provider for this provider
	 */
	getOAuthProvider() {
		// Lazy load to avoid circular dependencies
		const { AnthropicOAuthProvider } = require("./oauth.js");
		return new AnthropicOAuthProvider();
	}
}
