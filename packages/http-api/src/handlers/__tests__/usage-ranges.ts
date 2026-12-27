import { expect, it, setSystemTime } from "bun:test";
import { DatabaseOperations } from "@better-ccflare/database";
import type { APIContext } from "../../types";

export function testUsageRanges(
	name: string,
	check: (
		context: APIContext,
		params: URLSearchParams,
		timestamps: number[],
	) => Promise<void>,
) {
	const now = "2026-11-13T12:00:00Z";
	for (const [range, from, to] of [
		["this_month", "2026-11-01T00:00:00Z", now],
		// October in Dublin includes the extra hour when daylight saving ends.
		["last_month", "2026-09-30T23:00:00Z", "2026-11-01T00:00:00Z"],
		["custom", "2025-02-11T12:15:00Z", "2025-02-11T16:45:00Z"],
	]) {
		it(`${name} includes the start and excludes the end of ${range}`, async () => {
			const dbOps = new DatabaseOperations(":memory:", { walMode: false });
			const params = new URLSearchParams({ range });
			if (range === "custom") {
				params.set("from", from);
				params.set("to", to);
			}
			const start = Date.parse(from);
			const end = Date.parse(to);
			const timestamps = [start - 1, start, end - 1, end];
			setSystemTime(new Date(now));
			try {
				await check({ dbOps } as APIContext, params, timestamps);
			} finally {
				setSystemTime();
				dbOps.dispose();
			}
		});
	}
}

export async function expectInvalidRange(
	handler: (params: URLSearchParams) => Promise<Response>,
) {
	const response = await handler(
		new URLSearchParams("account=acc1&range=custom"),
	);
	expect(response.status).toBe(400);
	expect(await response.json()).toEqual({
		error: "Custom range requires valid from and to dates, with from before to",
	});
}
