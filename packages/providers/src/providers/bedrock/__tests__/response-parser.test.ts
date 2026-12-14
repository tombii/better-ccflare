import { describe, expect, it } from "bun:test";
import { transformNonStreamingResponse } from "../response-parser";

function bedrockResponse(payload: unknown): Response {
	return new Response(JSON.stringify(payload), {
		headers: { "content-type": "application/json" },
	});
}

describe("transformNonStreamingResponse — content blocks", () => {
	it("maps Bedrock text and toolUse blocks to Anthropic blocks", async () => {
		const transformed = await transformNonStreamingResponse(
			bedrockResponse({
				output: {
					message: {
						role: "assistant",
						content: [
							{ text: "Let me check the weather." },
							{
								toolUse: {
									toolUseId: "tool_1",
									name: "get_weather",
									input: { city: "NYC" },
								},
							},
						],
					},
				},
				stopReason: "tool_use",
				usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
				model: "claude-sonnet-4-5-20250929",
			}),
		);

		const json = (await transformed.json()) as {
			content: unknown[];
			stop_reason: string;
		};

		expect(json.content).toEqual([
			{ type: "text", text: "Let me check the weather." },
			{
				type: "tool_use",
				id: "tool_1",
				name: "get_weather",
				input: { city: "NYC" },
			},
		]);
		expect(json.stop_reason).toBe("tool_use");
	});

	it("drops content blocks Anthropic clients cannot consume", async () => {
		const transformed = await transformNonStreamingResponse(
			bedrockResponse({
				output: {
					message: {
						role: "assistant",
						content: [
							{ text: "kept" },
							{ image: { format: "png", source: { bytes: [] } } },
							{ reasoningContent: { reasoningText: { text: "hidden" } } },
						],
					},
				},
				stopReason: "end_turn",
				usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			}),
		);

		const json = (await transformed.json()) as { content: unknown[] };

		expect(json.content).toEqual([{ type: "text", text: "kept" }]);
	});

	it("preserves cache token counts in Claude usage", async () => {
		const transformed = await transformNonStreamingResponse(
			bedrockResponse({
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
				model: "claude-sonnet-4-5-20250929",
			}),
		);

		const json = (await transformed.json()) as {
			usage: Record<string, number>;
		};

		expect(json.usage).toEqual({
			input_tokens: 1000,
			output_tokens: 500,
			cache_read_input_tokens: 200,
			cache_creation_input_tokens: 100,
		});
	});
});
