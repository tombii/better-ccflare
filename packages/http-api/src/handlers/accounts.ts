import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as cliCommands from "@better-ccflare/cli-commands";
import type { Config } from "@better-ccflare/config";
import {
	isUsageExhausted,
	parseUsagePauseThreshold,
	patterns,
	sanitizers,
	supportsUsagePauseThreshold,
	type UsagePauseSetting,
	validateAndSanitizeModelMappings,
	validateNumber,
	validatePriority,
	validateString,
} from "@better-ccflare/core";
import type { DatabaseOperations } from "@better-ccflare/database";
import { ValidationError } from "@better-ccflare/errors";
import {
	BadRequest,
	errorResponse,
	InternalServerError,
	jsonResponse,
	NotFound,
} from "@better-ccflare/http-common";
import { Logger } from "@better-ccflare/logger";
import {
	type AnyUsageData,
	clearDerivedProviderModelDefaultsForAccount,
	fetchUsageData,
	getRepresentativeOpenRouterUtilization,
	getRepresentativeUsageSnapshotForProvider,
	getRepresentativeUtilization,
	getRepresentativeUtilizationForProvider,
	getRepresentativeWindow,
	getTokenHarborRepresentativeUtilization,
	parseCodexUsageHeaders,
	type TokenHarborUsageData,
	type UsageData,
	usageCache,
} from "@better-ccflare/providers";
import {
	clearAccountRefreshCache,
	clearAutoRefreshTrackingForAccount,
	clearCodexModelCacheForAccount,
	clearFamilyExhaustionForAccount,
	clearModelCooldownsForAccount,
	clearOpenAICompatibleModelCacheForAccount,
	clearPendingRotation,
	clearTokenHarborPeakCacheForAccount,
	clearVisionCapability,
	getPeakHoursState,
	getPeakPricedModelIds,
	getTokenHarborPeakState,
	getUsageThrottleStatus,
	isTokenHarborAccount,
	LEGACY_TOKENHARBOR_PROVIDER,
	refreshCodexUsageForAccount,
	restartUsagePollingForAccount,
	TOKENHARBOR_PROVIDER,
} from "@better-ccflare/proxy";
import type {
	Account,
	AnthropicUsageData,
	FullUsageData,
	LoadBalancingStrategy,
	OpenRouterUsageData,
	RateLimitReason,
	RequestTransformer,
} from "@better-ccflare/types";
import {
	ACCOUNT_MODES,
	type AccountMode,
	type CodexCreditsData,
	computeReauthDeadline,
	getProviderFromMode,
	isEligibleForReauthDeadline,
	isKnownProvider,
	PROVIDER_NAMES,
	REQUEST_TRANSFORMERS,
	requiresSessionDurationTracking,
	usesApiKey,
} from "@better-ccflare/types";
import type { AccountResponse } from "../types";
import {
	computeRateLimitStatusDisplay,
	getRepresentativeUsageResetMs,
} from "./rate-limit-status";
import { startUsagePollingForNewAccount } from "./usage-polling-start";

const log = new Logger("AccountsHandler");

const RATE_LIMIT_REASONS = new Set<RateLimitReason>([
	"upstream_429_with_reset",
	// Kept for backwards-compat with DB rows written by ccflare ≤ v3.5.x;
	// new code emits `upstream_429_no_reset_probe_cooldown` instead.
	"upstream_429_no_reset_default_5h",
	"upstream_429_no_reset_probe_cooldown",
	"model_fallback_429",
	"all_models_exhausted_429",
	"upstream_529_overloaded_with_reset",
	"upstream_529_overloaded_no_reset",
	"out_of_credits",
	"extra_usage_exhausted",
	// Never actually written to accounts.rate_limited_reason today (a
	// windowless 429 does not bench the account), but listed so this set stays
	// a faithful mirror of the union and cannot silently null the value if a
	// future path ever persists it.
	"windowless_429",
	// 403 permission_error: the account's organization forbids the request. This
	// one IS written to accounts.rate_limited_reason — the account is benched.
	"org_permission_denied",
	// Transient upstream 500/502/503/504 that outlived its in-place retry. Also
	// written to accounts.rate_limited_reason — the account is benched briefly.
	"upstream_5xx_server_error",
	// Upstream 402 (credits depleted upstream). Never written to
	// accounts.rate_limited_reason — the account is not benched — but listed
	// so this set stays a faithful mirror of the union and a future path that
	// does persist it cannot be silently nulled.
	"upstream_402_out_of_credits",
]);

function toRateLimitReason(v: string | null): RateLimitReason | null {
	if (v === null) return null;
	return RATE_LIMIT_REASONS.has(v as RateLimitReason)
		? (v as RateLimitReason)
		: null;
}

/** A window we know nothing about: unknown percentage, unknown reset. */
const UNKNOWN_WINDOW = { utilization: null, resets_at: null } as const;

function hasWindowInfo(window: {
	utilization: number | null;
	resets_at: string | null;
}): boolean {
	return window.utilization !== null || window.resets_at !== null;
}

/**
 * Input shape accepted by the normalizer. Looser than the provider's `UsageData`
 * on purpose: the snapshot fallback feeds it windows whose utilization is
 * already unknown, and `UsageWindow.utilization` in the providers package is a
 * plain `number`.
 */
type CodexUsageInput = {
	five_hour?: { utilization: number | null; resets_at: string | null } | null;
	seven_day?: { utilization: number | null; resets_at: string | null } | null;
	credits?: CodexCreditsData | null;
};

/**
 * Returns the display shape (`AnthropicUsageData`, whose windows are nullable),
 * not the provider shape — an unknown window is `utilization: null` here.
 */
function normalizeCodexUsageData(
	usage: CodexUsageInput,
): AnthropicUsageData | null {
	// Codex payloads carry the flat windows; default to unknown windows if a
	// limits-only shape ever reaches here (five_hour/seven_day are now optional).
	//
	// An absent window is UNKNOWN, not zero. Reporting 0% made the dashboard draw
	// a confident "nothing used" bar and made the Overview pool average count the
	// account as an idle contributor. null renders as "N/A / Data unavailable"
	// and lands the account in the honest excluded/no_usage_data bucket
	// (pool-usage.ts extractFiveHour -> pct null).
	let five_hour = usage.five_hour
		? { ...usage.five_hour }
		: { ...UNKNOWN_WINDOW };
	let seven_day = usage.seven_day
		? { ...usage.seven_day }
		: { ...UNKNOWN_WINDOW };
	// A reset already in the past means the window rolled over; how much has been
	// used since is unknown, so drop the stale percentage rather than claim zero.
	if (
		five_hour.resets_at &&
		new Date(five_hour.resets_at).getTime() <= Date.now()
	) {
		five_hour = { ...UNKNOWN_WINDOW };
	}
	if (
		seven_day.resets_at &&
		new Date(seven_day.resets_at).getTime() <= Date.now()
	) {
		seven_day = { ...UNKNOWN_WINDOW };
	}
	// Usable when either window still carries something: a reset OR a percentage.
	// The percentage alone must be enough — a weekly value recovered from
	// usage_snapshots may have no reset stored (accounts.rate_limit_reset keeps
	// only the soonest one), and requiring a reset here is what used to discard it.
	if (!hasWindowInfo(five_hour) && !hasWindowInfo(seven_day)) return null;
	// Credits pass through untouched: the status label and the throttle display
	// read them (via the shared usage snapshot) to agree with routing, which
	// keeps serving a spent account that has credits when extra usage is on.
	return usage.credits
		? { five_hour, seven_day, credits: usage.credits }
		: { five_hour, seven_day };
}

/**
 * Best available Codex usage, in descending order of freshness:
 *   1. the in-memory cache (10-minute TTL, empty after a restart)
 *   2. headers reparsed from recently stored request payloads (pruned after
 *      DATA_RETENTION_DAYS, default 1 day, and unreadable when payload
 *      encryption is on)
 *   3. the last usage_snapshots row for the weekly window (90-day retention)
 *
 * Step 3 exists because Codex has no usage-polling endpoint: without it the
 * weekly percentage — the window that actually limits the account — is gone
 * after a restart or a quiet day, and the card shows an empty bar.
 */
