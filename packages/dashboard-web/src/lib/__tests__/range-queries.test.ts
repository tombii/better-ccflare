import { describe, expect, it, spyOn } from "bun:test";
import { api } from "../../api";
import { queryKeys } from "../query-keys";

const custom = {
	range: "custom",
	from: "2026-03-01T00:00:00.000Z",
	to: "2026-03-02T00:00:00.000Z",
} as const;

describe("dashboard range queries", () => {
	it("keys every query by both custom bounds", () => {
		for (const key of [
			queryKeys.analytics(custom),
			queryKeys.insightsCache(custom),
			queryKeys.insightsContext(custom),
			queryKeys.insightsAnomalies(custom),
			queryKeys.usageHistory("account", custom),
		]) {
			expect(key.at(-1)).toMatchObject({ from: custom.from, to: custom.to });
		}
	});

	it("sends both custom bounds alongside endpoint-specific filters", async () => {
		const get = spyOn(api, "get").mockResolvedValue({});
		try {
			await api.getAnalytics(custom, { models: ["model"] });
			await api.getCacheInsights(custom, 60);
			await api.getContextInsights(custom);
			await api.getAnomalyInsights(custom, { maxEventsPerDetector: 10 });
			await api.getUsageHistory("account", custom);
			const params = get.mock.calls.map(([url]) =>
				Object.fromEntries(new URLSearchParams(url.split("?")[1])),
			);
			expect(params).toEqual([
				{ ...custom, models: "model" },
				{ ...custom, threshold: "60" },
				custom,
				{ ...custom, maxEventsPerDetector: "10" },
				{ ...custom, account: "account" },
			]);
		} finally {
			get.mockRestore();
		}
	});
});
