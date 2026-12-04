import { Database } from "bun:sqlite";
import { describe, expect, setSystemTime, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Config } from "@better-ccflare/config";
import { BunSqlAdapter, ensureSchema } from "@better-ccflare/database";
import type {
	AlertEvent,
	AlertsConfigPayload,
	RequestResponse,
	RunawayLoopGroup,
} from "@better-ccflare/types";
import {
	AlertService,
	buildRequestTokenAlert,
	buildRunawayLoopAlertId,
	buildThresholdAlertId,
	shouldFireAlert,
} from "../alerts";
import { GROUP_KEY_SEPARATOR } from "../anomaly-insights";

const CONFIG: AlertsConfigPayload = {
	dailySpendUsd: 10,
	tokensPerHour: 100_000,
	requestTokens: 50_000,
	anomalyEnabled: false,
	anomalyIntervalMinutes: 15,
	anomalyBaselineWindowMinutes: 1440,
	loopMinRequests: 10,
	cooldownMinutes: 60,
	webhookUrl: "",
};

const LOOP: RunawayLoopGroup = {
	account: "acct",
	model: "model-a",
	project: "proj-a",
	agentUsed: "agent-a",
	gatewayHintAgentType: null,
	windowStartMs: 0,
	windowEndMs: 1,
	requests: 10,
	requestsPerMinute: 10,
	meanRequestSideTokens: 100,
	requestSideTokenSpread: 0,
};

// Builds the expected runaway-loop cooldown id from its five already
// length-prefixed segments (e.g. "4:acct"), mirroring exactly what
// buildRunawayLoopAlertId is expected to produce: every segment through
// encodeScopePart, joined by GROUP_KEY_SEPARATOR, matching the
// anomaly_token_outlier/anomaly_output_blowup builders in alerts.ts.
function expectedRunawayLoopId(segments: string[], bucket = 0): string {
	return `anomaly_runaway_loop:${segments.join(GROUP_KEY_SEPARATOR)}:${bucket}`;
}

describe("runaway-loop alert identity", () => {
	test("different projects produce distinct exact IDs for the same account, model, and agent", () => {
		const projectA = buildRunawayLoopAlertId(LOOP, 60);
		const projectB = buildRunawayLoopAlertId(
			{ ...LOOP, project: "proj-b" },
			60,
		);

		expect(projectA).toBe(
			expectedRunawayLoopId([
				"4:acct",
				"7:model-a",
				"6:proj-a",
				"7:agent-a",
				"0:",
			]),
		);
		expect(projectB).toBe(
			expectedRunawayLoopId([
				"4:acct",
				"7:model-a",
				"6:proj-b",
				"7:agent-a",
				"0:",
			]),
		);
		expect(projectA).not.toBe(projectB);
	});

	test("repeated evaluations of one group keep a stable cooldown ID", () => {
		const atBucketStart = buildRunawayLoopAlertId(LOOP, 60);
		const atBucketEnd = buildRunawayLoopAlertId(
			{ ...LOOP, windowEndMs: 3_600_000 - 1 },
			60,
		);

		expect(atBucketStart).toBe(atBucketEnd);
	});

	test("distinct gatewayHintAgentType values produce distinct IDs, both differing from the null-valued ID", () => {
		const generalPurpose = buildRunawayLoopAlertId(
			{ ...LOOP, gatewayHintAgentType: "general-purpose" },
			60,
		);
		const explore = buildRunawayLoopAlertId(
			{ ...LOOP, gatewayHintAgentType: "explore" },
			60,
		);
		const nullValued = buildRunawayLoopAlertId(LOOP, 60);

		expect(generalPurpose).not.toBe(explore);
		expect(generalPurpose).not.toBe(nullValued);
		expect(explore).not.toBe(nullValued);
	});

	test("the null-valued gatewayHintAgentType id matches the new fully length-prefixed format", () => {
		expect(buildRunawayLoopAlertId(LOOP, 60)).toBe(
			expectedRunawayLoopId([
				"4:acct",
				"7:model-a",
				"6:proj-a",
				"7:agent-a",
				"0:",
			]),
		);
	});

	test("a present gatewayHintAgentType length-prefixes the fifth segment instead of a conditional suffix", () => {
		const id = buildRunawayLoopAlertId(
			{ ...LOOP, gatewayHintAgentType: "explore" },
			60,
		);
		expect(id).toBe(
			expectedRunawayLoopId([
				"4:acct",
				"7:model-a",
				"6:proj-a",
				"7:agent-a",
				"7:explore",
			]),
		);
	});

	test("a colon-bearing agentUsed cannot collide with a hinted scope built from the shortened agentUsed", () => {
		// Pre-fix, the legacy scope joined raw segments with ':' and only
		// length-prefixed the hint. agentUsed "agent-a:7:explore" with no hint
		// produced the exact same joined string as agentUsed "agent-a" with
		// hint "explore" — a real client-controlled collision.
		const colonInAgentUsed = buildRunawayLoopAlertId(
			{ ...LOOP, agentUsed: "agent-a:7:explore", gatewayHintAgentType: null },
			60,
		);
		const agentUsedPlusHint = buildRunawayLoopAlertId(
			{ ...LOOP, agentUsed: "agent-a", gatewayHintAgentType: "explore" },
			60,
		);

		expect(colonInAgentUsed).not.toBe(agentUsedPlusHint);
	});

	test("a colon in project cannot collide with the same colon shifted into agentUsed", () => {
		const colonInProject = buildRunawayLoopAlertId(
			{ ...LOOP, project: "p:x", agentUsed: "y" },
			60,
		);
		const colonInAgentUsed = buildRunawayLoopAlertId(
			{ ...LOOP, project: "p", agentUsed: "x:y" },
			60,
		);

		expect(colonInProject).not.toBe(colonInAgentUsed);
	});
});