async function getCachedOrPersistedCodexUsage(
	dbOps: DatabaseOperations,
	accountId: string,
	accountName: string,
	cacheData: FullUsageData | null,
): Promise<FullUsageData | null> {
	const db = dbOps.getAdapter();
	if (cacheData) {
		const normalizedCache = normalizeCodexUsageData(
			cacheData as CodexUsageInput,
		);
		if (normalizedCache) {
			return normalizedCache;
		}
	}
	// Select the id and timestamp only: the stored body must be decoded through
	// the repository, which reverses the binary payload envelope (compression
	// and at-rest encryption) and falls back to the legacy text format.
	// Reading `rp.payload` and JSON.parse-ing it here would reject every
	// compressed row, silently degrading this recovery path to the weekly
	// snapshot.
	const rows = await db.query<{ id: string; timestamp: number | null }>(
		`SELECT rp.id, COALESCE(rp.timestamp, r.timestamp) as timestamp
		 FROM request_payloads rp
		 JOIN requests r ON rp.id = r.id
		 WHERE r.account_used = ?
		 ORDER BY r.timestamp DESC
		 LIMIT 20`,
		[accountId],
	);

	for (const row of rows) {
		if (!row.timestamp) continue;

		try {
			// getRequestPayload decodes compression + encryption and returns the
			// parsed payload, or null when the row is missing/unparseable.
			const payload = (await dbOps.getRequestPayload(row.id)) as {
				response?: { headers?: Record<string, string>; status?: number };
				meta?: { timestamp?: number };
			} | null;
			if (!payload) continue;
			const headerEntries = Object.entries(payload.response?.headers ?? {});
			if (headerEntries.length === 0) continue;

			const codexStatus = payload.response?.status;
			const payloadTimestamp = payload.meta?.timestamp ?? row.timestamp;
			const usage = parseCodexUsageHeaders(new Headers(headerEntries), {
				baseTimeMs: payloadTimestamp,
				allowRelativeResetAfter: true,
				// A 429 with reset-only headers is a real "exhausted" signal; any
				// other status must not mint a percentage the upstream never sent.
				...(codexStatus === 429 ? { defaultUtilization: 100 } : {}),
			});
			if (!usage) continue;

			const normalizedUsage = normalizeCodexUsageData(usage);
			if (!normalizedUsage) continue;

			// The cache's window type still declares `utilization: number`, while a
			// normalized window may legitimately be unknown (null). Storing it is
			// intended: every reader re-normalizes, and null renders as N/A.
			usageCache.set(accountId, normalizedUsage as AnyUsageData);
			log.debug(`Recovered Codex usage from stored payload for ${accountName}`);
			return normalizedUsage;
		} catch (error) {
			log.warn(
				`Failed to recover Codex usage from stored payload for ${accountName}:`,
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	// Last resort: the durable weekly snapshot. Deliberately NOT written back to
	// usageCache — the cache stands for "fresh enough to serve as current", and a
	// snapshot can be days old. The card shows the percentage without an age
	// label (product decision), so it must at least not shadow fresher data on the
	// next request.
	try {
		const snapshot = await dbOps.getLatestUsageSnapshot(accountId, "seven_day");
		if (snapshot) {
			const normalizedSnapshot = normalizeCodexUsageData({
				five_hour: { ...UNKNOWN_WINDOW },
				seven_day: {
					utilization: snapshot.utilization,
					resets_at:
						snapshot.resetsAt == null
							? null
							: new Date(snapshot.resetsAt).toISOString(),
				},
			});
			if (normalizedSnapshot) {
				log.debug(
					`Recovered Codex weekly usage from history for ${accountName}`,
				);
				return normalizedSnapshot;
			}
		}
	} catch (error) {
		log.warn(
			`Failed to read Codex usage history for ${accountName}:`,
			error instanceof Error ? error.message : String(error),
		);
	}

	return null;
}

/**
 * Create an accounts list handler
 */
export function createAccountsListHandler(
	dbOps: DatabaseOperations,
	config: Config,
	getStrategy?: () => LoadBalancingStrategy | null,
) {
	return async (): Promise<Response> => {
		const db = dbOps.getAdapter();
		const now = Date.now();
		const sessionDuration = 5 * 60 * 60 * 1000; // 5 hours

		const strategy = getStrategy?.() ?? null;

		const accounts = await db.query<{
			id: string;
			name: string;
			provider: string | null;
			request_count: number;
			total_requests: number;
			last_used: number | null;
			created_at: number;
			expires_at: number | null;
			rate_limited_until: number | null;
			rate_limited_reason: string | null;
			rate_limited_at: number | null;
			rate_limit_reset: number | null;
			rate_limit_status: string | null;
			rate_limit_remaining: number | null;
			session_start: number | null;
			session_request_count: number;
			refresh_token: string;
			access_token: string | null;
			paused: 0 | 1;
			priority: number;
			token_valid: 0 | 1;
			rate_limited: 0 | 1;
			session_info: string | null;
			auto_fallback_enabled: 0 | 1;
			auto_refresh_enabled: 0 | 1;
			auto_pause_on_overage_enabled: 0 | 1;
			peak_hours_pause_enabled: 0 | 1;
			// BOOLEAN on PostgreSQL, INTEGER on SQLite.
			night_window_enabled: 0 | 1 | boolean;
			usage_pause_five_hour_threshold: number | null;
			usage_pause_weekly_threshold: number | null;
			usage_pause_five_hour_enabled: 0 | 1;
			usage_pause_weekly_enabled: 0 | 1;
			custom_endpoint: string | null;
			model_mappings: string | null;
			request_transformer: RequestTransformer | null;
			cross_region_mode: string | null;
			model_fallbacks: string | null;
			billing_type: string | null;
			plan_monthly_usd: number | null;
			pause_reason: string | null;
			last_manual_reauth_at: number | null;
			requires_reauth: 0 | 1;
		}>(
			`
				SELECT
					id,
					name,
					provider,
					request_count,
					total_requests,
					last_used,
					created_at,
					expires_at,
					rate_limited_until,
						rate_limited_reason,
						rate_limited_at,
					rate_limit_reset,
					rate_limit_status,
					rate_limit_remaining,
					session_start,
					session_request_count,
					refresh_token,
					access_token,
					COALESCE(paused, 0) as paused,
					COALESCE(requires_reauth, 0) as requires_reauth,
					COALESCE(priority, 0) as priority,
					COALESCE(auto_fallback_enabled, 0) as auto_fallback_enabled,
					COALESCE(auto_refresh_enabled, 0) as auto_refresh_enabled,
					custom_endpoint,
					COALESCE(auto_pause_on_overage_enabled, 0) as auto_pause_on_overage_enabled,
					COALESCE(peak_hours_pause_enabled, 0) as peak_hours_pause_enabled,
					night_window_enabled,
					usage_pause_five_hour_threshold,
					usage_pause_weekly_threshold,
					COALESCE(usage_pause_five_hour_enabled, 0) as usage_pause_five_hour_enabled,
					COALESCE(usage_pause_weekly_enabled, 0) as usage_pause_weekly_enabled,

					model_mappings,
					request_transformer,
					cross_region_mode,
					model_fallbacks,
					billing_type,
					plan_monthly_usd,
					pause_reason,
					last_manual_reauth_at,
					CASE
						WHEN expires_at > ? THEN 1
						ELSE 0
					END as token_valid,
					CASE
						WHEN rate_limited_until > ? THEN 1
						ELSE 0
					END as rate_limited,
					CASE
						WHEN session_start IS NOT NULL AND ? - session_start < ? THEN
							'Active: ' || session_request_count || ' reqs'
						ELSE '-'
					END as session_info
				FROM accounts
				ORDER BY priority DESC, request_count DESC
			`,
			[now, now, now, sessionDuration],
		);

		// The proxy drops usage-capped accounts before strategy.select() sees
		// them (getOrderedAccounts in proxy/src/handlers/account-selector.ts).
		// peek() has no usage data, so it gets the same filtered list here.
		// Without this, a capped account that the router skips is reported as
		// primary. Same snapshot and predicate as the router, so the staleness
		// guard and the extra-usage exception match too.
		const peekCandidates = accounts.filter((a) => {
			const usage = getRepresentativeUsageSnapshotForProvider(
				usageCache.get(a.id),
				a.provider ?? "anthropic",
			);
			return (
				usage === null ||
				!isUsageExhausted(
					usage.utilization,
					usage.resetMs,
					now,
					usage.extraUsageAvailable,
				)
			);
		});

		// Ask the active load-balancing strategy which account it would pick
		// next from the same in-memory snapshot we use to build the response —
		// querying again would open a race window where isPrimary could land
		// on a row whose paused/rate-limited fields the same response shows
		// as blocked. Only the fields peek reads are mapped here; the rest of
		// the Account interface is unused at peek time.
		const primaryId = strategy
			? strategy.peek(
					peekCandidates.map(
						(a) =>
							({
								id: a.id,
								provider: a.provider ?? "",
								paused: !!a.paused,
								requires_reauth: !!a.requires_reauth,
								// pause_reason and rate_limit_reset feed wouldAutoUnpause —
								// without them peek() can't simulate the auto-unpause that
								// select() performs on safe-reason paused accounts whose
								// upstream window has reset.
								pause_reason: a.pause_reason ?? null,
								rate_limited_until: a.rate_limited_until
									? Number(a.rate_limited_until)
									: null,
								rate_limit_reset: a.rate_limit_reset
									? Number(a.rate_limit_reset)
									: null,
								session_start: a.session_start ? Number(a.session_start) : null,
								priority: a.priority,
								auto_fallback_enabled: !!a.auto_fallback_enabled,
							}) as Account,
					),
				)
			: null;

		// Fetch session-window token stats only for providers with session-based limits
		const sessionStatsMap = await dbOps
			.getStatsRepository()
			.getSessionStats(
				accounts
					.filter((a) => requiresSessionDurationTracking(a.provider ?? ""))
					.map((a) => ({
						id: a.id,
						session_start: a.session_start ? Number(a.session_start) : null,
					})),
			)
			.catch(() => new Map());

		const response: AccountResponse[] = await Promise.all(
			accounts.map(async (account) => {
				// Get usage data from cache for providers that expose account-page quota or credit data
				const cachedUsageData = usageCache.get(account.id);
				let usageData: FullUsageData | null =
					cachedUsageData as FullUsageData | null;
				if (account.provider === "codex") {
					usageData = await getCachedOrPersistedCodexUsage(
						dbOps,
						account.id,
						account.name,
						usageData,
					);
				}
				let usageUtilization: number | null = null;
				let usageWindow: string | null = null;
				let fullUsageData: FullUsageData | null = null;
				let usageThrottledUntil: number | null = null;
				let usageThrottledWindows: string[] = [];

				if (
					(account.provider === "anthropic" || account.provider === "codex") &&
					usageData
				) {
					const isAnthropicStyleData =
						("five_hour" in usageData && "seven_day" in usageData) ||
						Array.isArray((usageData as { limits?: unknown }).limits);
					if (isAnthropicStyleData) {
						try {
							usageUtilization = getRepresentativeUtilization(
								usageData as UsageData,
							);
							usageWindow = getRepresentativeWindow(usageData as UsageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process ${account.provider} usage data for account ${account.id}:`,
								error instanceof Error ? error.message : String(error),
							);
						}
					}
				} else if (account.provider === "nanogpt" && usageData) {
					// NanoGPT usage data - type guard to check it's NanoGPTUsageData
					const isNanoGPTData =
						"active" in usageData &&
						"daily" in usageData &&
						"monthly" in usageData;
					if (isNanoGPTData) {
						try {
							const {
								getRepresentativeNanoGPTUtilization,
								getRepresentativeNanoGPTWindow,
							} = require("@better-ccflare/providers");
							usageUtilization = getRepresentativeNanoGPTUtilization(usageData);
							usageWindow = getRepresentativeNanoGPTWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process NanoGPT usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "zai" && usageData) {
					// Zai usage data - type guard to check it's ZaiUsageData
					const isZaiData =
						"time_limit" in usageData || "tokens_limit" in usageData;
					if (isZaiData) {
						try {
							const {
								getRepresentativeZaiUtilization,
								getRepresentativeZaiWindow,
							} = require("@better-ccflare/providers");
							usageUtilization = getRepresentativeZaiUtilization(usageData);
							usageWindow = getRepresentativeZaiWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process Zai usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "kilo" && usageData) {
					// Kilo usage data - type guard to check it's KiloUsageData
					const isKiloData = "remainingUsd" in usageData;
					if (isKiloData) {
						try {
							const {
								getRepresentativeKiloUtilization,
								getRepresentativeKiloWindow,
							} = require("@better-ccflare/providers");
							usageUtilization = getRepresentativeKiloUtilization(usageData);
							usageWindow = getRepresentativeKiloWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process Kilo usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "openrouter" && usageData) {
					// OpenRouter credit balance - type guard on the discriminator
					// only this provider sets. Utilization/reset are reported only
					// for keys with their own limit; the fetcher yields null for
					// unlimited keys, which keeps them out of the usage gate.
					const isOpenRouterData = "balanceScope" in usageData;
					if (isOpenRouterData) {
						usageUtilization = getRepresentativeOpenRouterUtilization(
							usageData as OpenRouterUsageData,
						);
						fullUsageData = usageData as FullUsageData;
					}
				} else if (account.provider === "alibaba-coding-plan" && usageData) {
					// Alibaba Coding Plan usage data - type guard to check it's AlibabaCodingPlanUsageData
					const isAlibabaData =
						"five_hour" in usageData && "weekly" in usageData;
					if (isAlibabaData) {
						try {
							const {
								getRepresentativeAlibabaCodingPlanUtilization,
								getRepresentativeAlibabaCodingPlanWindow,
							} = require("@better-ccflare/providers");
							usageUtilization =
								getRepresentativeAlibabaCodingPlanUtilization(usageData);
							usageWindow = getRepresentativeAlibabaCodingPlanWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process Alibaba Coding Plan usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "xai" && usageData) {
					// xAI/Grok usage data - Grok Build credits from gRPC-web billing probe
					const isXaiData = "credits" in usageData;
					if (isXaiData) {
						try {
							const {
								getRepresentativeXaiUtilization,
								getRepresentativeXaiWindow,
							} = require("@better-ccflare/providers");
							usageUtilization = getRepresentativeXaiUtilization(usageData);
							usageWindow = getRepresentativeXaiWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process xAI usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "minimax" && usageData) {
					// Minimax Token Plan usage data — 5h/7d windows from /v1/token_plan/remains
					const isMinimaxData =
						"five_hour" in usageData || "seven_day" in usageData;
					if (isMinimaxData) {
						try {
							const {
								getRepresentativeMinimaxUtilization,
								getRepresentativeMinimaxWindow,
							} = require("@better-ccflare/providers");
							usageUtilization = getRepresentativeMinimaxUtilization(usageData);
							usageWindow = getRepresentativeMinimaxWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process Minimax usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "opencode-go" && usageData) {
					// OpenCode Go usage data — 5h/weekly/monthly windows from /zen/go/v1/usage
					const isOpencodeGoData =
						"five_hour" in usageData && "seven_day" in usageData;
					if (isOpencodeGoData) {
						try {
							const {
								getRepresentativeOpencodeGoUtilization,
								getRepresentativeOpencodeGoWindow,
							} = require("@better-ccflare/providers");
							usageUtilization =
								getRepresentativeOpencodeGoUtilization(usageData);
							usageWindow = getRepresentativeOpencodeGoWindow(usageData);
							fullUsageData = usageData as FullUsageData;
						} catch (error) {
							log.warn(
								`Failed to process OpenCode Go usage data for account ${account.name}:`,
								error,
							);
						}
					}
				} else if (account.provider === "tokenharbor" && usageData) {
					// TokenHarbor reports two allowances over one shared 7-day
					// window: the Pass (plan_used_pct) and the free-model pool
					// (used_pct). The Pass is surfaced as seven_day; both are kept
					// for the provider-specific panel.
					const th = usageData as unknown as TokenHarborUsageData;
					if (
						typeof th.on_plan === "boolean" &&
						typeof th.plan_used_pct === "number" &&
						typeof th.used_pct === "number"
					) {
						usageUtilization = getTokenHarborRepresentativeUtilization(th);
						usageWindow = "seven_day";
						fullUsageData = {
							seven_day: {
								utilization: th.plan_used_pct,
								resets_at: th.reset_at,
							},
							tokenharbor: {
								plan_name: th.plan_name ?? null,
								on_plan: th.on_plan,
								plan_used_pct: th.plan_used_pct,
								plan_exhausted: th.plan_exhausted === true,
								used_pct: th.used_pct,
								exhausted: th.exhausted === true,
								activated: th.activated === true,
								resets_at: th.reset_at,
								models: Array.isArray(th.models) ? th.models : [],
							},
						};
					}
				}

				const usageThrottleSettings = {
					fiveHourEnabled: config.getUsageThrottlingFiveHourEnabled(),
					weeklyEnabled: config.getUsageThrottlingWeeklyEnabled(),
				};
				if (
					(usageThrottleSettings.fiveHourEnabled ||
						usageThrottleSettings.weeklyEnabled) &&
					fullUsageData
				) {
					const usageThrottleStatus = getUsageThrottleStatus(
						fullUsageData as AnyUsageData,
						usageThrottleSettings,
						now,
						// Display path: surface ALL per-model caps (m3 amber highlight);
						// routing-side model matching happens in proxy.ts only. A spent
						// window served on extra usage is not throttled there either.
						{
							scopedMode: "all",
							extraUsageAvailable:
								getRepresentativeUsageSnapshotForProvider(
									fullUsageData as AnyUsageData,
									account.provider ?? "anthropic",
								)?.extraUsageAvailable === true,
						},
					);
					usageThrottledUntil = usageThrottleStatus.throttleUntil;
					usageThrottledWindows = usageThrottleStatus.throttledWindows;
				}

				// Computed after usage resolution so an exhausted usage window can
				// outrank stale header snapshots and the bare "OK" default
				// (incident 2026-07-09: 100% weekly utilization displayed as "OK").
				const rateLimitStatus = computeRateLimitStatusDisplay(
					{
						rate_limit_status: account.rate_limit_status ?? null,
						rate_limit_reset: account.rate_limit_reset
							? Number(account.rate_limit_reset)
							: null,
						rate_limited_until: account.rate_limited_until
							? Number(account.rate_limited_until)
							: null,
						// The STATUS LABEL must be derived from the same signal that
						// gates admission, not from the display utilization: the
						// latter includes extra_usage, so a routable account whose
						// overage pool is spent would be labelled usage_exhausted
						// while it happily serves traffic. usageUtilization /
						// usageWindow below still report the pool for display.
						usageUtilization:
							getRepresentativeUtilizationForProvider(
								// FullUsageData is the http-api display shape (nullable
								// utilization); the provider helpers read the same fields.
								fullUsageData as AnyUsageData | null,
								account.provider ?? "anthropic",
							) ?? usageUtilization,
						// Shared provider-aware derivation (same as /health) — a plain
						// extractUsageResetMs(fullUsageData, usageWindow) silently loses
						// the zai reset because usageWindow is the display label
						// ("five_hour"), not the payload key ("tokens_limit").
						usageResetMs: getRepresentativeUsageResetMs(
							fullUsageData,
							account.provider ?? "anthropic",
						),
						// Same snapshot account selection admits on, so the label
						// cannot say "exhausted" for an account it is still routing.
						usageExtraUsageAvailable:
							getRepresentativeUsageSnapshotForProvider(
								fullUsageData as AnyUsageData | null,
								account.provider ?? "anthropic",
							)?.extraUsageAvailable === true,
					},
					now,
				);

				// Parse model mappings for OpenAI-compatible, Anthropic-compatible, NanoGPT, and OpenRouter providers
				let modelMappings: { [key: string]: string } | null = null;
				if (account.model_mappings) {
					try {
						const parsed = JSON.parse(account.model_mappings);
						// Handle both formats: direct mappings or wrapped in modelMappings
						modelMappings = parsed.modelMappings || parsed || null;
					} catch {
						// If parsing fails, ignore model mappings
						modelMappings = null;
					}
				} else if (
					account.provider === "openai-compatible" &&
					account.custom_endpoint
				) {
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
						const parsed = JSON.parse(account.model_fallbacks);
						modelFallbacks = parsed.modelFallbacks || parsed || null;
					} catch {
						modelFallbacks = null;
					}
				}

				const reauthDeadline = computeReauthDeadline({
					eligible: isEligibleForReauthDeadline({
						provider: account.provider,
						refreshToken: account.refresh_token,
						accessToken: account.access_token,
					}),
					lastManualReauthAt:
						account.last_manual_reauth_at != null
							? Number(account.last_manual_reauth_at)
							: null,
				});

				return {
					id: account.id,
					name: account.name,
					provider: account.provider || "anthropic",
					requestCount: Number(account.request_count) || 0,
					totalRequests: Number(account.total_requests) || 0,
					lastUsed: account.last_used
						? new Date(Number(account.last_used)).toISOString()
						: null,
					created: new Date(Number(account.created_at)).toISOString(),
					paused: account.paused === 1,
					requiresReauth: account.requires_reauth === 1,
					lastManualReauthAt:
						account.last_manual_reauth_at != null
							? Number(account.last_manual_reauth_at)
							: null,
					reauthDeadlineStatus: reauthDeadline?.status ?? null,
					daysUntilReauthRequired: reauthDeadline?.daysUntilDeadline ?? null,
					hoursUntilReauthRequired: reauthDeadline?.hoursUntilDeadline ?? null,
					pauseReason: account.pause_reason ?? null,
					priority: Number(account.priority) || 0,
					tokenStatus: account.token_valid ? "valid" : "expired",
					tokenExpiresAt: account.expires_at
						? new Date(Number(account.expires_at)).toISOString()
						: null,
					rateLimitStatus,
					rateLimitReset: account.rate_limit_reset
						? new Date(Number(account.rate_limit_reset)).toISOString()
						: null,
					rateLimitRemaining:
						account.rate_limit_remaining != null
							? Number(account.rate_limit_remaining)
							: null,
					rateLimitedUntil: account.rate_limited_until
						? Number(account.rate_limited_until)
						: null,
					rateLimitedReason: toRateLimitReason(account.rate_limited_reason),
					rateLimitedAt:
						account.rate_limited_at != null
							? Number(account.rate_limited_at)
							: null,
					sessionInfo: account.session_info || "",
					autoFallbackEnabled: account.auto_fallback_enabled === 1,
					autoRefreshEnabled: account.auto_refresh_enabled === 1,
					autoPauseOnOverageEnabled:
						account.auto_pause_on_overage_enabled === 1,
					peakHoursPauseEnabled: account.peak_hours_pause_enabled === 1,
					// TokenHarbor's peak pricing is per model, which the toggle
					// supports only on its own host; every other
					// anthropic-compatible endpoint has no peak concept at all.
					peakHoursPauseSupported:
						account.provider === "zai" ||
						account.provider === "deepseek" ||
						isTokenHarborAccount(account as never),
					peakPricedModels: isTokenHarborAccount(account as never)
						? getPeakPricedModelIds(account.id)
						: null,
					// NOT NULL on both backends; `!!` normalises 1/0 and true/false.
					nightWindowEnabled: !!account.night_window_enabled,
					// Provider-wide windows first (zai/deepseek/anthropic), then
					// TokenHarbor's per-model state. `null` means "no peak concept
					// here", not "off peak".
					peakHours:
						getPeakHoursState(account.provider, now) ??
						(isTokenHarborAccount(account as never)
							? getTokenHarborPeakState(account.id, null, now)
							: null),
					usagePauseFiveHourThreshold:
						account.usage_pause_five_hour_threshold ?? null,
					usagePauseWeeklyThreshold:
						account.usage_pause_weekly_threshold ?? null,
					usagePauseFiveHourEnabled:
						account.usage_pause_five_hour_enabled === 1,
					usagePauseWeeklyEnabled: account.usage_pause_weekly_enabled === 1,
					customEndpoint: account.custom_endpoint,
					modelMappings,
					requestTransformer: account.request_transformer,
					usageUtilization,
					usageWindow,
					usageData: fullUsageData, // Full usage data for UI
					usageRateLimitedUntil: usageCache.getRateLimitedUntil(account.id),
					usageThrottledUntil,
					usageThrottledWindows,
					hasRefreshToken:
						!!account.refresh_token &&
						account.refresh_token !== account.access_token, // API-key providers store key in both fields
					crossRegionMode: account.cross_region_mode,
					modelFallbacks,
					billingType: account.billing_type,
					// 0 is a meaningful price (free plan), so null-check rather than
					// truthiness — `|| null` would erase it.
					planMonthlyUsd:
						account.plan_monthly_usd != null
							? Number(account.plan_monthly_usd)
							: null,
					sessionStats: sessionStatsMap.get(account.id) ?? null,
					isPrimary: account.id === primaryId,
				};
			}),
		);

		return jsonResponse(response);
	};
}

/**
 * Create an account priority update handler
 */
export function createAccountPriorityUpdateHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate priority input using the centralized validation function
			// Check if priority is provided (required)
			if (body.priority === undefined || body.priority === null) {
				return errorResponse(BadRequest("Priority is required"));
			}
			const priority = validatePriority(body.priority, "priority");

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.get<{ id: string }>(
				"SELECT id FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			await dbOps.updateAccountPriority(accountId, priority);

			return jsonResponse({ success: true, priority });
		} catch (_error) {
			return errorResponse(
				InternalServerError("Failed to update account priority"),
			);
		}
	};
}

/**
 * Reject an add whose (name, provider, custom_endpoint) tuple already
 * has a row. Mirrors the rename handler's "is already taken" error
 * style at `createAccountRenameHandler` so duplicate accounts are
 * rejected consistently across add and rename paths.
 *
 * `customEndpoint` is treated as NULL-equivalent to empty string so that
 * two Anthropic console accounts (which never set a custom endpoint)
 * collide on name as expected. Returns the response to send back, or
 * `null` if the name is available.
 *
 * This is the friendly fast-path: the atomic uniqueness guarantee comes
 * from the DB-level UNIQUE index
 * `idx_accounts_unique_name_provider_endpoint` enforced on every INSERT.
 * Concurrent adds that race past this SELECT are still rejected at the
 * INSERT via `isUniqueConstraintError` below — see Greptile P1.
 */
async function assertAccountNameAvailable(
	dbOps: DatabaseOperations,
	name: string,
	provider: string,
	customEndpoint: string | null,
): Promise<Response | null> {
	const db = dbOps.getAdapter();
	const existing = await db.get<{ id: string }>(
		`SELECT id FROM accounts
		 WHERE name = ?
		   AND provider = ?
		   AND COALESCE(custom_endpoint, '') = COALESCE(?, '')`,
		[name, provider, customEndpoint],
	);
	if (existing) {
		return errorResponse(BadRequest(`Account name '${name}' is already taken`));
	}
	return null;
}

/**
 * SQLite surfaces a UNIQUE-constraint violation as an Error whose message
 * contains "UNIQUE constraint failed:". PostgreSQL (via Bun.SQL) surfaces
 * the same condition as SQLSTATE 23505 (unique_violation) on `.code`, with
 * a message like `duplicate key value violates unique constraint "..."` —
 * it does NOT contain the SQLite string, so both must be checked. Map
 * either to the same BadRequest the pre-check returns so callers see a
 * consistent 400 regardless of which side of the race the second add
 * loses on, and regardless of which database backend is in use.
 *
 * Keeping the pre-check is intentional: it gives a clean 400 for the
 * common sequential case without a wasted INSERT round-trip, and lets
 * us attach the friendly "Account name '<name>' is already taken" copy
 * that points at the field the user just typed. The DB constraint is the
 * authoritative gate; this catch is what makes the add path survive
 * concurrent callers (different processes, network-attached SQLite,
 * future async adapters, or any INSERT site that bypasses the pre-check
 * — cli-commands, oauth-flow, dashboard-web, etc.).
 */
const PG_UNIQUE_VIOLATION = "23505";

/**
 * Providers the generic POST /api/accounts endpoint must NOT create, mapped to
 * the dedicated route that can. Both authenticate with ambient cloud
 * credentials (no secret to paste) but still need connection settings the
 * generic body has no place for — vertex-ai: project/region held as JSON;
 * bedrock: profile/region. Accepting a bare `{name, provider}` here succeeds
 * and then fails every request, so it is rejected with the route to use.
 */
const DEDICATED_ONLY_PROVIDERS: Record<string, string | undefined> = {
	[PROVIDER_NAMES.VERTEX_AI]: "vertex-ai",
	[PROVIDER_NAMES.BEDROCK]: "bedrock",
};

function isUniqueConstraintError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error.message.includes("UNIQUE constraint failed")) return true;
	const code = (error as { code?: string }).code;
	return code === PG_UNIQUE_VIOLATION;
}

/**
 * Create an account add handler (manual token addition)
 * This is primarily used for adding accounts with existing tokens
 * For OAuth flow, use the OAuth handlers
 */
export function createAccountAddHandler(
	dbOps: DatabaseOperations,
	_config: Config,
) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate provider. This endpoint was long restricted to
			// "anthropic" while every other provider got its own
			// POST /api/accounts/<provider> route; the restriction made it
			// impossible to create e.g. a nanogpt account here, and it silently
			// stored whatever was asked for as an Anthropic account. Accept any
			// provider ccflare implements, keeping "anthropic" as the default.
			const explicitProvider = validateString(body.provider, "provider", {
				allowedValues: Object.values(PROVIDER_NAMES),
			});
			// `mode` is the CLI's account-type vocabulary (claude-oauth, zai,
			// nanogpt, ...). Accept it as an alias so a CLI-shaped body creates
			// the account it names instead of silently defaulting to anthropic —
			// the exact failure that hid a wrong provider behind "added
			// successfully". An unknown mode is an error, not a default.
			const explicitMode = validateString(body.mode, "mode", {
				allowedValues: Object.values(ACCOUNT_MODES),
			});
			let providerFromMode: string | undefined;
			if (explicitMode) {
				const fromMode = getProviderFromMode(explicitMode as AccountMode);
				if (explicitProvider && explicitProvider !== fromMode) {
					return errorResponse(
						BadRequest(
							`provider "${explicitProvider}" contradicts mode "${explicitMode}" (which means provider "${fromMode}"); send one or make them agree`,
						),
					);
				}
				providerFromMode = fromMode;
			}
			const provider =
				explicitProvider || providerFromMode || PROVIDER_NAMES.ANTHROPIC;
			if (!isKnownProvider(provider)) {
				return errorResponse(BadRequest(`Unknown provider: ${provider}`));
			}

			// Where the secret goes depends on how the provider authenticates,
			// and getting it wrong yields an account that looks fine and fails
			// on every request:
			//   - api_key providers (usesApiKey), including claude-console-api:
			//     every dedicated handler stores the key in `api_key` with a
			//     1-year "never expires" sentinel.
			//     The token columns are per-provider convention — some mirror
			//     the key into access/refresh, kilo/openrouter/meta leave them
			//     null — and providers read api_key, so only that is needed here.
			//   - OAuth providers (anthropic, codex, codebuddy, qwen, xai): a
			//     pasted token pair, as before. claude-console-api is NOT one
			//     of these: it reports no OAuth, takes an Anthropic API key
			//     (the CLI's console mode stores it in api_key, and the
			//     provider treats `!!account.api_key` as console mode).
			//   - vertex-ai and bedrock do NOT belong here at all: they need
			//     connection settings (vertex: project/region as JSON settings;
			//     bedrock: profile/region) that only their dedicated handlers
			//     collect, and this endpoint's customEndpoint is a URL that
			//     cannot carry vertex's JSON. A bare `{name, provider}` would
			//     otherwise succeed and then fail every request, so point the
			//     caller at the route that can build a working account.
			const dedicatedRoute = DEDICATED_ONLY_PROVIDERS[provider];
			if (dedicatedRoute) {
				return errorResponse(
					BadRequest(
						`provider "${provider}" needs connection settings this endpoint does not collect; use POST /api/accounts/${dedicatedRoute}`,
					),
				);
			}
			const usesKey = usesApiKey(provider);
			let apiKey: string | undefined;
			let accessToken: string | undefined;
			let refreshToken: string | undefined;

			if (usesKey) {
				apiKey = validateString(body.apiKey, "apiKey", {
					required: true,
					minLength: 1,
				});
			} else {
				// OAuth providers: a pasted token pair.
				accessToken = validateString(body.accessToken, "accessToken", {
					required: true,
					minLength: 1,
				});
				refreshToken = validateString(body.refreshToken, "refreshToken", {
					required: true,
					minLength: 1,
				});
			}

			// Validate priority
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate custom endpoint
			// TODO: Support custom endpoints for Claude API (console) accounts for enterprise users
			// This is needed for enterprises that have their own Anthropic API deployments
			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			try {
				// Reject adds that would collide with an existing row on
				// (name, provider, custom_endpoint). Mirrors the rename handler
				// collision check so duplicate accounts cannot be created via
				// this path.
				const conflict = await assertAccountNameAvailable(
					dbOps,
					name,
					provider,
					customEndpoint || null,
				);
				if (conflict) return conflict;

				// Add account directly to database
				const accountId = crypto.randomUUID();
				const now = Date.now();

				await dbOps.getAdapter().run(
					`INSERT INTO accounts (
						id, name, provider, api_key, refresh_token, access_token,
						expires_at, created_at, request_count, total_requests, priority, custom_endpoint
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
					[
						accountId,
						name,
						provider,
						apiKey ?? null,
						refreshToken ?? null,
						accessToken ?? null,
						// Key-based accounts are static: the same "never expires"
						// sentinel every dedicated key handler writes.
						usesKey ? now + 365 * 24 * 60 * 60 * 1000 : null,
						now,
						priority,
						customEndpoint || null,
					],
				);

				// The server only starts usage polling for accounts that existed
				// at boot, so a runtime add would never be polled until restart.
				await startUsagePollingForNewAccount(accountId, name);

				return jsonResponse({
					success: true,
					message: `Account ${name} added successfully`,
					priority,
					accountId,
				});
			} catch (error) {
				if (
					error instanceof Error &&
					error.message.includes("already exists")
				) {
					return errorResponse(BadRequest(error.message));
				}
				if (isUniqueConstraintError(error)) {
					// Concurrent caller raced past assertAccountNameAvailable
					// and lost on the DB UNIQUE index. Surface the same 400 the
					// pre-check would have produced so the response shape is
					// identical across the two paths.
					return errorResponse(
						BadRequest(`Account name '${name}' is already taken`),
					);
				}
				return errorResponse(InternalServerError((error as Error).message));
			}
		} catch (error) {
			log.error("Account add error:", error);
			return errorResponse(
				error instanceof Error ? error : new Error("Failed to add account"),
			);
		}
	};
}

/**
 * Create an account remove handler
 *
 * The URL is `/api/accounts/:id` where `:id` is the account row id. The
 * router already extracts the third path segment as `accountId`. The
 * confirm-string safety UX is preserved by looking up the account's name
 * via id, then comparing the submitted `confirm` against that name.
 * Deletion is then dispatched via the id-keyed path on the CLI commands
 * layer (`removeAccountById`) so a shared name never cascades.
 */
export function createAccountRemoveHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			// Parse and validate confirmation
			const body = await req.json();

			// Validate confirmation string
			const confirm = validateString(body.confirm, "confirm", {
				required: true,
			});

			// Resolve the account by id so we can compare `confirm` against
			// the actual stored name (defence-in-depth: a typo in the URL
			// segment should fail with 404, not silently succeed).
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string }>(
				"SELECT name FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (confirm !== account.name) {
				return errorResponse(
					BadRequest("Confirmation string does not match account name", {
						confirmationRequired: true,
					}),
				);
			}

			const result = await cliCommands.removeAccountById(dbOps, accountId);

			if (!result.success) {
				return errorResponse(NotFound(result.message));
			}

			// Stop usage polling and clear all cached state for the removed
			// account to prevent memory leaks. `delete()` only clears the cache
			// entry — `stopPolling()` also clears the timer and tracking maps,
			// otherwise the poll loop keeps rescheduling itself forever.
			usageCache.stopPolling(accountId);

			// Also clear token-manager state (in-flight refresh, failure/backoff
			// counters) for the removed account — otherwise it lingers until the
			// 5-minute TTL sweep or the 1000-entry cap evicts it.
			clearAccountRefreshCache(accountId);

			// And clear auto-refresh-scheduler tracking state — otherwise it
			// lingers until the scheduler's next periodic cleanup sweep (up to
			// 60s later) or server shutdown.
			clearAutoRefreshTrackingForAccount(accountId);

			// Clear the remaining account-keyed in-memory caches that have no
			// TTL/periodic sweep of their own: a pending refresh-token rotation
			// still waiting to be persisted, this account's cached Codex/
			// openai-compatible model listing, any negative-cache exhaustion
			// marks for it, and its per-model cooldown entries.
			clearPendingRotation(accountId);
			clearCodexModelCacheForAccount(accountId);
			clearOpenAICompatibleModelCacheForAccount(accountId);
			clearTokenHarborPeakCacheForAccount(accountId);
			clearFamilyExhaustionForAccount(accountId);
			clearModelCooldownsForAccount(accountId);
			clearDerivedProviderModelDefaultsForAccount(accountId);
			// The learned image refusals are the one account-keyed cache here that
			// DOES expire on its own, so this is tidiness rather than a leak fix:
			// they describe a route that no longer exists, and dropping them keeps
			// the store free of entries for accounts that are gone.
			clearVisionCapability(accountId);

			return jsonResponse({
				success: true,
				message: result.message,
			});
		} catch (error) {
			return errorResponse(
				error instanceof Error ? error : new Error("Failed to remove account"),
			);
		}
	};
}

/**
 * Create an account pause handler
 */
export function createAccountPauseHandler(dbOps: DatabaseOperations) {
	return async (_req: Request, accountId: string): Promise<Response> => {
		try {
			// Get account name by ID
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string }>(
				"SELECT name FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			const result = await cliCommands.pauseAccount(dbOps, account.name);

			if (!result.success) {
				return errorResponse(BadRequest(result.message));
			}

			return jsonResponse({
				success: true,
				message: result.message,
			});
		} catch (error) {
			return errorResponse(
				error instanceof Error ? error : new Error("Failed to pause account"),
			);
		}
	};
}

/**
 * Create an account resume handler
 */
export function createAccountResumeHandler(dbOps: DatabaseOperations) {
	return async (_req: Request, accountId: string): Promise<Response> => {
		try {
			// Get account name by ID
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string }>(
				"SELECT name FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			const result = await cliCommands.resumeAccount(dbOps, account.name);

			if (!result.success) {
				return errorResponse(BadRequest(result.message));
			}

			return jsonResponse({
				success: true,
				message: result.message,
			});
		} catch (error) {
			return errorResponse(
				error instanceof Error ? error : new Error("Failed to resume account"),
			);
		}
	};
}

/**
 * Create an account rename handler
 */
export function createAccountRenameHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate new name
			const newName = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!newName) {
				return errorResponse(BadRequest("New account name is required"));
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string }>(
				"SELECT name FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Check if new name is already taken
			const existingAccount = await db.get<{ id: string }>(
				"SELECT id FROM accounts WHERE name = ? AND id != ?",
				[newName, accountId],
			);

			if (existingAccount) {
				return errorResponse(
					BadRequest(`Account name '${newName}' is already taken`),
				);
			}

			// Rename the account
			await dbOps.renameAccount(accountId, newName);

			return jsonResponse({
				success: true,
				message: `Account renamed from '${account.name}' to '${newName}'`,
				newName,
			});
		} catch (error) {
			log.error("Account rename error:", error);
			return errorResponse(
				error instanceof Error ? error : new Error("Failed to rename account"),
			);
		}
	};
}

/**
 * Create a z.ai account add handler
 */
export function createZaiAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate API key
			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			// Validate priority
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate custom endpoint
			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			// Validate model mappings
			let modelMappingsJson: string | null = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				const validated = validateAndSanitizeModelMappings(body.modelMappings);
				if (validated) {
					modelMappingsJson = JSON.stringify(validated);
				}
			}

			// Create z.ai account directly in database
			const accountId = crypto.randomUUID();
			const now = Date.now();

			const db = dbOps.getAdapter();

			// Reject duplicate (name, provider, custom_endpoint) — same guard as
			// the manual add handler and the rename collision check.
			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"zai",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"zai",
					apiKey,
					apiKey, // Use API key as refresh token for consistency with CLI
					apiKey, // Use API key as access token
					now + 365 * 24 * 60 * 60 * 1000, // 1 year from now
					now,
					0,
					0,
					priority,
					customEndpoint || null,
					modelMappingsJson,
				],
			);

			log.info(
				`Successfully added z.ai account: ${name} (Priority ${priority})`,
			);

			await startUsagePollingForNewAccount(accountId, name);

			// Get the created account for response
			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `z.ai account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("z.ai account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create z.ai account"),
			);
		}
	};
}

/**
 * Create an OpenAI-compatible account add handler
 */
export function createOpenAIAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate API key
			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			// Validate custom endpoint (required for OpenAI-compatible)
			const customEndpoint = validateString(
				body.customEndpoint,
				"customEndpoint",
				{
					required: true,
					transform: (value: string) => {
						const trimmed = value.trim();
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			if (!customEndpoint) {
				return errorResponse(BadRequest("Endpoint URL is required"));
			}

			// Validate priority
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Handle model mappings
			const modelMappings = body.modelMappings || {};
			const finalModelMappings =
				Object.keys(modelMappings).length > 0
					? JSON.stringify(modelMappings)
					: null;

			// Create account
			const accountId = crypto.randomUUID();
			const now = Date.now();

			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"openai-compatible",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"openai-compatible",
					apiKey,
					apiKey, // Use API key as refresh token for consistency
					apiKey, // Use API key as access token
					now + 365 * 24 * 60 * 60 * 1000, // 1 year from now
					now,
					0,
					0,
					priority,
					customEndpoint,
					finalModelMappings,
				],
			);

			log.info(
				`Successfully added OpenAI-compatible account: ${name} (Endpoint: ${customEndpoint}, Priority ${priority})`,
			);

			// Get the created account for response
			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				throw new Error("Failed to retrieve created account");
			}

			return jsonResponse({
				message: `OpenAI-compatible account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					customEndpoint: customEndpoint,
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("OpenAI-compatible account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create OpenAI-compatible account"),
			);
		}
	};
}

