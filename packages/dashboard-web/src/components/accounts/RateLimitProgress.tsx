import { computeWindowStartMs, registerUIRefresh } from "@better-ccflare/core";
import {
	type AnthropicUsageData,
	type FullUsageData,
	PROVIDER_NAMES,
	type TokenHarborDashboardUsageData,
} from "@better-ccflare/types";
import { useEffect, useId, useState } from "react";
import { formatRelativeReset } from "../../lib/pool-usage";
import { cn } from "../../lib/utils";
import {
	providerShowsCreditsBalance,
	providerShowsWeeklyUsage,
} from "../../utils/provider-utils";
import { Progress } from "../ui/progress";
import {
	collectAnthropicUsageRows,
	formatWindowName,
	isWeeklyWindow,
	severityColor,
	type UsageDisplay,
} from "./rate-limit-helpers";

interface RateLimitProgressProps {
	resetIso: string | null;
	usageUtilization?: number | null; // Actual utilization from API (0-100)
	usageWindow?: string | null; // Window name (e.g., "five_hour")
	usageData?: FullUsageData | null; // Full usage data from API
	usageRateLimitedUntil?: number | null; // Timestamp (ms) until usage API 429 clears
	usageThrottledUntil?: number | null; // Timestamp (ms) until proactive usage throttling clears
	usageThrottledWindows?: string[]; // Exact usage windows currently being throttled
	provider: string;
	peakHours?: { active: boolean; grace?: boolean } | null; // Server-computed peak state (/api/accounts)
	peakPricedModels?: string[] | null; // TokenHarbor: models the account's listing marks peak-priced
	className?: string;
	showWeekly?: boolean; // Whether to show weekly usage as well
	pauseThresholdFiveHour?: number | null; // Pause at this percent of the 5-hour window; null = off
	pauseThresholdWeekly?: number | null; // Pause at this percent of the all-models weekly window; null = off
}

const WINDOW_MS = 5 * 60 * 60 * 1000; // 5 hours in milliseconds

function computeExpectedPct(
	resetTime: string | null,
	window: string | null,
	now: number,
): number | null {
	if (!resetTime || !window) return null;
	const resetMs = new Date(resetTime).getTime();
	const startMs = computeWindowStartMs(resetMs, window);
	if (startMs === null) return null;
	const durationMs = resetMs - startMs;
	const elapsed = now - startMs;
	return Math.min(100, Math.max(0, (elapsed / durationMs) * 100));
}

/**
 * The pause threshold that applies to one usage row, or null when that row has
 * none.
 *
 * Only the two windows a threshold can be set on are marked: the 5-hour window
 * and the all-models weekly window. Per-model weekly caps (`seven_day_opus` and
 * friends) share the weekly page but not the setting, so marking them would
 * promise a pause that never comes.
 */
/**
 * The sentence under the threshold tooltip's heading: what the marker means,
 * and where this window stands against it right now.
 */
function thresholdTooltipDetail(
	windowLabel: string,
	percentage: number | null | undefined,
	threshold: number,
): string {
	const window = windowLabel.toLowerCase();
	if (percentage === null || percentage === undefined) {
		return `This account pauses when ${window} usage reaches ${threshold}%, and resumes when the window resets.`;
	}
	const current = Math.round(percentage);
	if (current >= threshold) {
		return `${window.charAt(0).toUpperCase()}${window.slice(1)} usage is ${current}% — past the threshold, so this account is paused until the window resets.`;
	}
	return `${window.charAt(0).toUpperCase()}${window.slice(1)} usage is ${current}%; this account pauses at ${threshold}% and resumes when the window resets.`;
}

function thresholdForWindow(
	window: string | null,
	fiveHour: number | null,
	weekly: number | null,
): number | null {
	if (!window) return null;
	if (window === "five_hour") return fiveHour;
	if (window === "seven_day") return weekly;
	return null;
}

function computeWindowThrottleUntil(
	resetTime: string | null,
	window: string | null,
	percentage: number | null,
	now: number,
): number | null {
	if (!resetTime || !window || percentage === null) return null;

	const resetMs = new Date(resetTime).getTime();
	if (!Number.isFinite(resetMs) || resetMs <= now) return null;

	const startMs = computeWindowStartMs(resetMs, window);
	if (startMs === null || startMs >= resetMs) return null;

	const durationMs = resetMs - startMs;
	const elapsedMs = now - startMs;
	if (elapsedMs <= 0) return null;

	const expectedPct = Math.min(
		100,
		Math.max(0, (elapsedMs / durationMs) * 100),
	);
	if (percentage <= expectedPct) return null;

	const resumeAt = Math.min(startMs + (percentage / 100) * durationMs, resetMs);
	return resumeAt > now ? resumeAt : null;
}

function formatDuration(ms: number): string {
	const totalMinutes = Math.round(ms / 60000);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours > 0) return `${hours}h ${minutes}m`;
	return `${minutes}m`;
}

function formatThrottledUntil(throttledUntilMs: number, now: number): string {
	const remainingMs = throttledUntilMs - now;
	if (remainingMs < 60 * 1000) {
		return "Less than 1 minute";
	}

	const roundedUpToMinuteMs = Math.ceil(throttledUntilMs / 60000) * 60000;
	return new Date(roundedUpToMinuteMs).toLocaleTimeString(undefined, {
		hour: "2-digit",
		minute: "2-digit",
	});
}

