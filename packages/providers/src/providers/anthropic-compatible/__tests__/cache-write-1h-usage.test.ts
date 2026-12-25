import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as core from "@better-ccflare/core";
import { AnthropicCompatibleProvider } from "../provider";

const usage = {
	input_tokens: 100,
	output_tokens: 20,
	cache_creation_input_tokens: 10,
	cache_creation: {
		ephemeral_5m_input_tokens: 4,
		ephemeral_1h_input_tokens: 6,
	},
};

// The cost this provider estimates overrides the usage collector's, so the
// breakdown has to reach the price estimate here as well.
describe("anthropic-compatible usage with a 1h cache-write breakdown", () => {
	let estimate: ReturnType<typeof spyOn<typeof core, "estimateCostUSD">>;

	beforeEach(() => {
		estimate = spyOn(core, "estimateCostUSD").mockResolvedValue(1);
	});
	afterEach(() => estimate.mockRestore());

	it.each([
		[
			"SSE",
			"text/event-stream",
			`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "claude-opus-4-5", usage } })}\n\nevent: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 20 } })}\n\n`,
		],
		[
			"JSON",
			"application/json",
			JSON.stringify({ model: "claude-opus-4-5", usage }),
		],
	])("%s: reports and prices it", async (_, contentType, body) => {
		const result = await new AnthropicCompatibleProvider().extractUsageInfo(
			new Response(body, { headers: { "content-type": contentType } }),
		);

		expect(result?.cacheCreation1hInputTokens).toBe(6);
		expect(estimate.mock.calls[0]?.[1]).toMatchObject({
			cacheCreationInputTokens: 10,
			cacheCreation1hInputTokens: 6,
		});
	});
});
