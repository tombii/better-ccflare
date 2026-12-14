/**
 * Regression test: a successful probe that returns no reset header must still
 * record that the account was refreshed, or the account is re-selected on every
 * 60s tick.
 *
 * zai's parseRateLimit returns no resetTime for any non-429 response, so the
 * `if (rateLimitInfo.resetTime)` branch in sendDummyMessage never ran and
 * lastRefreshResetTime stayed empty. shouldRefreshAccount then treated every
 * tick as a first-time refresh, and each probe spent one of the ~500 prompts
 * that the shared auto-refresh pool locks for 24 hours.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { resetAutoRefreshPromptPoolForTests } from "../auto-refresh-prompt-pool";
import type { AutoRefreshScheduler } from "../auto-refresh-scheduler";

type AccountRow = {
	id: string;
	name: string;
	provider: string;
	refresh_token: string;
	access_token: string | null;
	expires_at: number | null;
	rate_limit_reset: number | null;
	custom_endpoint: string | null;
	paused: number;
	auto_pause_on_overage_enabled: number;
	pause_reason: string | null;
};

function makeDb(account: AccountRow) {
	return {
		run: mock(async () => {}),
		query: mock(async (sql: string) => {
			// cleanupTracking: SELECT id FROM accounts WHERE auto_refresh_enabled = 1 ...
			if (sql.includes("SELECT id FROM accounts")) {
				return [{ id: account.id }];
			}
			// The eligibility SELECT carries rate_limit_reset + auto_refresh_enabled.
			if (
				sql.includes("rate_limit_reset") &&
				sql.includes("auto_refresh_enabled")
			) {
				return [account];
			}
			return [];
		}),
	};
}

async function makeScheduler(db: ReturnType<typeof makeDb>) {
	const { AutoRefreshScheduler } = await import("../auto-refresh-scheduler");
	return new AutoRefreshScheduler(
		db as never,
		{
			runtime: { port: 8080, clientId: "test-client" },
			refreshInFlight: new Map(),
		} as never,
	) as AutoRefreshScheduler & {
		checkAndRefresh(): Promise<void>;
		lastHolidayRefreshAt: number;
		lastRefreshResetTime: Map<string, number>;
		shouldRefreshAccount(account: AccountRow, now: number): boolean;
	};
}

function makeZaiAccount(overrides: Partial<AccountRow> = {}): AccountRow {
	return {
		id: "acc-zai",
		name: "ZAI",
		provider: "zai",
		refresh_token: "refresh-token",
		access_token: "access-token",
		expires_at: Date.now() + 3 * 60 * 60 * 1000,
		rate_limit_reset: null,
		custom_endpoint: null,
		paused: 0,
		auto_pause_on_overage_enabled: 0,
		pause_reason: null,
		...overrides,
	};
}

let realFetch: typeof fetch;
let fetchMock: ReturnType<typeof mock>;

beforeEach(() => {
	realFetch = globalThis.fetch;
	resetAutoRefreshPromptPoolForTests();
	// zai's parseRateLimit returns { isRateLimited: false } for any non-429,
	// with no reset header on the response.
	fetchMock = mock(
		async () =>
			new Response(
				JSON.stringify({ content: [{ type: "text", text: "ok" }] }),
				{
					status: 200,
					headers: { "content-type": "application/json" },
				},
			),
	);
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("AutoRefreshScheduler — zai success without a reset header", () => {
	it("does not re-select the account on the next tick after a successful probe", async () => {
		const account = makeZaiAccount();
		const db = makeDb(account);
		const scheduler = await makeScheduler(db);
		// Skip the holiday-calendar network refresh so the only fetch is the probe.
		scheduler.lastHolidayRefreshAt = Date.now();

		await scheduler.checkAndRefresh();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(scheduler.lastRefreshResetTime.get(account.id)).toBeNumber();

		// Next tick: same DB row, still no rate_limit_reset (zai never wrote one).
		await scheduler.checkAndRefresh();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("marks the account refreshed so the eligibility check refuses another probe", async () => {
		const account = makeZaiAccount();
		const db = makeDb(account);
		const scheduler = await makeScheduler(db);

		const result = await (
			scheduler as never as {
				sendDummyMessage(row: AccountRow): Promise<boolean>;
			}
		).sendDummyMessage(account);
		expect(result).toBe(true);

		const markedAt = scheduler.lastRefreshResetTime.get(account.id);
		expect(markedAt).toBeNumber();
		expect(scheduler.shouldRefreshAccount(account, Date.now())).toBe(false);
	});
});
