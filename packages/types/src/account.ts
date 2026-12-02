// Manual reauthentication deadline thresholds. This is the canonical source
// for this arithmetic — packages/proxy/src/handlers/token-health-monitor.ts
// imports computeReauthDeadline / isEligibleForReauthDeadline from here
// rather than maintaining its own copy.
export const REAUTH_MANUAL_DEADLINE_MS = 28 * 24 * 60 * 60 * 1000; // 28 days
export const REAUTH_DEADLINE_WARNING_THRESHOLD_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
export const REAUTH_DEADLINE_CRITICAL_THRESHOLD_MS = 12 * 60 * 60 * 1000; // 12 hours

export interface ReauthDeadlineStatus {
	status: "ok" | "warning" | "critical" | "expired";
	message: string;
	deadlineAt: number;
	daysUntilDeadline: number;
	hoursUntilDeadline: number;
}

/**
 * True only for a genuine Claude OAuth account: provider is "anthropic",
 * both a refresh_token and access_token are present, and they're not the
 * same value (excludes API-key-in-both-fields accounts created for
 * zai/minimax/deepseek/etc via the dashboard's "add account" flow).
 */
export function isEligibleForReauthDeadline(fields: {
	provider: string | null;
	refreshToken: string | null;
	accessToken: string | null;
}): boolean {
	return (
		(fields.provider ?? "anthropic") === "anthropic" &&
		!!fields.refreshToken &&
		!!fields.accessToken &&
		fields.refreshToken !== fields.accessToken
	);
}

/**
 * Predicts when a Claude OAuth account will need its next MANUAL
 * reauthentication, based on the empirically observed ~28-day deadline
 * from the last manual reauth. Returns null when not eligible (not a
 * Claude OAuth account) OR when lastManualReauthAt is null — there is
 * deliberately NO fallback to account creation date: an account that
 * hasn't been manually reauthenticated since this feature shipped has
 * an unknown deadline, not an assumed-expired one.
 */
export function computeReauthDeadline(params: {
	eligible: boolean;
	lastManualReauthAt: number | null;
	now?: number;
}): ReauthDeadlineStatus | null {
	if (!params.eligible || params.lastManualReauthAt == null) return null;
	const now = params.now ?? Date.now();
	const deadlineAt = params.lastManualReauthAt + REAUTH_MANUAL_DEADLINE_MS;
	const msLeft = deadlineAt - now;
	const daysUntilDeadline = Math.ceil(msLeft / (24 * 60 * 60 * 1000));
	const hoursUntilDeadline = Math.ceil(msLeft / (60 * 60 * 1000));

	let status: ReauthDeadlineStatus["status"];
	let message: string;
	if (msLeft <= 0) {
		status = "expired";
		const daysOverdue = Math.floor(-msLeft / (24 * 60 * 60 * 1000));
		message = `Manual reauthentication deadline passed ~${daysOverdue} day(s) ago — re-authenticate immediately`;
	} else if (msLeft <= REAUTH_DEADLINE_CRITICAL_THRESHOLD_MS) {
		status = "critical";
		message = `Re-authentication required within ~${hoursUntilDeadline} hour(s)`;
	} else if (msLeft <= REAUTH_DEADLINE_WARNING_THRESHOLD_MS) {
		status = "warning";
		message = `Re-authentication required within ~${daysUntilDeadline} day(s)`;
	} else {
		status = "ok";
		message = `Re-authentication not required for ~${daysUntilDeadline} day(s)`;
	}

	return {
		status,
		message,
		deadlineAt,
		daysUntilDeadline,
		hoursUntilDeadline,
	};
}

