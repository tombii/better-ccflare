import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { DatabaseOperations } from "@better-ccflare/database";
import {
	cleanupTempDbs,
	tempDbPath,
} from "@better-ccflare/database/test-utils";
import type { APIContext } from "../../types";
import { createAnalyticsHandler } from "../analytics";
import { expectInvalidRange, testUsageRanges } from "./usage-ranges";

testUsageRanges("analytics", async (context, params, timestamps) => {
	for (const [i, timestamp] of timestamps.entries()) {
		await context.dbOps.getAdapter().run(
			`INSERT INTO requests (id, timestamp, method, path, model, api_key_id,
				api_key_name, response_time_ms, cost_usd)
			 VALUES (?, ?, 'POST', '/v1/messages', 'm', 'k', 'test', ?, 1)`,
			[String(i), timestamp, 2 ** i],
		);
	}
	params.set("models", "m");
	const response = await createAnalyticsHandler(context)(params);
	expect(response.status).toBe(200);
	const data = await response.json();
	expect(data.meta.range).toBe(params.get("range"));
	expect(data.totals.requests).toBe(2);
	expect(data.timeSeries).toMatchObject([
		{ requests: 1, avgResponseTime: 2 },
		{ requests: 1, avgResponseTime: 4 },
	]);
	expect(data.modelDistribution).toMatchObject([{ count: 2 }]);
	expect(data.accountPerformance).toMatchObject([{ requests: 2 }]);
	expect(data.costByModel).toMatchObject([{ requests: 2 }]);
	expect(data.apiKeyPerformance).toMatchObject([{ requests: 2 }]);
	expect(data.accountModelUsage).toMatchObject([{ count: 2 }]);
	expect(data.modelPerformance).toMatchObject([{ avgResponseTime: 3 }]);
});

describe("analytics totals on a seeded database", () => {
	let dbOps: DatabaseOperations;

	beforeEach(async () => {
		dbOps = new DatabaseOperations(tempDbPath("test-analytics"));
		const adapter = dbOps.getAdapter();
		const ts = Date.now() - 60_000;
		const rows: Array<
			[
				string,
				string | null,
				number,
				number,
				number,
				number,
				string,
				number | null,
				number,
				number,
				number,
				number,
			]
		> = [
			// id, account, success, rt, total_tokens, cost, billing, tps, in, cr, cc, out
			["r1", "acct-a", 1, 100, 30, 0.5, "plan", 10, 10, 5, 5, 10],
			["r2", "acct-b", 1, 200, 60, 1.5, "api", 20, 20, 10, 10, 20],
			["r3", null, 0, 300, 0, 0.25, "api", null, 0, 0, 0, 0],
		];
		for (const r of rows) {
			await adapter.run(
				`INSERT INTO requests (id, timestamp, method, path, account_used, success, response_time_ms,
					total_tokens, cost_usd, billing_type, output_tokens_per_second,
					input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens)
				 VALUES (?, ?, 'POST', '/v1/messages', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					r[0],
					ts,
					r[1],
					r[2],
					r[3],
					r[4],
					r[5],
					r[6],
					r[7],
					r[8],
					r[9],
					r[10],
					r[11],
				],
			);
		}
	});

	afterEach(() => {
		dbOps.dispose?.();
	});

	afterAll(cleanupTempDbs);

	it("returns the custom range validation error", async () => {
		await expectInvalidRange(createAnalyticsHandler({ dbOps } as APIContext));
	});

	it("falls back to 24h and keeps burn rates independent of the range", async () => {
		const handler = createAnalyticsHandler({ dbOps } as APIContext);
		const recent = await (
			await handler(new URLSearchParams("range=bogus"))
		).json();
		expect(recent.meta.range).toBe("24h");
		expect(recent.totals.requests).toBe(3);
		const historical = await handler(
			new URLSearchParams("range=custom&from=2001-01-01&to=2001-01-02"),
		);
		const { totals } = await historical.json();
		expect(totals.requests).toBe(0);
		expect(totals.avgDailyApiCostUsd).toBe(recent.totals.avgDailyApiCostUsd);
	});

	it("returns the expected totals and token breakdown", async () => {
		const handler = createAnalyticsHandler({
			db: {} as APIContext["db"],
			config: {} as APIContext["config"],
			dbOps,
		} as APIContext);
		const res = await handler(new URLSearchParams({ range: "24h" }));
		const body = (await res.json()) as {
			totals: Record<string, number | null>;
			tokenBreakdown: Record<string, number>;
		};

		expect(body.totals.requests).toBe(3);
		expect(body.totals.successRate).toBeCloseTo(200 / 3, 6);
		expect(body.totals.activeAccounts).toBe(3);
		expect(body.totals.avgResponseTime).toBe(200);
		expect(body.totals.totalTokens).toBe(90);
		expect(body.totals.totalCostUsd).toBeCloseTo(2.25, 9);
		expect(body.totals.planCostUsd).toBeCloseTo(0.5, 9);
		expect(body.totals.apiCostUsd).toBeCloseTo(1.75, 9);
		expect(body.totals.avgTokensPerSecond).toBe(15);
		expect(body.tokenBreakdown.inputTokens).toBe(30);
		expect(body.tokenBreakdown.cacheReadInputTokens).toBe(15);
		expect(body.tokenBreakdown.cacheCreationInputTokens).toBe(15);
		expect(body.tokenBreakdown.outputTokens).toBe(30);
	});
});