/**
 * Create a Minimax account add handler
 */
export function createVertexAIAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate project ID
			const projectId = validateString(body.projectId, "projectId", {
				required: true,
				minLength: 1,
				transform: sanitizers.trim,
			});

			if (!projectId) {
				return errorResponse(BadRequest("Project ID is required"));
			}

			// Validate region
			const region = validateString(body.region, "region", {
				required: true,
				minLength: 1,
				transform: sanitizers.trim,
			});

			if (!region) {
				return errorResponse(BadRequest("Region is required"));
			}

			// Validate priority
			const priority = validatePriority(body.priority);

			// Store project ID and region in custom_endpoint as JSON
			const vertexConfig = JSON.stringify({
				projectId,
				region,
			});

			// Create Vertex AI account directly in database
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"vertex-ai",
				vertexConfig,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"vertex-ai",
					null, // No API key - uses Google Cloud credentials
					"", // Empty refresh token
					null, // Access token will be fetched on first use
					null, // Expiry will be set on first token refresh
					now,
					0,
					0,
					priority,
					vertexConfig,
				],
			);

			log.info(
				`Successfully added Vertex AI account: ${name} (Project: ${projectId}, Region: ${region}, Priority ${priority})`,
			);

			// Get the created account for response
			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number | null;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `Vertex AI account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					request_count: account.request_count,
					total_requests: account.total_requests,
					last_used: account.last_used,
					created_at: new Date(account.created_at),
					expires_at: account.expires_at ? new Date(account.expires_at) : null,
					tokenStatus: "valid",
					mode: "vertex-ai",
					paused: account.paused === 1,
				},
			});
		} catch (error) {
			log.error("Failed to add Vertex AI account:", error);
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				InternalServerError(
					error instanceof Error ? error.message : "Failed to add account",
				),
			);
		}
	};
}

export function createMinimaxAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate API key
			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			// Validate priority
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Create Minimax account directly in database
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"minimax",
				null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"minimax",
					apiKey,
					apiKey, // Use API key as refresh token for consistency with CLI
					apiKey, // Use API key as access token
					now + 365 * 24 * 60 * 60 * 1000, // 1 year from now
					now,
					0,
					0,
					priority,
					null, // No custom endpoint for Minimax
				],
			);

			log.info(
				`Successfully added Minimax account: ${name} (Priority ${priority})`,
			);

			// The server only starts usage polling for accounts that existed
			// at boot, so a runtime add would never be polled until restart.
			await startUsagePollingForNewAccount(accountId, name);

			// Get the created account for response
			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `Minimax account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Minimax account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Minimax account"),
			);
		}
	};
}

