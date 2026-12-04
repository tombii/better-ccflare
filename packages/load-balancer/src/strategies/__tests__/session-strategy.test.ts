import { beforeEach, describe, expect, it } from "bun:test";
import { SessionStrategy } from "@better-ccflare/load-balancer";
import type {
	Account,
	RequestMeta,
	StrategyStore,
} from "@better-ccflare/types";

// ---------------------------------------------------------------------------
// Shared Account factory — keeps every test focused on the fields that
// actually differ. Gemini review flagged the previous inline-everything
// style as verbose and hard to maintain.
// ---------------------------------------------------------------------------
function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "test-account",
		name: "test-account",
		provider: "anthropic",
		api_key: null,
		refresh_token: "test",
		access_token: "test",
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
		...overrides,
	};
}

// Mock StrategyStore for testing
class MockStrategyStore implements StrategyStore {
	resetCalls: Array<{ accountId: string; timestamp: number }> = [];
	resumeCalls: string[] = [];
	utilizationMap: Map<string, number | null> = new Map();

	resetAccountSession(accountId: string, timestamp: number): void {
		this.resetCalls.push({ accountId, timestamp });
	}

	resumeAccount(accountId: string): void {
		this.resumeCalls.push(accountId);
	}

	getAccountUtilization(accountId: string, _provider: string): number | null {
		if (!this.utilizationMap.has(accountId)) return null;
		return this.utilizationMap.get(accountId) ?? null;
	}

	setUtilization(accountId: string, value: number | null): void {
		this.utilizationMap.set(accountId, value);
	}

	// Helper methods for testing
	clear(): void {
		this.resetCalls = [];
		this.resumeCalls = [];
		this.utilizationMap.clear();
	}

	getResetCall(
		accountId: string,
	): { accountId: string; timestamp: number } | undefined {
		return this.resetCalls.find((call) => call.accountId === accountId);
	}

	hasResumeCall(accountId: string): boolean {
		return this.resumeCalls.includes(accountId);
	}
}