export type RateLimitReason =
	| "upstream_429_with_reset"
	/** @deprecated written by ccflare ≤ v3.5.x when no-reset 429s used a 5h ban.
	 *  v3.5.2+ emits `upstream_429_no_reset_probe_cooldown` for the same path
	 *  with a configurable shorter default. Existing DB rows keep the old
	 *  value for history. */
	| "upstream_429_no_reset_default_5h"
	| "upstream_429_no_reset_probe_cooldown"
	| "model_fallback_429"
	| "all_models_exhausted_429"
	/** Anthropic 529 overloaded_error with a Retry-After reset time. */
	| "upstream_529_overloaded_with_reset"
	/** Anthropic 529 overloaded_error with no Retry-After header; probe cooldown applied. */
	| "upstream_529_overloaded_no_reset"
	/** Anthropic 429 with `overage-disabled-reason: out_of_credits` — credits/overage
	 *  depleted for a specific model/beta (e.g. context-1m); account is NOT benched,
	 *  request fails over. */
	| "out_of_credits"
	/** Anthropic 400 `invalid_request_error` for extra-usage credit depletion on
	 *  OAuth accounts used by third-party apps (e.g. OpenCode). NOT account-wide/
	 *  model-scoped in the rate-limit sense — the account is not benched, and by
	 *  the time this is detected the response has typically already been passed
	 *  through to the client. */
	| "extra_usage_exhausted"
	/** Anthropic 429 without a quota window (`x-should-retry: true` and no
	 *  `anthropic-ratelimit-*`, `x-ratelimit-*` or `retry-after` metadata).
	 *  The rejected (account, upstream model) pair receives a short adaptive
	 *  cooldown and fails over. Other models stay eligible on the account;
	 *  account-wide rate-limit fields and the account streak are untouched. */
	| "windowless_429"
	/** Anthropic 403 `permission_error` — the account's ORGANIZATION forbids the
	 *  request (OAuth disabled org-wide, Claude Code subscription access turned
	 *  off by an admin). Nothing about the account's own quota is wrong, but it
	 *  cannot serve any request until an admin changes a setting upstream, so it
	 *  is benched like an exhausted window and the request fails over. Unlike
	 *  `out_of_credits` / `extra_usage_exhausted` this is account-wide, not
	 *  scoped to a model or surface, so it DOES count as a circuit failure.
	 *  Not time-bounded: the bench will expire and the single-flight recovery
	 *  probe will rediscover the 403 until the org setting actually changes. */
	| "org_permission_denied"
	/** Upstream HTTP 402 — the account's money/quota upstream is exhausted
	 *  (Mistral: balance or included monthly usage; OpenRouter/NanoGPT-style
	 *  resellers: no credits). The account is NOT benched: credits can return
	 *  at any moment via a top-up, or at a billing rollover we cannot observe,
	 *  so any bench length would be a guess that could lock the account out
	 *  past a reset. The request fails over to the next account instead, and
	 *  this does NOT trip the circuit breaker. Recorded per request for
	 *  dashboard visibility only — nothing is written to
	 *  `accounts.rate_limited_until`, so the account stays routable. */
	| "upstream_402_out_of_credits"
	/** Transient upstream server error — HTTP 500/502/503/504 from any provider.
	 *  Not a quota signal and not specific to the account, but in production a
	 *  single organization returned 500 for a minute at a time while sibling
	 *  accounts served the same traffic, so the request is re-issued once in
	 *  place and, if the error survives that, the account is benched briefly
	 *  (`CCFLARE_SERVER_ERROR_COOLDOWN_MS`, or a shorter upstream `Retry-After`)
	 *  and the request fails over. Like the 529 reasons it leaves
	 *  `consecutive_rate_limits` untouched; unlike them it DOES count as a
	 *  circuit failure. */
	| "upstream_5xx_server_error";

export const REQUEST_TRANSFORMERS = [
	"max-tokens-to-max-completion-tokens",
] as const;
export type RequestTransformer = (typeof REQUEST_TRANSFORMERS)[number];

// Usage data types for Anthropic accounts
export interface UsageWindowData {
	utilization: number | null;
	resets_at: string | null;
}

// Anthropic's generic per-limit representation (2026 usage API). Session and
// all-models weekly come as kind "session" / "weekly_all"; per-model weekly caps
// (Fable/Opus/Sonnet) come ONLY as kind "weekly_scoped" with scope.model.
export interface UsageLimit {
	kind: string;
	group?: string;
	percent: number | null;
	severity?: "normal" | "warning" | "critical" | string;
	resets_at: string | null;
	scope?: {
		model?: { id: string | null; display_name: string } | null;
		surface?: string | null;
	} | null;
	is_active?: boolean;
}

// Overage / pay-as-you-go credit spend block.
export interface UsageSpend {
	used?: { amount_minor: number; currency: string; exponent: number } | null;
	limit?: unknown;
	percent?: number | null;
	severity?: string;
	enabled?: boolean;
	currency?: string | null;
	disabled_reason?: string | null;
}