describe("alert threshold helpers", () => {
	test("buildThresholdAlertId is stable for the cooldown bucket", () => {
		expect(buildThresholdAlertId("request_tokens", "req-1", 123_456, 60)).toBe(
			buildThresholdAlertId("request_tokens", "req-1", 3_600_000 - 1, 60),
		);
		expect(
			buildThresholdAlertId("request_tokens", "req-1", 3_600_000, 60),
		).not.toBe(
			buildThresholdAlertId("request_tokens", "req-1", 3_600_000 - 1, 60),
		);
	});

	test("shouldFireAlert respects disabled and threshold values", () => {
		expect(shouldFireAlert(0, 50)).toBe(false);
		expect(shouldFireAlert(10, 9)).toBe(false);
		expect(shouldFireAlert(10, 10)).toBe(true);
		expect(shouldFireAlert(10, 11)).toBe(true);
	});

	test("buildRequestTokenAlert returns null below threshold", () => {
		expect(
			buildRequestTokenAlert(
				{
					id: "req-1",
					timestamp: "2026-06-10T10:00:00.000Z",
					method: "POST",
					path: "/v1/messages",
					accountUsed: "acct",
					statusCode: 200,
					success: true,
					errorMessage: null,
					responseTimeMs: 100,
					failoverAttempts: 0,
					totalTokens: 49_999,
				},
				CONFIG,
			),
		).toBeNull();
	});

	test("buildRequestTokenAlert emits a critical alert at threshold", () => {
		const alert = buildRequestTokenAlert(
			{
				id: "req-2",
				timestamp: "2026-06-10T10:00:00.000Z",
				method: "POST",
				path: "/v1/messages",
				accountUsed: "acct",
				statusCode: 200,
				success: true,
				errorMessage: null,
				responseTimeMs: 100,
				failoverAttempts: 0,
				model: "model-a",
				project: "proj",
				totalTokens: 50_000,
			},
			CONFIG,
		) as AlertEvent;

		expect(alert.type).toBe("request_tokens");
		expect(alert.severity).toBe("critical");
		expect(alert.value).toBe(50_000);
		expect(alert.threshold).toBe(50_000);
		expect(alert.requestId).toBe("req-2");
		expect(alert.model).toBe("model-a");
		expect(alert.project).toBe("proj");
		expect(alert.acknowledged).toBe(false);
	});
});

