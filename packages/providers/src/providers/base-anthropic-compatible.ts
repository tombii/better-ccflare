import {
	BUFFER_SIZES,
	estimateCostUSD,
	getStreamReadTimeoutMs,
	mapModelName,
	readCacheCreation1hInputTokens,
	TIME_CONSTANTS,
} from "@better-ccflare/core";
import { sanitizeProxyHeaders } from "@better-ccflare/http-common";
import { Logger } from "@better-ccflare/logger";
import type { Account } from "@better-ccflare/types";
import { BaseProvider } from "../base";
import type { RateLimitInfo, TokenRefreshResult } from "../types";
import { transformRequestBodyModel } from "../utils/model-mapping";
import {
	type AnthropicReasoningEffortStyle,
	applyAnthropicReasoningEffort,
	type ReasoningEffortTarget,
} from "../utils/reasoning-effort";
import { drainReader } from "../utils/stream-drain";

// Configuration interface for Anthropic-compatible providers
export interface AnthropicCompatibleConfig {
	name?: string;
	baseUrl?: string;
	authHeader?: string; // "x-api-key", "authorization", etc.
	authType?: "bearer" | "direct"; // Whether to add "Bearer " prefix for authorization header
	modelMappings?: Record<string, string>; // Model name mappings
	supportsStreaming?: boolean; // Whether this provider supports streaming
	defaultModel?: string; // Default model to use
	/**
	 * Whether the upstream accepts a `provider` routing object. Leave unset for
	 * providers whose capability is not known: a routing suffix is then either
	 * left in the body model id (a no-op for upstreams) or applied by an
	 * account request transformer that knows better.
	 */
	supportsProviderRouting?: boolean;
}

// Default configuration
const DEFAULT_CONFIG: AnthropicCompatibleConfig = {
	name: "anthropic-compatible",
	baseUrl: "https://api.anthropic.com",
	authHeader: "x-api-key",
	authType: "direct",
	supportsStreaming: true,
};

// Hard rate limit statuses (similar to Anthropic)
const HARD_LIMIT_STATUSES = new Set([
	"rate_limited",
	"blocked",
	"queueing_hard",
	"payment_required",
]);

const log = new Logger("BaseAnthropicCompatibleProvider");

export abstract class BaseAnthropicCompatibleProvider extends BaseProvider {
	protected config: AnthropicCompatibleConfig;
	name: string; // Make name concrete instead of abstract

	constructor(config: Partial<AnthropicCompatibleConfig> = {}) {
		super();
		this.config = { ...DEFAULT_CONFIG, ...config };
		// Set name from config, ensuring we always have a valid name
		const providerName =
			this.config.name || DEFAULT_CONFIG.name || "base-anthropic-compatible";
		this.name = providerName;
		if (!this.config.name) {
			this.config.name = providerName;
		}
	}

	/**
	 * Get the endpoint URL for this provider
	 * Must be implemented by each provider
	 */
	abstract getEndpoint(): string;

	/**
	 * Get the authentication header name for this provider
	 * Defaults to config.authHeader but can be overridden
	 */
	getAuthHeader(): string {
		return this.config.authHeader || "x-api-key";
	}

	/**
	 * Get the authentication type for this provider
	 * Defaults to config.authType but can be overridden
	 */
	getAuthType(): "bearer" | "direct" {
		const authType = this.config.authType;
		if (authType !== "bearer" && authType !== "direct") {
			return "direct"; // sensible default
		}
		return authType;
	}

	getDefaultModel(): string | undefined {
		return this.config.defaultModel;
	}

	canHandle(_path: string): boolean {
		return true;
	}

