/*
 * Copyright (c) 2026 Gili Tzabari. All rights reserved.
 *
 * Licensed under the CAT Commercial License.
 * See LICENSE.md in the project root for license terms.
 */

import { describe, expect, it } from "bun:test";
import type {
	AnthropicUsageData,
	MinimaxUsageData,
} from "@better-ccflare/types";
import { renderToStaticMarkup } from "react-dom/server";
import { RateLimitProgress } from "./RateLimitProgress";

describe("RateLimitProgress", () => {
	it("shows the throttling message for Zai tokens_limit windows", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(Date.now() + 60 * 60 * 1000).toISOString()}
				usageUtilization={92}
				usageWindow="tokens_limit"
				usageData={{
					tokens_limit: {
						used: 92,
						remaining: 8,
						percentage: 92,
						resetAt: Date.now() + 60 * 60 * 1000,
						type: "tokens_limit",
					},
					time_limit: null,
				}}
				usageThrottledUntil={Date.now() + 10 * 60 * 1000}
				usageThrottledWindows={["tokens_limit"]}
				provider="zai"
				showWeekly
			/>,
		);

		expect(html).toContain(
			"Usage throttling enabled; requests are being delayed",
		);
		expect(html).toContain("Usage (5-hour)");
	});

	it("renders both zai token windows, not just the last one parsed", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				usageUtilization={2}
				usageWindow="seven_day"
				usageData={{
					tokens_limit: {
						used: 1,
						remaining: 99,
						percentage: 1,
						resetAt: Date.now() + 4 * 60 * 60 * 1000,
						type: "tokens_limit",
					},
					tokens_limit_weekly: {
						used: 2,
						remaining: 98,
						percentage: 2,
						resetAt: Date.now() + 6 * 24 * 60 * 60 * 1000,
						type: "tokens_limit_weekly",
					},
					time_limit: {
						used: 0,
						remaining: 1000,
						percentage: 0,
						resetAt: Date.now() + 26 * 24 * 60 * 60 * 1000,
						type: "time_limit",
					},
				}}
				provider="zai"
				showWeekly
			/>,
		);

		expect(html).toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
		expect(html).toContain("Usage (Time Quota)");
	});

	it("renders a generic seven_day_fable tier as 'Fable (Weekly)' with a 0% bar", () => {
		const reset = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(Date.now() + 60 * 60 * 1000).toISOString()}
				usageUtilization={10}
				usageWindow="five_hour"
				usageData={{
					five_hour: { utilization: 10, resets_at: reset },
					seven_day: { utilization: 20, resets_at: reset },
					seven_day_fable: { utilization: 0, resets_at: reset },
				}}
				provider="anthropic"
				showWeekly
			/>,
		);

		// Generic labelling: the new tier is shown without any per-tier hardcoding.
		expect(html).toContain("Usage (Fable (Weekly))");
		// utilization: 0 is a valid value — shows "0%", not "N/A".
		expect(html).toContain("0%");
		expect(html).not.toContain("N/A");
	});

	it("renders per-model weekly caps from the limits[] array (Fable red + binding)", () => {
		const reset = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(Date.now() + 60 * 60 * 1000).toISOString()}
				usageUtilization={100}
				usageWindow="seven_day"
				usageData={{
					limits: [
						{
							kind: "session",
							group: "session",
							percent: 32,
							severity: "normal",
							resets_at: reset,
							scope: null,
							is_active: false,
						},
						{
							kind: "weekly_all",
							group: "weekly",
							percent: 92,
							severity: "critical",
							resets_at: reset,
							scope: null,
							is_active: false,
						},
						{
							kind: "weekly_scoped",
							group: "weekly",
							percent: 100,
							severity: "critical",
							resets_at: reset,
							scope: {
								model: { id: null, display_name: "Fable" },
								surface: null,
							},
							is_active: true,
						},
					],
				}}
				provider="anthropic"
				showWeekly
			/>,
		);
		// limits[] rows use the explicit label directly (no "Usage (" wrapper).
		expect(html).toContain("Fable (Weekly)");
		expect(html).toContain("100%");
		// severity critical -> red indicator; is_active -> "binding" marker.
		expect(html).toContain("bg-red-500");
		expect(html).toContain("binding");
		// Session / Weekly group headers.
		expect(html).toContain("Session");
		expect(html).toContain("Weekly");
	});

	it("renders five_hour as 5-hour with N/A when its object has utilization: null", () => {
		const reset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={reset}
				usageUtilization={88}
				usageWindow="five_hour"
				usageData={{
					// Present object with null utilization must still render as 5-hour,
					// and the usageUtilization fallback (88) must NOT leak in.
					five_hour: { utilization: null, resets_at: reset },
					seven_day: { utilization: 20, resets_at: reset },
				}}
				provider="anthropic"
				showWeekly
			/>,
		);

		expect(html).toContain("Usage (5-hour)");
		expect(html).toContain("N/A");
		expect(html).not.toContain("88%");
	});

	it("does not display a throttled-until time past reset for over-100% usage", () => {
		const now = Date.now();
		const resetAt = now + 30 * 1000;
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(resetAt).toISOString()}
				usageUtilization={120}
				usageWindow="five_hour"
				usageData={
					{
						five_hour: {
							utilization: 120,
							resets_at: new Date(resetAt).toISOString(),
						},
					} satisfies AnthropicUsageData
				}
				usageThrottledUntil={resetAt}
				usageThrottledWindows={["five_hour"]}
				provider="codex"
				showWeekly
			/>,
		);

		expect(html).toContain(
			"Usage throttling enabled; requests are being delayed",
		);
		expect(html).not.toContain("Until");
		expect(html).toContain("Less than 1 minute");
	});

	it("does not color the time-based fallback bar from elapsed time (m4)", () => {
		// A provider with no usage data hits the time-based else branch, where the
		// bar percentage is ELAPSED TIME, not usage — it must not turn amber/red.
		const now = Date.now();
		// ~98% elapsed of the 5-hour display window.
		const reset = new Date(now + 5 * 60 * 1000).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={reset}
				provider="openai-compatible"
				showWeekly
			/>,
		);
		expect(html).not.toContain("bg-amber-500");
		expect(html).not.toContain("bg-red-500");
	});

	it("uses the model label (not the window slug) in the scoped-row tooltip (n2)", () => {
		const reset = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(Date.now() + 60 * 60 * 1000).toISOString()}
				usageUtilization={50}
				usageWindow="seven_day"
				usageData={{
					limits: [
						{
							kind: "weekly_scoped",
							group: "weekly",
							percent: 50,
							severity: "normal",
							resets_at: reset,
							scope: {
								model: { id: null, display_name: "Fable 4.5" },
								surface: null,
							},
							is_active: false,
						},
					],
				}}
				provider="anthropic"
				showWeekly
			/>,
		);
		// Tooltip renders `${label} usage` — must use the human label, not the
		// slugified window key ("Fable_4_5 …").
		expect(html).toContain("Fable 4.5 (Weekly) usage");
	});

	it("renders a real Session group-header element for limits[] rows (n5)", () => {
		const reset = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(Date.now() + 60 * 60 * 1000).toISOString()}
				usageUtilization={30}
				usageWindow="five_hour"
				usageData={{
					limits: [
						{
							kind: "session",
							group: "session",
							percent: 30,
							severity: "normal",
							resets_at: reset,
							scope: null,
							is_active: false,
						},
						{
							kind: "weekly_all",
							group: "weekly",
							percent: 40,
							severity: "normal",
							resets_at: reset,
							scope: null,
							is_active: false,
						},
					],
				}}
				provider="anthropic"
				showWeekly
			/>,
		);
		// The group header is its own element (ends in </div>), distinct from the
		// row labels which are <span>s — pins the header markup, not just the text.
		expect(html).toContain(">Session</div>");
	});

	// Regression: MiniMax Token Plan emits normalized `{ utilization, resetAt }`
	// windows under `five_hour` and `seven_day` (canonical names from
	// minimax-usage-fetcher.ts). The legacy Anthropic collector requires
	// snake_case `resets_at`, so without the dedicated MiniMax branch the 7d
	// row collapses to a single most-restrictive fallback (max of 5h/7d) — the
	// bug that hid per-window usage in production. See:
	// https://github.com/zenprocess/better-ccflare for the operator-reported
	// dashboard dead-branch class.
	it("renders MiniMax five_hour and seven_day as separate windows from each window's own utilization", () => {
		const fiveHourReset = Date.now() + 5 * 60 * 60 * 1000;
		const sevenDayReset = Date.now() + 5 * 24 * 60 * 60 * 1000;
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(fiveHourReset).toISOString()}
				usageUtilization={50}
				usageWindow="seven_day"
				usageData={
					{
						five_hour: {
							utilization: 25,
							remainingPercent: 75,
							resetAt: fiveHourReset,
							intervalMs: 5 * 60 * 60 * 1000,
						},
						seven_day: {
							utilization: 90,
							remainingPercent: 10,
							resetAt: sevenDayReset,
							intervalMs: 7 * 24 * 60 * 60 * 1000,
						},
					} satisfies MinimaxUsageData
				}
				provider="minimax"
				showWeekly
			/>,
		);
		// Both windows render as clearly labelled rows.
		expect(html).toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
		// Each window's own utilization surfaces — 25% for 5h (free), 90% for 7d
		// (almost exhausted). The top-level usageUtilization (50, from the
		// max-of-windows fallback) MUST NOT leak into the rendered bars.
		expect(html).toContain("25%");
		expect(html).toContain("90%");
		expect(html).not.toContain("50%");
		// No N/A placeholder — both windows have a real utilization and resetAt.
		expect(html).not.toContain("N/A");
	});

	it("skips the MiniMax 7-day row entirely when seven_day is null", () => {
		const fiveHourReset = Date.now() + 5 * 60 * 60 * 1000;
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(fiveHourReset).toISOString()}
				usageUtilization={25}
				usageWindow="five_hour"
				usageData={
					{
						five_hour: {
							utilization: 25,
							remainingPercent: 75,
							resetAt: fiveHourReset,
							intervalMs: 5 * 60 * 60 * 1000,
						},
						seven_day: null,
					} satisfies MinimaxUsageData
				}
				provider="minimax"
				showWeekly
			/>,
		);
		// 5-hour still renders.
		expect(html).toContain("Usage (5-hour)");
		expect(html).toContain("25%");
		// No "Weekly" row, no N/A placeholder.
		expect(html).not.toContain("Usage (Weekly)");
		expect(html).not.toContain("N/A");
	});

	it("does NOT mis-dispatch an Anthropic seven_day payload to the MiniMax branch", () => {
		// Anthropic-style inner windows use snake_case `resets_at` (ISO string),
		// not camelCase `resetAt`. The shape probe on the inner object is what
		// keeps the legacy Anthropic collector reachable for its payloads.
		const fiveHourReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
		const sevenDayReset = new Date(
			Date.now() + 3 * 24 * 60 * 60 * 1000,
		).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={fiveHourReset}
				usageUtilization={10}
				usageWindow="five_hour"
				usageData={{
					five_hour: { utilization: 10, resets_at: fiveHourReset },
					seven_day: { utilization: 20, resets_at: sevenDayReset },
				}}
				provider="anthropic"
				showWeekly
			/>,
		);
		// Anthropic render path emits the legacy "Usage (5-hour)" / "Usage (Weekly)"
		// labels with the inner `resets_at` values — MiniMax branch is unreachable.
		expect(html).toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
		expect(html).toContain("10%");
		expect(html).toContain("20%");
	});

	it("projects end-of-window usage instead of unbounded headroom when under pace", () => {
		const fiveHourReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
		// Halfway through a 7-day window, 12% used -> on pace for 24% at reset.
		const sevenDayReset = new Date(
			Date.now() + 3.5 * 24 * 60 * 60 * 1000,
		).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={fiveHourReset}
				usageUtilization={12}
				usageWindow="seven_day"
				usageData={{
					five_hour: { utilization: 0, resets_at: fiveHourReset },
					seven_day: { utilization: 12, resets_at: sevenDayReset },
				}}
				provider="anthropic"
				showWeekly
			/>,
		);
		expect(html).toContain("On pace for ~24% at reset");
		expect(html).not.toContain("before exhaustion");
	});

	// -------------------------------------------------------------------------
	// Codex: OpenAI removed the 5-hour window on 2026-07-12 and restored it for
	// Plus accounts on 2026-08-25 (Pro stays weekly-only). The 5-hour row is
	// shown only when the account really reported one — a number AND a reset.
	// An unknown window (null) or a reset-less percentage stays hidden, so a
	// Pro account never shows a fabricated 0% and never the elapsed-time bar.
	// The weekly row is permanent.
	// -------------------------------------------------------------------------

	it("shows the Codex 5-hour row when the account reports a real one", () => {
		const fiveHourReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
		const sevenDayReset = new Date(
			Date.now() + 3 * 24 * 60 * 60 * 1000,
		).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={fiveHourReset}
				usageUtilization={63}
				usageWindow="seven_day"
				usageData={{
					five_hour: { utilization: 10, resets_at: fiveHourReset },
					seven_day: { utilization: 63, resets_at: sevenDayReset },
				}}
				provider="codex"
				showWeekly
			/>,
		);

		expect(html).toContain("Usage (5-hour)");
		expect(html).toContain(">10%<");
		expect(html).toContain("Usage (Weekly)");
		expect(html).toContain(">63%<");
	});

	it("hides the Codex 5-hour row when the window is unknown", () => {
		const sevenDayReset = new Date(
			Date.now() + 3 * 24 * 60 * 60 * 1000,
		).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={sevenDayReset}
				usageUtilization={63}
				usageWindow="seven_day"
				usageData={{
					five_hour: { utilization: null, resets_at: null },
					seven_day: { utilization: 63, resets_at: sevenDayReset },
				}}
				provider="codex"
				showWeekly
			/>,
		);

		expect(html).not.toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
		expect(html).toContain(">63%<");
	});

	it("hides a Codex 5-hour percentage that has no reset (legacy minted zero)", () => {
		// Older caches and snapshots can still carry { utilization: 0, resets_at: null }.
		const sevenDayReset = new Date(
			Date.now() + 3 * 24 * 60 * 60 * 1000,
		).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={sevenDayReset}
				usageUtilization={63}
				usageWindow="seven_day"
				usageData={{
					five_hour: { utilization: 0, resets_at: null },
					seven_day: { utilization: 63, resets_at: sevenDayReset },
				}}
				provider="codex"
				showWeekly
			/>,
		);

		expect(html).not.toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
	});

	it("keeps the same Anthropic payload's 5-hour row for Anthropic", () => {
		// Guard against the filter leaking out of the Codex branch: identical data,
		// different provider, both rows must survive.
		const fiveHourReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={fiveHourReset}
				usageUtilization={10}
				usageWindow="five_hour"
				usageData={{
					five_hour: { utilization: 10, resets_at: fiveHourReset },
					seven_day: { utilization: 63, resets_at: fiveHourReset },
				}}
				provider="anthropic"
				showWeekly
			/>,
		);
		expect(html).toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
	});

	it("renders a permanent weekly row for Codex with no data at all", () => {
		// No resetIso, no usageData: previously the component bailed out and the
		// card showed nothing, which reads as "no limit". Now the weekly window is
		// shown as unavailable.
		const html = renderToStaticMarkup(
			<RateLimitProgress provider="codex" showWeekly />,
		);

		expect(html).toContain("Usage (Weekly)");
		expect(html).toContain("N/A");
		expect(html).toContain("Data unavailable");
		expect(html).not.toContain("Usage (5-hour)");
	});

	it("does not fall back to the elapsed-time bar for Codex when only a reset is known", () => {
		// The time-based fallback is hardcoded to a 5-hour window, so for Codex it
		// drew "how much of the window has passed" as if it were consumption.
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(Date.now() + 5 * 60 * 1000).toISOString()}
				provider="codex"
				showWeekly
			/>,
		);

		expect(html).toContain("Usage (Weekly)");
		expect(html).toContain("N/A");
		expect(html).not.toContain("Rate limit window");
	});

	it("does not resurrect the Codex 5-hour row through the single-window fallback", () => {
		// usageUtilization + usageWindow="five_hour" with no full payload used to
		// take the "most restrictive window" path and print a 5-hour bar.
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(Date.now() + 60 * 60 * 1000).toISOString()}
				usageUtilization={44}
				usageWindow="five_hour"
				provider="codex"
				showWeekly
			/>,
		);

		expect(html).not.toContain("Usage (5-hour)");
		expect(html).not.toContain("44%");
		expect(html).toContain("Usage (Weekly)");
	});

	it("shows only the weekly row for the payload production actually serves", () => {
		// Copied verbatim from GET /api/accounts on 2026-08-16, after a manual
		// refresh: the 5-hour window comes back unknown (its reset had already
		// passed, so the normalizer refuses to claim a percentage) while the weekly
		// window is the real one, at its cap. This is the shape the card is judged
		// on day to day, so it gets its own case rather than a hand-made one.
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso="2026-08-20T18:30:13.000Z"
				usageUtilization={100}
				usageWindow="seven_day"
				usageData={{
					five_hour: { utilization: null, resets_at: null },
					seven_day: {
						utilization: 100,
						resets_at: "2026-08-20T18:30:13.000Z",
					},
				}}
				provider="codex"
				showWeekly
			/>,
		);

		expect(html).not.toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
		expect(html).toContain(">100%<");
	});

	it("still warns about throttling on a window whose row was suppressed", () => {
		// Removing the 5-hour bar must not remove the notice that requests are
		// actually being delayed.
		const throttledUntil = Date.now() + 20 * 60 * 1000;
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={new Date(Date.now() + 60 * 60 * 1000).toISOString()}
				usageUtilization={95}
				usageWindow="five_hour"
				usageThrottledUntil={throttledUntil}
				usageThrottledWindows={["five_hour"]}
				provider="codex"
				showWeekly
			/>,
		);

		expect(html).toContain(
			"Usage throttling enabled; requests are being delayed",
		);
		expect(html).not.toContain("Usage (5-hour)");
	});
});