/**
 * Codex purchased credits beyond the plan windows: the `x-codex-credits-*`
 * response headers and the usage endpoint's `credits` block. With credits (or
 * an unlimited allowance) the provider keeps serving after a window is spent.
 */
export interface CodexCreditsData {
	has_credits: boolean;
	unlimited: boolean;
	balance: string | null;
}

export interface AnthropicUsageData {
	five_hour?: UsageWindowData;
	seven_day?: UsageWindowData;
	seven_day_oauth_apps?: UsageWindowData;
	seven_day_opus?: UsageWindowData;
	seven_day_sonnet?: UsageWindowData;
	seven_day_fable?: UsageWindowData;
	// Generic limits[] (2026 API) — authoritative source for per-model weekly
	// caps. NOTE: NanoGPTUsageData.limits is a different (object) shape; ALWAYS
	// disambiguate with Array.isArray(usageData.limits).
	limits?: UsageLimit[];
	spend?: UsageSpend;
	// Codex only; the account list keeps it so its labels match routing.
	credits?: CodexCreditsData;
}

// Usage data types for NanoGPT accounts
export interface NanoGPTUsageWindow {
	used: number;
	remaining: number;
	percentUsed: number; // 0-1 decimal range from API, displayed as 0-100%
	resetAt: number; // Unix timestamp in milliseconds
}

export interface NanoGPTUsageData {
	active: boolean; // true = subscription active, false = PayG mode
	limits: {
		daily: number;
		monthly: number;
	};
	enforceDailyLimit: boolean;
	daily: NanoGPTUsageWindow;
	monthly: NanoGPTUsageWindow;
	state: "active" | "grace" | "inactive";
	graceUntil: string | null;
}

// Usage data types for Zai accounts
export interface ZaiUsageWindow {
	used: number;
	remaining: number;
	percentage: number; // 0-100 from API
	resetAt: number | null; // Unix timestamp in milliseconds
	type: string;
}

export interface ZaiUsageData {
	time_limit: ZaiUsageWindow | null;
	/** Short token window (5-hour on current plans) — the nearest reset. */
	tokens_limit: ZaiUsageWindow | null;
	/** Long token window (weekly on current plans), null on single-window plans. */
	tokens_limit_weekly: ZaiUsageWindow | null;
}

// Usage data types for Kilo accounts
export interface KiloUsageData {
	remainingUsd: number; // Remaining credits in USD
	microdollarsUsed: number;
	totalMicrodollarsAcquired: number;
	utilizationPercent: number; // 0-100
}

// Usage data types for OpenRouter accounts. Read from /api/v1/key, falling
// back to /api/v1/credits for keys that carry no budget of their own.
// This is the canonical shape — the fetcher imports it rather than declaring
// its own copy, so the two cannot drift.
export interface OpenRouterUsageData {
	/** Usage counted against whatever `remainingUsd` was derived from, in USD */
	usageUsd: number;
	/** The key's own credit limit in USD; null when the key carries no budget */
	limitUsd: number | null;
	/** Remaining balance in USD, null when it could not be determined */
	remainingUsd: number | null;
	/**
	 * Utilization of the key's current allowance, 0-100, or null when there is
	 * none to report (a key with no budget of its own has no depletion window).
	 * Derived from the current period only, never from lifetime usage.
	 */
	utilizationPercent: number | null;
	/**
	 * Where the balance came from:
	 * - `key`     — the key's own credit limit (`/api/v1/key`)
	 * - `account` — account-level credits, used for unlimited keys (`/api/v1/credits`)
	 * - `unknown` — neither could be read
	 */
	balanceScope: "key" | "account" | "unknown";
	/**
	 * Named reset interval for the key's limit, e.g. "daily" | "weekly" |
	 * "monthly". Null when the cap does not reset (a lifetime budget, or
	 * account-level purchased credits).
	 */
	resetInterval: string | null;
	/** ISO timestamp of the next limit reset; null when unknown or non-resetting. */
	resetsAt: string | null;
}

// Usage data types for Alibaba Coding Plan accounts
export interface AlibabaCodingPlanQuotaWindow {
	used: number;
	total: number;
	percentUsed: number; // 0-100
	resetAt: number | null; // Unix timestamp in milliseconds
}

export interface AlibabaCodingPlanUsageData {
	five_hour: AlibabaCodingPlanQuotaWindow;
	weekly: AlibabaCodingPlanQuotaWindow;
	monthly: AlibabaCodingPlanQuotaWindow;
	planName: string | null;
	status: string | null;
	remainingDays: number | null;
}

