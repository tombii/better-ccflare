import { describe, expect, it } from "bun:test";
import type { Account } from "@better-ccflare/types";
import {
	INTERNAL_PROBE_SECRET_HEADER,
	type ProxyContext,
} from "../proxy-types";
import {
	handleRateLimitResponse,
	processProxyResponse,
} from "../response-processor";

// Minimal Account fixture used by every test in this file. Only the fields
// the response-processor actually reads matter — the rest exist to satisfy
// the type checker.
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

// Spy-style ProxyContext. We don't try to construct a full DatabaseOperations
// or Provider — we hand in just enough method surface for processProxyResponse
// to do its work and we record what it calls.
function makeCtx(opts: {
	isStream: boolean;
	rateLimited: boolean;
	resetTime?: number;
}) {
	const calls = {
		markRateLimited: [] as Array<{ accountId: string; resetTime: number }>,
		enqueueCount: 0,
	};

	const ctx = {
		provider: {
			name: "anthropic",
			isStreamingResponse: () => opts.isStream,
			parseRateLimit: () => ({
				isRateLimited: opts.rateLimited,
				resetTime: opts.resetTime,
				statusHeader: opts.rateLimited ? "rate_limited" : undefined,
				remaining: undefined,
			}),
			parseUsage: undefined,
			extractUsageInfo: undefined,
		},
		dbOps: {
			markAccountRateLimited: (
				accountId: string,
				resetTime: number,
				_reason: string,
			) => {
				calls.markRateLimited.push({ accountId, resetTime });
				return Promise.resolve({ consecutiveRateLimits: 1, applied: true });
			},
			updateAccountUsage: () => {},
			updateAccountRateLimitMeta: () => {},
			getAdapter: () => ({
				get: async () => ({ rate_limited_until: null }),
				run: async () => {},
			}),
			updateRequestUsage: async () => {},
		},
		asyncWriter: {
			enqueue: (job: () => void | Promise<void>) => {
				calls.enqueueCount++;
				// Run the job immediately so any DB-side mutations are observable
				// from the test. The real AsyncDbWriter is interval-driven; for
				// the assertions we care about, sync execution is equivalent and
				// avoids needing to flush a queue.
				void job();
			},
		},
	} as unknown as ProxyContext;

	return { ctx, calls };
}

// Extended spy context that captures the reason argument passed to markAccountRateLimited.
function makeCtxWithReason(opts: {
	isStream: boolean;
	rateLimited: boolean;
	resetTime?: number;
}) {
	const calls = {
		markRateLimited: [] as Array<{
			accountId: string;
			resetTime: number;
			reason: string;
		}>,
		enqueueCount: 0,
	};

	const ctx = {
		provider: {
			name: "anthropic",
			isStreamingResponse: () => opts.isStream,
			parseRateLimit: () => ({
				isRateLimited: opts.rateLimited,
				resetTime: opts.resetTime,
				statusHeader: opts.rateLimited ? "rate_limited" : undefined,
				remaining: undefined,
			}),
			parseUsage: undefined,
			extractUsageInfo: undefined,
		},
		dbOps: {
			markAccountRateLimited: (
				accountId: string,
				resetTime: number,
				reason: string,
			) => {
				calls.markRateLimited.push({ accountId, resetTime, reason });
				return Promise.resolve({ consecutiveRateLimits: 1, applied: true });
			},
			updateAccountUsage: () => {},
			updateAccountRateLimitMeta: () => {},
			getAdapter: () => ({
				get: async () => ({ rate_limited_until: null }),
				run: async () => {},
			}),
			updateRequestUsage: async () => {},
		},
		asyncWriter: {
			enqueue: (job: () => void | Promise<void>) => {
				calls.enqueueCount++;
				void job();
			},
		},
		internalProbeSecret: "test-secret",
	} as unknown as ProxyContext;

	return { ctx, calls };
}