describe("RateLimitProgress — OpenCode Go windows", () => {
	// The fetcher emits `{ five_hour, seven_day, monthly }`, each a
	// `{ utilization, resets_at }` window (all snake_case, ISO resets). The
	// monthly window is Go's binding cap (100% of the shared pool) and must be
	// rendered alongside the 5-hour and weekly bars, not dropped.
	const reset = (hours: number) =>
		new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();

	const countRows = (html: string) => html.split("Usage (").length - 1;

	it("renders all three windows, including the monthly cap", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={reset(3)}
				usageUtilization={74}
				usageWindow="monthly"
				usageData={
					{
						five_hour: { utilization: 3, resets_at: reset(3) },
						seven_day: { utilization: 19, resets_at: reset(48) },
						monthly: { utilization: 74, resets_at: reset(200) },
					} as never
				}
				provider="opencode-go"
				showWeekly
			/>,
		);

		expect(countRows(html)).toBe(3);
		expect(html).toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
		expect(html).toContain("Usage (Monthly)");
		expect(html).toContain(">3%<");
		expect(html).toContain(">19%<");
		expect(html).toContain(">74%<");
	});

	it("skips a window whose utilization is null", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={reset(3)}
				usageUtilization={74}
				usageWindow="monthly"
				usageData={
					{
						five_hour: { utilization: null, resets_at: null },
						seven_day: { utilization: 19, resets_at: reset(48) },
						monthly: { utilization: 74, resets_at: reset(200) },
					} as never
				}
				provider="opencode-go"
				showWeekly
			/>,
		);

		expect(countRows(html)).toBe(2);
		expect(html).not.toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
		expect(html).toContain("Usage (Monthly)");
	});

	it("still renders the monthly bar (not PayG copy) when its reset is missing", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={reset(3)}
				usageUtilization={74}
				usageWindow="monthly"
				usageData={
					{
						five_hour: { utilization: 3, resets_at: reset(3) },
						seven_day: { utilization: 19, resets_at: reset(48) },
						monthly: { utilization: 74, resets_at: null },
					} as never
				}
				provider="opencode-go"
				showWeekly
			/>,
		);

		expect(html).toContain("Usage (Monthly)");
		expect(html).toContain(">74%<");
		expect(html).not.toContain("PayG");
		expect(html).not.toContain("No subscription");
		expect(html).not.toContain("pay-as-you-go");
	});

	it("keeps an Alibaba Coding Plan payload on the Alibaba branch", () => {
		// Alibaba also has five_hour/weekly/monthly, but its monthly window
		// carries `percentUsed` (no `utilization`) and there is no `seven_day`,
		// so the opencode-go discriminator must not claim it.
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={reset(3)}
				usageUtilization={50}
				usageWindow="monthly"
				usageData={
					{
						five_hour: { percentUsed: 10, resetAt: Date.now() + 3 * 3600e3 },
						weekly: { percentUsed: 30, resetAt: Date.now() + 48 * 3600e3 },
						monthly: { percentUsed: 50, resetAt: Date.now() + 200 * 3600e3 },
					} as never
				}
				provider="alibaba"
				showWeekly
			/>,
		);

		expect(countRows(html)).toBe(3);
		expect(html).toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
		expect(html).toContain("Usage (Monthly)");
		expect(html).toContain(">10%<");
		expect(html).toContain(">30%<");
		expect(html).toContain(">50%<");
	});

	it("keeps a real Anthropic payload on the Anthropic branch (no Monthly row)", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={reset(3)}
				usageUtilization={10}
				usageWindow="five_hour"
				usageData={{
					five_hour: { utilization: 10, resets_at: reset(3) },
					seven_day: { utilization: 20, resets_at: reset(48) },
				}}
				provider="anthropic"
				showWeekly
			/>,
		);

		expect(countRows(html)).toBe(2);
		expect(html).toContain("Usage (5-hour)");
		expect(html).toContain("Usage (Weekly)");
		expect(html).not.toContain("Usage (Monthly)");
	});
});

