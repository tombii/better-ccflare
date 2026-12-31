import { describe, expect, it } from "bun:test";
// Side-effect import: load @better-ccflare/core before @better-ccflare/types.
// types/agent.ts runtime-imports core while core/strategy.ts imports types, a
// pre-existing cycle that crashes when types is the first module evaluated.
import "@better-ccflare/core";
import { NO_ACCOUNT_ID } from "@better-ccflare/types";
import { buildRequestFilters, getRangeConfig } from "../query-filters";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const NOW = Date.parse("2026-11-13T12:00:00Z");

function expectStartMsOffset(
	range: string,
	offsetMs: number,
	expectedBucket: { bucketMs: number; displayName: string },
	expectedRange: string = range,
) {
	expect(getRangeConfig(new URLSearchParams({ range }), NOW)).toEqual({
		range: expectedRange,
		startMs: NOW - offsetMs,
		endMs: NOW,
		bucket: expectedBucket,
	});
}

describe("getRangeConfig", () => {
	it("maps 1h to a 1-hour window with 1m buckets", () => {
		expectStartMsOffset("1h", HOUR, { bucketMs: 60 * 1000, displayName: "1m" });
	});

	it("maps 6h to a 6-hour window with 5m buckets", () => {
		expectStartMsOffset("6h", 6 * HOUR, {
			bucketMs: 5 * 60 * 1000,
			displayName: "5m",
		});
	});

	it("maps 24h to a 1-day window with 1h buckets", () => {
		expectStartMsOffset("24h", DAY, { bucketMs: HOUR, displayName: "1h" });
	});

	it("maps 7d to a 7-day window with 1h buckets", () => {
		expectStartMsOffset("7d", 7 * DAY, { bucketMs: HOUR, displayName: "1h" });
	});

	it("maps 30d to a 30-day window with 1d buckets", () => {
		expectStartMsOffset("30d", 30 * DAY, { bucketMs: DAY, displayName: "1d" });
	});

	it("falls back to the 24h window for unknown ranges", () => {
		for (const range of ["bogus", "constructor"]) {
			expectStartMsOffset(
				range,
				DAY,
				{ bucketMs: HOUR, displayName: "1h" },
				"24h",
			);
		}
	});

	it("uses Dublin month boundaries across the October clock change", () => {
		const november = Date.parse("2026-11-01T00:00:00Z");
		for (const [range, startMs, endMs] of [
			["last_month", Date.parse("2026-09-30T23:00:00Z"), november],
			["this_month", november, NOW],
		] as const) {
			const result = buildRequestFilters(new URLSearchParams({ range }), NOW);
			expect(result.range).toBe(range);
			expect(result.bucket).toEqual({ bucketMs: DAY, displayName: "1d" });
			expect(result.whereClause).toBe("r.timestamp >= ? AND r.timestamp < ?");
			expect(result.params).toEqual([startMs, endMs]);
		}
	});

	it("uses the custom duration for buckets and binds both dates before filters", () => {
		for (const [duration, displayName] of [
			[HOUR, "1m"],
			[7 * DAY, "1h"],
			[8 * DAY, "1d"],
		] as const) {
			const result = buildRequestFilters(
				new URLSearchParams({
					range: "custom",
					from: new Date(NOW - duration).toISOString(),
					to: new Date(NOW).toISOString(),
					models: "m",
				}),
			);
			expect(result.bucket.displayName).toBe(displayName);
			expect(result.whereClause).toBe(
				"r.timestamp >= ? AND r.timestamp < ? AND r.model IN (?)",
			);
			expect(result.params).toEqual([NOW - duration, NOW, "m"]);
		}
	});
});