describe("processProxyResponse — rate limit audit trail (issue #178)", () => {
	it("passes reason='upstream_429_with_reset' when resetTime is present", async () => {
		const account = makeAccount();
		const resetTime = Date.now() + 30 * 60_000;
		const { ctx, calls } = makeCtxWithReason({
			isStream: false,
			rateLimited: true,
			resetTime,
		});
		const response = new Response('{"error":"rate_limit"}', {
			status: 429,
			headers: { "content-type": "application/json" },
		});

		await processProxyResponse(response, account, ctx);

		expect(calls.markRateLimited).toHaveLength(1);
		expect(calls.markRateLimited[0]?.accountId).toBe(account.id);
		// cooldownUntil = Math.min(resetTime, now+backoff) — backoff caps below resetTime for count=1
		expect(calls.markRateLimited[0]?.resetTime).toBeLessThanOrEqual(resetTime);
		expect(calls.markRateLimited[0]?.resetTime).toBeGreaterThan(Date.now());
		expect(calls.markRateLimited[0]?.reason).toBe("upstream_429_with_reset");
	});

	it("passes reason='upstream_429_no_reset_probe_cooldown' when no resetTime", async () => {
		const account = makeAccount();
		const before = Date.now();
		const { ctx, calls } = makeCtxWithReason({
			isStream: false,
			rateLimited: true,
			resetTime: undefined,
		});
		const response = new Response('{"error":"rate_limit"}', {
			status: 429,
			headers: { "content-type": "application/json" },
		});

		await processProxyResponse(response, account, ctx);

		expect(calls.markRateLimited).toHaveLength(1);
		expect(calls.markRateLimited[0]?.accountId).toBe(account.id);
		expect(calls.markRateLimited[0]?.reason).toBe(
			"upstream_429_no_reset_probe_cooldown",
		);
		// Exponential backoff for count=1 is 30s (RATE_LIMIT_BACKOFF_BASE_MS). Allow ±1s drift.
		const THIRTY_SECONDS = 30 * 1000;
		const reset = calls.markRateLimited[0]?.resetTime ?? 0;
		expect(reset).toBeGreaterThanOrEqual(before + THIRTY_SECONDS - 1000);
		expect(reset).toBeLessThanOrEqual(Date.now() + THIRTY_SECONDS + 1000);
	});

	it("passes reason='upstream_429_with_reset' on streaming 429 with resetTime", async () => {
		const account = makeAccount();
		const resetTime = Date.now() + 60 * 60_000;
		const { ctx, calls } = makeCtxWithReason({
			isStream: true,
			rateLimited: true,
			resetTime,
		});
		const response = new Response("rate limited", {
			status: 429,
			headers: { "content-type": "text/event-stream" },
		});

		await processProxyResponse(response, account, ctx);

		expect(calls.markRateLimited).toHaveLength(1);
		expect(calls.markRateLimited[0]?.reason).toBe("upstream_429_with_reset");
	});
});