describe("RateLimitProgress — codex credits vs xAI credits", () => {
	const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();

	it("does not label Codex usage (purchased-credits block) as Grok credits", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				usageUtilization={40}
				usageWindow="five_hour"
				usageData={{
					five_hour: { utilization: 40, resets_at: future },
					seven_day: { utilization: 20, resets_at: future },
					credits: { has_credits: true, unlimited: false, balance: "5" },
				}}
				provider="codex"
				showWeekly
			/>,
		);
		expect(html).not.toContain("Grok credits");
		expect(html).toContain("Usage (5-hour)");
	});

	it("still labels real xAI credits as Grok credits", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				usageUtilization={30}
				usageWindow="credits"
				usageData={{ credits: { utilization: 30, resets_at: future } }}
				provider="xai"
				showWeekly
			/>,
		);
		expect(html).toContain("Grok credits");
	});
});

describe("RateLimitProgress — usage pause threshold marker", () => {
	const anthropicUsage: AnthropicUsageData = {
		five_hour: {
			utilization: 62,
			resets_at: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
		},
		seven_day: {
			utilization: 40,
			resets_at: new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
		},
	};

	it("marks the 5-hour bar at the configured threshold", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				usageUtilization={62}
				usageWindow="five_hour"
				usageData={anthropicUsage}
				provider="anthropic"
				showWeekly
				pauseThresholdFiveHour={80}
				pauseThresholdWeekly={null}
			/>,
		);

		expect(html).toContain("Pause threshold · 80%");
		expect(html).toContain("left:80%");
		// The tooltip says where this window stands against the threshold.
		expect(html).toContain("usage is 62%");
		expect(html).toContain("pauses at 80%");
	});

	it("marks the weekly bar at its own threshold", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				usageUtilization={62}
				usageWindow="five_hour"
				usageData={anthropicUsage}
				provider="anthropic"
				showWeekly
				pauseThresholdFiveHour={null}
				pauseThresholdWeekly={90}
			/>,
		);

		expect(html).toContain("Pause threshold · 90%");
		expect(html).toContain("left:90%");
	});

	it("draws no marker when no threshold is set", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				usageUtilization={62}
				usageWindow="five_hour"
				usageData={anthropicUsage}
				provider="anthropic"
				showWeekly
			/>,
		);

		expect(html).not.toContain("Pause threshold ·");
	});

	it("does not mark per-model weekly caps, which carry no threshold of their own", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				usageUtilization={62}
				usageWindow="five_hour"
				usageData={{
					...anthropicUsage,
					seven_day_opus: {
						utilization: 95,
						resets_at: new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
					},
				}}
				provider="anthropic"
				showWeekly
				pauseThresholdFiveHour={null}
				pauseThresholdWeekly={90}
			/>,
		);

		// Exactly one marker: the all-models weekly bar, not the Opus sub-cap.
		expect(html.split("Pause threshold ·").length - 1).toBe(1);
		expect(html).toContain("Pause threshold · 90%");
	});
});

