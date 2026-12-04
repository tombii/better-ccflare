import { describe, expect, it } from "bun:test";
import { isValidTimeZone, zoneDayBounds } from "./zone-day";

const iso = (ms: number) => new Date(ms).toISOString();

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
	let f = formatters.get(timeZone);
	if (!f) {
		f = new Intl.DateTimeFormat("en-CA", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
		formatters.set(timeZone, f);
	}
	return f;
}

function partsAt(ms: number, timeZone: string): Record<string, string> {
	return Object.fromEntries(
		formatter(timeZone)
			.formatToParts(ms)
			.map((p) => [p.type, p.value]),
	);
}

function dateKeyAt(ms: number, timeZone: string): string {
	const p = partsAt(ms, timeZone);
	return `${p.year}-${p.month}-${p.day}`;
}

/**
 * Real epoch of wall-clock `h:00` on the given local date, using the zone
 * offset observed at `probeMs` (an instant whose offset is known-correct for
 * the wall time being constructed — e.g. before a midnight transition).
 */
function wallToEpoch(
	timeZone: string,
	probeMs: number,
	year: number,
	month: number,
	day: number,
	hour: number,
): number {
	const p = partsAt(probeMs, timeZone);
	const offset =
		Date.UTC(
			Number(p.year),
			Number(p.month) - 1,
			Number(p.day),
			Number(p.hour),
			Number(p.minute),
			Number(p.second),
		) - probeMs;
	return Date.UTC(year, month - 1, day, hour) - offset;
}

describe("zoneDayBounds", () => {
	it("uses the zone's midnight, not the host's", () => {
		// 2026-07-10T00:30 in Stockholm (UTC+2) is 2026-07-09T22:30Z.
		const bounds = zoneDayBounds(
			Date.parse("2026-07-09T22:30:00Z"),
			"Europe/Stockholm",
		);
		expect(iso(bounds.startMs)).toBe("2026-07-09T22:00:00.000Z");
		expect(iso(bounds.endMs)).toBe("2026-07-10T22:00:00.000Z");
	});

	it("a 00:30 request belongs to its local day even when the host runs in UTC", () => {
		// Same instant as above; the host clock is irrelevant to the result.
		const bounds = zoneDayBounds(
			Date.parse("2026-01-14T23:30:00Z"), // 2026-01-15T00:30 Stockholm (UTC+1)
			"Europe/Stockholm",
		);
		expect(iso(bounds.startMs)).toBe("2026-01-14T23:00:00.000Z");
		expect(iso(bounds.endMs)).toBe("2026-01-15T23:00:00.000Z");
	});

	it("handles Stockholm summer and winter offsets", () => {
		const summer = zoneDayBounds(
			Date.parse("2026-07-10T12:00:00Z"),
			"Europe/Stockholm",
		);
		expect(iso(summer.startMs)).toBe("2026-07-09T22:00:00.000Z");
		expect(iso(summer.endMs)).toBe("2026-07-10T22:00:00.000Z");

		const winter = zoneDayBounds(
			Date.parse("2026-01-15T12:00:00Z"),
			"Europe/Stockholm",
		);
		expect(iso(winter.startMs)).toBe("2026-01-14T23:00:00.000Z");
		expect(iso(winter.endMs)).toBe("2026-01-15T23:00:00.000Z");
	});

	it("matches UTC for the UTC zone", () => {
		const bounds = zoneDayBounds(Date.parse("2026-07-10T12:00:00Z"), "UTC");
		expect(iso(bounds.startMs)).toBe("2026-07-10T00:00:00.000Z");
		expect(iso(bounds.endMs)).toBe("2026-07-11T00:00:00.000Z");
	});

	it("handles DST days of 23 and 25 hours", () => {
		const short = zoneDayBounds(
			Date.parse("2026-03-29T12:00:00Z"),
			"Europe/Dublin",
		);
		expect(short.endMs - short.startMs).toBe(23 * 3_600_000);
		const long = zoneDayBounds(
			Date.parse("2026-10-25T12:00:00Z"),
			"Europe/Dublin",
		);
		expect(long.endMs - long.startMs).toBe(25 * 3_600_000);
	});

	it("starts at 01:00 local when DST skips midnight (America/Havana, 2026-03-08)", () => {
		const zone = "America/Havana";
		const noon = Date.parse("2026-03-08T12:00:00Z");
		// Reference offset is the post-transition one (UTC-4); 01:00 is the
		// first wall time that exists on this date.
		const expectedStart = wallToEpoch(zone, noon, 2026, 3, 8, 1);

		const bounds = zoneDayBounds(noon, zone);

		expect(bounds.startMs).toBe(expectedStart);
		const atStart = partsAt(bounds.startMs, zone);
		expect([atStart.day, atStart.hour, atStart.minute]).toEqual([
			"08",
			"01",
			"00",
		]);
		// The millisecond before is still the previous local date.
		expect(dateKeyAt(bounds.startMs - 1, zone)).toBe("2026-03-07");
		expect(bounds.endMs - bounds.startMs).toBe(23 * 3_600_000);
	});

	it("starts at the first 00:00 when fall-back repeats midnight (America/Havana, 2026-11-01)", () => {
		const zone = "America/Havana";
		// Probe an instant still on DST (UTC-4), i.e. before the fall-back at
		// 01:00 local -> 00:00, to get the offset of the FIRST 00:00.
		const dstProbe = Date.parse("2026-10-31T12:00:00Z");
		const expectedStart = wallToEpoch(zone, dstProbe, 2026, 11, 1, 0);

		const bounds = zoneDayBounds(Date.parse("2026-11-01T12:00:00Z"), zone);

		expect(bounds.startMs).toBe(expectedStart);
		const atStart = partsAt(bounds.startMs, zone);
		expect([atStart.day, atStart.hour, atStart.minute]).toEqual([
			"01",
			"00",
			"00",
		]);
		expect(dateKeyAt(bounds.startMs - 1, zone)).toBe("2026-10-31");
		expect(bounds.endMs - bounds.startMs).toBe(25 * 3_600_000);
	});
});

describe("isValidTimeZone", () => {
	it("accepts IANA names and rejects garbage", () => {
		expect(isValidTimeZone("Europe/Stockholm")).toBe(true);
		expect(isValidTimeZone("UTC")).toBe(true);
		expect(isValidTimeZone("Not/AZone")).toBe(false);
	});
});