describe("evaluateAnomalies leave-one-out contract (issue #410 regression)", () => {
	function makeAnomalyConfig(
		overrides: Partial<{
			anomalyIntervalMinutes: number;
			anomalyBaselineWindowMinutes: number;
			loopMinRequests: number;
		}> = {},
	): Config {
		return Object.assign(new EventEmitter(), {
			getAlertDailySpendUsd: () => 0,
			getAlertTokensPerHour: () => 0,
			getAlertRequestTokens: () => 0,
			getAlertAnomalyEnabled: () => true,
			getAlertAnomalyIntervalMinutes: () =>
				overrides.anomalyIntervalMinutes ?? 30,
			getAlertAnomalyBaselineWindowMinutes: () =>
				overrides.anomalyBaselineWindowMinutes ?? 60,
			getAlertAnomalyLoopMinRequests: () => overrides.loopMinRequests ?? 10_000,
			getAlertCooldownMinutes: () => 60,
			getAlertWebhookUrl: () => "",
		}) as unknown as Config;
	}

	async function seedRequest(
		adapter: BunSqlAdapter,
		row: {
			id: string;
			timestamp: number;
			inputTokens?: number;
			outputTokens?: number;
			model?: string;
		},
	): Promise<void> {
		await adapter.run(
			`INSERT INTO requests
				(id, timestamp, method, path, account_used, status_code, success,
				 response_time_ms, failover_attempts, model, total_tokens, cost_usd,
				 input_tokens, output_tokens, cache_read_input_tokens,
				 cache_creation_input_tokens)
			 VALUES (?, ?, 'POST', '/v1/messages', NULL, 200, 1, 100, 0, ?, ?, 0, ?, ?, 0, 0)`,
			[
				row.id,
				row.timestamp,
				row.model ?? "claude-opus-4-8",
				(row.inputTokens ?? 0) + (row.outputTokens ?? 0),
				row.inputTokens ?? 0,
				row.outputTokens ?? 0,
			],
		);
	}

	test("scoring rows never double as their own baseline population when all rows fall inside the scoring window", async () => {
		// Regression for issue #410: the old code derived scoringRows as a
		// .filter() of the SAME array used as baselineRows, so every scored
		// row was also a member of its own baseline population. This test
		// seeds 20 rows (>= the default minBaselineRequests of 20) ALL inside
		// the scoring window (timestamp >= scoringSince) and NONE older —
		// i.e. baselineRows must come up EMPTY under the disjoint-partition
		// fix. With an empty baseline, computeBaselines produces no baseline
		// entry at all, so NO outlier alert can fire, no matter how extreme
		// one of the scored values is.
		//
		// Under the OLD buggy code, these same 20 rows would ALSO have been
		// used as baselineRows (since baselineRows was the whole fetched
		// window, unfiltered), which would satisfy minBaselineRequests and
		// let the huge spike row flag itself as an outlier against a
		// baseline that includes itself — exactly the contract violation
		// this PR fixes.
		const sqlite = new Database(":memory:");
		ensureSchema(sqlite);
		const adapter = new BunSqlAdapter(sqlite);
		const config = makeAnomalyConfig({
			anomalyIntervalMinutes: 30,
			anomalyBaselineWindowMinutes: 60,
		});
		const service = new AlertService(adapter, config);

		try {
			const now = Date.now();
			// 19 rows with a normal 3-value spread, all within the last 30
			// minutes (inside the scoring window: timestamp >= now - 30min).
			const spreadValues = [80, 100, 130];
			for (let i = 0; i < 19; i++) {
				await seedRequest(adapter, {
					id: `scoring-normal-${i}`,
					timestamp: now - i * 1000,
					inputTokens: spreadValues[i % spreadValues.length],
				});
			}
			// One huge spike, also inside the scoring window.
			await seedRequest(adapter, {
				id: "scoring-spike",
				timestamp: now - 500,
				inputTokens: 100_000,
			});

			await service.evaluateAnomalies();

			const alerts = await service.listAlerts();
			const outlierAlerts = alerts.filter(
				(a) => a.type === "anomaly_token_outlier",
			);
			// No baseline could be formed (0 rows older than scoringSince), so
			// nothing can be flagged — proves scoringRows is no longer a
			// subset of baselineRows.
			expect(outlierAlerts).toHaveLength(0);
		} finally {
			service.stop();
			sqlite.close();
		}
	});

	test("a spike in the scoring window flags only when a genuinely disjoint OLDER baseline exists, and the flagged id is never one of the baseline ids", async () => {
		const sqlite = new Database(":memory:");
		ensureSchema(sqlite);
		const adapter = new BunSqlAdapter(sqlite);
		const config = makeAnomalyConfig({
			anomalyIntervalMinutes: 5,
			anomalyBaselineWindowMinutes: 60,
		});
		const service = new AlertService(adapter, config);

		try {
			const now = Date.now();
			const scoringSince = now - 5 * 60 * 1000;
			const baselineIds: string[] = [];
			// 21 baseline rows, strictly OLDER than the 5-minute scoring
			// window (between 10 and 55 minutes ago), with a 3-value spread
			// for a non-degenerate MAD.
			const spreadValues = [80, 100, 130];
			for (let i = 0; i < 21; i++) {
				const id = `baseline-${i}`;
				baselineIds.push(id);
				await seedRequest(adapter, {
					id,
					timestamp: scoringSince - (10 + i) * 60 * 1000,
					inputTokens: spreadValues[i % spreadValues.length],
				});
			}
			// One spike inside the scoring window (last 5 minutes).
			await seedRequest(adapter, {
				id: "scoring-spike",
				timestamp: now - 1000,
				inputTokens: 100_000,
			});

			await service.evaluateAnomalies();

			const alerts = await service.listAlerts();
			const outlierAlerts = alerts.filter(
				(a) => a.type === "anomaly_token_outlier",
			);
			expect(outlierAlerts).toHaveLength(1);
			expect(outlierAlerts[0]?.requestId).toBe("scoring-spike");
			// The flagged request id must never be one of the ids that fed the
			// baseline population — the two sets are genuinely disjoint.
			expect(baselineIds).not.toContain(outlierAlerts[0]?.requestId);
		} finally {
			service.stop();
			sqlite.close();
		}
	});

	test("a baseline window SHORTER than the scoring interval still produces a non-empty baseline population (issue #410 follow-up review fix)", async () => {
		// Regression: the query window used to be
		// Math.max(baselineWindowMinutes, intervalMinutes), which collapses to
		// just intervalMinutes whenever baselineWindowMinutes <= intervalMinutes
		// (a valid config combination — nothing prevents
		// anomalyBaselineWindowMinutes from being set lower than
		// anomalyIntervalMinutes). That made the query fetch ONLY the scoring
		// interval's worth of history, so every fetched row had
		// timestamp >= scoringSince, baselineRows came up empty, and no
		// outlier could ever be flagged for this config — a silent
		// false-negative regression.
		//
		// Here baseline=30min, interval=120min (baseline < interval). Rows are
		// seeded both inside the scoring window (last 120 minutes) AND further
		// back, within the 30-minute baseline-before-scoring range (i.e.
		// between 120 and 150 minutes ago). Under the fixed additive query
		// window (baselineWindowMinutes + intervalMinutes = 150 minutes), the
		// older rows are fetched and land in baselineRows; under the old
		// Math.max bug they would never even be queried.
		const sqlite = new Database(":memory:");
		ensureSchema(sqlite);
		const adapter = new BunSqlAdapter(sqlite);
		const config = makeAnomalyConfig({
			anomalyIntervalMinutes: 120,
			anomalyBaselineWindowMinutes: 30,
		});
		const service = new AlertService(adapter, config);

		try {
			const now = Date.now();
			const scoringSince = now - 120 * 60 * 1000;
			const baselineIds: string[] = [];
			// 21 baseline rows strictly OLDER than the 120-minute scoring
			// window, within the 30-minute baseline range before it (i.e.
			// between 121 and 149 minutes ago), 3-value spread for a
			// non-degenerate MAD.
			const spreadValues = [80, 100, 130];
			for (let i = 0; i < 21; i++) {
				const id = `baseline-${i}`;
				baselineIds.push(id);
				await seedRequest(adapter, {
					id,
					timestamp: scoringSince - (1 + i) * 60 * 1000,
					inputTokens: spreadValues[i % spreadValues.length],
				});
			}
			// One spike inside the scoring window.
			await seedRequest(adapter, {
				id: "scoring-spike",
				timestamp: now - 1000,
				inputTokens: 100_000,
			});

			await service.evaluateAnomalies();

			const alerts = await service.listAlerts();
			const outlierAlerts = alerts.filter(
				(a) => a.type === "anomaly_token_outlier",
			);
			// A non-empty, genuinely older baseline population must have been
			// available, so the spike is flagged.
			expect(outlierAlerts).toHaveLength(1);
			expect(outlierAlerts[0]?.requestId).toBe("scoring-spike");
			expect(baselineIds).not.toContain(outlierAlerts[0]?.requestId);
		} finally {
			service.stop();
			sqlite.close();
		}
	});
});