	async refreshToken(
		account: Account,
		_clientId: string,
	): Promise<TokenRefreshResult> {
		// Anthropic-compatible providers use API keys
		// Prioritize api_key field, but maintain fallback to refresh_token for backward compatibility
		let apiKey: string | undefined;
		if (account.api_key) {
			apiKey = account.api_key;
		} else if (account.refresh_token) {
			apiKey = account.refresh_token;
		}

		if (!apiKey) {
			throw new Error(`No API key available for account ${account.name}`);
		}

		log.info(`Using API key for ${this.name} account ${account.name}`);

		return {
			accessToken: apiKey,
			expiresAt: Date.now() + TIME_CONSTANTS.API_KEY_TOKEN_EXPIRY_MS,
			refreshToken: "", // Empty string prevents DB update for API key accounts
		};
	}

	buildUrl(path: string, query: string, _account?: Account): string {
		const baseUrl = this.getEndpoint().replace(/\/$/, ""); // Remove trailing slash
		return `${baseUrl}${path}${query}`;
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

			// Set authentication header for API key
			const token = accessToken || apiKey;
			if (token) {
				const headerName = this.getAuthHeader();
				const authType = this.getAuthType();

				if (headerName === "authorization" && authType === "bearer") {
					newHeaders.set(headerName, `Bearer ${token}`);
				} else {
					newHeaders.set(headerName, token);
				}
			}
		}

		// Remove host header
		newHeaders.delete("host");

		// Remove compression headers to avoid decompression issues
		newHeaders.delete("accept-encoding");
		newHeaders.delete("content-encoding");