describe("processProxyResponse — streaming rate-limit failover (issue #114)", () => {
	it("returns true and marks the account on a streaming 429", async () => {
		// Pre-stream 429 — this is the case where Anthropic responds with a
		// 429 but the response happens to carry text/event-stream content-type
		// (e.g. an upstream that preserves the requested content-type on
		// errors). The historic `!isStream` guard would silently bypass both
		// marking and failover here.
		const account = makeAccount();
		const { ctx, calls } = makeCtx({
			isStream: true,
			rateLimited: true,
			resetTime: Date.now() + 30 * 60_000,
		});
		const response = new Response("rate limited", {
			status: 429,
			headers: { "content-type": "text/event-stream" },
		});

		const result = await processProxyResponse(response, account, ctx);

		expect(result).toBe(true); // signals failover loop
		expect(calls.markRateLimited).toHaveLength(1);
		expect(calls.markRateLimited[0]?.accountId).toBe(account.id);
	});

	it("returns true and marks the account on a non-streaming 429 (regression)", async () => {
		// Regression guard for the historic happy path: a JSON 429 must still
		// trigger marking + failover.
		const account = makeAccount();
		const { ctx, calls } = makeCtx({
			isStream: false,
			rateLimited: true,
			resetTime: Date.now() + 30 * 60_000,
		});
		const response = new Response('{"error":"rate_limit"}', {
			status: 429,
			headers: { "content-type": "application/json" },
		});

		const result = await processProxyResponse(response, account, ctx);

		expect(result).toBe(true);
		expect(calls.markRateLimited).toHaveLength(1);
	});

	it("returns false on a successful streaming response", async () => {
		// Negative case: a healthy SSE response must NOT be marked as
		// rate-limited and must NOT signal failover. This guards against an
		// over-correction where dropping the !isStream guard accidentally
		// flags every stream.
		const account = makeAccount();
		const { ctx, calls } = makeCtx({ isStream: true, rateLimited: false });
		const response = new Response("event: message_start\n\n", {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const result = await processProxyResponse(response, account, ctx);

		expect(result).toBe(false);
		expect(calls.markRateLimited).toHaveLength(0);
	});

	it("falls back to exponential backoff cooldown when a streaming 429 has no resetTime", async () => {
		// Some providers return 429s without rate-limit headers. The code uses
		// exponential backoff starting at 30s (RATE_LIMIT_BACKOFF_BASE_MS for count=1).
		const account = makeAccount();
		const before = Date.now();
		const { ctx, calls } = makeCtx({
			isStream: true,
			rateLimited: true,
			resetTime: undefined,
		});
		const response = new Response("rate limited", {
			status: 429,
			headers: { "content-type": "text/event-stream" },
		});

		const result = await processProxyResponse(response, account, ctx);

		expect(result).toBe(true);
		expect(calls.markRateLimited).toHaveLength(1);
		// Exponential backoff for count=1 is 30s. Allow ±1s for test runtime drift.
		const THIRTY_SECONDS = 30 * 1000;
		const reset = calls.markRateLimited[0]?.resetTime ?? 0;
		expect(reset).toBeGreaterThanOrEqual(before + THIRTY_SECONDS - 1000);
		expect(reset).toBeLessThanOrEqual(Date.now() + THIRTY_SECONDS + 1000);
	});
});

describe("handleRateLimitResponse — in-memory cooldown mutation", () => {
	it("sets account.rate_limited_until to resetTime when resetTime is present", () => {
		const account = makeAccount();
		const resetTime = Date.now() + 30 * 60_000;
		const { ctx } = makeCtx({
			isStream: false,
			rateLimited: true,
			resetTime,
		});
		const rateLimitInfo = {
			isRateLimited: true,
			resetTime,
			statusHeader: "rate_limited",
			remaining: undefined,
		};

		handleRateLimitResponse(account, rateLimitInfo, ctx);

		// In-memory mutation: cooldownUntil = Math.min(resetTime, now+backoff)
		expect(account.rate_limited_until).not.toBeNull();
		expect(account.rate_limited_until).toBeLessThanOrEqual(resetTime);
		expect(account.rate_limited_until ?? 0).toBeGreaterThan(Date.now());
	});

	it("does not mutate account.rate_limited_until when resetTime is undefined", () => {
		const account = makeAccount();
		const { ctx } = makeCtx({
			isStream: false,
			rateLimited: true,
			resetTime: undefined,
		});
		const rateLimitInfo = {
			isRateLimited: true,
			resetTime: undefined,
			statusHeader: "rate_limited",
			remaining: undefined,
		};

		handleRateLimitResponse(account, rateLimitInfo, ctx);

		// handleRateLimitResponse only mutates when resetTime is present
		expect(account.rate_limited_until).toBeNull();
	});
});

describe("processProxyResponse — 529 overload reason", () => {
	it("passes reason='upstream_529_overloaded_with_reset' on 529 with resetTime", async () => {
		const account = makeAccount();
		const resetTime = Date.now() + 30 * 60_000;
		const { ctx, calls } = makeCtxWithReason({
			isStream: false,
			rateLimited: true,
			resetTime,
		});
		const response = new Response(
			'{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
			{
				status: 529,
				headers: { "content-type": "application/json" },
			},
		);

		await processProxyResponse(response, account, ctx);

		expect(calls.markRateLimited).toHaveLength(1);
		expect(calls.markRateLimited[0]?.reason).toBe(
			"upstream_529_overloaded_with_reset",
		);
	});

	it("passes reason='upstream_529_overloaded_no_reset' on 529 without resetTime", async () => {
		const account = makeAccount();
		const { ctx, calls } = makeCtxWithReason({
			isStream: false,
			rateLimited: true,
			resetTime: undefined,
		});
		const response = new Response(
			'{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
			{
				status: 529,
				headers: { "content-type": "application/json" },
			},
		);

		await processProxyResponse(response, account, ctx);

		expect(calls.markRateLimited).toHaveLength(1);
		expect(calls.markRateLimited[0]?.reason).toBe(
			"upstream_529_overloaded_no_reset",
		);
	});

	it("skips cooldown but logs status code for keepalive 529 requests", async () => {
		const account = makeAccount();
		const resetTime = Date.now() + 30 * 60_000;
		const { ctx, calls } = makeCtxWithReason({
			isStream: false,
			rateLimited: true,
			resetTime,
		});
		const response = new Response(
			'{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
			{
				status: 529,
				headers: { "content-type": "application/json" },
			},
		);
		const requestMeta = {
			headers: new Headers({
				"x-better-ccflare-keepalive": "true",
				"x-better-ccflare-internal-probe-secret": "test-secret",
			}),
		};

		await processProxyResponse(response, account, ctx, undefined, requestMeta);

		// Keepalive requests skip cooldown marking
		expect(calls.markRateLimited).toHaveLength(0);
	});
});

describe("processProxyResponse — in-memory cooldown mutation", () => {
	it("sets account.rate_limited_until on 429 with resetTime", async () => {
		const account = makeAccount();
		const resetTime = Date.now() + 30 * 60_000;
		const { ctx } = makeCtx({
			isStream: false,
			rateLimited: true,
			resetTime,
		});
		const response = new Response('{"error":"rate_limit"}', {
			status: 429,
			headers: { "content-type": "application/json" },
		});

		await processProxyResponse(response, account, ctx);

		// cooldownUntil = Math.min(resetTime, now+backoff) — backoff caps below resetTime for count=1
		expect(account.rate_limited_until).not.toBeNull();
		expect(account.rate_limited_until).toBeLessThanOrEqual(resetTime);
		expect(account.rate_limited_until ?? 0).toBeGreaterThan(Date.now());
	});

	it("sets account.rate_limited_until to ~30s on 429 without resetTime", async () => {
		const account = makeAccount();
		const before = Date.now();
		const { ctx } = makeCtx({
			isStream: false,
			rateLimited: true,
			resetTime: undefined,
		});
		const response = new Response('{"error":"rate_limit"}', {
			status: 429,
			headers: { "content-type": "application/json" },
		});

		await processProxyResponse(response, account, ctx);

		expect(account.rate_limited_until).not.toBeNull();
		// Exponential backoff for count=1 is 30s (RATE_LIMIT_BACKOFF_BASE_MS). Allow ±1s drift.
		const THIRTY_SECONDS = 30 * 1000;
		expect(account.rate_limited_until ?? 0).toBeGreaterThanOrEqual(
			before + THIRTY_SECONDS - 1000,
		);
		expect(account.rate_limited_until ?? 0).toBeLessThanOrEqual(
			Date.now() + THIRTY_SECONDS + 1000,
		);
	});

	it("clears account.rate_limited_until on successful response", async () => {
		const account = makeAccount({
			rate_limited_until: Date.now() + 60_000, // previously rate-limited
		});
		const { ctx } = makeCtx({
			isStream: false,
			rateLimited: false,
		});
		const response = new Response('{"id":"msg_1"}', {
			status: 200,
			headers: { "content-type": "application/json" },
		});

		await processProxyResponse(response, account, ctx);

		// Successful response clears cooldown
		expect(account.rate_limited_until).toBeNull();
	});

	it("does not clear an existing bench when the upstream returns 5xx", async () => {
		// A server error is not evidence that the account recovered. Clearing
		// the bench here took an account straight back off the cooldown a 5xx
		// failover had just applied, so the next request hit the same broken
		// upstream org again.
		const benchedUntil = Date.now() + 60_000;
		const account = makeAccount({ rate_limited_until: benchedUntil });
		const { ctx } = makeCtx({
			isStream: false,
			rateLimited: false,
		});
		const response = new Response(
			'{"type":"error","error":{"type":"api_error"}}',
			{
				status: 500,
				headers: { "content-type": "application/json" },
			},
		);

		await processProxyResponse(response, account, ctx);

		expect(account.rate_limited_until).toBe(benchedUntil);
	});

	it("still clears an existing bench on a non-server-error failure (4xx)", async () => {
		// Only status >= 500 is exempt: a 4xx still reached the account's own
		// quota accounting upstream, so the pre-5xx behaviour is kept.
		const account = makeAccount({ rate_limited_until: Date.now() + 60_000 });
		const { ctx } = makeCtx({
			isStream: false,
			rateLimited: false,
		});
		const response = new Response(
			'{"type":"error","error":{"type":"invalid_request_error"}}',
			{
				status: 400,
				headers: { "content-type": "application/json" },
			},
		);

		await processProxyResponse(response, account, ctx);

		expect(account.rate_limited_until).toBeNull();
	});

	it("does not clear account.rate_limited_until when already null on success", async () => {
		const account = makeAccount(); // rate_limited_until is null by default
		const { ctx } = makeCtx({
			isStream: false,
			rateLimited: false,
		});
		const response = new Response('{"id":"msg_1"}', {
			status: 200,
			headers: { "content-type": "application/json" },
		});

		await processProxyResponse(response, account, ctx);

		// No mutation needed — already null
		expect(account.rate_limited_until).toBeNull();
	});
});

describe("processProxyResponse — session bypass requires a verified probe", () => {
	const PROBE_SECRET = "probe-secret";

	function makeSessionCtx() {
		const usageCalls: Array<{ accountId: string; startedAt?: number }> = [];
		const sqlWrites: string[] = [];
		const ctx = {
			provider: {
				name: "anthropic",
				isStreamingResponse: () => false,
				parseRateLimit: () => ({ isRateLimited: false }),
				parseUsage: undefined,
				extractUsageInfo: undefined,
			},
			dbOps: {
				updateAccountUsage: (accountId: string, startedAt?: number) => {
					usageCalls.push({ accountId, startedAt });
				},
				updateAccountRateLimitMeta: async () => {},
				resetConsecutiveRateLimits: async () => {},
				getAdapter: () => ({
					get: async () => ({ rate_limited_until: null }),
					run: async (sql: string) => {
						sqlWrites.push(sql);
					},
				}),
				updateRequestUsage: async () => {},
			},
			asyncWriter: {
				enqueue: (job: () => void | Promise<void>) => {
					void job();
				},
			},
			internalProbeSecret: PROBE_SECRET,
		} as unknown as ProxyContext;
		return { ctx, usageCalls, sqlWrites };
	}

	function okResponse(): Response {
		return new Response("{}", {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}

	const counterSql = (sql: string) =>
		sql.includes("request_count = request_count + 1");

	it("increments session fields for a bare bypass-session header", async () => {
		const { ctx, usageCalls, sqlWrites } = makeSessionCtx();
		const headers = new Headers({
			"x-better-ccflare-bypass-session": "true",
		});

		await processProxyResponse(okResponse(), makeAccount(), ctx, "req-1", {
			path: "/v1/messages",
			headers,
			timestamp: Date.now(),
		});

		// An ordinary client header must not skip session tracking.
		expect(usageCalls).toEqual([
			{ accountId: "acct-1", startedAt: expect.any(Number) },
		]);
		expect(sqlWrites.some(counterSql)).toBe(false);
	});

	it("takes the bypass branch for a correctly signed internal probe", async () => {
		const { ctx, usageCalls, sqlWrites } = makeSessionCtx();
		const headers = new Headers({
			"x-better-ccflare-bypass-session": "true",
			"x-better-ccflare-auto-refresh": "true",
			[INTERNAL_PROBE_SECRET_HEADER]: PROBE_SECRET,
		});

		await processProxyResponse(okResponse(), makeAccount(), ctx, "req-1", {
			path: "/v1/messages",
			headers,
			timestamp: Date.now(),
		});

		expect(usageCalls).toEqual([]);
		expect(sqlWrites.some(counterSql)).toBe(true);
	});
});
