import { afterEach, describe, expect, it } from "bun:test";
import { setUseExtraUsage } from "@better-ccflare/core";
import type { Account } from "@better-ccflare/types";
import {
	collectWindows,
	createUsageThrottledResponse,
	getAccountUsageThrottleUntil,
	getUsageThrottleStatus,
	getUsageThrottleUntil,
} from "../usage-throttling";

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "acc-1",
		name: "Codex Account",
		provider: "codex",
		api_key: null,
		refresh_token: "refresh-token",
		access_token: "access-token",
		expires_at: null,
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
		auto_pause_on_overage_enabled: false,
		custom_endpoint: null,
		model_mappings: null,
		cross_region_mode: null,
		model_fallbacks: null,
		billing_type: null,
		pause_reason: null,
		refresh_token_issued_at: null,
		...overrides,
	};
}

describe("getUsageThrottleUntil", () => {
	it("returns a future resume time when Codex usage is ahead of the pacing line", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const resetAt = new Date(now + 2 * 60 * 60 * 1000).toISOString();

		const throttleUntil = getUsageThrottleUntil(
			{
				five_hour: { utilization: 80, resets_at: resetAt },
				seven_day: { utilization: 10, resets_at: null },
			},
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
		);

		expect(throttleUntil).not.toBeNull();
		expect(throttleUntil).toBeGreaterThan(now);
	});

	it("does not throttle when usage is below the pacing line", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const resetAt = new Date(now + 30 * 60 * 1000).toISOString();

		const throttleUntil = getUsageThrottleUntil(
			{
				five_hour: { utilization: 10, resets_at: resetAt },
				seven_day: { utilization: 5, resets_at: null },
			},
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
		);

		expect(throttleUntil).toBeNull();
	});

	it("does not double-count anthropic-like usage as Alibaba usage", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const resetAt = now + 2 * 24 * 60 * 60 * 1000;

		const throttleUntil = getUsageThrottleUntil(
			{
				five_hour: {
					utilization: 10,
					resets_at: new Date(now + 30 * 60 * 1000).toISOString(),
				},
				seven_day: {
					utilization: 10,
					resets_at: new Date(now + 6 * 24 * 60 * 60 * 1000).toISOString(),
				},
				weekly: { percentUsed: 95, resetAt },
				monthly: {
					percentUsed: 10,
					resetAt: now + 20 * 24 * 60 * 60 * 1000,
				},
			},
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
		);

		expect(throttleUntil).toBeNull();
	});

	it("can throttle weekly usage independently from the 5-hour window", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const throttleStatus = getUsageThrottleStatus(
			{
				five_hour: {
					utilization: 10,
					resets_at: new Date(now + 30 * 60 * 1000).toISOString(),
				},
				seven_day: {
					utilization: 95,
					resets_at: new Date(now + 2 * 24 * 60 * 60 * 1000).toISOString(),
				},
			},
			{ fiveHourEnabled: false, weeklyEnabled: true },
			now,
		);

		expect(throttleStatus.throttledWindows).toEqual(["seven_day"]);
		expect(throttleStatus.throttleUntil).not.toBeNull();
	});

	it("caps throttleUntil at the window reset when utilization exceeds 100%", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const resetAt = new Date(now + 60 * 60 * 1000).toISOString();

		const throttleUntil = getUsageThrottleUntil(
			{
				five_hour: { utilization: 120, resets_at: resetAt },
				seven_day: { utilization: 10, resets_at: null },
			},
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
		);

		expect(throttleUntil).toBe(new Date(resetAt).getTime());
	});
});