/**
 * Create a DeepSeek account add handler
 */
export function createDeepseekAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate API key
			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			// Validate priority
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			let validatedModelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				try {
					const sanitized = validateAndSanitizeModelMappings(
						body.modelMappings,
					);
					if (sanitized && Object.keys(sanitized).length > 0) {
						validatedModelMappings = JSON.stringify(sanitized);
					}
				} catch (err) {
					return errorResponse(
						BadRequest(
							`Invalid model mappings: ${err instanceof Error ? err.message : String(err)}`,
						),
					);
				}
			}

			// Create DeepSeek account directly in database
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"deepseek",
				null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"deepseek",
					apiKey,
					apiKey, // Use API key as refresh token for consistency with CLI
					apiKey, // Use API key as access token
					now + 365 * 24 * 60 * 60 * 1000, // 1 year from now
					now,
					0,
					0,
					priority,
					null, // No custom endpoint for DeepSeek
					validatedModelMappings,
				],
			);

			log.info(
				`Successfully added DeepSeek account: ${name} (Priority ${priority})`,
			);

			// Get the created account for response
			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `DeepSeek account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("DeepSeek account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create DeepSeek account"),
			);
		}
	};
}

/**
 * Create a NanoGPT account add handler
 */
export function createNanoGPTAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();
			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});
			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}
			// Validate API key
			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});
			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}
			// Validate priority
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;
			// Validate custom endpoint (optional for NanoGPT)
			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new ValidationError("Invalid URL format");
						}
					},
				},
			);
			// Validate and sanitize model mappings (optional)
			let modelMappings = null;
			if (body.modelMappings) {
				if (typeof body.modelMappings !== "object") {
					throw new ValidationError("Model mappings must be an object");
				}
				try {
					const validatedMappings = validateAndSanitizeModelMappings(
						body.modelMappings,
					);
					// Only store if there are actual mappings (non-empty object)
					if (validatedMappings && Object.keys(validatedMappings).length > 0) {
						modelMappings = JSON.stringify(validatedMappings);
					}
				} catch (error) {
					if (error instanceof ValidationError) {
						throw error;
					}
					throw new ValidationError("Invalid model mappings format");
				}
			}
			// Create NanoGPT account directly in database
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"nanogpt",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"nanogpt",
					apiKey,
					apiKey, // Use API key as refresh token for consistency with CLI
					apiKey, // Use API key as access token
					now + 365 * 24 * 60 * 60 * 1000, // 1 year from now
					now,
					0,
					0,
					priority,
					customEndpoint || null,
					modelMappings,
				],
			);
			log.info(
				`Successfully added NanoGPT account: ${name} (Priority ${priority})`,
			);

			// The server only starts usage polling for accounts that existed
			// at boot, so a runtime add would never be polled until restart.
			await startUsagePollingForNewAccount(accountId, name);

			// Get the created account for response
			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);
			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}
			return jsonResponse({
				message: `NanoGPT account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("NanoGPT account creation error:", error);
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create NanoGPT account"),
			);
		}
	};
}

