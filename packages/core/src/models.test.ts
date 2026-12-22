import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
	CLAUDE_MODEL_IDS,
	DEFAULT_AGENT_MODEL,
	DEFAULT_MODEL,
	getModelDisplayName,
	getModelShortName,
	LATEST_OPUS_MODEL,
	LATEST_SONNET_MODEL,
} from "./models";
import { getModelRates, resetNanoGPTPricingCacheForTest } from "./pricing";

afterEach(() => resetNanoGPTPricingCacheForTest());

describe("Claude 5.6 model registry", () => {
	it("registers model IDs, display names, and short names", () => {
		expect(CLAUDE_MODEL_IDS.OPUS_5_6).toBe("claude-opus-5-6");
		expect(CLAUDE_MODEL_IDS.SONNET_5_6).toBe("claude-sonnet-5-6");
		expect(getModelDisplayName("claude-opus-5-6")).toBe("Claude Opus 5.6");
		expect(getModelDisplayName("claude-sonnet-5-6")).toBe("Claude Sonnet 5.6");
		expect(getModelShortName("claude-opus-5-6")).toBe("claude-opus-5.6");
		expect(getModelShortName("claude-sonnet-5-6")).toBe("claude-sonnet-5.6");
	});

	it("points latest and default aliases at Claude 5.6", () => {
		expect(LATEST_OPUS_MODEL).toBe("claude-opus-5-6");
		expect(LATEST_SONNET_MODEL).toBe("claude-sonnet-5-6");
		expect(DEFAULT_MODEL).toBe("claude-sonnet-5-6");
		expect(DEFAULT_AGENT_MODEL).toBe("claude-sonnet-5-6");
	});

	it("bundles pricing for both 5.6 models", async () => {
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			async (input) =>
				new Response(
					JSON.stringify(
						String(input).includes("models.dev")
							? { anthropic: { models: {} } }
							: { data: [] },
					),
				),
		);
		const offline = process.env.CF_PRICING_OFFLINE;
		delete process.env.CF_PRICING_OFFLINE;
		try {
			expect(await getModelRates("claude-opus-5-6")).toEqual({
				input: 4,
				output: 20,
				cacheRead: 0.2,
				cacheWrite: 5,
			});
			expect(await getModelRates("claude-sonnet-5-6")).toEqual({
				input: 2,
				output: 10,
				cacheRead: 0.1,
				cacheWrite: 2.5,
			});
		} finally {
			fetch.mockRestore();
			if (offline === undefined) delete process.env.CF_PRICING_OFFLINE;
			else process.env.CF_PRICING_OFFLINE = offline;
		}
	});
});