// Usage data types for xAI/Grok accounts
export interface XaiUsageWindow {
	utilization: number; // 0-100 Grok Build credits utilization
	resets_at: string | null; // ISO timestamp when available
}

export interface XaiUsageData {
	credits: XaiUsageWindow;
}

// Usage data types for MiniMax Token Plan accounts. Mirrors
// MinimaxUsageWindow/MinimaxUsageData in
// packages/providers/src/minimax-usage-fetcher.ts — camelCase `resetAt`
// (epoch ms), distinct from the Anthropic-style snake_case `resets_at`.
export interface MinimaxUsageWindow {
	utilization: number; // 0-100. 0 = fully available, 100 = exhausted.
	remainingPercent: number; // 0-100, straight from the API.
	resetAt: number | null; // Epoch milliseconds.
	intervalMs: number | null; // Window length in ms.
}

export interface MinimaxUsageData {
	five_hour: MinimaxUsageWindow | null;
	seven_day: MinimaxUsageWindow | null;
}

// Dashboard shape for TokenHarbor accounts. The Pass allowance is reported as
// the shared seven_day window; the raw allowances ride alongside for the
// provider-specific panel.
export interface TokenHarborDashboardUsageData {
	seven_day: UsageWindowData;
	tokenharbor: {
		plan_name: string | null;
		on_plan: boolean;
		plan_used_pct: number;
		plan_exhausted: boolean;
		used_pct: number;
		exhausted: boolean;
		activated: boolean;
		resets_at: string | null;
		models: string[];
	};
}

// Combined usage data type that supports all providers
export type FullUsageData =
	| AnthropicUsageData
	| NanoGPTUsageData
	| ZaiUsageData
	| KiloUsageData
	| OpenRouterUsageData
	| AlibabaCodingPlanUsageData
	| XaiUsageData
	| MinimaxUsageData
	| TokenHarborDashboardUsageData;

// Database row types that match the actual database schema
export interface AccountRow {
	id: string;
	name: string;
	provider: string | null;
	api_key: string | null;
	refresh_token: string;
	access_token: string | null;
	expires_at: number | null;
	created_at: number;
	last_used: number | null;
	request_count: number;
	total_requests: number;
	rate_limited_until?: number | null;
	rate_limited_reason?: RateLimitReason | null;
	rate_limited_at?: number | null;
	session_start?: number | null;
	session_request_count?: number;
	paused?: boolean | number | null;
	requires_reauth?: boolean | number | null;
	rate_limit_reset?: number | null;
	rate_limit_status?: string | null;
	rate_limit_remaining?: number | null;
	priority?: number;
	auto_fallback_enabled?: boolean | number | null;
	auto_refresh_enabled?: boolean | number | null;
	auto_pause_on_overage_enabled?: boolean | number | null;
	peak_hours_pause_enabled?: boolean | number | null;
	night_window_enabled?: boolean | number | null;
	usage_pause_five_hour_threshold?: number | null;
	usage_pause_weekly_threshold?: number | null;
	usage_pause_five_hour_enabled?: boolean | number | null;
	usage_pause_weekly_enabled?: boolean | number | null;
	custom_endpoint?: string | null;
	model_mappings?: string | null; // JSON string for OpenAI-compatible providers
	request_transformer?: RequestTransformer | null;
	cross_region_mode?: string | null; // Bedrock cross-region inference mode
	model_fallbacks?: string | null; // JSON string for model family fallback mappings
	billing_type?: string | null; // Per-account billing override
	plan_monthly_usd?: number | null; // Actual monthly price of the account's subscription in USD; NULL = unknown / not a paid plan
	pause_reason?: string | null; // null=not paused, 'manual'=user paused, 'failure_threshold'=auto-refresh failures, 'overage'=billing overage
	refresh_token_issued_at?: number | null; // Timestamp when the current refresh token was issued (updated on each token refresh)
	last_manual_reauth_at?: number | null; // Timestamp of the last MANUAL reauthentication (CLI --reauthenticate or dashboard OAuth callback); NOT updated by automatic token refresh
	consecutive_rate_limits?: number | null;
}