/**
 * Create an Anthropic-compatible account add handler
 */
export function createAnthropicCompatibleAccountAddHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate API key
			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			// Validate priority
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate custom endpoint (optional for Anthropic-compatible)
			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			// Validate and sanitize model mappings (optional)
			let modelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				const validatedMappings = validateAndSanitizeModelMappings(
					body.modelMappings,
				);
				modelMappings = JSON.stringify(validatedMappings);
			}

			// Create Anthropic-compatible account directly in database
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"anthropic-compatible",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"anthropic-compatible",
					apiKey,
					apiKey, // Use API key as refresh token for consistency with CLI
					apiKey, // Use API key as access token
					now + 365 * 24 * 60 * 60 * 1000, // 1 year from now
					now,
					0,
					0,
					priority,
					customEndpoint || null,
					modelMappings,
				],
			);

			log.info(
				`Successfully added Anthropic-compatible account: ${name} (Priority ${priority})`,
			);

			// Get the created account for response
			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `Anthropic-compatible account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Anthropic-compatible account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Anthropic-compatible account"),
			);
		}
	};
}

/**
 * Create a Meta Model API account add handler
 */
export function createMetaAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate API key
			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(
					BadRequest("API key is required for Meta Model API"),
				);
			}

			// Validate priority
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate custom endpoint (optional — defaults to the official Meta API)
			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			// Validate and sanitize model mappings (optional)
			let modelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				const validatedMappings = validateAndSanitizeModelMappings(
					body.modelMappings,
				);
				modelMappings = JSON.stringify(validatedMappings);
			}

			// Create Meta account directly in database
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"meta",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"meta",
					apiKey,
					null,
					null,
					now + 365 * 24 * 60 * 60 * 1000, // 1 year from now — "never expires" sentinel for static-key accounts
					now,
					0,
					0,
					priority,
					customEndpoint || null,
					modelMappings,
				],
			);

			log.info(
				`Successfully added Meta account: ${name} (Priority ${priority})`,
			);

			// Get the created account for response
			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string | null;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `Meta account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Meta account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Meta account"),
			);
		}
	};
}

/**
 * Create an Ollama account add handler
 */
export function createOllamaAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			const customEndpoint = validateString(
				body.customEndpoint || null,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			let modelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				const validatedMappings = validateAndSanitizeModelMappings(
					body.modelMappings,
				);
				modelMappings = JSON.stringify(validatedMappings);
			}

			// Ollama doesn't require an API key; use a placeholder
			const apiKey = "ollama";

			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"ollama",
				customEndpoint || null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"ollama",
					apiKey,
					apiKey,
					apiKey,
					now + 365 * 24 * 60 * 60 * 1000,
					now,
					0,
					0,
					priority,
					customEndpoint || null,
					modelMappings,
				],
			);

			log.info(
				`Successfully added Ollama account: ${name} (Priority ${priority})`,
			);

			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `Ollama account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Ollama account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Ollama account"),
			);
		}
	};
}

export function createOllamaCloudAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
				transform: sanitizers.trim,
			});

			if (!apiKey) {
				return errorResponse(
					BadRequest("API key is required for Ollama Cloud"),
				);
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			let modelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				const validatedMappings = validateAndSanitizeModelMappings(
					body.modelMappings,
				);
				modelMappings = JSON.stringify(validatedMappings);
			}

			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"ollama-cloud",
				"https://ollama.com",
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"ollama-cloud",
					apiKey,
					apiKey,
					apiKey,
					now + 365 * 24 * 60 * 60 * 1000,
					now,
					0,
					0,
					priority,
					"https://ollama.com",
					modelMappings,
				],
			);

			log.info(
				`Successfully added Ollama Cloud account: ${name} (Priority ${priority})`,
			);

			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `Ollama Cloud account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Ollama Cloud account creation error:", error);
			if (isUniqueConstraintError(error)) {
				return errorResponse(
					BadRequest(`Account name '${name}' is already taken`),
				);
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Ollama Cloud account"),
			);
		}
	};
}

/**
 * Create an account auto-fallback toggle handler
 */
export function createAccountAutoFallbackHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate enabled parameter
			const enabled = validateNumber(body.enabled, "enabled", {
				required: true,
				allowedValues: [0, 1] as const,
			});

			if (enabled === undefined) {
				return errorResponse(BadRequest("Enabled field is required (0 or 1)"));
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Check if account supports session-based auto-fallback
			if (!["anthropic", "codex", "zai"].includes(account.provider)) {
				return errorResponse(
					BadRequest("Auto-fallback is only available for supported accounts"),
				);
			}

			// Update auto-fallback setting
			await dbOps.setAutoFallbackEnabled(accountId, enabled === 1);

			const action = enabled === 1 ? "enabled" : "disabled";

			return jsonResponse({
				success: true,
				message: `Auto-fallback ${action} for account '${account.name}'`,
				autoFallbackEnabled: enabled === 1,
			});
		} catch (error) {
			log.error("Account auto-fallback toggle error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to toggle auto-fallback"),
			);
		}
	};
}

/**
 * Create an account auto-pause-on-overage toggle handler
 */
export function createAccountAutoPauseOnOverageHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate enabled parameter
			const enabled = validateNumber(body.enabled, "enabled", {
				required: true,
				allowedValues: [0, 1] as const,
			});

			if (enabled === undefined) {
				return errorResponse(BadRequest("Enabled field is required (0 or 1)"));
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Check if account is Anthropic provider (only Anthropic accounts have overage detection)
			if (account.provider !== "anthropic") {
				return errorResponse(
					BadRequest(
						"Auto-pause on overage is only available for Anthropic accounts",
					),
				);
			}

			// Update auto-pause-on-overage setting
			await dbOps.setAutoPauseOnOverageEnabled(accountId, enabled === 1);

			const action = enabled === 1 ? "enabled" : "disabled";

			return jsonResponse({
				success: true,
				message: `Auto-pause on overage ${action} for account '${account.name}'`,
				autoPauseOnOverageEnabled: enabled === 1,
			});
		} catch (error) {
			log.error("Account auto-pause-on-overage toggle error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to toggle auto-pause-on-overage"),
			);
		}
	};
}

