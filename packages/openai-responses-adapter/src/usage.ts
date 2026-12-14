import type { ResponsesUsage } from "./types";

/**
 * OpenAI Responses counts cached prompt tokens inside `input_tokens` (they are
 * a subset, not an addition), unlike Anthropic where they are separate counts.
 */
export function buildResponsesUsage(
	inputTokens: number,
	cacheReadTokens: number,
	cacheCreationTokens: number,
	outputTokens: number,
): ResponsesUsage {
	const input = inputTokens + cacheReadTokens + cacheCreationTokens;
	return {
		input_tokens: input,
		output_tokens: outputTokens,
		total_tokens: input + outputTokens,
		input_tokens_details: { cached_tokens: cacheReadTokens },
	};
}