describe("RateLimitProgress — threshold tooltip wording", () => {
	const usage = {
		five_hour: {
			utilization: 94,
			resets_at: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
		},
	};

	it("says the account is already paused when usage is past the threshold", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				usageUtilization={94}
				usageWindow="five_hour"
				usageData={usage}
				provider="anthropic"
				pauseThresholdFiveHour={90}
			/>,
		);

		expect(html).toContain("past the threshold");
		expect(html).toContain("paused until the window resets");
	});

	it("says where the window stands while it is still below the threshold", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				usageUtilization={20}
				usageWindow="five_hour"
				usageData={{
					five_hour: {
						utilization: 20,
						resets_at: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
					},
				}}
				provider="anthropic"
				pauseThresholdFiveHour={90}
			/>,
		);

		expect(html).toContain("usage is 20%");
		expect(html).not.toContain("past the threshold");
	});

	describe("peak-hours badge", () => {
		const renderBadge = (
			provider: string,
			peakHours?: { active: boolean } | null,
		) =>
			renderToStaticMarkup(
				<RateLimitProgress
					resetIso={new Date(Date.now() + 60 * 60 * 1000).toISOString()}
					usageUtilization={10}
					usageWindow="five_hour"
					provider={provider}
					peakHours={peakHours}
				/>,
			);

		for (const provider of ["zai", "anthropic"]) {
			it(`shows peak and off-peak badges for ${provider}`, () => {
				expect(renderBadge(provider, { active: true })).toContain("Peak hours");
				const off = renderBadge(provider, { active: false });
				expect(off).toContain("Off-peak hours");
				expect(off).not.toContain("Peak hours (");
			});

			it(`hides the badge for ${provider} without peakHours`, () => {
				for (const p of [undefined, null]) {
					const html = renderBadge(provider, p);
					expect(html).not.toContain("Peak hours");
					expect(html).not.toContain("Off-peak");
				}
			});
		}

		it("shows peak and off-peak badges for deepseek (no usage windows)", () => {
			const render = (peakHours?: { active: boolean } | null) =>
				renderToStaticMarkup(
					<RateLimitProgress provider="deepseek" peakHours={peakHours} />,
				);
			expect(render({ active: true })).toMatch(/Peak/);
			expect(render({ active: true })).not.toContain("Off-peak");
			expect(render({ active: false })).toContain("Off-peak");
			expect(render(null)).toBe("");
			expect(render(undefined)).toBe("");
		});

		// TokenHarbor never pauses the account: only the models its own listing
		// marks as peak-priced are skipped, and only during their window. The
		// badge therefore names those models instead of a provider-wide window.
		describe("TokenHarbor (per-model peak pricing)", () => {
			it("names the peak-priced models on the no-usage-data path", () => {
				// TokenHarbor has no usage windows, so the early return is its
				// normal render path — the badge must not be dropped there.
				const html = renderToStaticMarkup(
					<RateLimitProgress
						resetIso={null}
						provider="anthropic-compatible"
						peakHours={{ active: true }}
						peakPricedModels={["deepseek-v4-pro"]}
					/>,
				);
				expect(html).toContain("Peak pricing: deepseek-v4-pro");
			});

			it("never claims the models are skipped", () => {
				// The listing stays cached with the toggle off, and the
				// non-empty-pool fallback can still route to a peak-priced slot,
				// so "skipped" would be a promise the badge cannot keep.
				const html = renderToStaticMarkup(
					<RateLimitProgress
						resetIso={null}
						provider="anthropic-compatible"
						peakHours={{ active: true }}
						peakPricedModels={["deepseek-v4-pro"]}
					/>,
				);
				expect(html).not.toContain("skipped");
				expect(html).not.toContain("Peak hours");
			});

			it("also renders the badge on the main path when usage data exists", () => {
				const html = renderToStaticMarkup(
					<RateLimitProgress
						resetIso={new Date(Date.now() + 60 * 60 * 1000).toISOString()}
						usageUtilization={10}
						usageWindow="five_hour"
						provider="anthropic-compatible"
						peakHours={{ active: true }}
						peakPricedModels={["deepseek-v4-pro", "deepseek-v4.1-flash"]}
					/>,
				);
				expect(html).toContain(
					"Peak pricing: deepseek-v4-pro, deepseek-v4.1-flash",
				);
			});

			it("adds the grace chip when spending remaining quota at peak", () => {
				// Grace means it IS peak, but routing deliberately does not skip
				// the model, so the badge must not claim off-peak pricing.
				const html = renderToStaticMarkup(
					<RateLimitProgress
						resetIso={null}
						provider="anthropic-compatible"
						peakHours={{ active: false, grace: true }}
						peakPricedModels={["deepseek-v4-pro"]}
					/>,
				);
				expect(html).toContain("Peak pricing: deepseek-v4-pro");
				expect(html).toContain("Using up quota before reset");
				expect(html).not.toContain("Off-peak pricing");
			});

			it("says Off-peak pricing when no peak-priced model is inside its window", () => {
				const html = renderToStaticMarkup(
					<RateLimitProgress
						resetIso={null}
						provider="anthropic-compatible"
						peakHours={{ active: false }}
						peakPricedModels={["deepseek-v4-pro"]}
					/>,
				);
				expect(html).toContain("Off-peak pricing");
				expect(html).not.toContain("Peak pricing:");
			});

			it("renders nothing when the account has no listing (peakHours null)", () => {
				const html = renderToStaticMarkup(
					<RateLimitProgress
						resetIso={null}
						provider="anthropic-compatible"
						peakHours={null}
						peakPricedModels={null}
					/>,
				);
				expect(html).toBe("");
			});
		});
	});

	describe("OpenRouter credit balance", () => {
		// Minimal shape the fetcher produces; the component reads these fields
		// off `usageData` and branches on `balanceScope`.
		type CreditData = {
			usageUsd: number;
			limitUsd: number | null;
			remainingUsd: number | null;
			utilizationPercent: number | null;
			balanceScope: "key" | "account" | "unknown";
			resetInterval: string | null;
			resetsAt: string | null;
		};

		const render = (usageData: CreditData) =>
			renderToStaticMarkup(
				<RateLimitProgress
					resetIso={null}
					usageUtilization={usageData.utilizationPercent}
					usageData={usageData as never}
					provider="openrouter"
				/>,
			);

		it("labels a key-scoped budget as a limit and shows the reset time", () => {
			const html = render({
				usageUsd: 25.5,
				limitUsd: 100,
				remainingUsd: 74.5,
				utilizationPercent: 25.5,
				balanceScope: "key",
				resetInterval: "monthly",
				// Deliberately not an exact multiple of a day: the component reads
				// the clock again while rendering, so a reset landing precisely on
				// the 3d boundary rounds down to "2d 23h" whenever even 1ms elapses
				// between this Date.now() and the component's.
				resetsAt: new Date(
					Date.now() + 3 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000,
				).toISOString(),
			});
			expect(html).toContain("OpenRouter key limit");
			expect(html).toContain("$74.50 remaining");
			expect(html).toContain("Resets in 3d");
			// A key-scoped budget is not the account pool.
			expect(html).not.toContain("OpenRouter credits");
		});

		it("falls back to naming the interval when no reset time is given", () => {
			const html = render({
				usageUsd: 25.5,
				limitUsd: 100,
				remainingUsd: 74.5,
				utilizationPercent: 25.5,
				balanceScope: "key",
				resetInterval: "weekly",
				resetsAt: null,
			});
			expect(html).toContain("Resets weekly");
		});

		it("labels the account pool as credits and shows no reset copy", () => {
			// Unlimited key: the account pool is purchased credit with no
			// schedule, so there is nothing to reset.
			const html = render({
				usageUsd: 0.6,
				limitUsd: null,
				remainingUsd: 34.4,
				utilizationPercent: null,
				balanceScope: "account",
				resetInterval: null,
				resetsAt: null,
			});
			expect(html).toContain("OpenRouter credits");
			expect(html).toContain("$34.40 remaining");
			expect(html).not.toContain("Resets");
			expect(html).not.toContain("OpenRouter key limit");
		});

		it("renders Unlimited when neither budget nor credits could be read", () => {
			const html = render({
				usageUsd: 0,
				limitUsd: null,
				remainingUsd: null,
				utilizationPercent: null,
				balanceScope: "unknown",
				resetInterval: null,
				resetsAt: null,
			});
			expect(html).toContain("Unlimited");
			expect(html).not.toContain("No credits");
		});

		it("shows no reset copy for an account pool even if an interval leaks in", () => {
			// Guard: reset copy is gated on key scope, not merely on the fields
			// being present.
			const html = render({
				usageUsd: 0.6,
				limitUsd: null,
				remainingUsd: 34.4,
				utilizationPercent: null,
				balanceScope: "account",
				resetInterval: "monthly",
				resetsAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
			});
			expect(html).not.toContain("Resets");
		});
	});
});