		return newHeaders;
	}

	/**
	 * Transform request body to handle model mapping
	 */
	async transformRequestBody(
		request: Request,
		account?: Account,
	): Promise<Request> {
		if (!this.config.supportsStreaming) {
			return request;
		}

		// Use the shared utility for model mapping
		return transformRequestBodyModel(
			request,
			account,
			(model, acc) => this.mapModelForRequest(model, acc),
			{
				supportsProviderRouting: () => this.supportsProviderRoutingFor(account),
				rewriteBody: (body) =>
					applyAnthropicReasoningEffort(body, this.getReasoningEffortStyle()),
			},
		);
	}

	/**
	 * Resolve the model id to send upstream for a request. Called by
	 * {@link transformRequestBody} with the routing suffix already stripped.
	 *
	 * The base behaviour maps only through the account's own configuration: a
	 * provider that registers family defaults but does not override this hook
	 * leaves an unmapped model untouched. A provider whose upstream serves only
	 * its own model ids overrides this to apply those defaults.
	 */
	protected mapModelForRequest(model: string, account?: Account): string {
		if (account) {
			// Use core mapModelName which handles arrays, fallbacks, env overrides, and defaults
			return mapModelName(model, account);
		}

		// Fall back to static config mappings for backward compatibility
		if (this.config.modelMappings?.[model]) {
			return this.config.modelMappings[model];
		}

		return model;
	}

	/**
	 * Native field for the client's reasoning effort on this upstream. Claude's
	 * Messages API (and Anthropic-compatible gateways) take
	 * `output_config.effort`; OpenRouter overrides this to keep its own
	 * `reasoning: { effort }` object.
	 */
	protected getReasoningEffortStyle(): AnthropicReasoningEffortStyle {
		return "output_config";
	}

	/**
	 * The same field the transform writes, for the proxy's post-fallback
	 * restore of an effort the mapped model made it drop.
	 */
	reasoningEffortTarget(): ReasoningEffortTarget {
		return this.getReasoningEffortStyle() === "openrouter"
			? "reasoning"
			: "output_config";
	}

	/**
	 * Whether the upstream this ACCOUNT actually talks to accepts a `provider`
	 * routing object. The config flag is the adapter's static capability; a
	 * subclass overrides this when the target host decides it (NanoGPT with a
	 * custom endpoint is no longer NanoGPT).
	 */
	supportsProviderRoutingFor(_account?: Account): boolean {
		return this.config.supportsProviderRouting === true;
	}

	parseRateLimit(response: Response): RateLimitInfo {
		// Check for unified rate limit headers (Anthropic-style)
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
			const resetTime = resetHeader ? Number(resetHeader) * 1000 : undefined;
			const remaining = remainingHeader ? Number(remainingHeader) : undefined;

			const isRateLimited =
				HARD_LIMIT_STATUSES.has(statusHeader || "") || response.status === 429;

			return {
				isRateLimited,
				resetTime,
				statusHeader: statusHeader || undefined,
				remaining,
			};
		}

		// Fall back to traditional 429 check
		if (response.status !== 429) {
			return { isRateLimited: false };
		}

		const retryAfter = response.headers.get("retry-after");
		let resetTime: number | undefined;

		if (retryAfter) {
			const seconds = Number(retryAfter);
			if (!Number.isNaN(seconds)) {
				resetTime = Date.now() + seconds * 1000;
			} else {
				resetTime = new Date(retryAfter).getTime();
			}
		}

		return { isRateLimited: true, resetTime };
	}

	async processResponse(
		response: Response,
		_account: Account | null,
	): Promise<Response> {
		// Sanitize headers by removing hop-by-hop headers
		const headers = sanitizeProxyHeaders(response.headers);

		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}

	async extractTierInfo(_response: Response): Promise<number | null> {
		// Generic implementation - specific providers may override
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

			// Handle streaming responses if supported
			if (
				this.config.supportsStreaming &&
				contentType?.includes("text/event-stream")
			) {
				return this.extractStreamingUsage(clone, response.headers);
			}

			// Handle non-streaming JSON responses
			const json = await clone.json();

			if (!json.usage) return null;

			const inputTokens = json.usage.input_tokens || 0;
			const cacheCreationInputTokens =
				json.usage.cache_creation_input_tokens || 0;
			const cacheCreation1hInputTokens = readCacheCreation1hInputTokens(
				json.usage,
			);
			const cacheReadInputTokens = json.usage.cache_read_input_tokens || 0;
			const outputTokens = json.usage.output_tokens || 0;

			const promptTokens =
				inputTokens + cacheCreationInputTokens + cacheReadInputTokens;
			const completionTokens = outputTokens;
			const totalTokens = promptTokens + completionTokens;

			// Calculate cost if we have a model
			const model = json.model || this.config.defaultModel;
			let costUsd: number | undefined;
			if (model) {
				try {
					costUsd = await estimateCostUSD(model, {
						inputTokens,
						outputTokens,
						cacheReadInputTokens,
						cacheCreationInputTokens,
						cacheCreation1hInputTokens,
					});
				} catch (error) {
					log.warn(`Failed to calculate cost for model ${model}:`, error);
				}
			}

			return {
				model,
				promptTokens,
				completionTokens,
				totalTokens,
				inputTokens,
				cacheReadInputTokens,
				cacheCreationInputTokens,
				cacheCreation1hInputTokens,
				outputTokens,
				costUsd,
			};
		} catch {
			return null;
		}
	}

	/**
	 * Extract usage information from streaming responses
	 * Uses sophisticated SSE parsing for message_start and message_delta events
	 *
	 * Reads until `message_delta` (the tail of the stream, where the final
	 * output_tokens live), bounded only by an IDLE timeout on the gap between
	 * chunks — never by a budget for the stream as a whole, so a slow-but-alive
	 * stream of any length still yields usage. Returns null if the stream goes
	 * silent past that window or yields no usage at all.
	 */
	protected async extractStreamingUsage(
		clone: Response,
		_originalHeaders: Headers,
	): Promise<{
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
		const reader = clone.body?.getReader();
		if (!reader) return null;

		let buffered = "";
		const maxBytes = BUFFER_SIZES.ANTHROPIC_STREAM_CAP_BYTES;
		const decoder = new TextDecoder();
		// IDLE window, not a budget for the whole stream. Each `reader.read()`
		// resolves on the next chunk, so racing it against this timer measures
		// exactly "no new bytes arrived for this long". A whole-stream budget
		// is wrong on this path: the final `message_delta` — the frame that
		// carries the authoritative output_tokens — only arrives at the END of
		// the stream, and agentic streams routinely run for minutes. The
		// fallback is TIME_CONSTANTS.STREAM_READ_TIMEOUT_MS, overridable via
		// CCFLARE_STREAM_READ_TIMEOUT_MS.
		const readTimeoutMs = getStreamReadTimeoutMs();

		// Track usage from both message_start and message_delta
		let messageStartUsage: {
			input_tokens?: number;
			output_tokens?: number;
			cache_creation_input_tokens?: number;
			cache_creation_1h_input_tokens?: number;
			cache_read_input_tokens?: number;
			model?: string;
		} | null = null;

		let messageDeltaUsage: {
			input_tokens?: number;
			output_tokens?: number;
			cache_read_input_tokens?: number;
		} | null = null;

		try {
			while (buffered.length < maxBytes) {
				const readPromise = reader.read();
				// Fresh timer per read: it bounds the wait for THIS chunk (an
				// idle gap), so a stream that keeps delivering bytes keeps
				// going however long it runs in total. Note this is an idle
				// timeout even though the message says "Read operation".
				let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
				const timeoutPromise = new Promise<{
					value?: Uint8Array;
					done: boolean;
				}>((_, reject) => {
					timeoutHandle = setTimeout(
						() => reject(new Error("Read operation timeout")),
						readTimeoutMs,
					);
				});

				let value: Uint8Array | undefined, done: boolean;
				try {
					({ value, done } = await Promise.race([readPromise, timeoutPromise]));
				} catch (error) {
					if (
						error instanceof Error &&
						error.message === "Read operation timeout"
					) {
						log.warn(
							"Stream read operation timed out while extracting usage info - continuing without usage data",
						);
						// The enclosing `finally` drains the reader on every exit
						// path, including this one — no separate call needed.
						return null;
					}
					throw error; // Re-throw other errors
				} finally {
					// The winning read must not leave a live timer behind: at
					// the 5-minute default every completed read would otherwise
					// hold a timer (and the event loop) for minutes.
					if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
				}

				if (done) break;

				buffered += decoder.decode(value, { stream: true });

				// Process all complete lines in the buffer
				const lines = buffered.split("\n");
				buffered = lines.pop() || ""; // Keep incomplete line in buffer

				for (let i = 0; i < lines.length; i++) {
					const line = lines[i].trim();
					if (!line) continue;

					// Parse SSE event
					if (
						line.startsWith("event: message_start") ||
						line.startsWith("event:message_start")
					) {
						// Look for the next data line, skipping empty lines
						let dataLine = null;
						for (let j = i + 1; j < lines.length; j++) {
							const nextLine = lines[j].trim();
							if (
								nextLine.startsWith("data: ") ||
								nextLine.startsWith("data:")
							) {
								dataLine = nextLine;
								break;
							} else if (nextLine && !nextLine.startsWith("event: ")) {
								// If we encounter a non-empty line that's not an event, break
								break;
							}
						}

						if (dataLine) {
							try {
								// Handle both "data: {...}" and "data:{...}" formats
								const jsonStr = dataLine.startsWith("data: ")
									? dataLine.slice(6)
									: dataLine.slice(5);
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
									messageStartUsage = {
										input_tokens: data.message.usage.input_tokens,
										output_tokens: data.message.usage.output_tokens,
										cache_creation_input_tokens:
											data.message.usage.cache_creation_input_tokens,
										cache_creation_1h_input_tokens:
											readCacheCreation1hInputTokens(data.message.usage),
										cache_read_input_tokens:
											data.message.usage.cache_read_input_tokens,
										model: data.message.model,
									};
								}
							} catch {
								// Ignore parse errors
							}
						}
					} else if (
						line.startsWith("event: message_delta") ||
						line.startsWith("event:message_delta")
					) {
						// Look for the next data line, skipping empty lines
						let dataLine = null;
						for (let j = i + 1; j < lines.length; j++) {
							const nextLine = lines[j].trim();
							if (
								nextLine.startsWith("data: ") ||
								nextLine.startsWith("data:")
							) {
								dataLine = nextLine;
								break;
							} else if (nextLine && !nextLine.startsWith("event: ")) {
								// If we encounter a non-empty line that's not an event, break
								break;
							}
						}

						if (dataLine) {
							try {
								// Handle both "data: {...}" and "data:{...}" formats
								const jsonStr = dataLine.startsWith("data: ")
									? dataLine.slice(6)
									: dataLine.slice(5);
								const data = JSON.parse(jsonStr) as {
									usage?: {
										input_tokens?: number;
										output_tokens?: number;
										cache_read_input_tokens?: number;
									};
								};

								if (data.usage) {
									messageDeltaUsage = {
										input_tokens: data.usage.input_tokens,
										output_tokens: data.usage.output_tokens,
										cache_read_input_tokens: data.usage.cache_read_input_tokens,
									};
								}
							} catch {
								// Ignore parse errors
							}
						}
					}
				}

				// If we have both message_start and message_delta, we can return the complete usage
				if (messageDeltaUsage) {
					break; // We have the final usage from message_delta
				}
			}
		} finally {
			// Fire and forget — the read loop typically breaks early (as soon
			// as message_delta usage is seen), well before the upstream body
			// is exhausted; draining releases the native buffer without
			// blocking the return here.
			void drainReader(reader);
		}

		// For streaming responses, message_delta always contains the final authoritative token counts
		// We should always prefer message_delta when available, regardless of whether tokens are zero
		const finalUsage = messageDeltaUsage || messageStartUsage;

		if (!finalUsage) return null;

		// Use the model from message_start
		const model = messageStartUsage?.model || this.config.defaultModel;

		// For message_delta, input_tokens and cache_read_input_tokens may be the final counts
		// For message_start, we have all the detailed breakdown
		const inputTokens =
			finalUsage.input_tokens || messageStartUsage?.input_tokens || 0;
		const cacheReadInputTokens =
			finalUsage.cache_read_input_tokens ||
			messageStartUsage?.cache_read_input_tokens ||
			0;
		const cacheCreationInputTokens =
			messageStartUsage?.cache_creation_input_tokens || 0;
		const cacheCreation1hInputTokens =
			messageStartUsage?.cache_creation_1h_input_tokens;
		const outputTokens =
			finalUsage.output_tokens || messageStartUsage?.output_tokens || 0;

		const promptTokens =
			(inputTokens || 0) + cacheReadInputTokens + cacheCreationInputTokens;
		const completionTokens = outputTokens;
		const totalTokens = promptTokens + completionTokens;

		// Calculate cost if we have a model
		let costUsd: number | undefined;
		if (model) {
			try {
				costUsd = await estimateCostUSD(model, {
					inputTokens,
					outputTokens,
					cacheReadInputTokens,
					cacheCreationInputTokens,
					cacheCreation1hInputTokens,
				});
			} catch (error) {
				log.warn(`Failed to calculate cost for model ${model}:`, error);
			}
		}

		return {
			model,
			promptTokens,
			completionTokens,
			totalTokens,
			inputTokens,
			cacheReadInputTokens,
			cacheCreationInputTokens,
			cacheCreation1hInputTokens,
			outputTokens,
			costUsd,
		};
	}

	/**
	 * Check if a response is a streaming response
	 */
	isStreamingResponse(response: Response): boolean {
		if (!this.config.supportsStreaming) return false;

		const contentType = response.headers.get("content-type") ?? "";
		return (
			contentType.includes("text/event-stream") ||
			contentType.includes("stream")
		);
	}

	/**
	 * Check if this provider supports OAuth
	 */
	supportsOAuth(): boolean {
		return false;
	}
}