/**
 * Create a handler for the per-account usage-window pause thresholds.
 *
 * Body: `{ fiveHour: { enabled, percent }, weekly: { enabled, percent } }`.
 * `percent` is a whole percentage or null, and `enabled` says whether that
 * window is in force — the two are separate so switching a window off keeps
 * its number. Omitting `percent` keeps the value already stored for that
 * window (the dialog always resends it, but a raw API caller that only wants
 * to flip `enabled` should not have to look the number up first); sending
 * `percent: null` explicitly still clears it. Both windows are written
 * together, so a body that omits one switches it off; that keeps the stored
 * pair and the form that submits it in step.
 */
export function createAccountUsagePauseThresholdsHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			const db = dbOps.getAdapter();
			const account = await db.get<{
				name: string;
				provider: string | null;
				usage_pause_five_hour_threshold: number | null;
				usage_pause_weekly_threshold: number | null;
			}>(
				"SELECT name, provider, usage_pause_five_hour_threshold, usage_pause_weekly_threshold FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (!supportsUsagePauseThreshold(account.provider)) {
				return errorResponse(
					BadRequest(
						`Usage pause thresholds are not supported for provider '${account.provider}'`,
					),
				);
			}

			// A window may arrive as the object the dialog sends, or as a bare
			// percentage/null from a simpler client; a bare percentage means
			// "switch this window on at N". When `percent` is omitted entirely
			// (not even sent as null), keep the value already stored for that
			// window — otherwise disabling a window from the raw API, without
			// resending its number, would silently erase it. This mirrors the
			// CLI's `setUsagePauseThresholds` fallback.
			const readWindow = (
				raw: unknown,
				storedPercent: number | null,
			): UsagePauseSetting => {
				if (typeof raw === "object" && raw !== null) {
					const value = raw as { enabled?: unknown; percent?: unknown };
					const percent =
						value.percent === undefined
							? storedPercent
							: parseUsagePauseThreshold(value.percent);
					return {
						enabled: value.enabled === true || value.enabled === 1,
						percent,
					};
				}
				const percent = parseUsagePauseThreshold(raw);
				return { enabled: percent !== null, percent };
			};

			const parsed = (():
				| { fiveHour: UsagePauseSetting; weekly: UsagePauseSetting }
				| Response => {
				try {
					return {
						fiveHour: readWindow(
							body.fiveHour,
							account.usage_pause_five_hour_threshold,
						),
						weekly: readWindow(
							body.weekly,
							account.usage_pause_weekly_threshold,
						),
					};
				} catch (err) {
					return errorResponse(
						BadRequest(err instanceof Error ? err.message : String(err)),
					);
				}
			})();
			if (parsed instanceof Response) return parsed;
			const { fiveHour, weekly } = parsed;

			await dbOps.setUsagePauseThresholds(accountId, fiveHour, weekly);

			return jsonResponse({
				success: true,
				message: `Usage pause thresholds updated for account '${account.name}'`,
				usagePauseFiveHourThreshold: fiveHour.percent,
				usagePauseFiveHourEnabled: fiveHour.enabled,
				usagePauseWeeklyThreshold: weekly.percent,
				usagePauseWeeklyEnabled: weekly.enabled,
			});
		} catch (error) {
			log.error("Account usage pause thresholds error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update usage pause thresholds"),
			);
		}
	};
}

/**
 * Create an account peak-hours-pause toggle handler.
 *
 * Zai and DeepSeek pause the whole account during their peak window.
 * TokenHarbor is model-aware instead — see tokenharbor-peak.ts — so it is
 * accepted only on its own host, where a peak-priced model set exists.
 */
export function createAccountPeakHoursPauseHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate enabled parameter
			const enabled = validateNumber(body.enabled, "enabled", {
				required: true,
				allowedValues: [0, 1] as const,
			});

			if (enabled === undefined) {
				return errorResponse(BadRequest("Enabled field is required (0 or 1)"));
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Zai and DeepSeek pause the whole account at peak. TokenHarbor is
			// model-aware instead: only the models its own listing marks as
			// peak-priced are avoided, so the account must be on TokenHarbor's
			// host for the toggle to mean anything. Every other
			// anthropic-compatible endpoint has no peak concept.
			let tokenHarbor = false;
			if (
				account.provider === TOKENHARBOR_PROVIDER ||
				account.provider === LEGACY_TOKENHARBOR_PROVIDER
			) {
				// The row read above carries only name/provider, so load the
				// endpoint before deciding: a legacy anthropic-compatible row is
				// TokenHarbor only on its host, a first-class row always is.
				const full = await db.get<{
					custom_endpoint: string | null;
					api_key: string | null;
					model_mappings: string | null;
				}>(
					"SELECT custom_endpoint, api_key, model_mappings FROM accounts WHERE id = ?",
					[accountId],
				);
				// The provider comes from the row already read; only the endpoint
				// needed a second selection.
				if (
					!isTokenHarborAccount({
						...full,
						provider: account.provider,
					} as never)
				) {
					return errorResponse(
						BadRequest(
							"Peak hours pause is only available for Zai, DeepSeek and TokenHarbor accounts",
						),
					);
				}
				tokenHarbor = true;
			} else if (
				account.provider !== "zai" &&
				account.provider !== "deepseek"
			) {
				return errorResponse(
					BadRequest(
						"Peak hours pause is only available for Zai, DeepSeek and TokenHarbor accounts",
					),
				);
			}

			// Update peak-hours-pause setting
			await dbOps.setPeakHoursPauseEnabled(accountId, enabled === 1);

			// Immediate resume when disabling — don't make users wait for scheduler.
			// (TokenHarbor never pauses the account in the first place; the guard
			// simply matches nothing for it.)
			if (enabled === 0) {
				await db.run(
					"UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ? AND COALESCE(paused, 0) = 1 AND pause_reason = 'peak_hours'",
					[accountId],
				);
				// The badge reads the cached listing without consulting the toggle,
				// so a disabled toggle must drop it or `peakHours.active` stays true.
				if (tokenHarbor) clearTokenHarborPeakCacheForAccount(accountId);
			}

			const action = enabled === 1 ? "enabled" : "disabled";

			return jsonResponse({
				success: true,
				message: `Peak hours pause ${action} for account '${account.name}'`,
				peakHoursPauseEnabled: enabled === 1,
			});
		} catch (error) {
			log.error("Account peak-hours-pause toggle error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to toggle peak-hours-pause"),
			);
		}
	};
}

/**
 * Create an account night-window toggle handler.
 *
 * The flag is provider-agnostic by design: any provider that registers a
 * night-window tier adapter can use it, so there is deliberately no
 * sailresearch-only gate here.
 */
export function createAccountNightWindowHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body: unknown = await req.json();

			// Validate enabled parameter (strict boolean)
			const enabled = (body as { enabled?: unknown } | null)?.enabled;

			if (typeof enabled !== "boolean") {
				return errorResponse(
					BadRequest("Enabled field is required and must be a boolean"),
				);
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string }>(
				"SELECT name FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Update night-window setting
			await dbOps.setNightWindowEnabled(accountId, enabled);

			const action = enabled ? "enabled" : "disabled";

			return jsonResponse({
				success: true,
				message: `Night window ${action} for account '${account.name}'`,
				nightWindowEnabled: enabled,
			});
		} catch (error) {
			log.error("Account night-window toggle error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to toggle night window"),
			);
		}
	};
}

/**
 * Create an account billing type handler
 */
export function createAccountBillingTypeHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			const billingType = validateString(body.billingType, "billingType", {
				required: true,
				allowedValues: ["plan", "api", "auto"],
			});

			if (billingType === undefined) {
				return errorResponse(
					BadRequest("billingType must be 'plan', 'api', or 'auto'"),
				);
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Only allow custom billing type for compatible providers
			if (
				!["anthropic-compatible", "openai-compatible"].includes(
					account.provider,
				)
			) {
				return errorResponse(
					BadRequest(
						"Custom billing type is only available for anthropic-compatible and openai-compatible providers",
					),
				);
			}

			await dbOps.setAccountBillingType(
				accountId,
				billingType === "auto" ? null : billingType,
			);

			return jsonResponse({
				success: true,
				message: `Billing type set to '${billingType}' for account '${account.name}'`,
				billingType,
			});
		} catch (error) {
			log.error("Account billing type update error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update billing type"),
			);
		}
	};
}

/**
 * Create an account monthly plan price handler
 *
 * Stores the ACTUAL dollar price of the account's subscription. This is not
 * the same thing as `plan_cost_usd` on requests, which is the counterfactual
 * "what this plan traffic would have cost at public API rates" (surfaced as
 * "Plan Value" in the dashboard). Unlike billing-type, this is NOT restricted
 * by provider — any account can carry a monthly price.
 */
export function createAccountPlanPriceHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			// Hand-rolled because `validateNumber` coerces numeric strings, and a
			// price arriving as a string is a caller bug we want surfaced, not
			// silently accepted. `null` is the documented way to clear the value;
			// a missing field is a malformed request, not a clear.
			const raw = body?.planMonthlyUsd;
			if (raw === undefined) {
				return errorResponse(BadRequest("planMonthlyUsd is required"));
			}

			let planMonthlyUsd: number | null;
			if (raw === null) {
				planMonthlyUsd = null;
			} else if (typeof raw !== "number") {
				return errorResponse(
					BadRequest("planMonthlyUsd must be a number or null"),
				);
			} else if (!Number.isFinite(raw)) {
				// Catches NaN and ±Infinity, both of which JSON.parse can produce
				// from a JS client and neither of which SQLite/PG can store sanely.
				return errorResponse(
					BadRequest("planMonthlyUsd must be a finite number"),
				);
			} else if (raw < 0) {
				return errorResponse(BadRequest("planMonthlyUsd must be >= 0"));
			} else {
				planMonthlyUsd = raw;
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string }>(
				"SELECT name FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			await dbOps.setAccountPlanMonthlyUsd(accountId, planMonthlyUsd);

			return jsonResponse({
				success: true,
				message:
					planMonthlyUsd === null
						? `Monthly plan price cleared for account '${account.name}'`
						: `Monthly plan price set to ${planMonthlyUsd} for account '${account.name}'`,
				planMonthlyUsd,
			});
		} catch (error) {
			log.error("Account plan price update error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update plan price"),
			);
		}
	};
}

/**
 * Create an account auto-refresh toggle handler
 */
export function createAccountAutoRefreshHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate enabled parameter
			const enabled = validateNumber(body.enabled, "enabled", {
				required: true,
				allowedValues: [0, 1] as const,
			});

			if (enabled === undefined) {
				return errorResponse(BadRequest("Enabled field is required (0 or 1)"));
			}

			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Check if account provider supports auto-refresh (session-window based providers)
			if (
				account.provider !== "anthropic" &&
				account.provider !== "codex" &&
				account.provider !== "zai"
			) {
				return errorResponse(
					BadRequest(
						"Auto-refresh is only available for Anthropic, Codex, and Zai accounts",
					),
				);
			}

			// Update auto-refresh setting
			await db.run(
				"UPDATE accounts SET auto_refresh_enabled = ? WHERE id = ?",
				[enabled, accountId],
			);

			const action = enabled === 1 ? "enabled" : "disabled";

			return jsonResponse({
				success: true,
				message: `Auto-refresh ${action} for account '${account.name}'`,
				autoRefreshEnabled: enabled === 1,
			});
		} catch (error) {
			log.error("Account auto-refresh toggle error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to toggle auto-refresh"),
			);
		}
	};
}

/**
 * Create an account custom endpoint update handler
 */
export function createAccountCustomEndpointUpdateHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate custom endpoint
			const customEndpoint = validateString(
				body.customEndpoint,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			// Update account custom endpoint
			await dbOps
				.getAdapter()
				.run("UPDATE accounts SET custom_endpoint = ? WHERE id = ?", [
					customEndpoint || null,
					accountId,
				]);

			log.info(`Updated custom endpoint for account ${accountId}`);

			// A different endpoint is a different upstream, and "this model cannot
			// accept image input" was learned from the old one. Drop this account's
			// learned refusals so the new endpoint is asked rather than skipped.
			clearVisionCapability(accountId);

			// Same reasoning for the TokenHarbor peak listing: it is keyed by
			// account id and describes the OLD endpoint's prices. Dropping it
			// means the next refresh fetches from the new endpoint rather than
			// routing on stale prices (isPeakAffected also fails open on the
			// mismatch, but the cache should not keep serving the old row).
			clearTokenHarborPeakCacheForAccount(accountId);

			return jsonResponse({
				success: true,
				message: "Custom endpoint updated successfully",
			});
		} catch (error) {
			log.error("Account custom endpoint update error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update custom endpoint"),
			);
		}
	};
}

