import type { Config } from "@better-ccflare/config";
import { isAccountAvailable, TtlCache } from "@better-ccflare/core";
import type { DatabaseOperations } from "@better-ccflare/database";
import { jsonResponse } from "@better-ccflare/http-common";
import {
	getRepresentativeUsageSnapshotForProvider,
	usageCache,
} from "@better-ccflare/providers";
import type { Account } from "@better-ccflare/types";
import type {
	HealthResponse,
	IntegrityStatus,
	PoolStatus,
	RetentionStatus,
	VacuumStatus,
} from "../types";
import { isUsageExhausted } from "./rate-limit-status";

/**
 * Usage snapshot for exhaustion accounting: representative utilization
 * (0-100) plus the representative window's reset time when known.
 */
export interface AccountUsageInfo {
	utilization: number;
	resetMs: number | null;
	/** Spent window still served on allowed extra usage (see core extra-usage). */
	extraUsageAvailable?: boolean;
}
export type AccountUsageInfoFn = (account: Account) => AccountUsageInfo | null;

// The one shared snapshot helper, so the staleness guard sees identical
// inputs here, in the accounts handler and in account selection (PR #299
// review finding: guarding only anthropic-shaped payloads recreated the
// /health vs accounts split-brain for the other providers). It pairs the
// utilization with the reset of the same window, which for zai means the
// winning window's own reset rather than the token window's.
const usageCacheUsageInfo: AccountUsageInfoFn = (account) =>
	getRepresentativeUsageSnapshotForProvider(
		usageCache.get(account.id),
		account.provider ?? "anthropic",
	);

type AsyncWriterHealthFn = () => NonNullable<
	NonNullable<HealthResponse["runtime"]>["asyncWriter"]
>;
type UsageWorkerHealthFn = () => {
	state: string;
};
type IntegrityStatusFn = () => IntegrityStatus;
type RetentionStatusFn = () => RetentionStatus;
type VacuumStatusFn = () => VacuumStatus;

export function computePoolStatus(
	accounts: Account[],
	now: number,
	getUsageInfo: AccountUsageInfoFn = () => null,
): PoolStatus {
	const configured = accounts.length;
	const paused = accounts.filter((a) => a.paused).length;
	const rateLimitedAccounts = accounts.filter(
		(a) => !a.paused && a.rate_limited_until && a.rate_limited_until >= now,
	);
	const rate_limited = rateLimitedAccounts.length;
	// `routable` reflects what ccflare will actually attempt to route, i.e.
	// unpaused + no active cooldown + NOT usage-exhausted. Passing the usage
	// snapshot here is load-bearing: without it, an account at 100% utilization
	// with no `rate_limited_until` was counted as routable while upstream
	// rejected every request — masking the effective outage from the dashboard
	// and from clients polling /health (incident 2026-07-30T20:24-22:20Z:
	// every 503 came back with a default 60s Retry-After that compounded with
	// CLAUDE_CODE_MAX_RETRIES=5 to kill clients in 300s). The relationship
	// between `routable` and `usage_exhausted` changed because `routable` now
	// honors usage telemetry — see commit message for details.
	const routable = accounts.filter((a) =>
		isAccountAvailable(a, now, getUsageInfo(a) ?? undefined),
	).length;
	// `usage_exhausted` is the diagnostic overlay: accounts whose cached
	// telemetry shows 100% utilization with a future reset, AND that have no
	// other reason to be unavailable (no pause, no active cooldown). The
	// pre-usage-aware isAccountAvailable gate is preserved on purpose so this
	// counter keeps its PR #299 semantics (no double-counting with paused or
	// rate_limited accounts).
	const usage_exhausted = accounts.filter((a) => {
		if (!isAccountAvailable(a, now)) return false;
		const usage = getUsageInfo(a);
		return (
			usage !== null &&
			isUsageExhausted(
				usage.utilization,
				usage.resetMs,
				now,
				usage.extraUsageAvailable,
			)
		);
	}).length;

	const earliestRateLimit = rateLimitedAccounts.reduce<number | null>(
		(min, account) => {
			if (!account.rate_limited_until) return min;
			return min === null
				? account.rate_limited_until
				: Math.min(min, account.rate_limited_until);
		},
		null,
	);

	const next_available_at = earliestRateLimit
		? new Date(earliestRateLimit).toISOString()
		: null;

	return {
		configured,
		paused,
		rate_limited,
		routable,
		usage_exhausted,
		next_available_at,
	};
}

