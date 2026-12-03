/**
 * A normal proxied request passes through two stages that both bumped the
 * account counters: the UsageCollector's handleStart (request logging) and
 * processProxyResponse's updateAccountMetadata. Both called
 * dbOps.updateAccountUsage, so live counters ran at ~2.0x the stored request
 * rows. This pins the two stages together to exactly one increment.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { Account } from "@better-ccflare/types";
import { UsageCollector } from "../../usage-collector";
import type { StartMessage } from "../../worker-messages";
import type { ProxyContext } from "../proxy-types";
import { processProxyResponse } from "../response-processor";

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "acct-1",
		name: "test-account",
		provider: "anthropic",
		api_key: null,
		refresh_token: "rt",
		access_token: "at",
		expires_at: Date.now() + 3600_000,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: Date.now(),
		rate_limited_until: null,
		session_start: null,
		session_request_count: 0,
		paused: false,
		rate_limit_reset: null,
		rate_limit_status: null,
		rate_limit_remaining: null,
		priority: 0,
		auto_fallback_enabled: false,
		auto_refresh_enabled: false,
		custom_endpoint: null,
		model_mappings: null,
		cross_region_mode: null,
		model_fallbacks: null,
		consecutive_rate_limits: 0,
		...overrides,
	};
}

function makeStartMessage(requestId: string, accountId: string): StartMessage {
	return {
		type: "start",
		messageId: `message-${requestId}`,
		requestId,
		accountId,
		method: "POST",
		path: "/v1/messages",
		timestamp: Date.now(),
		requestHeaders: {},
		requestBody: null,
		project: null,
		responseStatus: 200,
		responseHeaders: { "content-type": "application/json" },
		isStream: false,
		providerName: "anthropic",
		accountBillingType: null,
		accountAutoPauseOnOverageEnabled: null,
		accountName: "test-account",
		agentUsed: null,
		retryAttempt: 0,
		failoverAttempts: 0,
	};
}

describe("account usage counters", () => {
	let collector: UsageCollector | null = null;

	afterEach(() => {
		collector?.dispose();
		collector = null;
	});

	it("increments once for a normal proxied request", async () => {
		const usageCalls: string[] = [];
		const asyncWriter = {
			enqueue(job: () => void | Promise<void>): Promise<void> {
				return Promise.resolve(job()).then(() => undefined);
			},
		};
		const dbOps = {
			updateAccountUsage: async (accountId: string) => {
				usageCalls.push(accountId);
			},
			updateAccountRateLimitMeta: async () => {},
		};
		const account = makeAccount();

		// Request logging stage.
		collector = new UsageCollector(
			dbOps as never,
			asyncWriter as never,
			() => false,
			() => {},
		);
		collector.handleStart(makeStartMessage("req-1", account.id));

		// Upstream response stage.
		const ctx = {
			provider: {
				name: "anthropic",
				isStreamingResponse: () => false,
				parseRateLimit: () => ({ isRateLimited: false }),
			},
			dbOps,
			asyncWriter,
			config: { getCodexFiveHourWindowEnabled: () => false },
		} as unknown as ProxyContext;
		await processProxyResponse(
			new Response("{}", {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
			account,
			ctx,
			undefined,
			{ path: "/v1/messages", timestamp: Date.now() },
		);

		expect(usageCalls).toEqual([account.id]);
	});
});
