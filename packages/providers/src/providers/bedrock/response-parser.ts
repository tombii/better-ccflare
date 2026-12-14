import { Logger } from "@better-ccflare/logger";

const log = new Logger("BedrockResponseParser");

type ClaudeResponseContentBlock =
	| { type: "text"; text: string }
	| { type: "tool_use"; id?: string; name?: string; input: unknown };

/**
 * Bedrock Converse API response structure
 *
 * This represents the raw response from Bedrock's Converse API.
 * Phase 4 transforms this to Claude Messages API format for client compatibility.
 */
export interface BedrockConverseResponse {
	output: {
		message: {
			role: string;
			content: Array<{
				type?: string;
				text?: string;
				toolUse?: {
					toolUseId?: string;
					name?: string;
					input?: unknown;
				};
				[key: string]: unknown;
			}>;
		};
	};
	stopReason: string;
	usage?: {
		inputTokens: number;
		outputTokens: number;
		totalTokens: number;
		cacheReadInputTokens?: number;
		cacheWriteInputTokens?: number;
	};
	model?: string;
}

/**
 * Transform Bedrock Converse response to Claude Messages API format
 *
 * Converts raw Bedrock JSON response to strict Claude Messages API compatibility.
 * This transformation enables clients to consume Bedrock responses identically
 * to native Claude API responses.
 *
 * Transformation mapping:
 * - output.message.content text/toolUse blocks → Anthropic text/tool_use blocks
 * - stopReason → stop_reason
 * - usage.inputTokens → usage.input_tokens
 * - usage.outputTokens → usage.output_tokens
 * - cache token counts → cache_read_input_tokens / cache_creation_input_tokens
 * - AWS-specific metadata dropped entirely (no additionalModelResponseFields, metrics.latencyMs)
 *
 * Error handling:
 * - Falls back to original response on transformation errors (graceful degradation)
 * - Logs transformation errors for debugging
 * - Clones response to preserve body for retry/logging
 *
 * @param response - Bedrock Converse API response (application/json)
 * @returns Response with Claude Messages API format body
 *
 * Example input (Bedrock):
 * ```json
 * {
 *   "output": {
 *     "message": {
 *       "role": "assistant",
 *       "content": [{ "type": "text", "text": "Hello" }]
 *     }
 *   },
 *   "stopReason": "end_turn",
 *   "usage": { "inputTokens": 10, "outputTokens": 5 }
 * }
 * ```
 *
 * Example output (Claude):
 * ```json
 * {
 *   "id": "msg_1770381324000",
 *   "type": "message",
 *   "role": "assistant",
 *   "content": [{ "type": "text", "text": "Hello" }],
 *   "model": "claude-3-5-sonnet-20241022",
 *   "stop_reason": "end_turn",
 *   "usage": { "input_tokens": 10, "output_tokens": 5 }
 * }
 * ```
 */
export async function transformNonStreamingResponse(
	response: Response,
): Promise<Response> {
	try {
		// Clone response to avoid consuming body (preserves for retry/logging)
		const clone = response.clone();
		const json = (await clone.json()) as BedrockConverseResponse;

		// Extract fields from Bedrock format
		const bedrockContent = json.output?.message?.content || [];
		const stopReason = json.stopReason;
		const usage = json.usage;

		// Claude clients cannot consume Bedrock's content-block shapes.
		const content = bedrockContent.flatMap(
			(block): ClaudeResponseContentBlock[] => {
				if (typeof block.text === "string") {
					return [{ type: "text", text: block.text }];
				}
				if (block.toolUse) {
					return [
						{
							type: "tool_use",
							id: block.toolUse.toolUseId,
							name: block.toolUse.name,
							input: block.toolUse.input ?? {},
						},
					];
				}
				log.warn(
					`Dropping unsupported Bedrock response content block: ${Object.keys(block).join(", ")}`,
				);
				return [];
			},
		);

		// Transform to Claude Messages API format
		const claudeResponse = {
			id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
			type: "message",
			role: "assistant",
			content,
			model: json.model || "claude-bedrock",
			stop_reason: stopReason,
			usage: usage
				? {
						input_tokens: usage.inputTokens,
						output_tokens: usage.outputTokens,
						...(usage.cacheReadInputTokens !== undefined
							? { cache_read_input_tokens: usage.cacheReadInputTokens }
							: {}),
						...(usage.cacheWriteInputTokens !== undefined
							? { cache_creation_input_tokens: usage.cacheWriteInputTokens }
							: {}),
					}
				: undefined,
		};

		// Return new Response with transformed JSON body
		return new Response(JSON.stringify(claudeResponse), {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	} catch (error) {
		// Graceful degradation: return original response on transformation error
		log.error(
			`Failed to transform Bedrock response: ${(error as Error).message}`,
		);
		return response;
	}
}