export function computeHealthStatus(
	runtimeHealthy: boolean,
	pool: PoolStatus,
): "unhealthy" | "degraded" | "ok" {
	// Liveness vs routing: `unhealthy` (503) means the process itself cannot
	// serve — a broken runtime or no accounts configured. An empty *routable*
	// pool is a routing state, not a dead container: Docker's HEALTHCHECK uses
	// `curl -f`, so an all-paused / usage-exhausted pool must not restart-loop
	// a healthy process. The JSON body still reports `degraded` + pool counters
	// so monitoring keeps the signal.
	if (!runtimeHealthy || pool.configured === 0) {
		return "unhealthy";
	}

	// Degraded: accounts exist but none can be routed right now (paused,
	// rate-limited, or usage-exhausted), with or without a known recovery time.
	if (pool.routable === 0) {
		return "degraded";
	}

	// OK: runtime healthy and routable accounts available
	return "ok";
}

function toHttpStatus(status: HealthResponse["status"]): 200 | 503 {
	return status === "unhealthy" ? 503 : 200;
}

/**
 * Build-time provenance for the /health response. Populated from env vars
 * injected by the Dockerfile at build time:
 *   - CCFLARE_VERSION: optional override; normally reads from
 *     `npm_package_version` which is set automatically by `bun run` /
 *     npm scripts.
 *   - CCFLARE_GIT_SHA: full 40-char commit SHA the image was built from.
 *   - CCFLARE_GIT_REF: branch / tag name (e.g. "main", "deploy/2026-07-30").
 *   - CCFLARE_BUILD_DATE: RFC 3339 timestamp the image was built.
 *
 * Each field reports "unknown" when unset so the shape is stable and the
 * canary can detect "field present but empty" vs "field missing" without
 * guessing. The canary expects this four-tuple and uses it to compare
 * against the deploy branch HEAD.
 */
function readBuildProvenance(): {
	version: string;
	git_sha: string;
	git_ref: string;
	build_date: string;
} {
	return {
		version:
			process.env.CCFLARE_VERSION ??
			process.env.BETTER_CCFLARE_VERSION ??
			process.env.npm_package_version ??
			"unknown",
		git_sha: process.env.CCFLARE_GIT_SHA ?? "unknown",
		git_ref: process.env.CCFLARE_GIT_REF ?? "unknown",
		build_date: process.env.CCFLARE_BUILD_DATE ?? "unknown",
	};
}

