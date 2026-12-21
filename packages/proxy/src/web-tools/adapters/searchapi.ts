/**
 * SearchApi implementation of {@link WebToolSearchAdapter}.
 *
 * `GET https://www.searchapi.io/api/v1/search`. The key travels in an
 * `Authorization: Bearer` header. Results come in `organic_results[]` with
 * Google's `link` field for the URL.
 *
 * SearchApi is snippet-only — there is no extracted page text.
 *
 * SearchApi has no include/exclude domain parameters, so Anthropic's
 * `allowed_domains` / `blocked_domains` are applied as a POST-FILTER over the
 * returned hits. Many links from Google are opaque `google.com/goto?url=...`
 * redirects; the domain filter checks them against SearchApi's `domain` field
 * rather than the link itself, since the link host would always be google.com.
 *
 * The API key must never appear in an error message, log line or health write.
 */

import type {
	WebToolAdapterConfig,
	WebToolSearchAdapter,
	WebToolSearchHit,
	WebToolSearchRequest,
} from "../types";

export const SEARCHAPI_SEARCH_URL = "https://www.searchapi.io/api/v1/search";

/**
 * Google returns up to 10 organic results per page. The `num` parameter is
 * deprecated and can return fewer results when sent, so we do not send it
 * and trim results on our side.
 */
const SEARCHAPI_PAGE_SIZE = 10;
/** Used when the caller passes a non-finite `maxResults`. */
const DEFAULT_MAX_RESULTS = 10;
const SEARCH_TIMEOUT_MS = 10_000;
/** Error bodies are truncated to this many characters before being surfaced. */
const ERROR_BODY_EXCERPT_CHARS = 200;
const TEST_QUERY = "better-ccflare connectivity test";

/**
 * Error raised for a non-2xx SearchApi response (and for aborts).
 *
 * `status` mirrors the HTTP status so the fallback chain can decide whether
 * the failure warrants a cooldown (401/402/429) or is transient. The message
 * never contains the API key.
 */
export class SearchApiSearchError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "SearchApiSearchError";
	}
}