// Map an Anthropic severity (or a >=100% fallback) to a Progress indicator class.
function severityIndicatorClass(
	severity: string | undefined,
	utilization: number | null,
): string | undefined {
	const c = severityColor(severity, utilization);
	if (c === "critical") return "bg-red-500 dark:bg-red-400";
	if (c === "warning") return "bg-amber-500 dark:bg-amber-400";
	return undefined;
}

function computeProjectedMessage(
	resetTime: string | null,
	window: string | null,
	percentage: number | null,
	now: number,
): string | null {
	if (!resetTime || !window || percentage === null) return null;
	const resetMs = new Date(resetTime).getTime();
	const startMs = computeWindowStartMs(resetMs, window);
	if (startMs === null) return null;
	const elapsed = now - startMs;
	const remaining = resetMs - now;
	if (elapsed <= 0 || remaining <= 0) return null;
	const f = percentage / 100;
	if (f <= 0) return "No usage recorded yet in this window";
	const timeToExhaustMs = ((1 - f) / f) * elapsed;
	if (timeToExhaustMs < remaining) {
		return `Runs out ${formatDuration(remaining - timeToExhaustMs)} before reset`;
	}
	// Headroom in hours is meaningless past the reset; state projected use at reset instead.
	const projectedPct = Math.min(
		100,
		Math.round((f * (resetMs - startMs) * 100) / elapsed),
	);
	return `On pace for ~${projectedPct}% at reset`;
}

function DeepseekPeakBadge({ isPeak }: { isPeak: boolean }) {
	return (
		<div className="flex items-center gap-2">
			<span
				className={`inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-full ${
					isPeak
						? "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400"
						: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
				}`}
			>
				<span
					className={`h-1.5 w-1.5 rounded-full ${isPeak ? "bg-orange-500" : "bg-green-500"}`}
				/>
				{isPeak ? "Peak hours (01–04, 06–10 UTC, weekdays)" : "Off-peak hours"}
			</span>
		</div>
	);
}

/**
 * TokenHarbor's peak pricing is per model, so the badge says which models it
 * refers to rather than naming a provider-wide window.
 *
 * The wording is deliberately neutral ("pricing", not "skipped"): the listing
 * stays cached with the toggle off, and the selector's non-empty-pool fallback
 * still routes to a peak-priced slot when nothing else is usable, so the badge
 * cannot promise that a request was avoided.
 */
function TokenHarborPeakBadge({
	isPeak,
	grace = false,
	models,
}: {
	isPeak: boolean;
	grace?: boolean;
	models?: string[] | null;
}) {
	const which =
		models && models.length > 0 ? models.join(", ") : "peak-priced models";
	// Grace is still peak pricing; only the skip is off, to spend leftover quota.
	const peak = isPeak || grace;
	return (
		<div className="flex items-center gap-2">
			<span
				className={`inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-full ${
					peak
						? "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400"
						: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
				}`}
			>
				<span
					className={`h-1.5 w-1.5 rounded-full ${peak ? "bg-orange-500" : "bg-green-500"}`}
				/>
				{peak ? `Peak pricing: ${which}` : "Off-peak pricing"}
			</span>
			{grace && (
				<span
					className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400"
					title="Inside the last hours before this account's weekly reset with quota left, so peak-priced models are used at peak price instead of letting the allowance expire."
				>
					<span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
					Using up quota before reset
				</span>
			)}
		</div>
	);
}