describe("SessionStrategy", () => {
	let strategy: SessionStrategy;
	let mockStore: MockStrategyStore;
	let meta: RequestMeta;

	beforeEach(() => {
		strategy = new SessionStrategy(5 * 60 * 60 * 1000); // 5 hour default duration
		mockStore = new MockStrategyStore();
		strategy.initialize(mockStore);

		meta = {
			id: "test-request",
			headers: new Headers(),
			path: "/v1/messages",
			method: "POST",
			timestamp: Date.now(),
		};
	});

	beforeEach(() => {
		mockStore.clear();
	});

	it("should reset session when rate limit window has reset", () => {
		const sessionStart = Date.now() - 2 * 60 * 60 * 1000;
		const account = makeAccount({
			id: "test-account-1",
			name: "test-account-1",
			session_start: sessionStart,
			session_request_count: 5,
			rate_limit_reset: Date.now() - 2000, // Reset 2s ago (expired, with 1s buffer)
		});

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeDefined();
		expect(resetCall?.accountId).toBe(account.id);
		expect(resetCall?.timestamp).toBeGreaterThanOrEqual(sessionStart);

		expect(account.session_start).toBeGreaterThan(sessionStart);
		expect(account.session_request_count).toBe(0);
	});

	it("should work normally for non-Anthropic providers without session duration tracking", () => {
		const account = makeAccount({
			id: "test-account-2",
			name: "test-account-2",
			provider: "zai",
			api_key: "test-key",
			refresh_token: "",
			access_token: null,
			expires_at: null,
			session_start: Date.now() - 2 * 60 * 60 * 1000,
			session_request_count: 5,
		});

		const originalSessionStart = account.session_start;
		const originalRequestCount = account.session_request_count;

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeUndefined();

		expect(account.session_start).toBe(originalSessionStart);
		expect(account.session_request_count).toBe(originalRequestCount);
	});

	it("should work normally when rate_limit_reset is in the future", () => {
		const account = makeAccount({
			id: "test-account-3",
			name: "test-account-3",
			session_start: Date.now() - 2 * 60 * 60 * 1000,
			session_request_count: 5,
			rate_limit_reset: Date.now() + 10000, // 10s in the future
		});

		const originalSessionStart = account.session_start;
		const originalRequestCount = account.session_request_count;

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeUndefined();

		expect(account.session_start).toBe(originalSessionStart);
		expect(account.session_request_count).toBe(originalRequestCount);
	});

	it("should reset session when both fixed duration and rate limit have expired for Anthropic accounts", () => {
		const sessionStart = Date.now() - 6 * 60 * 60 * 1000;
		const account = makeAccount({
			id: "test-account-4",
			name: "test-account-4",
			session_start: sessionStart, // 6h ago (beyond 5h limit)
			session_request_count: 10,
			rate_limit_reset: Date.now() - 2000, // expired
		});

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeDefined();
		expect(resetCall?.accountId).toBe(account.id);
		expect(resetCall?.timestamp).toBeGreaterThanOrEqual(sessionStart);

		expect(account.session_start).toBeGreaterThan(sessionStart);
		expect(account.session_request_count).toBe(0);
	});

	it("should reset session when fixed duration expired for Anthropic accounts", () => {
		const sessionStart = Date.now() - 6 * 60 * 60 * 1000;
		const account = makeAccount({
			id: "test-account-5-anthropic",
			name: "test-account-5-anthropic",
			session_start: sessionStart, // beyond 5h
			session_request_count: 10,
		});

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeDefined();
		expect(resetCall?.accountId).toBe(account.id);
		expect(resetCall?.timestamp).toBeGreaterThanOrEqual(sessionStart);

		expect(account.session_start).toBeGreaterThan(sessionStart);
		expect(account.session_request_count).toBe(0);
	});

	it("does not trust a client-set bypass-session header in meta", () => {
		const sessionStart = Date.now() - 6 * 60 * 60 * 1000;
		const account = makeAccount({
			id: "test-account-forged-bypass",
			session_start: sessionStart, // beyond 5h → expired
			session_request_count: 3,
		});
		const forgedMeta: RequestMeta = {
			...meta,
			headers: new Headers({ "x-better-ccflare-bypass-session": "true" }),
		};

		strategy.select([account], forgedMeta);

		expect(mockStore.getResetCall(account.id)).toBeDefined();
	});

	it("skips the session reset when bypassSession is passed explicitly", () => {
		const sessionStart = Date.now() - 6 * 60 * 60 * 1000;
		const account = makeAccount({
			id: "test-account-explicit-bypass",
			session_start: sessionStart, // beyond 5h → expired
			session_request_count: 3,
		});

		strategy.select([account], meta, true);

		expect(mockStore.getResetCall(account.id)).toBeUndefined();
		expect(account.session_start).toBe(sessionStart);
		expect(account.session_request_count).toBe(3);
	});

	it("should reset session when fixed duration expired for zai accounts (zai has session tracking)", () => {
		const sessionStart = Date.now() - 6 * 60 * 60 * 1000;
		const account = makeAccount({
			id: "test-account-6-non-anthropic",
			name: "test-account-6-non-anthropic",
			provider: "zai",
			api_key: "test-key",
			refresh_token: "",
			access_token: null,
			expires_at: null,
			session_start: sessionStart,
			session_request_count: 10,
		});

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		// zai has requiresSessionTracking: true, so fixed-duration expiry triggers a reset
		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeDefined();
		expect(resetCall?.accountId).toBe(account.id);

		expect(account.session_start).toBeGreaterThan(sessionStart);
		expect(account.session_request_count).toBe(0);
	});

	it("should work normally when rate_limit_reset is explicitly null", () => {
		const account = makeAccount({
			id: "test-account-5",
			name: "test-account-5",
			session_start: Date.now() - 2 * 60 * 60 * 1000,
			session_request_count: 5,
		});

		const originalSessionStart = account.session_start;
		const originalRequestCount = account.session_request_count;

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeUndefined();

		expect(account.session_start).toBe(originalSessionStart);
		expect(account.session_request_count).toBe(originalRequestCount);
	});

	it("should not reset session when rate_limit_reset equals current time (boundary condition)", () => {
		const now = Date.now();
		const account = makeAccount({
			id: "test-account-boundary",
			name: "test-account-boundary",
			created_at: now,
			expires_at: now + 3600_000,
			session_start: now - 2 * 60 * 60 * 1000,
			session_request_count: 5,
			rate_limit_reset: now, // boundary
		});

		const originalSessionStart = account.session_start;
		const originalRequestCount = account.session_request_count;

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeUndefined();

		expect(account.session_start).toBe(originalSessionStart);
		expect(account.session_request_count).toBe(originalRequestCount);
	});

	it("should reset session when rate_limit_reset is just less than now - 1000 (boundary condition)", () => {
		const now = Date.now();
		const sessionStart = now - 2 * 60 * 60 * 1000;
		const account = makeAccount({
			id: "test-account-boundary-just-expired",
			name: "test-account-boundary-just-expired",
			created_at: now,
			expires_at: now + 3600_000,
			session_start: sessionStart,
			session_request_count: 5,
			rate_limit_reset: now - 1001, // 1001ms ago
		});

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeDefined();
		expect(resetCall?.accountId).toBe(account.id);
		expect(resetCall?.timestamp).toBeGreaterThanOrEqual(sessionStart);

		expect(account.session_start).toBeGreaterThan(sessionStart);
		expect(account.session_request_count).toBe(0);
	});

	it("should handle multiple accounts with different rate limit reset scenarios", () => {
		const now = Date.now();

		const account1 = makeAccount({
			id: "test-account-1-reset",
			name: "test-account-1-reset",
			created_at: now,
			expires_at: now + 3600_000,
			rate_limit_reset: now - 2000, // expired → triggers reset
			priority: 0,
		});

		const account2 = makeAccount({
			id: "test-account-2-no-reset",
			name: "test-account-2-no-reset",
			created_at: now,
			expires_at: now + 3600_000,
			rate_limit_reset: now, // equal to now → does NOT trigger
			priority: 1,
		});

		const account3 = makeAccount({
			id: "test-account-3-future-reset",
			name: "test-account-3-future-reset",
			created_at: now,
			expires_at: now + 3600_000,
			rate_limit_reset: now + 5000, // future → does NOT trigger
			priority: 2,
		});

		const result = strategy.select([account2, account3, account1], meta);

		expect(result[0]).toBe(account1);
		expect(result).toHaveLength(3);

		const resetCall1 = mockStore.getResetCall(account1.id);
		const resetCall2 = mockStore.getResetCall(account2.id);
		const resetCall3 = mockStore.getResetCall(account3.id);

		expect(resetCall1).toBeDefined();
		expect(resetCall2).toBeUndefined();
		expect(resetCall3).toBeUndefined();

		expect(account1.session_start).toBeGreaterThanOrEqual(now);
		expect(account1.session_request_count).toBe(0);
		expect(account2.session_start).toBe(null);
		expect(account2.session_request_count).toBe(0);
		expect(account3.session_start).toBe(null);
		expect(account3.session_request_count).toBe(0);
	});

	describe("Anthropic stale rate_limit_reset", () => {
		// A reset older than session_start belongs to a window that had already
		// closed when the session began — stale telemetry. Without the guard,
		// every select() resets the session, so session_start churns per request.

		it("does not reset the session for a reset older than session_start", () => {
			const now = Date.now();
			const sessionStart = now - 2 * 60 * 60 * 1000;
			const account = makeAccount({
				id: "anthropic-stale-reset",
				name: "anthropic-stale-reset",
				session_start: sessionStart,
				session_request_count: 9,
				rate_limit_reset: now - 3 * 60 * 60 * 1000,
			});

			strategy.select([account], meta);

			expect(mockStore.getResetCall(account.id)).toBeUndefined();
			expect(account.session_start).toBe(sessionStart);
			expect(account.session_request_count).toBe(9);
		});

		it("still resets when the session crossed the reset boundary", () => {
			const now = Date.now();
			const sessionStart = now - 2 * 60 * 60 * 1000;
			const account = makeAccount({
				id: "anthropic-crossed-reset",
				name: "anthropic-crossed-reset",
				session_start: sessionStart,
				session_request_count: 9,
				rate_limit_reset: now - 2000,
			});

			strategy.select([account], meta);

			expect(mockStore.getResetCall(account.id)).toBeDefined();
			expect(account.session_start).toBeGreaterThan(sessionStart);
			expect(account.session_request_count).toBe(0);
		});

		it("only resets the account whose session crossed the reset", () => {
			const now = Date.now();
			const sessionStart = now - 2 * 60 * 60 * 1000;
			const stale = makeAccount({
				id: "anthropic-stale",
				name: "anthropic-stale",
				session_start: sessionStart,
				session_request_count: 7,
				rate_limit_reset: now - 3 * 60 * 60 * 1000,
			});
			const crossed = makeAccount({
				id: "anthropic-crossed",
				name: "anthropic-crossed",
				session_start: sessionStart,
				session_request_count: 7,
				rate_limit_reset: now - 2000,
			});

			// Equal session_start: the first listed account wins as active, so
			// the stale one is the one whose session reset path is exercised.
			strategy.select([stale, crossed], meta);
			expect(mockStore.resetCalls.map((c) => c.accountId)).toEqual([]);
			expect(stale.session_start).toBe(sessionStart);
			expect(stale.session_request_count).toBe(7);

			// Alone, the crossed account still resets.
			strategy.select([crossed], meta);
			expect(mockStore.resetCalls.map((c) => c.accountId)).toEqual([
				crossed.id,
			]);
		});
	});

	it("should handle auto-fallback with multiple accounts at boundary conditions", () => {
		const now = Date.now();

		const account1 = makeAccount({
			id: "test-account-auto-fallback-reset",
			name: "test-account-auto-fallback-reset",
			created_at: now,
			expires_at: now + 3600_000,
			paused: true,
			rate_limit_reset: now - 2000, // expired
			priority: 0,
			auto_fallback_enabled: true,
		});

		const account2 = makeAccount({
			id: "test-account-no-auto-fallback",
			name: "test-account-no-auto-fallback",
			created_at: now,
			expires_at: now + 3600_000,
			paused: true,
			rate_limit_reset: now, // NOT expired
			priority: 1,
			auto_fallback_enabled: true,
		});

		const result = strategy.select([account2, account1], meta);

		expect(result[0]).toBe(account1);
		expect(result).toHaveLength(1);

		expect(account1.paused).toBe(false);
		expect(mockStore.hasResumeCall(account1.id)).toBe(true);
		expect(account2.paused).toBe(true);
	});

	it("should handle unknown providers gracefully", () => {
		const account = makeAccount({
			id: "test-account-unknown",
			name: "test-account-unknown",
			provider: "unknown-provider",
			api_key: "test-key",
			refresh_token: "",
			access_token: null,
			expires_at: null,
			session_start: Date.now() - 2 * 60 * 60 * 1000,
			session_request_count: 5,
		});

		const originalSessionStart = account.session_start;
		const originalRequestCount = account.session_request_count;

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeUndefined();

		expect(account.session_start).toBe(originalSessionStart);
		expect(account.session_request_count).toBe(originalRequestCount);
	});

	it("should not reset session for Claude console API accounts (pay-as-you-go, no session tracking)", () => {
		const account = makeAccount({
			id: "test-account-console-api",
			name: "test-account-console-api",
			provider: "claude-console-api",
			api_key: "test-api-key",
			refresh_token: "",
			access_token: null,
			expires_at: null,
			session_start: Date.now() - 6 * 60 * 60 * 1000, // beyond 5h
			session_request_count: 10,
			rate_limit_reset: Date.now() - 1000, // expired, but should be ignored for console API
		});

		const originalSessionStart = account.session_start;
		const originalRequestCount = account.session_request_count;

		const result = strategy.select([account], meta);

		expect(result[0]).toBe(account);
		expect(result).toHaveLength(1);

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall).toBeUndefined();

		expect(account.session_start).toBe(originalSessionStart);
		expect(account.session_request_count).toBe(originalRequestCount);
	});

	// -------------------------------------------------------------------------
	// Issue #115 — SessionStrategy must yield to live rate-limit state.
	//
	// Before the fix, hasActiveSession() only consulted session_start, so a
	// throttled active-session account would still be considered "active" for
	// the entire 5h Anthropic session window. Combined with #114 (streaming
	// failover bypass), this meant a primary account could be silently
	// throttled and the load-balancer would keep selecting it until either
	// the session expired (5h) or the rate limit window did.
	//
	// These tests assert the new behavior: a currently-rate-limited account
	// has no usable session, but its session_start is preserved so we resume
	// the cached session naturally once the rate-limit window elapses.
	// -------------------------------------------------------------------------

	it("issue #115: yields session affinity when active account is currently rate-limited", () => {
		const now = Date.now();

		const throttled = makeAccount({
			id: "throttled",
			name: "throttled",
			created_at: now,
			expires_at: now + 3600_000,
			rate_limited_until: now + 30 * 60 * 1000, // 30min from now
			session_start: now - 30 * 60 * 1000, // active 30min session
			session_request_count: 50,
		});

		const healthy = makeAccount({
			id: "healthy",
			name: "healthy",
			created_at: now,
			expires_at: now + 3600_000,
		});

		const result = strategy.select([throttled, healthy], meta);

		expect(result[0]).toBe(healthy);
		expect(result.find((a) => a.id === throttled.id)).toBeUndefined();

		// session_start preserved for prompt-cache continuity
		expect(throttled.session_start).toBe(now - 30 * 60 * 1000);
		expect(throttled.session_request_count).toBe(50);
	});

	it("issue #115: resumes the original active session after rate-limit window elapses", () => {
		const now = Date.now();

		const recovered = makeAccount({
			id: "recovered",
			name: "recovered",
			created_at: now,
			expires_at: now + 3600_000,
			rate_limited_until: now - 1000, // elapsed 1s ago
			session_start: now - 60 * 60 * 1000, // 1h into a 5h session
			session_request_count: 25,
		});

		const result = strategy.select([recovered], meta);

		expect(result[0]).toBe(recovered);

		// No reset — original session continues for prompt-cache warmth
		const resetCall = mockStore.getResetCall(recovered.id);
		expect(resetCall).toBeUndefined();
		expect(recovered.session_start).toBe(now - 60 * 60 * 1000);
		expect(recovered.session_request_count).toBe(25);
	});

	it("issue #115: throttled active account does not block lower-priority sibling", () => {
		const now = Date.now();

		const throttledHighPriority = makeAccount({
			id: "high-pri-throttled",
			name: "high-pri-throttled",
			created_at: now,
			expires_at: now + 3600_000,
			rate_limited_until: now + 30 * 60 * 1000,
			session_start: now - 10 * 60 * 1000,
			session_request_count: 5,
			priority: 0,
		});

		const lowerPriority = makeAccount({
			id: "lower-pri-healthy",
			name: "lower-pri-healthy",
			created_at: now,
			expires_at: now + 3600_000,
			priority: 1,
		});

		const result = strategy.select(
			[throttledHighPriority, lowerPriority],
			meta,
		);

		expect(result[0]).toBe(lowerPriority);
	});

	// -------------------------------------------------------------------------
	// Usage-balanced tiebreaking within same-priority accounts
	//
	// When multiple accounts share the same priority value, new sessions should
	// start on the account with the most remaining capacity (lowest utilization).
	// -------------------------------------------------------------------------

	describe("usage-balanced tiebreaking for same-priority accounts", () => {
		it("selects account with lower utilization when priorities are equal", () => {
			const now = Date.now();

			const highUtil = makeAccount({
				id: "high-util",
				name: "high-util",
				created_at: now,
				expires_at: now + 3600_000,
				priority: 0,
			});

			const lowUtil = makeAccount({
				id: "low-util",
				name: "low-util",
				created_at: now,
				expires_at: now + 3600_000,
				priority: 0,
			});

			mockStore.setUtilization("high-util", 80);
			mockStore.setUtilization("low-util", 20);

			const result = strategy.select([highUtil, lowUtil], meta);

			// low-util has more headroom → should be selected first
			expect(result[0]).toBe(lowUtil);
			expect(result[1]).toBe(highUtil);
		});

		it("sorts null-utilization accounts first (treated as 0%, fresh account)", () => {
			const now = Date.now();

			const withData = makeAccount({
				id: "with-data",
				name: "with-data",
				created_at: now,
				expires_at: now + 3600_000,
				priority: 0,
			});

			const noData = makeAccount({
				id: "no-data",
				name: "no-data",
				created_at: now,
				expires_at: now + 3600_000,
				priority: 0,
			});

			mockStore.setUtilization("with-data", 50);
			// no-data has no entry in utilizationMap → returns null → treated as 0

			const result = strategy.select([withData, noData], meta);

			// noData treated as 0% → selected first; withData (50%) sorts after
			expect(result[0]).toBe(noData);
			expect(result[1]).toBe(withData);
		});

		it("should treat null utilization as 0 (fresh account)", () => {
			const now = Date.now();

			const accountA = makeAccount({
				id: "account-a-50pct",
				name: "account-a-50pct",
				created_at: now,
				expires_at: now + 3600_000,
				priority: 0,
			});

			const accountB = makeAccount({
				id: "account-b-null",
				name: "account-b-null",
				created_at: now,
				expires_at: now + 3600_000,
				priority: 0,
			});

			mockStore.setUtilization("account-a-50pct", 50);
			// account-b-null has no utilization data at all → null → treated as 0

			const result = strategy.select([accountA, accountB], meta);

			// account-b-null (null=0%) has more headroom than account-a-50pct (50%) → selected first
			expect(result[0]).toBe(accountB);
			expect(result[1]).toBe(accountA);
		});

		it("does not panic when both accounts have no utilization data", () => {
			const now = Date.now();

			const a = makeAccount({
				id: "account-a",
				name: "account-a",
				created_at: now,
				expires_at: now + 3600_000,
				priority: 0,
			});

			const b = makeAccount({
				id: "account-b",
				name: "account-b",
				created_at: now,
				expires_at: now + 3600_000,
				priority: 0,
			});

			// Neither account has utilization data

			const result = strategy.select([a, b], meta);

			// Both accounts are returned — order is stable (0 vs 0 → no swap)
			expect(result).toHaveLength(2);
			expect(result).toContain(a);
			expect(result).toContain(b);
		});

		it("priority still wins over utilization for different-priority accounts", () => {
			const now = Date.now();

			// Higher priority (lower number) but higher utilization
			const highPriorityHighUtil = makeAccount({
				id: "high-pri-high-util",
				name: "high-pri-high-util",
				created_at: now,
				expires_at: now + 3600_000,
				priority: 0,
			});

			// Lower priority (higher number) but lower utilization
			const lowPriorityLowUtil = makeAccount({
				id: "low-pri-low-util",
				name: "low-pri-low-util",
				created_at: now,
				expires_at: now + 3600_000,
				priority: 1,
			});

			mockStore.setUtilization("high-pri-high-util", 90);
			mockStore.setUtilization("low-pri-low-util", 10);

			const result = strategy.select(
				[lowPriorityLowUtil, highPriorityHighUtil],
				meta,
			);

			// Priority 0 wins even though it has higher utilization
			expect(result[0]).toBe(highPriorityHighUtil);
			expect(result[1]).toBe(lowPriorityLowUtil);
		});
	});

	describe("codex upstream window reset ends the session", () => {
		// A codex session_start is anchored to the first request through this
		// proxy, while the account's real 5h window starts at its first request
		// anywhere. When the reported window resets mid-session, the local 5h
		// clock still has time left — and used to keep the rolled-over account
		// pinned. rate_limit_reset is rewritten from the x-codex-* headers on
		// every response, so a past value means the window closed.
		const FIVE_HOUR = 5 * 60 * 60 * 1000;

		it("stops treating the session as active and re-selects by utilization", () => {
			const now = Date.now();

			// Rolled over 2s ago, but only 1h into the local 5h session.
			const rolledOver = makeAccount({
				id: "codex-rolled",
				name: "codex-rolled",
				provider: "codex",
				session_start: now - 60 * 60 * 1000,
				session_request_count: 40,
				rate_limit_reset: now - 2000,
			});
			const fresh = makeAccount({
				id: "codex-fresh",
				name: "codex-fresh",
				provider: "codex",
			});
			mockStore.setUtilization("codex-rolled", 90);
			mockStore.setUtilization("codex-fresh", 10);

			const result = strategy.select([rolledOver, fresh], meta);

			expect(result[0]).toBe(fresh);
			expect(mockStore.getResetCall("codex-fresh")).toBeDefined();
		});

		it("resets the session when the rolled-over account is the only one", () => {
			const now = Date.now();
			const sessionStart = now - 60 * 60 * 1000;
			const account = makeAccount({
				id: "codex-only",
				name: "codex-only",
				provider: "codex",
				session_start: sessionStart,
				session_request_count: 40,
				rate_limit_reset: now - 2000,
			});

			const result = strategy.select([account], meta);

			expect(result[0]).toBe(account);
			expect(mockStore.getResetCall(account.id)).toBeDefined();
			expect(account.session_start).toBeGreaterThan(sessionStart);
			expect(account.session_request_count).toBe(0);
		});

		it("keeps the session while the reported window is still open", () => {
			const now = Date.now();
			const sessionStart = now - 60 * 60 * 1000;
			const account = makeAccount({
				id: "codex-open",
				name: "codex-open",
				provider: "codex",
				session_start: sessionStart,
				session_request_count: 40,
				rate_limit_reset: now + 60 * 60 * 1000,
			});

			const result = strategy.select([account], meta);

			expect(result[0]).toBe(account);
			expect(mockStore.getResetCall(account.id)).toBeUndefined();
			expect(account.session_start).toBe(sessionStart);
			expect(account.session_request_count).toBe(40);
		});

		it("ignores a reset older than session_start (stale telemetry, not a rollover)", () => {
			const now = Date.now();
			const sessionStart = now - 60 * 60 * 1000;
			const account = makeAccount({
				id: "codex-stale",
				name: "codex-stale",
				provider: "codex",
				session_start: sessionStart,
				session_request_count: 40,
				// Boundary from a window that had already closed when the
				// session began — carries no information about the current one.
				rate_limit_reset: now - 3 * 60 * 60 * 1000,
			});

			const result = strategy.select([account], meta);

			expect(result[0]).toBe(account);
			expect(mockStore.getResetCall(account.id)).toBeUndefined();
			expect(account.session_start).toBe(sessionStart);
			expect(account.session_request_count).toBe(40);
		});

		it("still expires the codex session on the fixed duration", () => {
			const now = Date.now();
			const sessionStart = now - FIVE_HOUR - 1000;
			const account = makeAccount({
				id: "codex-expired",
				name: "codex-expired",
				provider: "codex",
				session_start: sessionStart,
				session_request_count: 40,
				rate_limit_reset: now + 60 * 60 * 1000,
			});

			strategy.select([account], meta);

			expect(mockStore.getResetCall(account.id)).toBeDefined();
			expect(account.session_start).toBeGreaterThan(sessionStart);
		});

		it("does not apply to zai, whose rate_limit_reset only appears on a 429", () => {
			const now = Date.now();
			const sessionStart = now - 60 * 60 * 1000;
			const account = makeAccount({
				id: "zai-session",
				name: "zai-session",
				provider: "zai",
				session_start: sessionStart,
				session_request_count: 40,
				rate_limit_reset: now - 2000,
			});

			const result = strategy.select([account], meta);

			expect(result[0]).toBe(account);
			expect(mockStore.getResetCall(account.id)).toBeUndefined();
			expect(account.session_start).toBe(sessionStart);
			expect(account.session_request_count).toBe(40);
		});
	});

	describe("peek auto-unpause parity with select", () => {
		// These mirror the auto-unpause path inside select(): a paused
		// auto-fallback account with safe pause_reason and an elapsed
		// rate_limit_reset window must surface as the would-be Primary
		// in peek() too, otherwise the dashboard flags the wrong account.
		it("returns the paused-but-auto-unpausable account that select() picks", () => {
			const past = Date.now() - 60_000;
			const paused = makeAccount({
				id: "p0-paused",
				priority: 0,
				paused: true,
				pause_reason: null,
				auto_fallback_enabled: true,
				rate_limit_reset: past,
			});
			const ready = makeAccount({ id: "p1-ready", priority: 1 });

			expect(strategy.peek([paused, ready])).toBe("p0-paused");
			// And select() agrees.
			const selected = strategy.select([paused, ready], meta);
			expect(selected[0]?.id).toBe("p0-paused");
		});

		it("does NOT consider manually-paused accounts", () => {
			const past = Date.now() - 60_000;
			const paused = makeAccount({
				id: "p0-manual",
				priority: 0,
				paused: true,
				pause_reason: "manual",
				auto_fallback_enabled: true,
				rate_limit_reset: past,
			});
			const ready = makeAccount({ id: "p1-ready", priority: 1 });
			expect(strategy.peek([paused, ready])).toBe("p1-ready");
		});

		it("peek does not mutate paused state or call resumeAccount", () => {
			const past = Date.now() - 60_000;
			const paused = makeAccount({
				id: "p0",
				paused: true,
				pause_reason: "overage",
				auto_fallback_enabled: true,
				rate_limit_reset: past,
			});
			strategy.peek([paused]);
			expect(paused.paused).toBe(true);
			expect(mockStore.resumeCalls).toEqual([]);
		});
	});

	it("anchors a new session at the request's start timestamp, not selection time", () => {
		const requestStartedAt = Date.now() - 5_000;
		const account = makeAccount({
			id: "session-boundary",
			name: "session-boundary",
			session_start: null,
		});

		strategy.select([account], { ...meta, timestamp: requestStartedAt });

		const resetCall = mockStore.getResetCall(account.id);
		expect(resetCall?.timestamp).toBe(requestStartedAt);
		expect(account.session_start).toBe(requestStartedAt);
	});
});