// Domain model - used throughout the application
export interface Account {
	id: string;
	name: string;
	provider: string;
	api_key: string | null;
	refresh_token: string;
	access_token: string | null;
	expires_at: number | null;
	request_count: number;
	total_requests: number;
	last_used: number | null;
	created_at: number;
	rate_limited_until: number | null;
	rate_limited_reason: RateLimitReason | null;
	rate_limited_at: number | null;
	session_start: number | null;
	session_request_count: number;
	paused: boolean;
	requires_reauth: boolean;
	rate_limit_reset: number | null;
	rate_limit_status: string | null;
	rate_limit_remaining: number | null;
	priority: number;
	auto_fallback_enabled: boolean;
	auto_refresh_enabled: boolean;
	auto_pause_on_overage_enabled: boolean;
	peak_hours_pause_enabled: boolean;
	/** Add the Sail "balanced" completion-window header during the configured night window. */
	night_window_enabled: boolean;
	/** Pause the account when 5-hour utilization reaches this percent. null = unset. */
	usage_pause_five_hour_threshold: number | null;
	/** Pause the account when weekly utilization reaches this percent. null = unset. */
	usage_pause_weekly_threshold: number | null;
	/** Whether the 5-hour threshold above is in force. */
	usage_pause_five_hour_enabled: boolean;
	/** Whether the weekly threshold above is in force. */
	usage_pause_weekly_enabled: boolean;
	custom_endpoint: string | null;
	model_mappings: string | null; // JSON string for OpenAI-compatible providers
	request_transformer: RequestTransformer | null;
	cross_region_mode: string | null; // Bedrock cross-region inference mode
	model_fallbacks: string | null; // JSON string for model family fallback mappings
	billing_type: string | null;
	plan_monthly_usd: number | null; // Actual monthly price of the account's subscription in USD; null = unknown / not a paid plan
	pause_reason: string | null; // null=not paused, 'manual'=user paused, 'failure_threshold'=auto-refresh failures, 'overage'=billing overage
	refresh_token_issued_at: number | null; // Timestamp when the current refresh token was issued (updated on each token refresh)
	last_manual_reauth_at: number | null; // Timestamp of the last MANUAL reauthentication; NOT updated by automatic token refresh
	consecutive_rate_limits: number;
}

// Session statistics for 5-hour token window
export interface SessionStats {
	requests: number;
	inputTokens: number;
	cacheCreationInputTokens: number;
	cacheReadInputTokens: number;
	outputTokens: number;
	planCostUsd: number;
	apiCostUsd: number;
}

// API response type - what clients receive
export interface AccountResponse {
	id: string;
	name: string;
	provider: string;
	requestCount: number;
	totalRequests: number;
	lastUsed: string | null;
	created: string;
	paused: boolean;
	requiresReauth: boolean;
	pauseReason: string | null;
	tokenStatus: "valid" | "expired";
	tokenExpiresAt: string | null; // ISO timestamp of token expiration
	rateLimitStatus: string;
	rateLimitReset: string | null;
	rateLimitRemaining: number | null;
	rateLimitedUntil: number | null;
	rateLimitedReason: RateLimitReason | null;
	rateLimitedAt: number | null;
	sessionInfo: string;
	priority: number;
	autoFallbackEnabled: boolean;
	autoRefreshEnabled: boolean;
	autoPauseOnOverageEnabled?: boolean;
	peakHoursPauseEnabled?: boolean;
	/**
	 * Runtime-only, server-computed: whether this account's provider supports
	 * the peak-hours pause toggle at all. TokenHarbor's support depends on its
	 * endpoint host, so the dashboard cannot derive it from the provider alone.
	 */
	peakHoursPauseSupported?: boolean;
	/**
	 * Runtime-only: the model ids the account's TokenHarbor listing marks as
	 * peak-priced. `null` when no listing has been fetched yet.
	 */
	peakPricedModels?: string[] | null;
	nightWindowEnabled?: boolean;
	/**
	 * Runtime-only, server-computed peak-hours state (not persisted). `null` for
	 * providers without a peak concept. `grace` is true when the peak window is
	 * active but TokenHarbor's pre-reset allowance grace is suppressing the skip.
	 */
	peakHours?: { active: boolean; grace?: boolean } | null;
	usagePauseFiveHourThreshold: number | null; // Stored 5-hour percentage; null = never set
	usagePauseWeeklyThreshold: number | null; // Stored weekly percentage; null = never set
	usagePauseFiveHourEnabled: boolean; // Whether the 5-hour threshold is in force
	usagePauseWeeklyEnabled: boolean; // Whether the weekly threshold is in force
	customEndpoint: string | null;
	modelMappings: { [key: string]: string | string[] } | null; // Parsed model mappings (arrays = cycling models)
	requestTransformer: RequestTransformer | null;
	usageUtilization: number | null; // Percentage utilization (0-100) from API
	usageWindow: string | null; // Most restrictive window (e.g., "five_hour")
	usageData: FullUsageData | null; // Full usage data for Anthropic accounts
	usageRateLimitedUntil: number | null; // Timestamp (ms) until usage API 429 clears; null if not rate-limited
	usageThrottledUntil: number | null; // Timestamp (ms) until proactive usage throttling clears; null if not throttled
	usageThrottledWindows: string[]; // Exact usage windows currently being throttled
	hasRefreshToken: boolean; // Indicates if the account has a refresh token (OAuth account)
	crossRegionMode?: string | null; // Cross-region inference mode for Bedrock accounts
	modelFallbacks?: { [key: string]: string } | null;
	billingType?: string | null;
	planMonthlyUsd?: number | null; // Actual monthly subscription price in USD; null = unset
	sessionStats: SessionStats | null;
	isPrimary: boolean; // True if this is the account the load balancer would pick next
	lastManualReauthAt: number | null;
	reauthDeadlineStatus: "ok" | "warning" | "critical" | "expired" | null;
	daysUntilReauthRequired: number | null;
	hoursUntilReauthRequired: number | null;
}

