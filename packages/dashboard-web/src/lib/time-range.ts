import { TIME_RANGES, type TimeRange } from "@better-ccflare/ui-constants";

export interface RangeSelection {
	range: TimeRange;
	from?: string;
	to?: string;
}

export type ChartRange = RangeSelection | TimeRange;

export const rangeOptions = Object.keys(TIME_RANGES) as TimeRange[];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export function isValidCustomRange(from: string, to: string): boolean {
	// Date.parse also accepts incomplete dates such as "2026-02".
	const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/i;
	if (!timestamp.test(from) || !timestamp.test(to)) return false;
	const start = Date.parse(from);
	const end = Date.parse(to);
	return (
		start >= Date.UTC(2000, 0, 1) &&
		end <= Date.UTC(2100, 0, 1) &&
		start < end &&
		end - start <= 400 * DAY
	);
}

export function rangePhrase(selection: ChartRange): string {
	const range = typeof selection === "string" ? selection : selection.range;
	if (range === "custom") return "in the selected period";
	if (range === "this_month" || range === "last_month")
		return TIME_RANGES[range].toLowerCase();
	return `in the last ${range}`;
}

// Match the server's bucket widths, including partial calendar months.
export function getRangeDisplay(selection: ChartRange) {
	const { range, from, to } =
		typeof selection === "string" ? { range: selection } : selection;
	const duration =
		range === "custom" && from && to ? Date.parse(to) - Date.parse(from) : 0;
	if (
		range === "30d" ||
		range === "this_month" ||
		range === "last_month" ||
		duration > 7 * DAY
	) {
		return {
			dateFormat: duration >= 365 * DAY ? "MMM d yyyy" : "MMM d",
			isLongRange: true,
			trendPeriod: "previous day",
		};
	}
	const isLongRange = range === "7d" || duration > DAY;
	const dateFormat = isLongRange ? "MMM d HH:mm" : "HH:mm";
	let trendPeriod = "previous hour";
	if (range === "1h" || (range === "custom" && duration <= HOUR))
		trendPeriod = "previous minute";
	if (range === "6h") trendPeriod = "previous 5 minutes";
	return { dateFormat, isLongRange, trendPeriod };
}
