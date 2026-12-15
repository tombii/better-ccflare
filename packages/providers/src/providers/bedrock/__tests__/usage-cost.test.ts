// Keep the real pricing catalogue on bundled data so cost assertions do not
// depend on a network round-trip to models.dev.
process.env.CF_PRICING_OFFLINE = "1";

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as core from "@better-ccflare/core";
import { BedrockProvider } from "../provider";
import { transformNonStreamingResponse } from "../response-parser";

const MODEL = "claude-sonnet-4-5-20250929";

function jsonResponse(payload: unknown): Response {
	return new Response(JSON.stringify(payload), {
		headers: { "content-type": "application/json" },
	});
}

function sseResponse(
	events: Array<{ event: string; data: unknown }>,
): Response {
	return new Response(
		events
			.map(
				({ event, data }) =>
					`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
			)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

describe("BedrockProvider usage cost — model passed to estimateCostUSD", () => {
	let estimateSpy: ReturnType<typeof spyOn<typeof core, "estimateCostUSD">>;

	afterEach(() => {
		estimateSpy?.mockRestore();
	});

	it("prices non-streaming usage against the response model, not 'bedrock'", async () => {
		estimateSpy = spyOn(core, "estimateCostUSD").mockResolvedValue(1.5);
		const provider = new BedrockProvider();

		const usage = await provider.extractUsageInfo(
			jsonResponse({
				model: MODEL,
				usage: { inputTokens: 1000, outputTokens: 500 },
			}),
		);

		expect(estimateSpy).toHaveBeenCalledWith(
			MODEL,
			expect.objectContaining({ inputTokens: 1000, outputTokens: 500 }),
		);
		const models = estimateSpy.mock.calls.map((call) => call[0]);
		expect(models).not.toContain("bedrock");
		expect(usage?.model).toBe(MODEL);
		expect(usage?.costUsd).toBe(1.5);
	});

	it("prices the Claude-shaped (snake_case) non-streaming usage the proxy actually saw", async () => {
		estimateSpy = spyOn(core, "estimateCostUSD").mockResolvedValue(1.5);
		const provider = new BedrockProvider();

		const usage = await provider.extractUsageInfo(
			jsonResponse({
				model: MODEL,
				usage: { input_tokens: 1000, output_tokens: 500 },
			}),
		);

		expect(estimateSpy).toHaveBeenCalledWith(
			MODEL,
			expect.objectContaining({ inputTokens: 1000, outputTokens: 500 }),
		);
		expect(usage?.costUsd).toBe(1.5);
	});

	it("prices streaming usage against the message_start model, not 'bedrock'", async () => {
		estimateSpy = spyOn(core, "estimateCostUSD").mockResolvedValue(1.5);
		const provider = new BedrockProvider();

		const usage = await provider.parseUsage(
			sseResponse([
				{
					event: "message_start",
					data: {
						type: "message_start",
						message: {
							model: MODEL,
							usage: { input_tokens: 0, output_tokens: 0 },
						},
					},
				},
				{
					event: "message_delta",
					data: {
						type: "message_delta",
						usage: { input_tokens: 1000, output_tokens: 500 },
					},
				},
				{ event: "message_stop", data: { type: "message_stop" } },
			]),
		);

		expect(estimateSpy).toHaveBeenCalledWith(
			MODEL,
			expect.objectContaining({ inputTokens: 1000, outputTokens: 500 }),
		);
		const models = estimateSpy.mock.calls.map((call) => call[0]);
		expect(models).not.toContain("bedrock");
		expect(usage?.model).toBe(MODEL);
		expect(usage?.costUsd).toBe(1.5);
	});

	it("prices streaming cache tokens from the synthesized Claude keys", async () => {
		estimateSpy = spyOn(core, "estimateCostUSD").mockResolvedValue(1.5);
		const provider = new BedrockProvider();

		const usage = await provider.parseUsage(
			sseResponse([
				{
					event: "message_start",
					data: {
						type: "message_start",
						message: { model: MODEL, usage: {} },
					},
				},
				{
					event: "message_delta",
					data: {
						type: "message_delta",
						usage: {
							input_tokens: 1000,
							output_tokens: 500,
							cache_read_input_tokens: 200,
							cache_creation_input_tokens: 100,
						},
					},
				},
				{ event: "message_stop", data: { type: "message_stop" } },
			]),
		);

		expect(estimateSpy).toHaveBeenCalledWith(
			MODEL,
			expect.objectContaining({
				inputTokens: 1000,
				outputTokens: 500,
				cacheReadInputTokens: 200,
				cacheCreationInputTokens: 100,
			}),
		);
		expect(usage?.promptTokens).toBe(1300);
		expect(usage?.totalTokens).toBe(1800);
	});

	it("prices non-streaming cache tokens preserved by the response transform", async () => {
		estimateSpy = spyOn(core, "estimateCostUSD").mockResolvedValue(1.5);
		const provider = new BedrockProvider();

		const transformed = await transformNonStreamingResponse(
			jsonResponse({
				output: {
					message: { role: "assistant", content: [{ text: "hi" }] },
				},
				stopReason: "end_turn",
				usage: {
					inputTokens: 1000,
					outputTokens: 500,
					totalTokens: 1800,
					cacheReadInputTokens: 200,
					cacheWriteInputTokens: 100,
				},
				model: MODEL,
			}),
		);

		const usage = await provider.extractUsageInfo(transformed);

		expect(estimateSpy).toHaveBeenCalledWith(
			MODEL,
			expect.objectContaining({
				inputTokens: 1000,
				outputTokens: 500,
				cacheReadInputTokens: 200,
				cacheCreationInputTokens: 100,
			}),
		);
		expect(usage?.promptTokens).toBe(1300);
		expect(usage?.totalTokens).toBe(1800);
	});

	it("leaves cost undefined and skips pricing when no model id is available", async () => {
		estimateSpy = spyOn(core, "estimateCostUSD").mockResolvedValue(1.5);
		const provider = new BedrockProvider();

		const usage = await provider.extractUsageInfo(
			jsonResponse({ usage: { inputTokens: 1000, outputTokens: 500 } }),
		);

		expect(estimateSpy).not.toHaveBeenCalled();
		expect(usage?.costUsd).toBeUndefined();
	});

	it("computes a non-zero cost for a catalogue-known model", async () => {
		core.setCostTrackingEnabled(true);
		const provider = new BedrockProvider();

		const usage = await provider.extractUsageInfo(
			jsonResponse({
				model: MODEL,
				usage: { inputTokens: 1000, outputTokens: 500 },
			}),
		);

		expect(usage?.costUsd).toBeGreaterThan(0);
	});
});