// UI display type - used in CLI and web dashboard
export interface AccountDisplay {
	id: string;
	name: string;
	provider: string;
	created: Date;
	lastUsed: Date | null;
	requestCount: number;
	totalRequests: number;
	tokenStatus: "valid" | "expired";
	rateLimitStatus: string;
	sessionInfo: string;
	paused: boolean;
	rate_limited_until?: number | null;
	rate_limited_reason?: RateLimitReason | null;
	rate_limited_at?: number | null;
	session_start?: number | null;
	session_request_count?: number;
	access_token?: string | null;
	priority: number;
	autoFallbackEnabled: boolean;
	autoRefreshEnabled: boolean;
}

// CLI list item type
export interface AccountListItem {
	id: string;
	name: string;
	provider: string;
	created: Date;
	lastUsed: Date | null;
	requestCount: number;
	totalRequests: number;
	paused: boolean;
	requiresReauth: boolean;
	tokenStatus: "valid" | "expired";
	rateLimitStatus: string;
	sessionInfo: string;
	rate_limited_reason?: RateLimitReason | null;
	rate_limited_at?: number | null;
	mode:
		| "claude-oauth"
		| "console"
		| "zai"
		| "minimax"
		| "deepseek"
		| "sailresearch"
		| "opencode-go"
		| "anthropic-compatible"
		| "openai-compatible"
		| "nanogpt"
		| "tokenharbor"
		| "vertex-ai"
		| "bedrock"
		| "kilo"
		| "openrouter"
		| "alibaba-coding-plan"
		| "codex"
		| "codebuddy"
		| "qwen"
		| "xai"
		| "ollama"
		| "ollama-cloud"
		| "meta";
	priority: number;
	autoFallbackEnabled: boolean;
	autoRefreshEnabled: boolean;
	customEndpoint?: string | null;
	crossRegionMode?: string | null; // Bedrock cross-region inference mode
}

// Account creation types
export interface AddAccountOptions {
	name: string;
	mode?:
		| "claude-oauth"
		| "console"
		| "zai"
		| "minimax"
		| "deepseek"
		| "opencode-go"
		| "anthropic-compatible"
		| "openai-compatible"
		| "bedrock"
		| "openrouter"
		| "xai";
	priority?: number;
	customEndpoint?: string;
}

export interface AccountDeleteRequest {
	confirm: string;
}

// Helper coercions for database rows (handles both SQLite integers and PostgreSQL booleans/bigints)
function toNum(v: unknown): number {
	return Number(v) || 0;
}
function toNumOrNull(v: unknown): number | null {
	const n = Number(v);
	return Number.isFinite(n) && n !== 0 ? n : v != null && v !== 0 ? n : null;
}

// `toNumOrNull` collapses 0 to null, which is wrong for a price: $0/month is a
// real answer (a free plan) and has to round-trip distinctly from "unset".
function toPriceOrNull(v: unknown): number | null {
	if (v == null) return null;
	const n = Number(v);
	return Number.isFinite(n) ? n : null;
}