describe("model-aware limits[] throttling (Phase 2a)", () => {
	const NOW = Date.UTC(2026, 3, 28, 12, 0, 0);
	const settings = { fiveHourEnabled: true, weeklyEnabled: true };
	// A weekly window that started ~1h ago -> any utilization is over the pacing line.
	const weekReset = new Date(
		NOW + 7 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000,
	).toISOString();

	const scoped = (percent: number, displayName = "Fable") =>
		({
			limits: [
				{
					kind: "weekly_scoped",
					percent,
					resets_at: weekReset,
					scope: {
						model: { id: null, display_name: displayName },
						surface: null,
					},
				},
			],
		}) as never;

	it("reads weekly_scoped from limits[] and throttles it (scopedMode 'all')", () => {
		const status = getUsageThrottleStatus(scoped(50), settings, NOW, {
			scopedMode: "all",
		});
		expect(status.throttledWindows).toContain("seven_day_fable");
		expect(status.throttleUntil).not.toBeNull();
	});

	it("throttles a scoped Fable cap only for the matching request family (match mode)", () => {
		expect(
			getUsageThrottleUntil(scoped(50), settings, NOW, {
				requestModel: "claude-fable-5",
				scopedMode: "match",
			}),
		).not.toBeNull();
		// An Opus request over the same account is NOT throttled by the Fable cap.
		expect(
			getUsageThrottleUntil(scoped(50), settings, NOW, {
				requestModel: "claude-opus-4-8",
				scopedMode: "match",
			}),
		).toBeNull();
	});

	it("skips scoped windows when the request model is unknown/combo (null) in match mode", () => {
		expect(
			getUsageThrottleUntil(scoped(50), settings, NOW, {
				requestModel: null,
				scopedMode: "match",
			}),
		).toBeNull();
	});

	it("throttles weekly_all regardless of the request model", () => {
		const data = {
			limits: [
				{ kind: "weekly_all", percent: 50, resets_at: weekReset, scope: null },
			],
		} as never;
		expect(
			getUsageThrottleUntil(data, settings, NOW, {
				requestModel: "claude-opus-4-8",
				scopedMode: "match",
			}),
		).not.toBeNull();
	});

	it("throttles a dynamic seven_day_<slug> window (isWindowThrottlingEnabled default)", () => {
		const status = getUsageThrottleStatus(
			scoped(50, "Fable 4.5"),
			settings,
			NOW,
			{ scopedMode: "all" },
		);
		expect(status.throttledWindows).toContain("seven_day_fable_4_5");
	});

	it("prefers limits[] for the windows it carries (weekly_all -> seven_day)", () => {
		const data = {
			five_hour: { utilization: 5, resets_at: weekReset },
			seven_day: { utilization: 5, resets_at: weekReset },
			limits: [
				{ kind: "weekly_all", percent: 50, resets_at: weekReset, scope: null },
			],
		} as never;
		const status = getUsageThrottleStatus(data, settings, NOW, {
			scopedMode: "all",
		});
		// seven_day comes from the limits[] weekly_all (50%, over pace).
		expect(status.throttledWindows).toContain("seven_day");
		// the low flat five_hour (5%) is below pace, so it is not throttled.
		expect(status.throttledWindows).not.toContain("five_hour");
	});
});