describe("buildRequestFilters", () => {
	const START_MS = NOW - DAY;

	it("returns only the timestamp condition when no filters are present", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams(),
			NOW,
		);
		expect(whereClause).toBe("r.timestamp > ? AND r.timestamp <= ?");
		expect(params).toEqual([START_MS, NOW]);
	});

	it("builds the accounts condition with name subquery", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams("accounts=acct-1,acct-2"),
			NOW,
		);

		expect(whereClause).toBe(
			"r.timestamp > ? AND r.timestamp <= ? AND (r.account_used IN (SELECT id FROM accounts WHERE name IN (?,?)))",
		);
		expect(params).toEqual([START_MS, NOW, "acct-1", "acct-2"]);
	});

	it("includes the NO_ACCOUNT_ID escape hatch only when the sentinel is in the filter", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams(`accounts=acct-1,${NO_ACCOUNT_ID}`),
			NOW,
		);

		expect(whereClause).toBe(
			"r.timestamp > ? AND r.timestamp <= ? AND (r.account_used IN (SELECT id FROM accounts WHERE name IN (?)) OR (r.account_used IS NULL OR r.account_used = ?))",
		);
		expect(params).toEqual([START_MS, NOW, "acct-1", NO_ACCOUNT_ID]);
	});

	it("emits only the no-account clause when accounts filter is just the sentinel", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams(`accounts=${NO_ACCOUNT_ID}`),
			NOW,
		);

		expect(whereClause).toBe(
			"r.timestamp > ? AND r.timestamp <= ? AND ((r.account_used IS NULL OR r.account_used = ?))",
		);
		expect(params).toEqual([START_MS, NOW, NO_ACCOUNT_ID]);
	});

	it("builds the models condition", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams("models=model-a,model-b"),
			NOW,
		);
		expect(whereClause).toContain("r.model IN (?,?)");
		expect(params).toEqual([START_MS, NOW, "model-a", "model-b"]);
	});

	it("builds the apiKeys condition", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams("apiKeys=key-1"),
			NOW,
		);
		expect(whereClause).toContain("r.api_key_name IN (?)");
		expect(params).toEqual([START_MS, NOW, "key-1"]);
	});

	it("builds the status condition for success", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams("status=success"),
			NOW,
		);
		expect(whereClause).toContain("r.success = TRUE");
		expect(params).toEqual([START_MS, NOW]);
	});

	it("builds the status condition for error", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams("status=error"),
			NOW,
		);
		expect(whereClause).toContain("r.success = FALSE");
		expect(params).toEqual([START_MS, NOW]);
	});

	it("adds no status condition for status=all", () => {
		const { whereClause } = buildRequestFilters(
			new URLSearchParams("status=all"),
			NOW,
		);
		expect(whereClause).not.toContain("success =");
	});

	it("ignores empty filter values", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams("accounts=&models=&apiKeys="),
			NOW,
		);
		expect(whereClause).toBe("r.timestamp > ? AND r.timestamp <= ?");
		expect(params).toEqual([START_MS, NOW]);
	});

	it("drops empty segments inside comma lists", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams("models=model-a,,model-b,"),
			NOW,
		);
		expect(whereClause).toContain("r.model IN (?,?)");
		expect(params).toEqual([START_MS, NOW, "model-a", "model-b"]);
	});

	it("combines all filters with AND in timestamp/accounts/models/apiKeys/status order", () => {
		const { whereClause, params } = buildRequestFilters(
			new URLSearchParams(
				"accounts=acct-1&models=model-a&apiKeys=key-1&status=error",
			),
			NOW,
		);

		const tsIdx = whereClause.indexOf("r.timestamp > ? AND r.timestamp <= ?");
		const acctIdx = whereClause.indexOf("r.account_used IN");
		const modelIdx = whereClause.indexOf("r.model IN");
		const keyIdx = whereClause.indexOf("r.api_key_name IN");
		const statusIdx = whereClause.indexOf("r.success = FALSE");

		expect(tsIdx).toBeGreaterThanOrEqual(0);
		expect(acctIdx).toBeGreaterThan(tsIdx);
		expect(modelIdx).toBeGreaterThan(acctIdx);
		expect(keyIdx).toBeGreaterThan(modelIdx);
		expect(statusIdx).toBeGreaterThan(keyIdx);

		expect(params).toEqual([START_MS, NOW, "acct-1", "model-a", "key-1"]);
	});

	it("includes the NO_ACCOUNT_ID escape hatch params when accounts filter mixes the sentinel", () => {
		const { params } = buildRequestFilters(
			new URLSearchParams(
				`accounts=acct-1,${NO_ACCOUNT_ID}&models=model-a&apiKeys=key-1&status=error`,
			),
			NOW,
		);

		expect(params).toEqual([
			START_MS,
			NOW,
			"acct-1",
			NO_ACCOUNT_ID,
			"model-a",
			"key-1",
		]);
	});
});