// Type mappers
export function toAccount(row: AccountRow): Account {
	return {
		id: row.id,
		name: row.name,
		provider: row.provider || "anthropic",
		api_key: row.api_key,
		refresh_token: row.refresh_token,
		access_token: row.access_token,
		expires_at: toNumOrNull(row.expires_at),
		created_at: toNum(row.created_at),
		last_used: toNumOrNull(row.last_used),
		request_count: toNum(row.request_count),
		total_requests: toNum(row.total_requests),
		rate_limited_until: toNumOrNull(row.rate_limited_until),
		rate_limited_reason: row.rate_limited_reason ?? null,
		rate_limited_at: toNumOrNull(row.rate_limited_at),
		session_start: toNumOrNull(row.session_start),
		session_request_count: toNum(row.session_request_count),
		paused: !!row.paused,
		requires_reauth: !!row.requires_reauth,
		rate_limit_reset: toNumOrNull(row.rate_limit_reset),
		rate_limit_status: row.rate_limit_status || null,
		rate_limit_remaining: toNumOrNull(row.rate_limit_remaining),
		priority: toNum(row.priority),
		auto_fallback_enabled: !!row.auto_fallback_enabled,
		auto_refresh_enabled: !!row.auto_refresh_enabled,
		auto_pause_on_overage_enabled: !!row.auto_pause_on_overage_enabled,
		peak_hours_pause_enabled: !!row.peak_hours_pause_enabled,
		night_window_enabled: !!row.night_window_enabled,
		usage_pause_five_hour_threshold: toNumOrNull(
			row.usage_pause_five_hour_threshold,
		),
		usage_pause_weekly_threshold: toNumOrNull(row.usage_pause_weekly_threshold),
		usage_pause_five_hour_enabled: !!row.usage_pause_five_hour_enabled,
		usage_pause_weekly_enabled: !!row.usage_pause_weekly_enabled,
		custom_endpoint: row.custom_endpoint || null,
		model_mappings: row.model_mappings || null,
		request_transformer: row.request_transformer ?? null,
		cross_region_mode: row.cross_region_mode || null,
		model_fallbacks: row.model_fallbacks || null,
		billing_type: row.billing_type || null,
		plan_monthly_usd: toPriceOrNull(row.plan_monthly_usd),
		pause_reason: row.pause_reason || null,
		refresh_token_issued_at: toNumOrNull(row.refresh_token_issued_at),
		last_manual_reauth_at: toNumOrNull(row.last_manual_reauth_at),
		consecutive_rate_limits: toNum(row.consecutive_rate_limits),
	};
}