describe("review fixes (codex/grok/fable)", () => {
	const NOW = Date.UTC(2026, 3, 28, 12, 0, 0);
	const settings = { fiveHourEnabled: true, weeklyEnabled: true };
	const weekReset = new Date(
		NOW + 7 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000,
	).toISOString();
	const fiveReset = new Date(
		NOW + 5 * 60 * 60 * 1000 - 60 * 60 * 1000,
	).toISOString();

	it("falls back to flat windows when limits[] is present but empty", () => {
		const data = {
			limits: [],
			five_hour: { utilization: 50, resets_at: fiveReset },
			seven_day: { utilization: 50, resets_at: weekReset },
		} as never;
		const status = getUsageThrottleStatus(data, settings, NOW, {
			scopedMode: "all",
		});
		expect(status.throttledWindows).toContain("five_hour");
	});

	it("falls back to flat windows when every limits[] entry has null percent", () => {
		const data = {
			limits: [
				{ kind: "session", percent: null, resets_at: fiveReset, scope: null },
				{
					kind: "weekly_all",
					percent: null,
					resets_at: weekReset,
					scope: null,
				},
			],
			five_hour: { utilization: 50, resets_at: fiveReset },
			seven_day: { utilization: 50, resets_at: weekReset },
		} as never;
		const status = getUsageThrottleStatus(data, settings, NOW, {
			scopedMode: "all",
		});
		expect(status.throttledWindows).toContain("five_hour");
	});

	it("does NOT throttle a scoped cap with an unmapped model family in match mode", () => {
		// "Mystery" contains no fable/opus/sonnet/haiku -> modelFamily undefined.
		const data = {
			limits: [
				{
					kind: "weekly_scoped",
					percent: 50,
					resets_at: weekReset,
					scope: {
						model: { id: null, display_name: "Mystery" },
						surface: null,
					},
				},
			],
		} as never;
		// match mode with any model -> scoped skipped (cannot attribute) -> no throttle.
		expect(
			getUsageThrottleUntil(data, settings, NOW, {
				requestModel: "claude-opus-4-8",
				scopedMode: "match",
			}),
		).toBeNull();
		// all mode (display) still surfaces the cap.
		expect(
			getUsageThrottleStatus(data, settings, NOW, { scopedMode: "all" })
				.throttledWindows,
		).toContain("seven_day_mystery");
	});

	it("does not double-count five_hour when limits[] session and flat five_hour both exist", () => {
		const data = {
			five_hour: { utilization: 90, resets_at: fiveReset },
			limits: [
				{ kind: "session", percent: 90, resets_at: fiveReset, scope: null },
			],
		} as never;
		const status = getUsageThrottleStatus(data, settings, NOW, {
			scopedMode: "all",
		});
		// five_hour comes from the limits[] session; the flat five_hour is NOT re-added.
		expect(
			status.throttledWindows.filter((w) => w === "five_hour"),
		).toHaveLength(1);
	});

	it("still evaluates the flat account cap when limits[] carries only a scoped row (Greptile hybrid)", () => {
		// limits[] has ONLY a per-model Fable cap; the flat five_hour account cap is
		// exhausted and NOT represented in limits[].
		const data = {
			five_hour: { utilization: 95, resets_at: fiveReset },
			limits: [
				{
					kind: "weekly_scoped",
					percent: 50,
					resets_at: weekReset,
					scope: { model: { id: null, display_name: "Fable" }, surface: null },
				},
			],
		} as never;
		// A Sonnet request: the Fable scoped cap is skipped (family mismatch), but
		// the exhausted flat five_hour ACCOUNT cap must still throttle.
		expect(
			getUsageThrottleUntil(data, settings, NOW, {
				requestModel: "claude-sonnet-4-5",
				scopedMode: "match",
			}),
		).not.toBeNull();
	});
});

describe("createUsageThrottledResponse", () => {
	it("returns HTTP 529 with Retry-After and an Anthropic-style overload body", async () => {
		const response = createUsageThrottledResponse([
			makeAccount({ name: "Codex A" }),
			makeAccount({ id: "acc-2", name: "Codex B" }),
		]);

		expect(response.status).toBe(529);
		expect(response.headers.get("Retry-After")).toBe("60");

		const body = (await response.json()) as {
			type: string;
			error: { type: string; message: string };
		};
		expect(body.type).toBe("error");
		expect(body.error.type).toBe("overloaded_error");
		expect(body.error.message).toContain("Codex A");
		expect(body.error.message).toContain("Codex B");
	});
});

describe("collectWindows with a single flat window", () => {
	it("collects seven_day from a Codex payload that has no five_hour key", () => {
		// parseCodexUsageHeaders omits a window the upstream did not report, so a
		// Pro account's payload is { seven_day } alone. It must still throttle.
		const resetsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
		const windows = collectWindows({
			seven_day: { utilization: 100, resets_at: resetsAt.toISOString() },
		} as never);

		expect(windows).toHaveLength(1);
		expect(windows[0].window).toBe("seven_day");
		expect(windows[0].utilization).toBe(100);
		expect(windows[0].resetAtMs).toBe(resetsAt.getTime());
	});

	it("collects five_hour from a payload that has no seven_day key", () => {
		const resetsAt = new Date(Date.now() + 60 * 60 * 1000);
		const windows = collectWindows({
			five_hour: { utilization: 50, resets_at: resetsAt.toISOString() },
		} as never);

		expect(windows.map((w) => w.window)).toEqual(["five_hour"]);
	});

	it("still routes an Alibaba Coding Plan payload (five_hour without seven_day) to the Alibaba branch", () => {
		const now = Date.now();
		const windows = collectWindows({
			five_hour: {
				used: 10,
				total: 100,
				percentUsed: 10,
				resetAt: now + 60_000,
			},
			weekly: {
				used: 95,
				total: 100,
				percentUsed: 95,
				resetAt: now + 3 * 24 * 60 * 60 * 1000,
			},
			monthly: {
				used: 50,
				total: 100,
				percentUsed: 50,
				resetAt: now + 20 * 24 * 60 * 60 * 1000,
			},
			planName: "Coding Plan Lite",
			status: "VALID",
			remainingDays: 20,
		} as never);

		expect(windows.map((w) => w.window)).toEqual([
			"five_hour",
			"weekly",
			"monthly",
		]);
		expect(windows.find((w) => w.window === "weekly")?.utilization).toBe(95);
	});
});

