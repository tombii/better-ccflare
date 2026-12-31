import { describe, expect, it } from "bun:test";
import {
	type AccountLike,
	isPastRange,
	pickDefaultAccount,
	rangeToMs,
	sortAccountsActiveFirst,
	usageEmptyStateMessage,
} from "../tab-helpers";

const H = 60 * 60 * 1000;

const acc = (
	id: string,
	name: string,
	paused?: boolean | number | null,
): AccountLike => ({ id, name, paused });

describe("pickDefaultAccount", () => {
	it("returns the first non-paused account's id", () => {
		const accounts = [
			acc("a", "A", true),
			acc("b", "B", true),
			acc("c", "C", false),
		];
		expect(pickDefaultAccount(accounts)).toBe("c");
	});

	it("falls back to the first account's id when all are paused", () => {
		const accounts = [acc("a", "A", true), acc("b", "B", true)];
		expect(pickDefaultAccount(accounts)).toBe("a");
	});

	it("returns undefined for an empty array", () => {
		expect(pickDefaultAccount([])).toBeUndefined();
	});

	it("returns undefined when accounts is undefined", () => {
		expect(pickDefaultAccount(undefined)).toBeUndefined();
	});

	it("treats numeric paused (1/0) truthiness correctly", () => {
		const accounts = [acc("a", "A", 1), acc("b", "B", 0)];
		expect(pickDefaultAccount(accounts)).toBe("b");
	});
});

describe("sortAccountsActiveFirst", () => {
	it("puts active accounts before paused ones", () => {
		const accounts = [
			acc("a", "A", true),
			acc("b", "B", false),
			acc("c", "C", true),
			acc("d", "D", false),
		];
		expect(sortAccountsActiveFirst(accounts).map((a) => a.id)).toEqual([
			"b",
			"d",
			"a",
			"c",
		]);
	});

	it("does not mutate the input array", () => {
		const accounts = [acc("a", "A", true), acc("b", "B", false)];
		const snapshot = accounts.map((a) => a.id);
		const sorted = sortAccountsActiveFirst(accounts);
		expect(accounts.map((a) => a.id)).toEqual(snapshot);
		expect(sorted).not.toBe(accounts);
	});

	it("is stable within groups (paused keep relative order)", () => {
		const accounts = [
			acc("p1", "P1", true),
			acc("p2", "P2", true),
			acc("a1", "A1", false),
		];
		expect(sortAccountsActiveFirst(accounts).map((a) => a.id)).toEqual([
			"a1",
			"p1",
			"p2",
		]);
	});
});

describe("rangeToMs", () => {
	it("maps each known range to its millisecond span", () => {
		expect(rangeToMs("1h")).toBe(H);
		expect(rangeToMs("6h")).toBe(6 * H);
		expect(rangeToMs("24h")).toBe(24 * H);
		expect(rangeToMs("7d")).toBe(7 * 24 * H);
		expect(rangeToMs("30d")).toBe(30 * 24 * H);
	});

	it("falls back to 24h for an unknown range (mirrors the endpoint)", () => {
		expect(rangeToMs("")).toBe(24 * H);
		expect(rangeToMs("bogus")).toBe(24 * H);
		expect(rangeToMs("12h")).toBe(24 * H);
	});

	it("uses elapsed time in Dublin this month and the full previous month", () => {
		const now = Date.parse("2026-03-31T23:30:00Z");
		expect(rangeToMs({ range: "this_month" }, now)).toBe(H / 2);
		expect(rangeToMs({ range: "last_month" }, now)).toBe((31 * 24 - 1) * H);
	});

	it("uses the custom interval for the forecast horizon", () => {
		expect(
			rangeToMs({
				range: "custom",
				from: "2026-06-01T10:00:00Z",
				to: "2026-06-01T11:30:00Z",
			}),
		).toBe(1.5 * H);
	});
});

describe("isPastRange", () => {
	it("hides predictions for last month and completed custom windows only", () => {
		const now = Date.parse("2026-06-01T11:30:00Z");
		const custom = {
			range: "custom",
			from: "2026-06-01T10:00:00Z",
			to: "2026-06-01T11:30:00Z",
		} as const;
		expect(isPastRange({ range: "last_month" }, now)).toBe(true);
		expect(isPastRange({ range: "this_month" }, now)).toBe(false);
		expect(isPastRange({ range: "7d" }, now)).toBe(false);
		expect(isPastRange(custom, now + 1)).toBe(true);
		expect(isPastRange(custom, now - 1)).toBe(false);
	});
});

describe("usageEmptyStateMessage", () => {
	it("doesn't promise new points in a past window, even for paused accounts", () => {
		for (const paused of [true, false]) {
			expect(usageEmptyStateMessage(acc("a", "A", paused), true)).toContain(
				"No usage data",
			);
		}
	});

	it("prompts to select an account when none is given", () => {
		expect(usageEmptyStateMessage(undefined)).toContain("Select an account");
	});

	it("explains paused accounts are not polled", () => {
		expect(usageEmptyStateMessage(acc("a", "A", true))).toContain("paused");
	});

	it("shows the collecting message for an active account", () => {
		expect(usageEmptyStateMessage(acc("a", "A", false))).toContain(
			"Collecting usage data",
		);
	});
});