export function toAccountResponse(account: Account): AccountResponse {
	const tokenStatus = account.access_token ? "valid" : "expired";
	const isRateLimited =
		account.rate_limited_until && account.rate_limited_until > Date.now();
	const rateLimitStatus =
		isRateLimited && account.rate_limited_until
			? `Rate limited until ${new Date(account.rate_limited_until).toLocaleString()}`
			: "OK";

	const sessionInfo = account.session_start
		? `Session: ${account.session_request_count} requests`
		: "No active session";

	// Parse model mappings (supported for any provider)
	let modelMappings: { [key: string]: string } | null = null;
	if (account.model_mappings) {
		try {
			const parsed = JSON.parse(account.model_mappings);
			// Stored as flat {"model": "target"} object
			modelMappings =
				typeof parsed === "object" && parsed !== null ? parsed : null;
		} catch {
			// If parsing fails, ignore model mappings
			modelMappings = null;
		}
	} else if (account.custom_endpoint) {
		// Also try parsing from custom_endpoint for backwards compatibility
		try {
			const parsed = JSON.parse(account.custom_endpoint);
			if (parsed.modelMappings) {
				modelMappings = parsed.modelMappings;
			}
		} catch {
			// If parsing fails, ignore model mappings
			modelMappings = null;
		}
	}

	// Parse model fallbacks for all providers
	let modelFallbacks: { [key: string]: string } | null = null;
	if (account.model_fallbacks) {
		try {
			modelFallbacks = JSON.parse(account.model_fallbacks);
		} catch {
			modelFallbacks = null;
		}
	}

	// Manual reauthentication deadline (Claude OAuth accounts only, and only
	// once they've been manually reauthenticated at least once under this
	// feature — see computeReauthDeadline's doc comment for why there is no
	// createdAt fallback).
	const reauthDeadline = computeReauthDeadline({
		eligible: isEligibleForReauthDeadline({
			provider: account.provider,
			refreshToken: account.refresh_token,
			accessToken: account.access_token,
		}),
		lastManualReauthAt: account.last_manual_reauth_at,
	});

	return {
		id: account.id,
		name: account.name,
		provider: account.provider,
		requestCount: account.request_count,
		totalRequests: account.total_requests,
		lastUsed: account.last_used
			? new Date(account.last_used).toISOString()
			: null,
		created: new Date(account.created_at).toISOString(),
		paused: account.paused,
		requiresReauth: account.requires_reauth,
		pauseReason: account.pause_reason,
		tokenStatus,
		tokenExpiresAt: account.expires_at
			? new Date(account.expires_at).toISOString()
			: null,
		rateLimitStatus,
		rateLimitReset: account.rate_limit_reset
			? new Date(account.rate_limit_reset).toISOString()
			: null,
		rateLimitRemaining: account.rate_limit_remaining,
		rateLimitedUntil: account.rate_limited_until || null,
		rateLimitedReason: account.rate_limited_reason ?? null,
		rateLimitedAt: account.rate_limited_at ?? null,
		sessionInfo,
		priority: account.priority,
		autoFallbackEnabled: account.auto_fallback_enabled,
		autoRefreshEnabled: account.auto_refresh_enabled,
		autoPauseOnOverageEnabled: account.auto_pause_on_overage_enabled,
		peakHoursPauseEnabled: account.peak_hours_pause_enabled,
		nightWindowEnabled: account.night_window_enabled,
		usagePauseFiveHourThreshold: account.usage_pause_five_hour_threshold,
		usagePauseWeeklyThreshold: account.usage_pause_weekly_threshold,
		usagePauseFiveHourEnabled: account.usage_pause_five_hour_enabled,
		usagePauseWeeklyEnabled: account.usage_pause_weekly_enabled,
		customEndpoint: account.custom_endpoint,
		modelMappings,
		requestTransformer: account.request_transformer,
		usageUtilization: null, // Will be filled in by API handler from cache
		usageWindow: null, // Will be filled in by API handler from cache
		usageData: null, // Will be filled in by API handler from cache
		usageRateLimitedUntil: null, // Will be filled in by API handler from cache
		usageThrottledUntil: null,
		usageThrottledWindows: [],
		hasRefreshToken: !!account.refresh_token, // OAuth accounts have refresh tokens
		crossRegionMode: account.cross_region_mode,
		modelFallbacks,
		billingType: account.billing_type,
		planMonthlyUsd: account.plan_monthly_usd,
		sessionStats: null,
		isPrimary: false,
		lastManualReauthAt: account.last_manual_reauth_at,
		reauthDeadlineStatus: reauthDeadline?.status ?? null,
		daysUntilReauthRequired: reauthDeadline?.daysUntilDeadline ?? null,
		hoursUntilReauthRequired: reauthDeadline?.hoursUntilDeadline ?? null,
	};
}

export function toAccountDisplay(account: Account): AccountDisplay {
	const tokenStatus = account.access_token ? "valid" : "expired";
	const isRateLimited =
		account.rate_limited_until && account.rate_limited_until > Date.now();
	const rateLimitStatus =
		isRateLimited && account.rate_limited_until
			? `Rate limited until ${new Date(account.rate_limited_until).toLocaleString()}`
			: "OK";

	const sessionInfo = account.session_start
		? `Session: ${account.session_request_count} requests`
		: "No active session";

	return {
		id: account.id,
		name: account.name,
		provider: account.provider,
		created: new Date(account.created_at),
		lastUsed: account.last_used ? new Date(account.last_used) : null,
		requestCount: account.request_count,
		totalRequests: account.total_requests,
		tokenStatus,
		rateLimitStatus,
		sessionInfo,
		paused: account.paused,
		rate_limited_until: account.rate_limited_until,
		session_start: account.session_start,
		session_request_count: account.session_request_count,
		access_token: account.access_token,
		priority: account.priority,
		autoFallbackEnabled: account.auto_fallback_enabled,
		autoRefreshEnabled: account.auto_refresh_enabled,
	};
}