describe("collectWindows with a malformed limits[] row", () => {
	// A session/weekly_all row can carry a numeric percent but no usable resets_at,
	// so pushWindow drops it (NaN reset). It must not then claim the window was
	// supplied, or an exhausted flat account cap is never evaluated.
	const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
	const scopedRow = {
		kind: "weekly_scoped",
		percent: 10,
		resets_at: future,
		scope: { model: { display_name: "Opus 4" } },
	};

	it("still reads an exhausted flat five_hour when the session row is unusable", () => {
		const windows = collectWindows({
			limits: [{ kind: "session", percent: 40, resets_at: null }, scopedRow],
			five_hour: { utilization: 100, resets_at: future },
		} as never);

		const fiveHour = windows.filter((w) => w.window === "five_hour");
		expect(fiveHour).toHaveLength(1);
		expect(fiveHour[0].utilization).toBe(100);
	});

	it("still reads an exhausted flat seven_day when the weekly_all row is unusable", () => {
		const windows = collectWindows({
			limits: [{ kind: "weekly_all", percent: 40, resets_at: null }, scopedRow],
			seven_day: { utilization: 100, resets_at: future },
		} as never);

		const sevenDay = windows.filter((w) => w.window === "seven_day");
		expect(sevenDay).toHaveLength(1);
		expect(sevenDay[0].utilization).toBe(100);
	});

	it("does not double-add five_hour when the limits[] session row is valid", () => {
		const windows = collectWindows({
			limits: [{ kind: "session", percent: 40, resets_at: future }, scopedRow],
			five_hour: { utilization: 100, resets_at: future },
		} as never);

		const fiveHour = windows.filter((w) => w.window === "five_hour");
		expect(fiveHour).toHaveLength(1);
		expect(fiveHour[0].utilization).toBe(40);
	});
});

describe("usage throttling with extra usage", () => {
	const now = Date.UTC(2026, 3, 28, 12, 0, 0);
	const resetAt = new Date(now + 2 * 60 * 60 * 1000).toISOString();
	const settings = { fiveHourEnabled: true, weeklyEnabled: true };
	const spent = {
		five_hour: { utilization: 100, resets_at: resetAt },
		seven_day: { utilization: 10, resets_at: null },
	};

	afterEach(() => {
		setUseExtraUsage(false);
	});

	it("still paces a spent window back to its reset without extra usage", () => {
		expect(getUsageThrottleUntil(spent, settings, now)).toBe(
			new Date(resetAt).getTime(),
		);
	});

	it("does not throttle a spent window that extra usage is serving", () => {
		const status = getUsageThrottleStatus(spent, settings, now, {
			extraUsageAvailable: true,
		});
		expect(status.throttleUntil).toBeNull();
		expect(status.throttledWindows).toEqual([]);
	});

	it("keeps pacing a window that is over pace but not spent", () => {
		const overPace = {
			five_hour: { utilization: 80, resets_at: resetAt },
			seven_day: { utilization: 10, resets_at: null },
		};
		expect(
			getUsageThrottleUntil(overPace, settings, now, {
				extraUsageAvailable: true,
			}),
		).not.toBeNull();
	});

	describe("getAccountUsageThrottleUntil — the routing decision", () => {
		const codexWithCredits = {
			...spent,
			credits: { has_credits: true, unlimited: false, balance: "5" },
		};

		it("throttles a spent Codex account while the switch is off", () => {
			expect(
				getAccountUsageThrottleUntil("codex", codexWithCredits, settings, now),
			).toBe(new Date(resetAt).getTime());
		});

		it("lets a spent Codex account with credits through once the switch is on", () => {
			setUseExtraUsage(true);
			expect(
				getAccountUsageThrottleUntil("codex", codexWithCredits, settings, now),
			).toBeNull();
		});

		it("still throttles a spent account that has no credits, switch on", () => {
			setUseExtraUsage(true);
			expect(
				getAccountUsageThrottleUntil(
					"codex",
					{
						...spent,
						credits: { has_credits: false, unlimited: false, balance: "0" },
					},
					settings,
					now,
				),
			).toBe(new Date(resetAt).getTime());
		});
	});
});