export function RateLimitProgress({
	resetIso,
	usageUtilization,
	usageWindow,
	usageData,
	usageRateLimitedUntil,
	usageThrottledUntil,
	usageThrottledWindows = [],
	provider,
	peakHours = null,
	peakPricedModels = null,
	className,
	showWeekly = false,
	pauseThresholdFiveHour = null,
	pauseThresholdWeekly = null,
}: RateLimitProgressProps) {
	const [now, setNow] = useState(Date.now());
	const refreshId = useId();

	// The interval manager keeps one interval per id and replaces an existing one,
	// so a shared id would leave only the last mounted account ticking.
	useEffect(() => {
		const unregisterInterval = registerUIRefresh({
			id: `rate-limit-progress-update-${refreshId}`,
			callback: () => setNow(Date.now()),
			seconds: 30,
			description: "Rate limit progress UI update",
		});
		return unregisterInterval;
	}, [refreshId]);

	// Fresh usage must be drawn against the current time, not the last tick's.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the props are the trigger
	useEffect(() => {
		setNow(Date.now());
	}, [usageData, usageUtilization, resetIso]);

	// Codex has no usage-polling endpoint, so gaps in its data are routine (the
	// weekly percentage arrives only piggybacked on real traffic). The weekly bar
	// is its only quota bar and must stay on screen through those gaps, saying
	// "Data unavailable" instead of vanishing — a missing bar reads as "no limit".
	const isCodex = provider === "codex";

	// Allow null resetIso for providers that show usage data (like NanoGPT in PayG mode)
	// but still render null if there's no resetIso and no usage data to show
	if (!isCodex && !resetIso && !usageData && !usageRateLimitedUntil) {
		// DeepSeek has no usage windows, but its peak/off-peak status still matters.
		if (provider === "deepseek" && peakHours) {
			return (
				<div className={cn("space-y-3", className)}>
					<DeepseekPeakBadge isPeak={peakHours.active} />
				</div>
			);
		}
		// TokenHarbor's peak pricing is per model, so the badge names the
		// affected models rather than a provider-wide window. Legacy accounts
		// still on "anthropic-compatible" have the same listing.
		if (
			(provider === "tokenharbor" || provider === "anthropic-compatible") &&
			peakHours
		) {
			return (
				<div className={cn("space-y-3", className)}>
					<TokenHarborPeakBadge
						isPeak={peakHours.active}
						grace={peakHours.grace}
						models={peakPricedModels}
					/>
				</div>
			);
		}
		return null;
	}

	// Show explicit rate-limited state when the Anthropic usage API returned 429
	// and we have no cached data to show.
	if (
		usageRateLimitedUntil != null &&
		!usageData &&
		(provider === "anthropic" || provider === "codex")
	) {
		const retryAfterDate = new Date(usageRateLimitedUntil);
		const retryTimeText = retryAfterDate.toLocaleTimeString(undefined, {
			hour: "2-digit",
			minute: "2-digit",
		});
		return (
			<div className={cn("space-y-2", className)}>
				<div className="flex items-center justify-between">
					<span className="text-xs text-amber-600 dark:text-amber-400">
						Rate limited — usage data unavailable
					</span>
					<span className="text-xs text-muted-foreground">
						Retry after {retryTimeText}
					</span>
				</div>
			</div>
		);
	}

	// Credit-balance providers (Kilo, OpenRouter): show remaining USD instead
	// of a utilization window. Kilo reports a microdollar-denominated acquired
	// total (0 = never topped up). OpenRouter reports either the key's own
	// budget ("key") or, for keys without one, the account credit pool
	// ("account"); "unknown" means neither could be read and the key has no cap.
	if (providerShowsCreditsBalance(provider) && usageData) {
		const creditData = usageData as {
			remainingUsd?: number | null;
			totalMicrodollarsAcquired?: number;
			balanceScope?: "key" | "account" | "unknown";
			resetInterval?: string | null;
			resetsAt?: string | null;
		};
		const isOpenRouter = provider === PROVIDER_NAMES.OPENROUTER;
		const hasNumericBalance = typeof creditData.remainingUsd === "number";
		if (hasNumericBalance || isOpenRouter) {
			const hasCredits = isOpenRouter
				? (creditData.remainingUsd ?? 0) > 0
				: (creditData.totalMicrodollarsAcquired ?? 0) > 0;
			// A key-scoped budget is an "available limit"; the account-level pool
			// (used for keys with no budget of their own) is "remaining credits".
			const isKeyScope = creditData.balanceScope !== "account";
			const label = isOpenRouter
				? isKeyScope
					? "OpenRouter key limit"
					: "OpenRouter credits"
				: "Kilo Gateway credits";
			// Only a key with its own budget depletes on a schedule, so only it
			// gets reset copy. The account pool never resets. Prefer the exact
			// reset time; fall back to naming the interval when the payload
			// carries one but no timestamp.
			const resetsAtMs = creditData.resetsAt
				? new Date(creditData.resetsAt).getTime()
				: null;
			const relativeReset =
				isOpenRouter && isKeyScope
					? formatRelativeReset(resetsAtMs, now)
					: null;
			const resetLabel = !(isOpenRouter && isKeyScope)
				? null
				: relativeReset
					? `Resets ${relativeReset}`
					: creditData.resetInterval
						? `Resets ${creditData.resetInterval}`
						: null;
			return (
				<div className={cn("space-y-2", className)}>
					<div className="flex items-center justify-between">
						<span className="text-xs text-muted-foreground">{label}</span>
						<span className="text-xs font-medium text-muted-foreground">
							{hasNumericBalance
								? hasCredits
									? `$${(creditData.remainingUsd ?? 0).toFixed(2)} remaining`
									: "No credits"
								: "Unlimited"}
						</span>
					</div>
					{resetLabel && (
						<span className="text-xs text-muted-foreground">{resetLabel}</span>
					)}
				</div>
			);
		}
	}

	const resetTime = resetIso ? new Date(resetIso).getTime() : Date.now();
	const remainingMs = Math.max(0, resetTime - now);
	const remainingMinutes = Math.ceil(remainingMs / 60000);
	const _remainingHours = Math.floor(remainingMinutes / 60);
	const _remainingMins = remainingMinutes % 60;

	// Determine which usage windows to display
	const usages: UsageDisplay[] = [];

	// Check if this is NanoGPT usage data (has 'active' and 'daily' properties)
	const isNanoGPTData =
		usageData &&
		"active" in usageData &&
		"daily" in usageData &&
		"monthly" in usageData;

	// Check if this is Zai usage data (has 'time_limit' and 'tokens_limit' properties)
	const isZaiData =
		usageData && ("time_limit" in usageData || "tokens_limit" in usageData);

	// Check if this is xAI/Grok usage data
	// Codex also carries a `credits` key (purchased-credits block with no
	// `utilization`), so require the xAI shape rather than the key alone.
	const isXaiData =
		usageData &&
		"credits" in usageData &&
		typeof (usageData.credits as { utilization?: unknown } | null)
			?.utilization === "number";

	// Check if this is Alibaba Coding Plan usage data
	const isAlibabaData =
		usageData && "five_hour" in usageData && "weekly" in usageData;

	// Check if this is MiniMax Token Plan usage data. The fetcher normalizes
	// MiniMax's native `weekly_*` fields into a canonical `seven_day` window
	// (see minimax-usage-fetcher.ts) with camelCase `resetAt` (epoch ms) on the
	// inner object — distinct from Anthropic-style snake_case `resets_at`
	// (ISO string). We disambiguate by inspecting the inner shape, not the
	// provider name, so this also tolerates any future fetcher that adopts the
	// same canonical convention. Without this guard a MiniMax payload falls
	// into the Anthropic render branch below, `isUsageWindow` rejects both
	// inner windows (no `resets_at`), and the 7d row collapses to "N/A".
	const isMinimaxData = (() => {
		if (!usageData || typeof usageData !== "object") return false;
		if (!("five_hour" in usageData) && !("seven_day" in usageData)) {
			return false;
		}
		// Anthropic-style: snake_case `resets_at` (string). MiniMax: camelCase
		// `resetAt` (number, epoch ms). Require every present inner window
		// to match the MiniMax shape — rejects payloads where one window
		// looks like MiniMax and another looks like Anthropic, and rejects
		// empty-object inner windows that would otherwise render "undefined%".
		for (const key of ["five_hour", "seven_day"] as const) {
			const obj = (usageData as Record<string, unknown>)[key];
			if (obj === undefined || obj === null) continue;
			if (typeof obj !== "object") return false;
			const o = obj as Record<string, unknown>;
			if (!("resetAt" in o) || "resets_at" in o) return false;
		}
		return true;
	})();

	// OpenCode Go usage data: `{ five_hour, seven_day, monthly }`, each a
	// `{ utilization, resets_at }` window (see opencode-go-usage-fetcher.ts).
	// Go's monthly window is the binding cap and must be rendered alongside the
	// 5-hour and weekly bars, which the Anthropic-style branch would drop.
	//
	// The discriminator is the monthly window's `utilization` key, which is what
	// keeps this shape apart from every other provider:
	// - Anthropic / Codex: no `monthly` key at all (legacy windows or limits[]).
	// - Alibaba Coding Plan: has five_hour/weekly/monthly, but the inner windows
	//   carry `percentUsed` (not `utilization`) and there is no `seven_day`.
	// - MiniMax: `resetAt` (camelCase) windows, no `monthly`.
	// - Zai: `tokens_limit` / `time_limit` keys, no monthly window object.
	// - NanoGPT: top-level `active` / `daily` / `monthly`, where `monthly` is a
	//   `{ percentUsed, resetAt }` object without `utilization`.
	const isOpencodeGoData = (() => {
		if (!usageData || typeof usageData !== "object") return false;
		if (!("five_hour" in usageData) || !("seven_day" in usageData)) {
			return false;
		}
		if (!("monthly" in usageData)) return false;
		const monthly = (usageData as { monthly?: unknown }).monthly;
		return (
			monthly !== null &&
			typeof monthly === "object" &&
			"utilization" in monthly
		);
	})();

	// TokenHarbor serves both allowances (Pass and free models) under
	// `tokenharbor`, sharing one seven_day window.
	const isTokenHarborData = (() => {
		if (!usageData || typeof usageData !== "object") return false;
		const th = (usageData as { tokenharbor?: unknown }).tokenharbor;
		return (
			th !== null &&
			typeof th === "object" &&
			"plan_used_pct" in th &&
			"used_pct" in th
		);
	})();

	// Anthropic-style quota data is shared by Anthropic and Codex; detect by shape, not provider name.
	const hasAnthropicStyleData =
		usageData != null &&
		// Legacy flat windows OR the new generic limits[] array. Never NanoGPT's
		// object-shaped `limits` — disambiguated with Array.isArray.
		(("five_hour" in usageData && "seven_day" in usageData) ||
			Array.isArray((usageData as { limits?: unknown }).limits)) &&
		!isAlibabaData &&
		!isMinimaxData &&
		!isZaiData &&
		!isNanoGPTData &&
		!isOpencodeGoData &&
		!isTokenHarborData;

	if (isAlibabaData && showWeekly) {
		const alibabaData = usageData as {
			five_hour: { percentUsed: number; resetAt: number | null };
			weekly: { percentUsed: number; resetAt: number | null };
			monthly: { percentUsed: number; resetAt: number | null };
		};
		usages.push({
			utilization: alibabaData.five_hour.percentUsed,
			window: "five_hour",
			resetTime: alibabaData.five_hour.resetAt
				? new Date(alibabaData.five_hour.resetAt).toISOString()
				: null,
		});
		usages.push({
			utilization: alibabaData.weekly.percentUsed,
			window: "weekly",
			resetTime: alibabaData.weekly.resetAt
				? new Date(alibabaData.weekly.resetAt).toISOString()
				: null,
		});
		usages.push({
			utilization: alibabaData.monthly.percentUsed,
			window: "monthly",
			resetTime: alibabaData.monthly.resetAt
				? new Date(alibabaData.monthly.resetAt).toISOString()
				: null,
		});
	} else if (isOpencodeGoData && showWeekly) {
		// OpenCode Go: one row per non-null window, each with its own
		// utilization and `resets_at`. The monthly window is the binding cap
		// (100% of the shared pool) and is often the highest percentage, so all
		// three bars are shown rather than collapsing to `usageUtilization`.
		const goData = usageData as {
			five_hour?: { utilization?: unknown; resets_at?: unknown } | null;
			seven_day?: { utilization?: unknown; resets_at?: unknown } | null;
			monthly?: { utilization?: unknown; resets_at?: unknown } | null;
		};
		for (const window of ["five_hour", "seven_day", "monthly"] as const) {
			const w = goData[window];
			if (!w || typeof w.utilization !== "number") continue;
			usages.push({
				utilization: w.utilization,
				window,
				resetTime: typeof w.resets_at === "string" ? w.resets_at : null,
			});
		}
	} else if (isTokenHarborData && showWeekly) {
		// Two allowances over one shared 7-day window: the paid Pass
		// (plan_used_pct) and the free-model pool (used_pct). Their exhausted
		// flags decide the label, not the percentage, since a spent allowance
		// can still read below 100 at the bump that spent it.
		const thData = usageData as TokenHarborDashboardUsageData;
		const th = thData.tokenharbor;
		const resetsAt = th.resets_at ?? thData.seven_day.resets_at;
		usages.push({
			utilization: th.plan_used_pct,
			window: "seven_day",
			resetTime: resetsAt,
			label: th.plan_name ? `Pass (${th.plan_name})` : "Pass",
			exhausted: th.plan_exhausted,
			severity: th.plan_exhausted ? "critical" : undefined,
		});
		usages.push({
			utilization: th.used_pct,
			window: "seven_day",
			resetTime: resetsAt,
			label: "Free models",
			exhausted: th.exhausted,
			severity: th.exhausted ? "critical" : undefined,
		});
	} else if (isMinimaxData && showWeekly) {
		// MiniMax Token Plan usage data — show 5-hour and 7-day windows from
		// each window's own `utilization` and `resetAt` (camelCase, epoch ms).
		// Do NOT collapse to a single `usageUtilization` row: that fallback
		// takes the most-restrictive window across all accounts and hides
		// the second window entirely.
		const minimaxData = usageData as {
			five_hour?: {
				utilization: number | null;
				resetAt: number | null;
			} | null;
			seven_day?: {
				utilization: number | null;
				resetAt: number | null;
			} | null;
		};
		const fiveHourUtil = minimaxData.five_hour?.utilization;
		if (typeof fiveHourUtil === "number") {
			usages.push({
				utilization: fiveHourUtil,
				window: "five_hour",
				resetTime:
					minimaxData.five_hour &&
					typeof minimaxData.five_hour.resetAt === "number"
						? new Date(minimaxData.five_hour.resetAt).toISOString()
						: null,
			});
		}
		const sevenDayUtil = minimaxData.seven_day?.utilization;
		if (typeof sevenDayUtil === "number") {
			usages.push({
				utilization: sevenDayUtil,
				window: "seven_day",
				resetTime:
					minimaxData.seven_day &&
					typeof minimaxData.seven_day.resetAt === "number"
						? new Date(minimaxData.seven_day.resetAt).toISOString()
						: null,
			});
		}
	} else if (isXaiData && showWeekly) {
		// xAI/Grok usage data - show Grok Build credits utilization.
		const xaiData = usageData as {
			credits?: { utilization: number; resets_at: string | null };
		};
		if (xaiData.credits) {
			usages.push({
				utilization: xaiData.credits.utilization,
				window: "credits",
				resetTime: xaiData.credits.resets_at,
			});
		}
	} else if (isZaiData && showWeekly) {
		// Zai usage data - show tokens_limit (5-hour token quota) and time_limit (peak-hour limit)
		const zaiData = usageData as {
			time_limit?: { percentage: number; resetAt: number } | null;
			tokens_limit?: { percentage: number; resetAt: number } | null;
			tokens_limit_weekly?: { percentage: number; resetAt: number } | null;
		};

		// Tokens limit usage (5-hour token quota)
		if (zaiData.tokens_limit) {
			usages.push({
				utilization: zaiData.tokens_limit.percentage,
				window: "tokens_limit",
				resetTime: zaiData.tokens_limit.resetAt
					? new Date(zaiData.tokens_limit.resetAt).toISOString()
					: null,
			});
		}

		// Weekly token quota (absent on single-window plans)
		if (zaiData.tokens_limit_weekly) {
			usages.push({
				utilization: zaiData.tokens_limit_weekly.percentage,
				window: "tokens_limit_weekly",
				resetTime: zaiData.tokens_limit_weekly.resetAt
					? new Date(zaiData.tokens_limit_weekly.resetAt).toISOString()
					: null,
			});
		}

		// Time limit usage (peak-hour quota)
		if (zaiData.time_limit) {
			usages.push({
				utilization: zaiData.time_limit.percentage,
				window: "time_limit",
				resetTime: zaiData.time_limit.resetAt
					? new Date(zaiData.time_limit.resetAt).toISOString()
					: null,
			});
		}
	} else if (isNanoGPTData && showWeekly) {
		// NanoGPT usage data - show daily and monthly windows
		const nanogptData = usageData as {
			active: boolean;
			daily: { percentUsed: number; resetAt: number };
			monthly: { percentUsed: number; resetAt: number };
		};

		// Only show usage if subscription is active
		if (nanogptData.active) {
			// Daily usage
			if (nanogptData.daily) {
				usages.push({
					utilization: nanogptData.daily.percentUsed * 100, // Convert 0-1 to 0-100
					window: "daily",
					resetTime: new Date(nanogptData.daily.resetAt).toISOString(),
				});
			}

			// Monthly usage
			if (nanogptData.monthly) {
				usages.push({
					utilization: nanogptData.monthly.percentUsed * 100, // Convert 0-1 to 0-100
					window: "monthly",
					resetTime: new Date(nanogptData.monthly.resetAt).toISOString(),
				});
			}
		} else {
			// PayG mode - show that no subscription is active
			usages.push({
				utilization: null,
				window: "daily",
				resetTime: null,
			});
		}
	} else if (hasAnthropicStyleData && showWeekly) {
		// Anthropic usage data - show 5-hour, weekly, and any per-model weekly
		// tier (opus, sonnet, and future tiers such as Fable) generically.
		const rows = collectAnthropicUsageRows(
			usageData as unknown as AnthropicUsageData,
			{
				utilization: usageUtilization ?? null,
				resetTime: resetIso,
			},
		);
		// Codex: keep the 5-hour row only when the account really reported one —
		// a numeric percentage AND a reset. OpenAI dropped the 5-hour window on
		// 2026-07-12 and brought it back for Plus on 2026-08-25; Pro accounts
		// still report only the weekly window. For them the row must stay hidden
		// rather than show a fabricated 0% or the elapsed-time fallback, which
		// is why this reads the payload's own window instead of trusting the
		// fallback-filled row from collectAnthropicUsageRows.
		const codexFiveHour = (
			usageData as {
				five_hour?: {
					utilization: number | null;
					resets_at: string | null;
				} | null;
			}
		).five_hour;
		const codexHasRealFiveHour =
			typeof codexFiveHour?.utilization === "number" &&
			typeof codexFiveHour?.resets_at === "string";
		usages.push(
			...(isCodex
				? rows.filter(
						(row) => row.window !== "five_hour" || codexHasRealFiveHour,
					)
				: rows),
		);
	} else if (
		providerShowsWeeklyUsage(provider) &&
		usageUtilization !== null &&
		usageUtilization !== undefined &&
		usageWindow &&
		// Never let the 5-hour window back in for Codex through this fallback.
		!(isCodex && usageWindow === "five_hour")
	) {
		// Fallback: show only the most restrictive window
		usages.push({
			utilization: usageUtilization,
			window: usageWindow,
			resetTime: resetIso,
		});
	} else if (isCodex) {
		// Back door closed: the time-based bar below is hardcoded to a 5-hour
		// window, so without this branch removing the Codex 5h row above would just
		// bring it back through here whenever data is missing. Show the weekly
		// window as unavailable instead — the render path already prints "N/A" and
		// "Data unavailable" for a null utilization.
		usages.push({ utilization: null, window: "seven_day", resetTime: null });
	} else {
		// Use time-based percentage for non-Anthropic or when no usage data is available
		const percentage = Math.min(
			100,
			Math.max(0, ((now - (resetTime - WINDOW_MS)) / WINDOW_MS) * 100),
		);
		usages.push({
			utilization: percentage as number | null,
			window: null,
			resetTime: resetIso,
		});
	}

	const isPeak = peakHours?.active ?? false;
	const throttledWindowSet = new Set(usageThrottledWindows);

	// Pay-as-you-go copy is NanoGPT-only: a reset-less daily/monthly row means
	// "no subscription" for NanoGPT, but for other providers (e.g. OpenCode Go,
	// whose monthly reset can be missing) it must still render as a normal bar.
	const isNanoGPT = provider === PROVIDER_NAMES.NANOGPT;
	const isNanoGPTPayGRow = (window: string | null | undefined) =>
		isNanoGPT && (window === "daily" || window === "monthly");

	// The throttle notice normally rides along inside the throttled window's row.
	// Codex renders its 5-hour row only when the account reports one, and
	// throttling on that window still delays real requests — so surface any
	// throttled window that has no row of its own as a standalone line. Without
	// this, hiding the bar would also silently drop the warning.
	const renderedWindows = new Set(
		usages
			.map((usage) => usage.window)
			.filter((window): window is string => window != null),
	);
	// Scoped to Codex on purpose: it is the only provider here that deliberately
	// suppresses a window's row, so it is the only one that can orphan a notice.
	const hasOrphanThrottledWindow =
		isCodex &&
		usageThrottledUntil != null &&
		usageThrottledWindows.some((window) => !renderedWindows.has(window));

	return (
		<div className={cn("space-y-3", className)}>
			{provider === "zai" && peakHours && (
				<div className="flex items-center gap-2">
					<span
						className={`inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-full ${
							isPeak
								? "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400"
								: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
						}`}
					>
						<span
							className={`h-1.5 w-1.5 rounded-full ${isPeak ? "bg-orange-500" : "bg-green-500"}`}
						/>
						{isPeak ? "Peak hours (14:00–18:00 SGT)" : "Off-peak hours"}
					</span>
				</div>
			)}
			{provider === "anthropic" && peakHours && (
				<div className="flex items-center gap-2">
					<span
						className={`inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-full ${
							isPeak
								? "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400"
								: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
						}`}
					>
						<span
							className={`h-1.5 w-1.5 rounded-full ${isPeak ? "bg-orange-500" : "bg-green-500"}`}
						/>
						{isPeak ? "Peak hours (5–11am PT, weekdays)" : "Off-peak hours"}
					</span>
				</div>
			)}
			{provider === "deepseek" && peakHours && (
				<DeepseekPeakBadge isPeak={isPeak} />
			)}
			{(provider === "tokenharbor" || provider === "anthropic-compatible") &&
				peakHours && (
					<TokenHarborPeakBadge
						isPeak={isPeak}
						grace={peakHours.grace}
						models={peakPricedModels}
					/>
				)}
			{hasOrphanThrottledWindow && usageThrottledUntil != null && (
				<div className="flex items-center justify-between">
					<span className="text-xs text-amber-600 dark:text-amber-400">
						Usage throttling enabled; requests are being delayed
					</span>
					<span className="text-xs text-amber-600 dark:text-amber-400">
						{(() => {
							const throttledLabel = formatThrottledUntil(
								usageThrottledUntil,
								now,
							);
							return throttledLabel.startsWith("Less than")
								? throttledLabel
								: `Until ${throttledLabel}`;
						})()}
					</span>
				</div>
			)}
			{usages.map((usage, _index) => {
				const percentage = usage.utilization;
				const isAvailable = percentage !== null;

				// Group header shown before the first row of each group (limits[] rows).
				const showGroupHeader =
					usage.group != null && usage.group !== usages[_index - 1]?.group;
				const groupTitle = usage.group === "session" ? "Session" : "Weekly";

				// Calculate time remaining for this specific window
				let windowTimeText = "";
				if (usage.resetTime) {
					const windowResetTime = new Date(usage.resetTime).getTime();
					const windowRemainingMs = Math.max(0, windowResetTime - now);
					const windowRemainingMinutes = Math.ceil(windowRemainingMs / 60000);
					const windowRemainingHours = Math.floor(windowRemainingMinutes / 60);
					const windowRemainingMins = windowRemainingMinutes % 60;

					if (windowRemainingMs <= 0) {
						windowTimeText = "Ready to refresh";
					} else if (windowRemainingHours > 0) {
						windowTimeText = `${windowRemainingHours}h ${windowRemainingMins}m`;
					} else {
						windowTimeText = `${windowRemainingMinutes}m`;
					}
				} else if (usage.window && isWeeklyWindow(usage.window)) {
					// Weekly account/tier windows (seven_day, seven_day_opus,
					// seven_day_sonnet, seven_day_fable, …) when reset time is unavailable.
					windowTimeText = "Data unavailable";
				} else if (isNanoGPTPayGRow(usage.window)) {
					// Special handling for NanoGPT when no subscription is active (PayG mode)
					windowTimeText = "No subscription (PayG mode)";
				}

				// Special rendering for PayG mode - just show message without progress bar
				if (isNanoGPTPayGRow(usage.window) && !usage.resetTime) {
					return (
						<div
							key={`${usage.window ?? "row"}:${usage.label ?? "default"}`}
							className="space-y-2"
						>
							<div className="flex items-center justify-between">
								<span className="text-xs text-muted-foreground">
									No subscription (PayG mode)
								</span>
							</div>
						</div>
					);
				}

				return (
					<div
						key={`${usage.window ?? "row"}:${usage.label ?? "default"}`}
						className="space-y-2"
					>
						{showGroupHeader && (
							<div className="pt-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
								{groupTitle}
							</div>
						)}
						{(() => {
							const expectedPct = computeExpectedPct(
								usage.resetTime,
								usage.window,
								now,
							);
							const isOverPacing =
								expectedPct !== null && (percentage ?? 0) > expectedPct;
							const pauseThreshold = thresholdForWindow(
								usage.window ?? null,
								pauseThresholdFiveHour,
								pauseThresholdWeekly,
							);
							const isWindowThrottled = usage.window
								? throttledWindowSet.has(usage.window)
								: false;
							const windowThrottleUntil = isWindowThrottled
								? computeWindowThrottleUntil(
										usage.resetTime,
										usage.window,
										percentage ?? null,
										now,
									)
								: null;
							const throttleDisplayUntil =
								windowThrottleUntil ?? usageThrottledUntil;
							const windowLabel = usage.window
								? (usage.label ?? formatWindowName(usage.window))
								: "Rate limit";
							const projectedMessage = computeProjectedMessage(
								usage.resetTime,
								usage.window,
								percentage ?? null,
								now,
							);
							return (
								<>
									<div className="flex items-center justify-between">
										<span className="text-xs text-muted-foreground">
											{usage.window
												? (usage.label ??
													`Usage (${formatWindowName(usage.window)})`)
												: "Rate limit window"}
										</span>
										<span
											className={cn(
												"text-xs font-medium text-muted-foreground",
												isWindowThrottled &&
													"text-amber-600 dark:text-amber-400",
											)}
										>
											{isAvailable ? `${percentage?.toFixed(0)}%` : "N/A"}
											{usage.isActive && (
												<span className="ml-1.5 text-[10px] font-normal uppercase tracking-wide text-red-500 dark:text-red-400">
													binding
												</span>
											)}
											{usage.exhausted && (
												<span className="ml-1.5 text-[10px] font-normal uppercase tracking-wide text-red-500 dark:text-red-400">
													exhausted
												</span>
											)}
										</span>
									</div>
									<div className="group relative">
										<div
											className="pointer-events-none absolute bottom-full z-10 mb-2 hidden w-max max-w-xs -translate-x-1/2 rounded bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md group-hover:block [&:has(~_.threshold-marker:hover)]:!hidden"
											style={{ left: `clamp(10%, ${expectedPct ?? 50}%, 90%)` }}
										>
											<div className="mb-1 font-medium">
												{windowLabel} usage
											</div>
											{projectedMessage && (
												<div
													className={
														(percentage ?? 0) <= 0
															? "text-muted-foreground"
															: isOverPacing
																? "text-red-400"
																: "text-green-400"
													}
												>
													{projectedMessage}
												</div>
											)}
										</div>
										<Progress
											value={isAvailable ? percentage : 0}
											className="h-2"
											indicatorClassName={
												isWindowThrottled
													? "bg-amber-500 dark:bg-amber-400"
													: severityIndicatorClass(
															usage.severity,
															// Time-based fallback row (window == null) uses elapsed
															// time as its bar %, not usage -- never color it by that.
															usage.window == null
																? null
																: (percentage ?? null),
														)
											}
										/>
										{expectedPct !== null && (
											<div
												className="absolute w-0.5 pointer-events-none"
												style={{
													left: `${expectedPct}%`,
													top: "-3px",
													height: "14px",
													zIndex: 10,
													backgroundColor: "rgba(255,255,255,0.95)",
													boxShadow:
														"1px 0 2px rgba(0,0,0,0.5), -1px 0 2px rgba(0,0,0,0.5)",
												}}
											/>
										)}
										{pauseThreshold !== null && (
											// Sits on top of the bar's own fill as often as beside
											// it, so it needs contrast against the fill colour AND
											// against the pale track — and it must not read as the
											// thin white pacing marker above. A foreground-coloured
											// post with a flag head and a halo does both, in either
											// theme.
											<div
												className="threshold-marker group/threshold absolute"
												style={{
													left: `${pauseThreshold}%`,
													top: "-7px",
													zIndex: 11,
												}}
											>
												{/* The post itself is 2px wide, which is nothing to
												    aim at; this widens what the pointer has to hit
												    without changing what is drawn. */}
												<div className="absolute -left-2 -top-1 h-8 w-5" />
												<div className="pointer-events-none absolute bottom-full z-20 mb-2 hidden w-max max-w-xs -translate-x-1/2 rounded bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md group-hover/threshold:block">
													<div className="mb-1 font-medium">
														Pause threshold · {pauseThreshold}%
													</div>
													<div className="text-muted-foreground">
														{thresholdTooltipDetail(
															windowLabel,
															percentage,
															pauseThreshold,
														)}
													</div>
												</div>
												{/* The theme variables hold plain colour literals, so
												    they are read here directly: this build generates no
												    `bg-foreground` utility, and using one paints nothing
												    at all. */}
												<div
													className="pointer-events-none"
													style={{
														width: "2px",
														height: "22px",
														backgroundColor: "var(--foreground, #09090b)",
														boxShadow: "0 0 0 1px var(--background, #fff)",
													}}
												/>
												<div
													className="pointer-events-none absolute"
													style={{
														top: 0,
														left: "2px",
														width: "7px",
														height: "6px",
														backgroundColor: "var(--foreground, #09090b)",
														clipPath: "polygon(0 0, 100% 0, 0 100%)",
													}}
												/>
											</div>
										)}
									</div>
									{isWindowThrottled && throttleDisplayUntil && (
										<div className="flex items-center justify-between">
											<span className="text-xs text-amber-600 dark:text-amber-400">
												Usage throttling enabled; requests are being delayed
											</span>
											<span className="text-xs text-amber-600 dark:text-amber-400">
												{(() => {
													const throttledLabel = formatThrottledUntil(
														throttleDisplayUntil,
														now,
													);
													return throttledLabel.startsWith("Less than")
														? throttledLabel
														: `Until ${throttledLabel}`;
												})()}
											</span>
										</div>
									)}
								</>
							);
						})()}
						{usage.resetTime && (
							<div className="flex items-center justify-between">
								<span className="text-xs text-muted-foreground">
									{windowTimeText === "Ready to refresh"
										? windowTimeText
										: `${windowTimeText} until refresh`}
								</span>
								<span className="text-xs text-muted-foreground">
									{(usage.window && isWeeklyWindow(usage.window)) ||
									usage.window === "weekly" ||
									usage.window === "monthly" ||
									usage.window === "time_limit" ||
									usage.window === "tokens_limit"
										? `Resets ${new Date(usage.resetTime).toLocaleString(
												undefined,
												{
													month: "short",
													day: "numeric",
													hour: "2-digit",
													minute: "2-digit",
												},
											)} (local)`
										: `Resets ${new Date(usage.resetTime).toLocaleTimeString(
												undefined,
												{
													hour: "2-digit",
													minute: "2-digit",
												},
											)} (local)`}
									{(() => {
										const relativeReset = formatRelativeReset(
											new Date(usage.resetTime).getTime(),
											now,
										);
										return relativeReset != null ? ` · ${relativeReset}` : "";
									})()}
								</span>
							</div>
						)}
						{!usage.resetTime &&
							((usage.window && isWeeklyWindow(usage.window)) ||
								usage.window === "daily" ||
								usage.window === "monthly") && (
								<div className="flex items-center justify-between">
									<span className="text-xs text-muted-foreground">
										{windowTimeText}
									</span>
									<span className="text-xs text-muted-foreground">
										{isNanoGPTPayGRow(usage.window)
											? "Using pay-as-you-go"
											: "No reset data available"}
									</span>
								</div>
							)}
					</div>
				);
			})}
			{hasAnthropicStyleData &&
				(() => {
					const spend = (
						usageData as {
							spend?: {
								enabled?: boolean;
								percent?: number | null;
								used?: {
									amount_minor: number;
									currency: string;
									exponent?: number;
								} | null;
								currency?: string | null;
							};
						}
					).spend;
					if (!spend?.enabled) return null;
					const used = spend.used;
					const exponent = used?.exponent ?? 2;
					const rawAmount =
						used != null ? used.amount_minor / 10 ** exponent : null;
					const amount =
						rawAmount != null && Number.isFinite(rawAmount) ? rawAmount : null;
					const cur = used?.currency ?? spend.currency ?? "USD";
					const pct = spend.percent ?? null;
					return (
						<div className="space-y-2">
							<div className="flex items-center justify-between">
								<span className="text-xs text-muted-foreground">
									Overage credits
								</span>
								<span className="text-xs font-medium text-muted-foreground">
									{amount != null
										? `${cur} ${amount.toFixed(2)}`
										: pct != null
											? `${pct.toFixed(0)}%`
											: "—"}
								</span>
							</div>
							{pct != null && (
								<Progress
									value={Math.min(100, Math.max(0, pct))}
									className="h-2"
								/>
							)}
						</div>
					);
				})()}
		</div>
	);
}