/** Query parameters for the SearchApi search endpoint. */
interface SearchApiParams {
	engine: "google";
	q: string;
	gl?: string;
	hl?: string;
	time_period?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Clamp a requested result count into the valid range. Google returns up to
 * 10 results per page; pagination would require multiple requests, so the
 * adapter caps at 10 for now. A non-finite value falls back to the default.
 */
function clampMaxResults(value: number): number {
	const requested = Number.isFinite(value)
		? Math.trunc(value)
		: DEFAULT_MAX_RESULTS;
	return Math.min(SEARCHAPI_PAGE_SIZE, Math.max(0, requested));
}

/**
 * The operator's per-provider `maxResults` is the binding limit: it is set in
 * the dashboard precisely to cap what one search may pull back. The caller's
 * requested count only narrows it further, never widens it.
 */
function effectiveMaxResults(
	request: WebToolSearchRequest,
	config: WebToolAdapterConfig,
): number {
	return clampMaxResults(Math.min(request.maxResults, config.maxResults));
}

/** A non-empty string from `extraConfig`, or undefined. */
function stringOption(
	config: WebToolAdapterConfig,
	key: string,
): string | undefined {
	const value = config.extraConfig[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function buildSearchParams(
	query: string,
	config: WebToolAdapterConfig,
): SearchApiParams {
	const params: SearchApiParams = {
		engine: "google",
		q: query,
	};
	const gl = stringOption(config, "gl");
	if (gl) params.gl = gl;
	const hl = stringOption(config, "hl");
	if (hl) params.hl = hl;
	const timePeriod = stringOption(config, "time_period");
	if (timePeriod) params.time_period = timePeriod;
	return params;
}

/** Minimal params for the dashboard's Test button. */
function buildTestParams(): SearchApiParams {
	return { engine: "google", q: TEST_QUERY };
}

/** Collapse and truncate a response body so error messages stay short. */
async function readErrorExcerpt(response: Response): Promise<string> {
	try {
		const text = (await response.text()).replace(/\s+/g, " ").trim();
		if (!text) return "";
		return text.length > ERROR_BODY_EXCERPT_CHARS
			? `${text.slice(0, ERROR_BODY_EXCERPT_CHARS)}…`
			: text;
	} catch {
		// A body that cannot be read must not mask the status error.
		return "";
	}
}

/**
 * Combine the caller's signal with the adapter's own timeout. `AbortSignal.any`
 * is available in the Bun version this repo targets (it is used in
 * `handlers/request-handler.ts`), so no manual relay is needed.
 */
function requestSignal(signal: AbortSignal | undefined): AbortSignal {
	const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** GET search from SearchApi, throwing {@link SearchApiSearchError} on failure. */
async function getSearch(
	params: SearchApiParams,
	apiKey: string,
	signal: AbortSignal | undefined,
): Promise<unknown> {
	const effectiveSignal = requestSignal(signal);
	const url = new URL(SEARCHAPI_SEARCH_URL);
	url.searchParams.set("engine", params.engine);
	url.searchParams.set("q", params.q);
	if (params.gl) url.searchParams.set("gl", params.gl);
	if (params.hl) url.searchParams.set("hl", params.hl);
	if (params.time_period) {
		url.searchParams.set("time_period", params.time_period);
	}

	let response: Response;
	try {
		response = await fetch(url.toString(), {
			method: "GET",
			headers: {
				Authorization: `Bearer ${apiKey}`,
			},
			signal: effectiveSignal,
		});
	} catch (error) {
		// An abort here is either the client disconnecting or our timeout.
		// `AbortSignal.timeout` rejects with a `TimeoutError`, a caller abort
		// with an `AbortError`; treat both the same way. Neither warrants a
		// cooldown, so the status is informational only.
		if (
			effectiveSignal.aborted ||
			(error instanceof Error &&
				(error.name === "AbortError" || error.name === "TimeoutError"))
		) {
			throw new SearchApiSearchError(408, "SearchApi search request aborted");
		}
		throw error;
	}

	if (!response.ok) {
		const excerpt = await readErrorExcerpt(response);
		throw new SearchApiSearchError(
			response.status,
			`SearchApi search failed with status ${response.status}${excerpt ? `: ${excerpt}` : ""}`,
		);
	}

	return response.json();
}

/**
 * Lower-cased hostname of a URL, or "" when it cannot be parsed. A bare host
 * (no scheme) is accepted too.
 */
function hostnameOf(url: string): string {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		try {
			return new URL(`https://${url}`).hostname.toLowerCase();
		} catch {
			return "";
		}
	}
}

/** True when `host` is `domain` itself or a subdomain of it. */
function hostMatches(host: string, domain: string): boolean {
	const normalizedHost = host.toLowerCase().trim().replace(/\.+$/, "");
	const wanted = domain.toLowerCase().trim().replace(/\.+$/, "");
	if (!wanted) return false;
	return normalizedHost === wanted || normalizedHost.endsWith(`.${wanted}`);
}

/**
 * Extract the real domain from a SearchApi result for domain filtering.
 *
 * Many links from Google are opaque `google.com/goto?url=...` redirects
 * containing an encrypted token. The `domain` field from SearchApi carries
 * the actual target domain, so we use that for filtering instead of parsing
 * the link URL (which would always be google.com for goto links).
 */
function domainForFiltering(entry: Record<string, unknown>): string {
	// Use the `domain` field if present (the real host even for goto links),
	// normalized so a scheme or port cannot defeat a blocklist.
	if (typeof entry.domain === "string") {
		const host = hostnameOf(entry.domain);
		if (host) return host;
	}
	// Fall back to parsing the link URL
	const link = typeof entry.link === "string" ? entry.link : "";
	return hostnameOf(link);
}

/**
 * Apply Anthropic's domain filters as a post-filter (SearchApi has no native
 * parameters for them). Mirrors the Tavily rule: if both lists are present,
 * the allowlist wins and the blocklist is ignored.
 *
 * Uses the `domain` field from the response rather than the link URL because
 * many Google links are `google.com/goto` redirects.
 */
function matchesDomainFilter(
	entry: Record<string, unknown>,
	allowedDomains: string[] | undefined,
	blockedDomains: string[] | undefined,
): boolean {
	const allowed = (allowedDomains ?? []).filter((d) => d.trim().length > 0);
	const blocked = (blockedDomains ?? []).filter((d) => d.trim().length > 0);
	const host = domainForFiltering(entry);
	if (allowed.length > 0) {
		return host !== "" && allowed.some((domain) => hostMatches(host, domain));
	}
	if (blocked.length > 0) {
		return !blocked.some((domain) => hostMatches(host, domain));
	}
	return true;
}

/**
 * Map SearchApi's `organic_results` array onto the normalised hit shape.
 *
 * SearchApi returns HTTP 200 with `"error": "Google didn't return any results."`
 * when Google has no results. That is a valid empty search, not a failure.
 * A 200 with `search_metadata.status: "Success"` and no `organic_results`
 * also happens and is an empty result. Any other `error` in a 200 response
 * is a failure.
 */
function toHits(
	data: unknown,
	maxResults: number,
	allowedDomains: string[] | undefined,
	blockedDomains: string[] | undefined,
): WebToolSearchHit[] {
	if (!isRecord(data)) {
		throw new SearchApiSearchError(502, "SearchApi response is not an object");
	}

	// Handle the "no results" case: Google found nothing, so error field is set
	// to a specific message. This is a valid empty search, not an error.
	const errorMsg = data.error;
	if (typeof errorMsg === "string") {
		if (errorMsg === "Google didn't return any results.") {
			return [];
		}
		// Any other error in a 200 response is a failure
		throw new SearchApiSearchError(
			502,
			`SearchApi reported an error: ${errorMsg.slice(0, ERROR_BODY_EXCERPT_CHARS)}`,
		);
	}

	// A missing organic_results array is a broken response, not an empty search.
	if (!Array.isArray(data.organic_results)) {
		throw new SearchApiSearchError(
			502,
			"SearchApi response is missing the organic results array",
		);
	}

	const hits: WebToolSearchHit[] = [];
	for (const entry of data.organic_results) {
		if (!isRecord(entry)) continue;
		// Entries without a URL are unusable to the responder (it needs a
		// source link), so drop them rather than synthesising one.
		const link = typeof entry.link === "string" ? entry.link : "";
		if (!link) continue;
		if (!matchesDomainFilter(entry, allowedDomains, blockedDomains)) continue;

		const hit: WebToolSearchHit = {
			title: typeof entry.title === "string" ? entry.title : "",
			url: link,
		};
		if (typeof entry.snippet === "string" && entry.snippet) {
			hit.snippet = entry.snippet;
		}
		// SearchApi returns `page_age` or date in various formats
		if (typeof entry.date === "string" && entry.date) {
			hit.publishedDate = entry.date;
		}
		hits.push(hit);
	}

	return hits.slice(0, clampMaxResults(maxResults));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Build the SearchApi adapter singleton. */
export function createSearchApiAdapter(): WebToolSearchAdapter {
	return {
		id: "searchapi",
		implemented: true,

		async search(
			request: WebToolSearchRequest,
			config: WebToolAdapterConfig,
		): Promise<WebToolSearchHit[]> {
			// The chain filters keyless providers out, but a direct call must not
			// send `Bearer null`.
			if (!config.apiKey) {
				throw new Error("SearchApi requires an API key");
			}
			const data = await getSearch(
				buildSearchParams(request.query, config),
				config.apiKey,
				request.signal,
			);
			return toHits(
				data,
				effectiveMaxResults(request, config),
				request.allowedDomains,
				request.blockedDomains,
			);
		},

		async test(
			config: WebToolAdapterConfig,
		): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
			// `test()` is dashboard-facing and must never throw: every failure
			// becomes `{ ok: false, error }`.
			const started = Date.now();
			if (!config.apiKey) {
				return { ok: false, latencyMs: 0, error: "no API key configured" };
			}
			try {
				const data = await getSearch(
					buildTestParams(),
					config.apiKey,
					undefined,
				);
				const latencyMs = Date.now() - started;
				// A valid response is an object (with or without organic_results)
				if (!isRecord(data)) {
					return { ok: false, latencyMs, error: "unexpected response shape" };
				}
				// If there's an error that isn't the "no results" message, fail
				if (
					typeof data.error === "string" &&
					data.error !== "Google didn't return any results."
				) {
					return { ok: false, latencyMs, error: data.error };
				}
				if (
					typeof data.error !== "string" &&
					!Array.isArray(data.organic_results)
				) {
					return { ok: false, latencyMs, error: "unexpected response shape" };
				}
				return { ok: true, latencyMs };
			} catch (error) {
				return {
					ok: false,
					latencyMs: Date.now() - started,
					error: errorMessage(error),
				};
			}
		},
	};
}
