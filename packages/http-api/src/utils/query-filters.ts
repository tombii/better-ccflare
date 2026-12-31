import { NO_ACCOUNT_ID } from "@better-ccflare/types";
import { apiKeyUsageRange } from "../services/api-key-usage-range";

const BUCKET_NAMES: Record<number, string> = {
	60000: "1m",
	300000: "5m",
	3600000: "1h",
	86400000: "1d",
};

export interface BucketConfig {
	bucketMs: number;
	displayName: string;
}

export interface RangeConfig {
	startMs: number;
	endMs: number;
	bucket: BucketConfig;
	/** The effective range actually used (unknown inputs normalize to "24h"). */
	range: string;
}

export function getRangeConfig(
	searchParams: URLSearchParams,
	nowMs?: number,
): RangeConfig {
	const { bucketMs, ...bounds } = apiKeyUsageRange(searchParams, nowMs);
	return {
		...bounds,
		bucket: { bucketMs, displayName: BUCKET_NAMES[bucketMs] },
	};
}

export interface RequestFilterResult extends RangeConfig {
	/** SQL conditions joined with AND; assumes the requests table is aliased `r`. */
	whereClause: string;
	/** Bind parameters matching the `?` placeholders in whereClause, in order. */
	params: (string | number)[];
}

/**
 * Build the WHERE clause + bind params for queries over the `requests` table
 * (aliased `r`) from dashboard filter search params.
 *
 * Conditions, in order: timestamp window, accounts (names resolved to ids via
 * subquery, plus the NO_ACCOUNT_ID sentinel escape hatch), models, apiKeys,
 * status (success/error; anything else adds no condition).
 *
 * Every column reference is qualified with the `r` alias so the clause stays
 * unambiguous in queries that join other tables sharing column names (e.g.
 * request_payloads also has a timestamp column).
 */
export function buildRequestFilters(
	searchParams: URLSearchParams,
	nowMs?: number,
): RequestFilterResult {
	const accountsFilter =
		searchParams.get("accounts")?.split(",").filter(Boolean) || [];
	const modelsFilter =
		searchParams.get("models")?.split(",").filter(Boolean) || [];
	const apiKeysFilter =
		searchParams.get("apiKeys")?.split(",").filter(Boolean) || [];
	const statusFilter = searchParams.get("status") || "all";

	const config = getRangeConfig(searchParams, nowMs);
	const { range, startMs, endMs } = config;
	// Rolling presets historically exclude the cutoff and include requests at now.
	const conditions =
		range === "this_month" || range === "last_month" || range === "custom"
			? ["r.timestamp >= ?", "r.timestamp < ?"]
			: ["r.timestamp > ?", "r.timestamp <= ?"];
	const params: (string | number)[] = [startMs, endMs];

	if (accountsFilter.length > 0) {
		// Handle account filter - map account names to IDs via join.
		// The NO_ACCOUNT_ID escape hatch covers the unauthenticated bucket,
		// which is encoded as NULL account_used under the current schema and
		// as the literal 'no_account' string in legacy rows. We match both
		// so the drill-down on the dashboard `no_account` row returns
		// unattributed requests regardless of how they were originally written.
		//
		// We branch in JS rather than emitting "? IN (...)" with the bind
		// parameter on the left side. PostgreSQL leaves an untyped parameter
		// on the left of IN rejected at Parse time; SQLite's lack of
		// parameter typing hides this. The presence of the NO_ACCOUNT_ID
		// sentinel in the filter is known here, so we split it out before
		// emitting SQL.
		const includesNoAccount = accountsFilter.includes(NO_ACCOUNT_ID);
		const accountNames = includesNoAccount
			? accountsFilter.filter((n) => n !== NO_ACCOUNT_ID)
			: accountsFilter;

		const parts: string[] = [];
		if (accountNames.length > 0) {
			const placeholders = accountNames.map(() => "?").join(",");
			parts.push(
				`r.account_used IN (SELECT id FROM accounts WHERE name IN (${placeholders}))`,
			);
			params.push(...accountNames);
		}
		if (includesNoAccount) {
			parts.push(`(r.account_used IS NULL OR r.account_used = ?)`);
			params.push(NO_ACCOUNT_ID);
		}

		conditions.push(`(${parts.join(" OR ")})`);
	}

	if (modelsFilter.length > 0) {
		const placeholders = modelsFilter.map(() => "?").join(",");
		conditions.push(`r.model IN (${placeholders})`);
		params.push(...modelsFilter);
	}

	if (apiKeysFilter.length > 0) {
		const placeholders = apiKeysFilter.map(() => "?").join(",");
		conditions.push(`r.api_key_name IN (${placeholders})`);
		params.push(...apiKeysFilter);
	}

	if (statusFilter === "success") {
		conditions.push("r.success = TRUE");
	} else if (statusFilter === "error") {
		conditions.push("r.success = FALSE");
	}

	return { ...config, whereClause: conditions.join(" AND "), params };
}
