import { describe, expect, it } from "bun:test";
import {
	getRangeDisplay,
	isValidCustomRange,
	rangePhrase,
} from "../time-range";

const hour = 3_600_000;
const day = 24 * hour;
const start = Date.UTC(2000, 0, 1);
const from = new Date(start).toISOString();
const end = (ms: number) => new Date(start + ms).toISOString();

describe("custom range", () => {
	it("checks both dates, order, absolute bounds and the inclusive 400-day limit", () => {
		expect(isValidCustomRange("", from)).toBe(false);
		expect(isValidCustomRange(from, "invalid")).toBe(false);
		expect(isValidCustomRange(from, from)).toBe(false);
		expect(isValidCustomRange(end(hour), from)).toBe(false);
		expect(isValidCustomRange(end(-1), from)).toBe(false);
		expect(isValidCustomRange(from, end(400 * day))).toBe(true);
		expect(isValidCustomRange(from, end(400 * day + 1))).toBe(false);
		const last = "2099-12-31T23:59:00Z";
		expect(isValidCustomRange(last, "2100-01-01T00:00:00Z")).toBe(true);
		expect(isValidCustomRange(last, "2100-01-01T00:00:00.001Z")).toBe(false);
	});

	it("matches server bucket boundaries and distinguishes hours on different days", () => {
		const display = (ms: number) =>
			getRangeDisplay({ range: "custom", from, to: end(ms) });
		expect(display(hour).trendPeriod).toBe("previous minute");
		expect(display(hour + 1).trendPeriod).toBe("previous hour");
		expect(display(day).isLongRange).toBe(false);
		expect(display(7 * day).dateFormat).toBe("MMM d HH:mm");
		expect(display(7 * day + 1).trendPeriod).toBe("previous day");
		expect(display(7 * day + 1).dateFormat).toBe("MMM d");
		expect(display(400 * day).dateFormat).toContain("yyyy");
	});
});

it("uses daily buckets for both months and preserves preset trends", () => {
	for (const range of ["this_month", "last_month", "30d"] as const) {
		expect(getRangeDisplay(range)).toEqual({
			dateFormat: "MMM d",
			isLongRange: true,
			trendPeriod: "previous day",
		});
	}
	expect(getRangeDisplay("6h").trendPeriod).toBe("previous 5 minutes");
	expect(getRangeDisplay("7d").trendPeriod).toBe("previous hour");
	expect(getRangeDisplay("24h").dateFormat).toBe("HH:mm");
});

it("describes the selected window in a sentence", () => {
	expect(rangePhrase("24h")).toBe("in the last 24h");
	expect(rangePhrase("this_month")).toBe("this month");
	expect(rangePhrase("last_month")).toBe("last month");
	expect(rangePhrase("custom")).toBe("in the selected period");
});