/**
 * Create an account model mappings update handler
 */
export function createAccountModelMappingsUpdateHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			// Get account to verify it supports model mappings
			const db = dbOps.getAdapter();
			const account = await db.get<{
				provider: string;
				custom_endpoint: string | null;
			}>("SELECT provider, custom_endpoint FROM accounts WHERE id = ?", [
				accountId,
			]);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Handle model mappings update
			const modelMappings = body.modelMappings || {};

			// Validate model mappings - values can be string or string[]
			if (typeof modelMappings !== "object" || Array.isArray(modelMappings)) {
				return errorResponse(BadRequest("Model mappings must be an object"));
			}

			for (const [_key, value] of Object.entries(modelMappings)) {
				if (typeof value === "string") {
					if (!value.trim()) {
						return errorResponse(
							BadRequest(
								`Model mapping value for key '${_key}' must not be empty`,
							),
						);
					}
				} else if (Array.isArray(value)) {
					if (value.length === 0) {
						return errorResponse(
							BadRequest(
								`Model mapping array for key '${_key}' must not be empty`,
							),
						);
					}
					for (const item of value) {
						if (typeof item !== "string" || !item.trim()) {
							return errorResponse(
								BadRequest(
									`All model mapping array values for key '${_key}' must be non-empty strings`,
								),
							);
						}
					}
				} else {
					return errorResponse(
						BadRequest(
							"Model mapping values must be strings or arrays of strings",
						),
					);
				}
			}

			// Build the new model mappings as a full replacement (not a merge).
			// This ensures that sending an empty {} correctly clears all mappings.
			const mergedModelMappings: Record<string, string | string[]> = {};

			for (const [modelType, modelValue] of Object.entries(modelMappings)) {
				if (typeof modelValue === "string") {
					if (modelValue.trim()) {
						mergedModelMappings[modelType] = modelValue.trim();
					}
				} else if (Array.isArray(modelValue)) {
					const trimmed = modelValue
						.map((v) => (typeof v === "string" ? v.trim() : ""))
						.filter(Boolean);
					if (trimmed.length > 0) {
						mergedModelMappings[modelType] =
							trimmed.length === 1 ? trimmed[0] : trimmed;
					}
				}
			}

			// Update the model_mappings field
			const finalModelMappings =
				Object.keys(mergedModelMappings).length > 0
					? JSON.stringify(mergedModelMappings)
					: null;

			await db.run("UPDATE accounts SET model_mappings = ? WHERE id = ?", [
				finalModelMappings,
				accountId,
			]);

			log.info(`Updated model mappings for account ${accountId}`);

			// The learned-refusal key is the model the request ASKED for, while the
			// mapping decides which upstream model actually serves it. Remapping
			// therefore changes the truth behind an unchanged key: an entry learned
			// from the old target would skip a route whose new target may read
			// images fine. Drop this account's entries so the new mapping is asked.
			clearVisionCapability(accountId);

			return jsonResponse({
				success: true,
				message: "Model mappings updated successfully",
				modelMappings: mergedModelMappings,
			});
		} catch (error) {
			log.error("Account model mappings update error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update model mappings"),
			);
		}
	};
}

/**
 * Create an account request transformer update handler.
 */
export function createAccountRequestTransformerUpdateHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const { requestTransformer }: { requestTransformer: unknown } =
				await req.json();
			const db = dbOps.getAdapter();
			const account = await db.get<{ provider: string | null }>(
				"SELECT provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}
			if (account.provider !== "openai-compatible") {
				return errorResponse(
					BadRequest(
						"Request transformers are only available for openai-compatible accounts",
					),
				);
			}
			if (
				requestTransformer !== null &&
				(typeof requestTransformer !== "string" ||
					!REQUEST_TRANSFORMERS.includes(
						requestTransformer as (typeof REQUEST_TRANSFORMERS)[number],
					))
			) {
				return errorResponse(BadRequest("Invalid request transformer"));
			}

			await db.run("UPDATE accounts SET request_transformer = ? WHERE id = ?", [
				requestTransformer,
				accountId,
			]);

			return jsonResponse({ success: true, requestTransformer });
		} catch (error) {
			log.error("Account request transformer update error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update request transformer"),
			);
		}
	};
}

/**
 * Create an account model fallbacks update handler.
 * @deprecated Fallbacks are now merged into model_mappings as arrays.
 * This handler appends fallback models to existing model_mappings arrays.
 */
export function createAccountModelFallbacksUpdateHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			const body = await req.json();

			const db = dbOps.getAdapter();
			const account = await db.get<{ id: string }>(
				"SELECT id FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Validate fallbacks input
			const modelFallbacks = body.modelFallbacks || {};
			if (typeof modelFallbacks !== "object" || Array.isArray(modelFallbacks)) {
				return errorResponse(BadRequest("Model fallbacks must be an object"));
			}
			for (const [_key, value] of Object.entries(modelFallbacks)) {
				if (typeof value !== "string" || !value.trim()) {
					return errorResponse(
						BadRequest("All model fallback values must be non-empty strings"),
					);
				}
			}

			// Get existing model_mappings and merge fallbacks into them
			let existingMappings: Record<string, string | string[]> = {};
			const result = await db.get<{ model_mappings: string | null }>(
				"SELECT model_mappings FROM accounts WHERE id = ?",
				[accountId],
			);

			if (result?.model_mappings) {
				try {
					const parsed = JSON.parse(result.model_mappings);
					existingMappings = parsed.modelMappings || parsed || {};
				} catch {
					existingMappings = {};
				}
			}

			// Merge: for each fallback, append to existing mapping array
			for (const [modelType, fallbackValue] of Object.entries(modelFallbacks)) {
				const existing = existingMappings[modelType];
				const fallback = (fallbackValue as string).trim();

				if (typeof existing === "string") {
					// Promote single string to array with fallback appended
					existingMappings[modelType] = [existing, fallback];
				} else if (Array.isArray(existing)) {
					if (!existing.includes(fallback)) {
						existingMappings[modelType] = [...existing, fallback];
					}
				} else {
					existingMappings[modelType] = fallback;
				}
			}

			const finalMappings =
				Object.keys(existingMappings).length > 0
					? JSON.stringify(existingMappings)
					: null;

			await db.run(
				"UPDATE accounts SET model_mappings = ?, model_fallbacks = NULL WHERE id = ?",
				[finalMappings, accountId],
			);

			log.info(
				`Merged model fallbacks into model_mappings for account ${accountId}`,
			);

			// Same invalidation as the model-mappings update above: fallbacks land in
			// model_mappings, so they change which upstream model can end up serving a
			// request whose learned-refusal key stays the same.
			clearVisionCapability(accountId);

			return jsonResponse({
				success: true,
				message: "Model fallbacks merged into model mappings",
				modelMappings: existingMappings,
			});
		} catch (error) {
			log.error("Account model fallbacks update error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update model fallbacks"),
			);
		}
	};
}

/**
 * Create an account force-reset rate limit handler
 * Clears rate limit lock fields and triggers immediate usage refresh when possible.
 */
export function createAccountForceResetRateLimitHandler(
	dbOps: DatabaseOperations,
) {
	return async (_req: Request, accountId: string): Promise<Response> => {
		try {
			const db = dbOps.getAdapter();
			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				access_token: string | null;
			}>("SELECT id, name, provider, access_token FROM accounts WHERE id = ?", [
				accountId,
			]);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			const resetSuccess = await dbOps.forceResetAccountRateLimit(accountId);
			if (!resetSuccess) {
				return errorResponse(
					new Error(
						`Failed to reset rate limit state for account '${account.name}'`,
					),
				);
			}
			clearAccountRefreshCache(accountId);

			// Trigger immediate poll if this server has a polling token provider for the account.
			let usagePollTriggered = await usageCache.refreshNow(accountId);

			// Best-effort fallback: use raw DB token for Anthropic OAuth accounts.
			// Only Anthropic accounts support direct usage fetch via fetchUsageData();
			// other providers (Zai, NanoGPT) use different endpoints handled by their own fetchers.
			// This bypasses token refresh, but is acceptable since this path only runs when
			// no active polling exists and the token is likely fresh from recent proxy requests.
			if (
				!usagePollTriggered &&
				account.provider === "anthropic" &&
				account.access_token
			) {
				const { data: usageData } = await fetchUsageData(account.access_token);
				if (usageData) {
					usageCache.set(account.id, usageData);
					dbOps
						.recordUsageSnapshot(account.id, usageData, Date.now())
						.catch((err) =>
							log.warn(
								`Failed to record usage snapshot for ${account.name}: ${err}`,
							),
						);
					usagePollTriggered = true;
				}
			}

			log.info(
				`Force-reset rate limit for account '${account.name}' (usage poll triggered: ${usagePollTriggered})`,
			);

			return jsonResponse({
				success: true,
				message: `Rate limit state cleared for account '${account.name}'`,
				usagePollTriggered,
			});
		} catch (error) {
			log.error("Account force-reset rate limit error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to force reset account rate limit"),
			);
		}
	};
}

/**
 * Create an account reload handler
 * Clears refresh cache for an account after re-authentication
 */
export function createAccountReloadHandler(dbOps: DatabaseOperations) {
	return async (_req: Request, accountId: string): Promise<Response> => {
		try {
			// Check if account exists
			const db = dbOps.getAdapter();
			const account = await db.get<{ name: string; provider: string }>(
				"SELECT name, provider FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			// Check if account is Anthropic provider (only OAuth accounts need token reload)
			if (account.provider !== "anthropic") {
				return errorResponse(
					BadRequest("Token reload is only available for Anthropic accounts"),
				);
			}

			// Clear refresh cache for this account
			clearAccountRefreshCache(accountId);

			// Clear usage cache for this account to prevent memory leaks
			usageCache.delete(accountId);

			// Reload exists to pick up credentials written behind this server's back
			// (a CLI re-authentication, a hand-edited row). New credentials can mean a
			// different upstream account or organisation, so the image refusals
			// learned against the old ones no longer describe this route.
			clearVisionCapability(accountId);

			log.info(`Token reload triggered for account '${account.name}'`);

			return jsonResponse({
				success: true,
				message: `Token reload triggered for account '${account.name}'. The next request will use the updated tokens from the database.`,
			});
		} catch (error) {
			log.error("Account reload error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to reload account tokens"),
			);
		}
	};
}

// AWS profile names are alphanumeric plus . _ -; anything else (e.g. ":" or
// regex metacharacters) would corrupt the bedrock:profile:region endpoint or
// the RegExp built from the name.
const awsProfileName = /^[A-Za-z0-9._-]+$/;

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Check if an AWS profile exists in ~/.aws/credentials
 */
function checkAwsProfileExists(profile: string): boolean {
	try {
		const credentialsPath = join(homedir(), ".aws", "credentials");
		if (!existsSync(credentialsPath)) {
			return false;
		}
		const content = readFileSync(credentialsPath, "utf-8");
		// Match [profile] section header (handles default and named profiles)
		const profileRegex = new RegExp(`^\\[${escapeRegExp(profile)}\\]`, "m");
		return profileRegex.test(content);
	} catch {
		return false;
	}
}

/**
 * Read region from ~/.aws/config for a given profile
 * AWS config format: [profile <name>] for named profiles, [default] for default
 */
function readAwsRegion(profile: string): string | null {
	try {
		const configPath = join(homedir(), ".aws", "config");
		if (!existsSync(configPath)) {
			return null;
		}
		const content = readFileSync(configPath, "utf-8");
		// In ~/.aws/config, the default profile is [default], named profiles are [profile <name>]
		const sectionHeader =
			profile === "default"
				? "\\[default\\]"
				: `\\[profile ${escapeRegExp(profile)}\\]`;
		const sectionRegex = new RegExp(`${sectionHeader}[\\s\\S]*?(?=\\[|$)`);
		const sectionMatch = content.match(sectionRegex);
		if (!sectionMatch) return null;
		const regionMatch = sectionMatch[0].match(/^region\s*=\s*(.+)$/m);
		return regionMatch ? regionMatch[1].trim() : null;
	} catch {
		return null;
	}
}

/**
 * Create an AWS profiles list handler
 * Returns all AWS profiles from ~/.aws/credentials with their regions
 */
