/**
 * Calendar-day boundaries in an IANA time zone.
 *
 * The host clock is irrelevant: a request at 00:30 in the operator's zone
 * belongs to that day even when the server runs in UTC.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
	let formatter = formatters.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-GB", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
		formatters.set(timeZone, formatter);
	}
	return formatter;
}

/** True when Intl accepts the name as an IANA time zone. */
export function isValidTimeZone(timeZone: string): boolean {
	try {
		zoneFormatter(timeZone);
		return true;
	} catch {
		return false;
	}
}

/** Local calendar date as a sortable YYYY-MM-DD key. */
function localDateKey(ms: number, timeZone: string): string {
	let year = "";
	let month = "";
	let day = "";
	for (const part of zoneFormatter(timeZone).formatToParts(ms)) {
		if (part.type === "year") year = part.value;
		else if (part.type === "month") month = part.value;
		else if (part.type === "day") day = part.value;
	}
	return `${year}-${month}-${day}`;
}

/**
 * First ms in [lo, hi] where `isAtOrAfter` turns true. Local-date keys never
 * decrease in time, so the predicate is monotonic and a binary search finds
 * the exact first instant even when a wall-clock midnight is skipped (DST
 * spring-forward) or repeated (fall-back).
 */
function firstMsWhere(
	lo: number,
	hi: number,
	isAtOrAfter: (ms: number) => boolean,
): number {
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if (isAtOrAfter(mid)) hi = mid;
		else lo = mid + 1;
	}
	return lo;
}

/**
 * [start, end) of the calendar day containing `nowMs` in `timeZone`. `start`
 * is the first real instant on the target local date (01:00 when DST skips
 * midnight) and `end` the first instant of the next date, so DST days are 23
 * or 25 hours long.
 */
export function zoneDayBounds(
	nowMs: number,
	timeZone: string,
): { startMs: number; endMs: number } {
	const target = localDateKey(nowMs, timeZone);
	// 26h always reaches the previous date (max local day is 25h) and the
	// next one.
	const startMs = firstMsWhere(
		nowMs - 26 * 3_600_000,
		nowMs,
		(ms) => localDateKey(ms, timeZone) >= target,
	);
	const endMs = firstMsWhere(
		startMs,
		startMs + 26 * 3_600_000,
		(ms) => localDateKey(ms, timeZone) > target,
	);
	return { startMs, endMs };
}