describe("anomaly alert cooldown scope (issue #411 regression)", () => {
	test("anomaly_token_outlier and anomaly_output_blowup are scoped by account:model, not requestId", () => {
		// Before the fix, buildThresholdAlertId was called with event.requestId
		// as the scope — unique per request — so the cooldown time-bucket could
		// never dedupe two distinct outlier requests, no matter how close in
		// time. Scoping by account:model (matching the anomaly_runaway_loop and
		// anomaly_model_misrouting pattern) lets same-bucket requests collide.
		const first = buildThresholdAlertId(
			"anomaly_token_outlier",
			"acct:model-a",
			123_456,
			60,
		);
		const second = buildThresholdAlertId(
			"anomaly_token_outlier",
			"acct:model-a",
			200_000,
			60,
		);
		expect(first).toBe(second);

		const blowupFirst = buildThresholdAlertId(
			"anomaly_output_blowup",
			"acct:model-a",
			123_456,
			60,
		);
		const blowupSecond = buildThresholdAlertId(
			"anomaly_output_blowup",
			"acct:model-a",
			200_000,
			60,
		);
		expect(blowupFirst).toBe(blowupSecond);

		// A different model must still get its own bucket.
		const differentModel = buildThresholdAlertId(
			"anomaly_token_outlier",
			"acct:model-b",
			123_456,
			60,
		);
		expect(differentModel).not.toBe(first);
	});

	test("an account literally named 'Unknown' does not share a cooldown bucket with a request that has no account at all (greptile review follow-up)", async () => {
		// TokenOutlierEvent.account/.model are already normalized for display
		// (null -> the literal string "Unknown") before alerts.ts ever sees
		// them, so a scope built from those display fields alone — even with
		// a safe separator — cannot tell a real account named "Unknown" apart
		// from a request with no account. This test proves the actual fix:
		// the cooldown scope is built from event.accountRaw/.modelRaw (the
		// pre-normalization fields), so the two cases get independent
		// buckets and neither spike alert is swallowed by the other's
		// cooldown.
		const sqlite = new Database(":memory:");
		ensureSchema(sqlite);
		const adapter = new BunSqlAdapter(sqlite);
		const config = Object.assign(new EventEmitter(), {
			getAlertDailySpendUsd: () => 0,
			getAlertTokensPerHour: () => 0,
			getAlertRequestTokens: () => 0,
			getAlertAnomalyEnabled: () => true,
			getAlertAnomalyIntervalMinutes: () => 5,
			getAlertAnomalyBaselineWindowMinutes: () => 60,
			getAlertAnomalyLoopMinRequests: () => 10_000,
			getAlertCooldownMinutes: () => 60,
			getAlertWebhookUrl: () => "",
		}) as unknown as Config;
		const service = new AlertService(adapter, config);

		async function seedGroup(
			accountName: string | null,
			idPrefix: string,
		): Promise<void> {
			// requests.account_used is a foreign key into accounts.id, and the
			// anomaly query joins to accounts.name for display — so a request
			// attributed to a real account must have a matching accounts row,
			// or the join always yields NULL regardless of account_used.
			const accountUsed = accountName === null ? null : `${idPrefix}-account`;
			if (accountName !== null) {
				await adapter.run(
					`INSERT INTO accounts (id, name, created_at) VALUES (?, ?, ?)`,
					[accountUsed, accountName, Date.now()],
				);
			}
			const now = Date.now();
			const scoringSince = now - 5 * 60 * 1000;
			const spreadValues = [80, 100, 130];
			for (let i = 0; i < 21; i++) {
				await adapter.run(
					`INSERT INTO requests
						(id, timestamp, method, path, account_used, status_code, success,
						 response_time_ms, failover_attempts, model, total_tokens, cost_usd,
						 input_tokens, output_tokens, cache_read_input_tokens,
						 cache_creation_input_tokens)
					 VALUES (?, ?, 'POST', '/v1/messages', ?, 200, 1, 100, 0, 'model-a', ?, 0, ?, 0, 0, 0)`,
					[
						`${idPrefix}-baseline-${i}`,
						scoringSince - (10 + i) * 60 * 1000,
						accountUsed,
						spreadValues[i % spreadValues.length],
						spreadValues[i % spreadValues.length],
					],
				);
			}
			await adapter.run(
				`INSERT INTO requests
					(id, timestamp, method, path, account_used, status_code, success,
					 response_time_ms, failover_attempts, model, total_tokens, cost_usd,
					 input_tokens, output_tokens, cache_read_input_tokens,
					 cache_creation_input_tokens)
				 VALUES (?, ?, 'POST', '/v1/messages', ?, 200, 1, 100, 0, 'model-a', ?, 0, ?, 0, 0, 0)`,
				[`${idPrefix}-spike`, now - 1000, accountUsed, 100_000, 100_000],
			);
		}

		try {
			// Group 1: no account attribution at all (account_used IS NULL).
			await seedGroup(null, "noacct");
			// Group 2: a real account whose name is literally "Unknown".
			await seedGroup("Unknown", "literal");

			await service.evaluateAnomalies();

			const alerts = await service.listAlerts();
			const outlierAlerts = alerts.filter(
				(a) => a.type === "anomaly_token_outlier",
			);
			// Both spikes must be flagged independently — if the cooldown scope
			// collapsed null and the literal "Unknown" into one bucket, only
			// one of these two would have persisted.
			const flaggedIds = outlierAlerts.map((a) => a.requestId).sort();
			expect(flaggedIds).toEqual(["literal-spike", "noacct-spike"]);
		} finally {
			service.stop();
			sqlite.close();
		}
	});

	test("a request with no model does not share a cooldown bucket with a request whose model is a NUL character (greptile review follow-up)", async () => {
		// `model` is attacker-controlled — taken verbatim from the inbound
		// request's JSON `model` field with no charset restriction, unlike
		// account names. A fixed sentinel string for "no model" (e.g. a NUL
		// character) would alias a request with no model at all with a
		// request whose model happens to equal that exact sentinel. This
		// test proves encodeScopePart's length-prefix encoding keeps the two
		// cases in independent cooldown buckets regardless of what
		// characters a real model value contains.
		const sqlite = new Database(":memory:");
		ensureSchema(sqlite);
		const adapter = new BunSqlAdapter(sqlite);
		const config = Object.assign(new EventEmitter(), {
			getAlertDailySpendUsd: () => 0,
			getAlertTokensPerHour: () => 0,
			getAlertRequestTokens: () => 0,
			getAlertAnomalyEnabled: () => true,
			getAlertAnomalyIntervalMinutes: () => 5,
			getAlertAnomalyBaselineWindowMinutes: () => 60,
			getAlertAnomalyLoopMinRequests: () => 10_000,
			getAlertCooldownMinutes: () => 60,
			getAlertWebhookUrl: () => "",
		}) as unknown as Config;
		const service = new AlertService(adapter, config);

		async function seedGroup(
			model: string | null,
			idPrefix: string,
		): Promise<void> {
			const now = Date.now();
			const scoringSince = now - 5 * 60 * 1000;
			const spreadValues = [80, 100, 130];
			for (let i = 0; i < 21; i++) {
				await adapter.run(
					`INSERT INTO requests
						(id, timestamp, method, path, account_used, status_code, success,
						 response_time_ms, failover_attempts, model, total_tokens, cost_usd,
						 input_tokens, output_tokens, cache_read_input_tokens,
						 cache_creation_input_tokens)
					 VALUES (?, ?, 'POST', '/v1/messages', 'acct', 200, 1, 100, 0, ?, ?, 0, ?, 0, 0, 0)`,
					[
						`${idPrefix}-baseline-${i}`,
						scoringSince - (10 + i) * 60 * 1000,
						model,
						spreadValues[i % spreadValues.length],
						spreadValues[i % spreadValues.length],
					],
				);
			}
			await adapter.run(
				`INSERT INTO requests
					(id, timestamp, method, path, account_used, status_code, success,
					 response_time_ms, failover_attempts, model, total_tokens, cost_usd,
					 input_tokens, output_tokens, cache_read_input_tokens,
					 cache_creation_input_tokens)
				 VALUES (?, ?, 'POST', '/v1/messages', 'acct', 200, 1, 100, 0, ?, ?, 0, ?, 0, 0, 0)`,
				[`${idPrefix}-spike`, now - 1000, model, 100_000, 100_000],
			);
		}

		try {
			await adapter.run(
				`INSERT INTO accounts (id, name, created_at) VALUES (?, ?, ?)`,
				["acct", "acct", Date.now()],
			);
			// Group 1: no model attribution at all (model IS NULL).
			await seedGroup(null, "nomodel");
			// Group 2: a request whose model is literally a NUL character —
			// the exact value the old fixed-sentinel encoding aliased with null.
			await seedGroup("\x00", "nulmodel");

			await service.evaluateAnomalies();

			const alerts = await service.listAlerts();
			const outlierAlerts = alerts.filter(
				(a) => a.type === "anomaly_token_outlier",
			);
			const flaggedIds = outlierAlerts.map((a) => a.requestId).sort();
			expect(flaggedIds).toEqual(["nomodel-spike", "nulmodel-spike"]);
		} finally {
			service.stop();
			sqlite.close();
		}
	});

	test("two distinct outlier requests on the same account/model within one cooldown bucket only persist one alert", async () => {
		const sqlite = new Database(":memory:");
		ensureSchema(sqlite);
		const adapter = new BunSqlAdapter(sqlite);
		const config = Object.assign(new EventEmitter(), {
			getAlertDailySpendUsd: () => 0,
			getAlertTokensPerHour: () => 0,
			getAlertRequestTokens: () => 0,
			getAlertAnomalyEnabled: () => true,
			getAlertAnomalyIntervalMinutes: () => 5,
			getAlertAnomalyBaselineWindowMinutes: () => 60,
			getAlertAnomalyLoopMinRequests: () => 10_000,
			getAlertCooldownMinutes: () => 60,
			getAlertWebhookUrl: () => "",
		}) as unknown as Config;
		const service = new AlertService(adapter, config);

		try {
			const now = Date.now();
			const scoringSince = now - 5 * 60 * 1000;
			const spreadValues = [80, 100, 130];
			for (let i = 0; i < 21; i++) {
				await adapter.run(
					`INSERT INTO requests
						(id, timestamp, method, path, account_used, status_code, success,
						 response_time_ms, failover_attempts, model, total_tokens, cost_usd,
						 input_tokens, output_tokens, cache_read_input_tokens,
						 cache_creation_input_tokens)
					 VALUES (?, ?, 'POST', '/v1/messages', 'acct', 200, 1, 100, 0, 'model-a', ?, 0, ?, 0, 0, 0)`,
					[
						`baseline-${i}`,
						scoringSince - (10 + i) * 60 * 1000,
						spreadValues[i % spreadValues.length],
						spreadValues[i % spreadValues.length],
					],
				);
			}
			// Two distinct spike requests, same account+model, both inside the
			// same 60-minute cooldown bucket. Pre-fix, both would have fired
			// (scope = requestId, unique per row); post-fix, only the first
			// should persist and the second must be swallowed by the cooldown.
			for (const id of ["spike-1", "spike-2"]) {
				await adapter.run(
					`INSERT INTO requests
						(id, timestamp, method, path, account_used, status_code, success,
						 response_time_ms, failover_attempts, model, total_tokens, cost_usd,
						 input_tokens, output_tokens, cache_read_input_tokens,
						 cache_creation_input_tokens)
					 VALUES (?, ?, 'POST', '/v1/messages', 'acct', 200, 1, 100, 0, 'model-a', ?, 0, ?, 0, 0, 0)`,
					[id, now - 1000, 100_000, 100_000],
				);
			}

			await service.evaluateAnomalies();

			const alerts = await service.listAlerts();
			const outlierAlerts = alerts.filter(
				(a) => a.type === "anomaly_token_outlier",
			);
			expect(outlierAlerts).toHaveLength(1);
		} finally {
			service.stop();
			sqlite.close();
		}
	});
});

