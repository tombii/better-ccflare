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
 *
 * A no-header success on an account that already has a stored reset value is
 * the same loop from the other side: an unchanged past value keeps passing
 * resetTimeHasPassed and an unchanged future value keeps looking newer than the
 * probe time. The no-header marker suppresses both, allows the single probe the
 * rollover owes, and is dropped when a probe does report a reset time.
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
		sendDummyMessage(row: AccountRow): Promise<boolean>;
		lastHolidayRefreshAt: number;
		lastRefreshResetTime: Map<string, number>;
		lastRefreshWithoutReset: Map<
			string,
			{ resetAt: number | null; at: number }
		>;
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

function jsonResponse(
	status: number,
	headers: Record<string, string> = {},
): Response {
	return new Response(
		JSON.stringify({ content: [{ type: "text", text: "ok" }] }),
		{
			status,
			headers: { "content-type": "application/json", ...headers },
		},
	);
}

describe("AutoRefreshScheduler — no reset header with a stored reset value", () => {
	it("suppresses re-probes after a probe when the stored reset is already past", async () => {
		const rateLimitReset = Date.now() - 60_000;
		const account = makeZaiAccount({ rate_limit_reset: rateLimitReset });
		const scheduler = await makeScheduler(makeDb(account));
		globalThis.fetch = mock(async () =>
			jsonResponse(200),
		) as unknown as typeof fetch;

		expect(await scheduler.sendDummyMessage(account)).toBe(true);
		expect(scheduler.lastRefreshWithoutReset.get(account.id)).toEqual({
			resetAt: rateLimitReset,
			at: expect.any(Number),
		});

		// The unchanged past value used to hit resetTimeHasPassed on every tick.
		expect(scheduler.shouldRefreshAccount(account, Date.now())).toBe(false);
	});

	it("suppresses before a future stored reset, allows one probe once it passes, then suppresses again", async () => {
		const resetAt = Date.now() + 60_000;
		const account = makeZaiAccount({ rate_limit_reset: resetAt });
		const scheduler = await makeScheduler(makeDb(account));
		globalThis.fetch = mock(async () =>
			jsonResponse(200),
		) as unknown as typeof fetch;

		expect(await scheduler.sendDummyMessage(account)).toBe(true);

		expect(scheduler.shouldRefreshAccount(account, Date.now())).toBe(false);
		expect(scheduler.shouldRefreshAccount(account, resetAt - 1)).toBe(false);

		// The stored window rolled over: exactly one probe is allowed.
		expect(scheduler.shouldRefreshAccount(account, resetAt)).toBe(true);

		// That probe ran at resetAt and recorded a fresh marker, so the same
		// unchanged reset value is suppressed again.
		scheduler.lastRefreshWithoutReset.set(account.id, { resetAt, at: resetAt });
		expect(scheduler.shouldRefreshAccount(account, resetAt + 1)).toBe(false);
	});

	it("probes once when normal traffic changes the stored reset value", async () => {
		const account = makeZaiAccount({ rate_limit_reset: Date.now() - 60_000 });
		const scheduler = await makeScheduler(makeDb(account));
		globalThis.fetch = mock(async () =>
			jsonResponse(200),
		) as unknown as typeof fetch;

		await scheduler.sendDummyMessage(account);
		expect(scheduler.shouldRefreshAccount(account, Date.now())).toBe(false);

		// An external response wrote a newer reset time.
		const changed = {
			...account,
			rate_limit_reset: Date.now() + 60 * 60 * 1000,
		};
		expect(scheduler.shouldRefreshAccount(changed, Date.now())).toBe(true);

		// Once probed, the new value is the one being suppressed.
		await scheduler.sendDummyMessage(changed);
		expect(scheduler.shouldRefreshAccount(changed, Date.now())).toBe(false);
	});

	it("clears the no-header record on a probe that reports a reset time", async () => {
		const account = makeZaiAccount({
			id: "acc-codex",
			name: "Codex",
			provider: "codex",
			rate_limit_reset: Date.now() - 60_000,
		});
		const scheduler = await makeScheduler(makeDb(account));
		globalThis.fetch = mock(async () =>
			jsonResponse(200),
		) as unknown as typeof fetch;

		await scheduler.sendDummyMessage(account);
		expect(scheduler.shouldRefreshAccount(account, Date.now())).toBe(false);

		// Codex reports its reset via headers, so this success takes the
		// reset-present path and replaces the no-header record.
		const resetSeconds = Math.floor((Date.now() + 60 * 60 * 1000) / 1000);
		globalThis.fetch = mock(async () =>
			jsonResponse(200, { "x-codex-primary-reset-at": String(resetSeconds) }),
		) as unknown as typeof fetch;
		await scheduler.sendDummyMessage(account);

		expect(scheduler.lastRefreshWithoutReset.has(account.id)).toBe(false);
		// Normal window logic applies again; the stored past reset is eligible.
		expect(scheduler.shouldRefreshAccount(account, Date.now())).toBe(true);
	});
});