export function createHealthHandler(
	dbOps: DatabaseOperations,
	config: Config,
	getAsyncWriterHealth?: AsyncWriterHealthFn,
	getUsageWorkerHealth?: UsageWorkerHealthFn,
	getIntegrityStatus?: IntegrityStatusFn,
	getAccountUsageInfo: AccountUsageInfoFn = usageCacheUsageInfo,
	getRetentionStatus?: RetentionStatusFn,
	getVacuumStatus?: VacuumStatusFn,
) {
	const normalCache = new TtlCache<HealthResponse>(2000);
	const detailCache = new TtlCache<HealthResponse>(2000);

	return async (url: URL): Promise<Response> => {
		const withDetail =
			url.searchParams.get("detail") === "1" && config.getHealthDetailEnabled();
		const cache = withDetail ? detailCache : normalCache;
		const cached = cache.get();
		if (cached) {
			return jsonResponse(cached, toHttpStatus(cached.status));
		}

		const accounts = await dbOps.getAllAccounts();
		const now = Date.now();
		const pool = computePoolStatus(accounts, now, getAccountUsageInfo);

		// Call each health function once and store results
		const asyncWriterHealth = getAsyncWriterHealth
			? getAsyncWriterHealth()
			: null;
		const usageWorkerHealth = getUsageWorkerHealth
			? getUsageWorkerHealth()
			: null;

		// Determine runtime health from stored results
		const asyncWriterHealthy = asyncWriterHealth
			? asyncWriterHealth.healthy
			: true;
		const usageWorkerHealthy = usageWorkerHealth
			? usageWorkerHealth.state !== "error"
			: true;
		const runtimeHealthy = asyncWriterHealthy && usageWorkerHealthy;

		const status = computeHealthStatus(runtimeHealthy, pool);

		const response: HealthResponse = {
			status,
			accounts: pool.configured,
			timestamp: new Date().toISOString(),
			strategy: config.getStrategy(),
			...readBuildProvenance(),
			pool,
		};

		// Build runtime section from stored results
		if (asyncWriterHealth || usageWorkerHealth) {
			response.runtime = {
				...(asyncWriterHealth ? { asyncWriter: asyncWriterHealth } : {}),
				...(usageWorkerHealth ? { usageWorker: usageWorkerHealth } : {}),
			};
		}

		// Add storage integrity independently — orthogonal to asyncWriter/usageWorker
		if (getIntegrityStatus) {
			const runtime = response.runtime ?? {};
			response.runtime = runtime;
			const integrity = getIntegrityStatus();
			runtime.storage = {
				...runtime.storage,
				integrity: {
					status: integrity.status,
					runningKind: integrity.runningKind,
					lastCheckAt: integrity.lastCheckAt
						? new Date(integrity.lastCheckAt).toISOString()
						: null,
					lastError: integrity.lastError,
					lastQuickCheckAt: integrity.lastQuickCheckAt
						? new Date(integrity.lastQuickCheckAt).toISOString()
						: null,
					lastQuickResult: integrity.lastQuickResult,
					lastFullCheckAt: integrity.lastFullCheckAt
						? new Date(integrity.lastFullCheckAt).toISOString()
						: null,
					lastFullResult: integrity.lastFullResult,
				},
			};
		}

		// Add data-retention job telemetry independently — orthogonal to the
		// blocks above. Lets operators dead-man-alert on lastSuccessAt instead
		// of only finding out via a swallowed log line (#384).
		if (getRetentionStatus) {
			const runtime = response.runtime ?? {};
			response.runtime = runtime;
			const retention = getRetentionStatus();
			runtime.storage = {
				...runtime.storage,
				retention: {
					lastSuccessAt: retention.lastSuccessAt
						? new Date(retention.lastSuccessAt).toISOString()
						: null,
					lastError: retention.lastError,
					lastErrorAt: retention.lastErrorAt
						? new Date(retention.lastErrorAt).toISOString()
						: null,
				},
			};
		}

		// Add adaptive-vacuum job telemetry independently — orthogonal to the
		// blocks above. Lets operators see the freelist ratio and skip streak
		// (e.g. after disabling BETTER_CCFLARE_AUTO_VACUUM, or during sustained
		// writer contention) instead of only finding out via a log line.
		if (getVacuumStatus) {
			const runtime = response.runtime ?? {};
			response.runtime = runtime;
			const vacuum = getVacuumStatus();
			runtime.storage = {
				...runtime.storage,
				vacuum: {
					enabled: vacuum.enabled,
					supported: vacuum.supported,
					lastRunAt: vacuum.lastRunAt
						? new Date(vacuum.lastRunAt).toISOString()
						: null,
					lastReclaimedPages: vacuum.lastReclaimedPages,
					lastChunks: vacuum.lastChunks,
					freelistPages: vacuum.freelistPages,
					freelistRatio: vacuum.freelistRatio,
					consecutiveBusySkips: vacuum.consecutiveBusySkips,
					escalated: vacuum.escalated,
					lastError: vacuum.lastError,
					catchUpBusySkips: vacuum.catchUpBusySkips,
					catchUpBusySkipsTotal: vacuum.catchUpBusySkipsTotal,
				},
			};
		}

		// Support ?detail=1 for per-account details (requires HEALTH_DETAIL_ENABLED=true)
		if (withDetail) {
			response.accounts_detail = accounts.map((a) => ({
				name: a.name,
				status: a.paused
					? "paused"
					: a.rate_limited_until && a.rate_limited_until >= now
						? "rate_limited"
						: "available",
				rate_limited_until:
					!a.paused && a.rate_limited_until && a.rate_limited_until >= now
						? a.rate_limited_until
						: null,
				rate_limited_reason:
					!a.paused && a.rate_limited_until && a.rate_limited_until >= now
						? a.rate_limited_reason
						: null,
				rate_limited_at:
					!a.paused && a.rate_limited_until && a.rate_limited_until >= now
						? a.rate_limited_at
						: null,
			}));
		}

		cache.set(response);
		return jsonResponse(response, toHttpStatus(status));
	};
}