describe("daily-spend day boundary and sum cache", () => {
	function makeDailyConfig(nightTz: string, dailySpendUsd: number): Config {
		return Object.assign(new EventEmitter(), {
			getAlertDailySpendUsd: () => dailySpendUsd,
			getAlertTokensPerHour: () => 0,
			getAlertRequestTokens: () => 0,
			getAlertAnomalyEnabled: () => false,
			getAlertAnomalyIntervalMinutes: () => 15,
			getAlertAnomalyBaselineWindowMinutes: () => 1440,
			getAlertAnomalyLoopMinRequests: () => 10_000,
			getAlertCooldownMinutes: () => 60,
			getAlertWebhookUrl: () => "",
			getNightTz: () => nightTz,
		}) as unknown as Config;
	}

	function makeRequest(timestamp: number): RequestResponse {
		return {
			id: `eval-${timestamp}`,
			timestamp: new Date(timestamp).toISOString(),
			method: "POST",
			path: "/v1/messages",
			accountUsed: "acct",
			statusCode: 200,
			success: true,
			errorMessage: null,
			responseTimeMs: 100,
			failoverAttempts: 0,
			project: "proj",
			totalTokens: 0,
		} as unknown as RequestResponse;
	}

	async function seedSpend(
		adapter: BunSqlAdapter,
		id: string,
		timestamp: number,
		costUsd: number,
	): Promise<void> {
		await adapter.run(
			`INSERT INTO requests
				(id, timestamp, method, path, account_used, status_code, success,
				 response_time_ms, failover_attempts, model, total_tokens, cost_usd)
			 VALUES (?, ?, 'POST', '/v1/messages', NULL, 200, 1, 100, 0, 'model-a', 0, ?)`,
			[id, timestamp, costUsd],
		);
	}

	test("sums the configured local day, excluding rows before start and at end", async () => {
		const sqlite = new Database(":memory:");
		ensureSchema(sqlite);
		const adapter = new BunSqlAdapter(sqlite);
		const service = new AlertService(
			adapter,
			makeDailyConfig("Europe/Stockholm", 1),
		);

		try {
			// Local time in Stockholm: evaluation at 00:30 on 2026-07-10
			// (22:30Z on the 9th). start = 22:00Z Jul 9, end = 22:00Z Jul 10.
			const insideDay = Date.parse("2026-07-09T22:30:00Z");
			await seedSpend(
				adapter,
				"before",
				Date.parse("2026-07-09T21:30:00Z"),
				100,
			);
			await seedSpend(adapter, "inside", insideDay, 3);
			await seedSpend(
				adapter,
				"at-end",
				Date.parse("2026-07-10T22:00:00Z"),
				100,
			);

			await service.evaluateRequest(makeRequest(insideDay));

			const alerts = await service.listAlerts();
			const spend = alerts.filter((a) => a.type === "daily_spend");
			expect(spend).toHaveLength(1);
			expect(spend[0]?.value).toBe(3);
		} finally {
			service.stop();
			sqlite.close();
		}
	});

	test("two evaluations inside 45 s share one SUM query; after expiry they re-query", async () => {
		let spendQueries = 0;
		const db = {
			get: async (sql: string) => {
				if (sql.includes("cost_usd")) {
					spendQueries++;
					return { total: 5 };
				}
				return { total: 0 };
			},
			run: async () => {},
			query: async () => [],
		} as unknown as BunSqlAdapter;
		const service = new AlertService(db, makeDailyConfig("UTC", 10));
		const timestamp = Date.parse("2026-07-10T12:00:00Z");
		// The cache expiry uses the wall clock, not the request timestamp.
		const baseNow = Date.now();

		try {
			await service.evaluateRequest(makeRequest(timestamp));
			await service.evaluateRequest(makeRequest(timestamp));
			expect(spendQueries).toBe(1);

			setSystemTime(new Date(baseNow + 46_000));
			await service.evaluateRequest(makeRequest(timestamp));
			expect(spendQueries).toBe(2);
		} finally {
			setSystemTime();
			service.stop();
		}
	});
});