describe("RateLimitProgress — TokenHarbor allowances", () => {
	const reset = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

	const usageData = (overrides: {
		plan_used_pct?: number;
		plan_exhausted?: boolean;
		used_pct?: number;
		exhausted?: boolean;
		plan_name?: string | null;
	}) => ({
		seven_day: { utilization: overrides.plan_used_pct ?? 40, resets_at: reset },
		tokenharbor: {
			plan_name:
				overrides.plan_name === undefined ? "Agent Pass" : overrides.plan_name,
			on_plan: true,
			plan_used_pct: overrides.plan_used_pct ?? 40,
			plan_exhausted: overrides.plan_exhausted ?? false,
			used_pct: overrides.used_pct ?? 90,
			exhausted: overrides.exhausted ?? false,
			activated: true,
			resets_at: reset,
			models: ["deepseek-v4-pro"],
		},
	});

	it("renders the Pass and free-model allowances as two labelled bars", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={reset}
				usageUtilization={40}
				usageWindow="seven_day"
				usageData={usageData({}) as never}
				provider="tokenharbor"
				peakHours={{ active: true }}
				peakPricedModels={["deepseek-v4-pro"]}
				showWeekly
			/>,
		);

		expect(html).toContain("Pass (Agent Pass)");
		expect(html).toContain("Free models");
		expect(html).toContain(">40%<");
		expect(html).toContain(">90%<");
		// The peak-pricing badge stays visible alongside the bars.
		expect(html).toContain("Peak pricing: deepseek-v4-pro");
	});

	it("labels an exhausted allowance as exhausted, not merely full", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={reset}
				usageUtilization={40}
				usageWindow="seven_day"
				usageData={usageData({ used_pct: 100, exhausted: true }) as never}
				provider="tokenharbor"
				showWeekly
			/>,
		);

		expect(html).toContain("exhausted");
		// Spent free models turn the bar red rather than waiting for 100%.
		expect(html).toContain("bg-red-500");
	});

	it("shows the peak badge before any usage data arrives", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				provider="tokenharbor"
				peakHours={{ active: true }}
				peakPricedModels={["deepseek-v4-pro"]}
			/>,
		);

		expect(html).toContain("Peak pricing: deepseek-v4-pro");
	});

	it("renders nothing for a TokenHarbor account with no data and no listing", () => {
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				provider="tokenharbor"
				peakHours={null}
				peakPricedModels={null}
			/>,
		);

		expect(html).toBe("");
	});
});