export function createAwsProfilesListHandler() {
	return async (): Promise<Response> => {
		try {
			const credentialsPath = join(homedir(), ".aws", "credentials");

			// If credentials file doesn't exist, return empty array
			if (!existsSync(credentialsPath)) {
				log.debug("AWS credentials file not found");
				return jsonResponse([]);
			}

			// Read and parse credentials file
			const content = readFileSync(credentialsPath, "utf-8");
			const profiles: Array<{ name: string; region: string | null }> = [];

			// Match all profile sections [profile-name]
			const profileMatches = content.matchAll(/^\[([^\]]+)\]/gm);

			for (const match of profileMatches) {
				const profileName = match[1];
				// Try to read region from config
				const region = readAwsRegion(profileName);
				profiles.push({ name: profileName, region });
			}

			log.debug(`Found ${profiles.length} AWS profiles`);
			return jsonResponse(profiles);
		} catch (error) {
			log.error("Failed to list AWS profiles:", error);
			// Return empty array on error instead of failing
			return jsonResponse([]);
		}
	};
}

/**
 * Create a Bedrock account add handler
 */
export function createBedrockAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate profile
			const profile = validateString(body.profile, "profile", {
				required: true,
				minLength: 1,
				pattern: awsProfileName,
				patternErrorMessage:
					"can only contain letters, numbers, dots, hyphens, and underscores",
				transform: sanitizers.trim,
			});

			if (!profile) {
				return errorResponse(BadRequest("AWS profile is required"));
			}

			// Validate region
			const region = validateString(body.region, "region", {
				required: true,
				minLength: 1,
				transform: sanitizers.trim,
			});

			if (!region) {
				return errorResponse(BadRequest("Region is required"));
			}

			// Validate priority
			const priority = validatePriority(body.priority);

			// Validate cross_region_mode
			const crossRegionMode = body.cross_region_mode ?? "geographic";
			if (
				crossRegionMode !== "geographic" &&
				crossRegionMode !== "global" &&
				crossRegionMode !== "regional"
			) {
				return errorResponse(
					BadRequest(
						"cross_region_mode must be one of: geographic, global, regional",
					),
				);
			}

			// Validate custom model (optional)
			const customModel = body.customModel
				? validateString(body.customModel, "customModel", {
						required: false,
						minLength: 1,
						maxLength: 200,
						transform: sanitizers.trim,
					})
				: undefined;

			// Build model_mappings JSON if custom model specified
			let modelMappings: string | null = null;
			if (customModel) {
				modelMappings = JSON.stringify({ custom: customModel });
			}

			// Check if AWS profile exists
			if (!checkAwsProfileExists(profile)) {
				return errorResponse(
					BadRequest(
						`AWS profile '${profile}' not found. Check ~/.aws/credentials or run: aws configure --profile ${profile}`,
					),
				);
			}

			// Store profile and region in custom_endpoint as "bedrock:profile:region"
			const bedrockConfig = `bedrock:${profile}:${region}`;

			// Create Bedrock account directly in database
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const oneYearFromNow = now + 365 * 24 * 60 * 60 * 1000; // 1 year expiry
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"bedrock",
				bedrockConfig,
			);
			if (conflict) return conflict;
			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, cross_region_mode, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"bedrock",
					null, // No API key - uses AWS credentials
					"", // Empty refresh token
					null, // No access token
					oneYearFromNow, // Set expiry to 1 year from now
					now,
					0,
					0,
					priority,
					bedrockConfig,
					crossRegionMode,
					modelMappings,
				],
			);

			log.info(
				`Successfully added Bedrock account: ${name} (Profile: ${profile}, Region: ${region}, CrossRegionMode: ${crossRegionMode}, Priority ${priority}${customModel ? `, CustomModel: ${customModel}` : ""})`,
			);

			// Get the created account for response
			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number | null;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `Bedrock account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					request_count: account.request_count,
					total_requests: account.total_requests,
					last_used: account.last_used,
					created_at: new Date(account.created_at),
					expires_at: account.expires_at ? new Date(account.expires_at) : null,
					tokenStatus: "valid",
					mode: "bedrock",
					paused: account.paused === 1,
					cross_region_mode: crossRegionMode,
				},
			});
		} catch (error) {
			log.error("Failed to add Bedrock account:", error);
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			return errorResponse(
				InternalServerError(
					error instanceof Error ? error.message : "Failed to add account",
				),
			);
		}
	};
}

/**
 * Create a Kilo Gateway account add handler
 */
export function createKiloAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate API key
			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			// Validate priority
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate and sanitize model mappings if provided
			let validatedModelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				try {
					const sanitized = validateAndSanitizeModelMappings(
						body.modelMappings,
					);
					if (sanitized && Object.keys(sanitized).length > 0) {
						validatedModelMappings = JSON.stringify(sanitized);
					}
				} catch (err) {
					return errorResponse(
						BadRequest(
							`Invalid model mappings: ${err instanceof Error ? err.message : String(err)}`,
						),
					);
				}
			}

			// Create Kilo account in database
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"kilo",
				null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"kilo",
					apiKey,
					null,
					null,
					now + 365 * 24 * 60 * 60 * 1000,
					now,
					0,
					0,
					priority,
					null,
					validatedModelMappings,
				],
			);

			log.info(
				`Successfully added Kilo Gateway account: ${name} (Priority ${priority})`,
			);

			// The server only starts usage polling for accounts that existed
			// at boot, so a runtime add would never be polled until restart.
			await startUsagePollingForNewAccount(accountId, name);

			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `Kilo Gateway account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Kilo Gateway account creation error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Kilo Gateway account"),
			);
		}
	};
}

/**
 * Create an Alibaba Coding Plan account add handler
 */
export function createAlibabaCodingPlanAccountAddHandler(
	dbOps: DatabaseOperations,
) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			let validatedModelMappings = null;
			if (body.modelMappings && typeof body.modelMappings === "object") {
				try {
					const sanitized = validateAndSanitizeModelMappings(
						body.modelMappings,
					);
					if (sanitized && Object.keys(sanitized).length > 0) {
						validatedModelMappings = JSON.stringify(sanitized);
					}
				} catch (err) {
					return errorResponse(
						BadRequest(
							`Invalid model mappings: ${err instanceof Error ? err.message : String(err)}`,
						),
					);
				}
			}

			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"alibaba-coding-plan",
				null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"alibaba-coding-plan",
					apiKey,
					apiKey,
					apiKey,
					now + 365 * 24 * 60 * 60 * 1000,
					now,
					0,
					0,
					priority,
					null,
					validatedModelMappings,
				],
			);

			log.info(
				`Successfully added Alibaba Coding Plan account: ${name} (Priority ${priority})`,
			);

			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `Alibaba Coding Plan account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("Alibaba Coding Plan account creation error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create Alibaba Coding Plan account"),
			);
		}
	};
}

/**
 * Create an OpenRouter account add handler
 */
export function createOpenRouterAccountAddHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
				transform: sanitizers.trim,
			});

			if (!name) {
				return errorResponse(BadRequest("Account name is required"));
			}

			// Validate API key
			const apiKey = validateString(body.apiKey, "apiKey", {
				required: true,
				minLength: 1,
			});

			if (!apiKey) {
				return errorResponse(BadRequest("API key is required"));
			}

			// Validate priority
			const priority =
				validateNumber(body.priority, "priority", {
					min: 0,
					max: 100,
					integer: true,
				}) || 0;

			// Validate and sanitize model mappings (optional)
			let modelMappings = null;
			if (body.modelMappings) {
				if (typeof body.modelMappings !== "object") {
					throw new ValidationError("Model mappings must be an object");
				}
				try {
					const validatedMappings = validateAndSanitizeModelMappings(
						body.modelMappings,
					);
					if (validatedMappings && Object.keys(validatedMappings).length > 0) {
						modelMappings = JSON.stringify(validatedMappings);
					}
				} catch (error) {
					if (error instanceof ValidationError) {
						throw error;
					}
					throw new ValidationError("Invalid model mappings format");
				}
			}

			// Create OpenRouter account in database
			const accountId = crypto.randomUUID();
			const now = Date.now();
			const db = dbOps.getAdapter();

			const conflict = await assertAccountNameAvailable(
				dbOps,
				name,
				"openrouter",
				null,
			);
			if (conflict) return conflict;

			await db.run(
				`INSERT INTO accounts (
					id, name, provider, api_key, refresh_token, access_token,
					expires_at, created_at, request_count, total_requests, priority, custom_endpoint, model_mappings
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					accountId,
					name,
					"openrouter",
					apiKey,
					null,
					null,
					now + 365 * 24 * 60 * 60 * 1000,
					now,
					0,
					0,
					priority,
					null,
					modelMappings,
				],
			);

			log.info(
				`Successfully added OpenRouter account: ${name} (Priority ${priority})`,
			);

			// The server only starts usage polling for accounts that existed
			// at boot, so a runtime add would never be polled until restart.
			await startUsagePollingForNewAccount(accountId, name);

			const account = await db.get<{
				id: string;
				name: string;
				provider: string;
				request_count: number;
				total_requests: number;
				last_used: number | null;
				created_at: number;
				expires_at: number;
				refresh_token: string;
				paused: number;
			}>(
				`SELECT
					id, name, provider, request_count, total_requests,
					last_used, created_at, expires_at, refresh_token,
					COALESCE(paused, 0) as paused
				FROM accounts WHERE id = ?`,
				[accountId],
			);

			if (!account) {
				return errorResponse(
					InternalServerError("Failed to retrieve created account"),
				);
			}

			return jsonResponse({
				message: `OpenRouter account '${name}' added successfully`,
				account: {
					id: account.id,
					name: account.name,
					provider: account.provider,
					requestCount: account.request_count,
					totalRequests: account.total_requests,
					lastUsed: account.last_used
						? new Date(account.last_used).toISOString()
						: null,
					created: new Date(account.created_at).toISOString(),
					paused: account.paused === 1,
					priority: priority,
					tokenStatus: "valid" as const,
					tokenExpiresAt: new Date(account.expires_at).toISOString(),
					rateLimitStatus: "OK",
					rateLimitReset: null,
					rateLimitRemaining: null,
					rateLimitedUntil: null,
					sessionInfo: "No active session",
					hasRefreshToken: false,
				},
			});
		} catch (error) {
			log.error("OpenRouter account creation error:", error);
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to create OpenRouter account"),
			);
		}
	};
}

/**
 * Force an immediate usage data refresh for an OAuth account.
 *
 * For Anthropic accounts this restarts the free `/api/oauth/usage` polling
 * loop. For Codex accounts there is no free usage endpoint, so this sends a
 * minimal real `/responses` request, aborts immediately after receiving the
 * headers, and parses the `x-codex-*` usage data from that snapshot.
 */
export function createAccountRefreshUsageHandler(dbOps: DatabaseOperations) {
	return async (_req: Request, accountId: string): Promise<Response> => {
		try {
			const account = await dbOps.getAccount(accountId);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (
				account.provider !== "anthropic" &&
				account.provider !== "codex" &&
				account.provider !== "xai"
			) {
				return errorResponse(
					BadRequest(
						"Usage refresh is only available for Anthropic OAuth, Codex, and xAI accounts",
					),
				);
			}

			if (!account.access_token && !account.refresh_token) {
				return errorResponse(
					BadRequest(
						`Account '${account.name}' has no tokens - please re-authenticate`,
					),
				);
			}

			if (account.provider === "codex") {
				// Refresh first so the click yields data immediately, then make
				// sure the background poller is running — an account added after
				// the server booted has none, and its usage would go stale again
				// as soon as the cache TTL expired.
				const outcome = await refreshCodexUsageForAccount(accountId);
				const pollingRestarted = await restartUsagePollingForAccount(accountId);
				log.info(
					`Codex usage refresh requested for account '${account.name}' (success: ${outcome.success}, polling restarted: ${pollingRestarted})`,
				);
				return jsonResponse({
					success: outcome.success,
					message: outcome.message,
					pollingRestarted,
				});
			}

			clearAccountRefreshCache(accountId);
			const pollingRestarted = await restartUsagePollingForAccount(accountId);
			const cacheRefreshed = await usageCache.refreshNow(accountId);

			log.info(
				`Usage refresh requested for account '${account.name}' (polling restarted: ${pollingRestarted}, cache refreshed: ${cacheRefreshed})`,
			);

			return jsonResponse({
				success: true,
				message: pollingRestarted
					? `Usage polling restarted for account '${account.name}'. Fresh usage data is now available.`
					: cacheRefreshed
						? `Usage cache refreshed for account '${account.name}'.`
						: `Polling could not be restarted for account '${account.name}' — usage data may not update.`,
				pollingRestarted,
				cacheRefreshed,
			});
		} catch (error) {
			log.error("Account refresh usage error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to refresh usage data"),
			);
		}
	};
}
