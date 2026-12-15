import type {
	ContentBlock,
	ConverseStreamCommandInput,
	Message,
	Tool,
	ToolChoice,
	ToolConfiguration,
	ToolResultContentBlock,
	ToolUseBlock,
} from "@aws-sdk/client-bedrock-runtime";
import { Logger } from "@better-ccflare/logger";

const log = new Logger("BedrockRequestTransformer");

/**
 * Bedrock's JSON document type (the SDK doesn't export its alias).
 */
type BedrockDocument = NonNullable<ToolUseBlock["input"]>;

/**
 * Claude Messages API content block (only the fields we translate)
 */
export interface ClaudeContentBlock {
	type: string;
	text?: string;
	// tool_use
	id?: string;
	name?: string;
	input?: Record<string, unknown>;
	// tool_result
	tool_use_id?: string;
	content?: string | ClaudeContentBlock[];
	is_error?: boolean;
}

/**
 * Claude Messages API tool definition
 */
export interface ClaudeTool {
	name: string;
	description?: string;
	input_schema: Record<string, unknown>;
}

/**
 * Claude Messages API request format
 */
export interface ClaudeRequest {
	model: string;
	messages: Array<{
		role: string;
		content: string | ClaudeContentBlock[];
	}>;
	max_tokens: number;
	temperature?: number;
	top_p?: number;
	top_k?: number;
	stop_sequences?: string[];
	system?: string | Array<{ type: string; text: string }>;
	metadata?: unknown;
	stream?: boolean;
	tools?: ClaudeTool[];
	tool_choice?: { type: string; name?: string };
}

/**
 * Bedrock Converse API input (without modelId)
 * modelId is added separately in the provider after translation
 */
export interface BedrockConverseInput {
	messages?: Message[];
	system?: Array<{ text: string }>;
	inferenceConfig?: {
		maxTokens?: number;
		temperature?: number;
		topP?: number;
		stopSequences?: string[];
	};
	toolConfig?: ToolConfiguration;
}

/**
 * Map Anthropic tool definitions to a Bedrock toolConfig.
 * Returns undefined when there are no tools so the field is omitted.
 */
function transformToolConfig(
	claudeRequest: ClaudeRequest,
): ToolConfiguration | undefined {
	const tools: Tool[] = (claudeRequest.tools ?? []).map((tool) => ({
		toolSpec: {
			name: tool.name,
			description: tool.description,
			inputSchema: {
				json: tool.input_schema as BedrockDocument,
			},
		},
	}));

	if (tools.length === 0) {
		return undefined;
	}

	// Anthropic "none" forbids tool use; Converse expresses that by omitting
	// toolConfig entirely. Emitting tools without toolChoice would allow calls.
	if (claudeRequest.tool_choice?.type === "none") {
		return undefined;
	}

	const toolChoice = transformToolChoice(claudeRequest.tool_choice);
	return toolChoice ? { tools, toolChoice } : { tools };
}

/**
 * Anthropic tool_choice → Bedrock toolChoice. "none" is handled by omitting
 * toolConfig; unknown types are omitted so the model decides.
 */
function transformToolChoice(
	toolChoice: ClaudeRequest["tool_choice"],
): ToolChoice | undefined {
	if (!toolChoice) {
		return undefined;
	}
	switch (toolChoice.type) {
		case "auto":
			return { auto: {} };
		case "any":
			return { any: {} };
		case "tool":
			return toolChoice.name ? { tool: { name: toolChoice.name } } : undefined;
		default:
			return undefined;
	}
}

function transformToolResultContent(
	content: string | ClaudeContentBlock[] | undefined,
): ToolResultContentBlock[] {
	if (typeof content === "string") {
		return [{ text: content }];
	}
	if (!Array.isArray(content) || content.length === 0) {
		return [{ text: "" }];
	}
	return content.map((block) =>
		block.type === "text" && typeof block.text === "string"
			? { text: block.text }
			: // Unmappable (e.g. image) content is preserved as JSON text rather
				// than dropped, so the model still sees the tool result.
				{ text: JSON.stringify(block) },
	);
}

function transformContentBlock(block: ClaudeContentBlock): ContentBlock | null {
	if (block.type === "text") {
		if (typeof block.text !== "string" || block.text.trim().length === 0) {
			return null;
		}
		return { text: block.text.trim() };
	}

	if (block.type === "tool_use") {
		if (!block.id || !block.name) {
			log.warn("Dropping tool_use block without id or name");
			return null;
		}
		return {
			toolUse: {
				toolUseId: block.id,
				name: block.name,
				input: (block.input ?? {}) as BedrockDocument,
			},
		};
	}

	if (block.type === "tool_result") {
		if (!block.tool_use_id) {
			log.warn("Dropping tool_result block without tool_use_id");
			return null;
		}
		return {
			toolResult: {
				toolUseId: block.tool_use_id,
				content: transformToolResultContent(block.content),
				...(block.is_error ? { status: "error" as const } : {}),
			},
		};
	}

	log.warn(`Unsupported content block type "${block.type}", dropping`);
	return null;
}

/**
 * Transform Claude Messages API request to Bedrock Converse API format
 *
 * Field mappings:
 * - messages → messages (requires content transformation)
 * - model → NOT in ConverseCommandInput (model specified separately in invokeModel())
 * - max_tokens → inferenceConfig.maxTokens
 * - temperature → inferenceConfig.temperature
 * - top_p → inferenceConfig.topP
 * - stop_sequences → inferenceConfig.stopSequences
 * - system → system (array format: [{ text: string }])
 * - tools → toolConfig.tools
 * - tool_choice → toolConfig.toolChoice (only auto/any/tool)
 *
 * Unsupported parameters (stripped with warnings):
 * - top_k - Bedrock doesn't support
 * - metadata - Not supported
 * - stream - Handled separately, not in transformation
 *
 * Content blocks:
 * - text → { text }
 * - tool_use → { toolUse: { toolUseId, name, input } }
 * - tool_result → { toolResult: { toolUseId, content, status? } }
 * - any other block type is dropped with a warning
 *
 * @param claudeRequest - Claude Messages API request
 * @returns Bedrock Converse API input (modelId added separately)
 */
export function transformMessagesRequest(
	claudeRequest: ClaudeRequest,
): BedrockConverseInput {
	// Warn about unsupported parameters
	if (claudeRequest.top_k) {
		log.warn("Bedrock does not support top_k parameter, stripping");
	}
	if (claudeRequest.metadata) {
		log.warn("Bedrock does not support metadata parameter, stripping");
	}

	// Transform system prompt to Bedrock format
	let systemPrompt: Array<{ text: string }> | undefined;
	if (claudeRequest.system) {
		if (typeof claudeRequest.system === "string") {
			systemPrompt = [{ text: claudeRequest.system }];
		} else {
			systemPrompt = claudeRequest.system.map((item) => ({
				text: item.text,
			}));
		}
	}

	// Transform messages to Bedrock format
	const transformedMessages: Message[] = [];
	for (const [index, msg] of claudeRequest.messages.entries()) {
		let content: ContentBlock[] = [];

		if (typeof msg.content === "string") {
			// Simple string content
			const text = msg.content.trim();
			if (text.length > 0) {
				content = [{ text }];
			}
		} else if (Array.isArray(msg.content)) {
			content = msg.content
				.map(transformContentBlock)
				.filter((block): block is ContentBlock => block !== null);
		} else {
			log.warn(
				`Unexpected message content type at index ${index}: ${typeof msg.content}, dropping message`,
			);
		}

		// Bedrock rejects messages with empty content arrays.
		// Skip empty messages to avoid ValidationException.
		if (content.length === 0) {
			log.warn(
				`Dropping empty message at index ${index} (role: ${msg.role}) before Bedrock transform`,
			);
			continue;
		}

		transformedMessages.push({
			role: msg.role,
			content,
		} as Message);
	}

	if (transformedMessages.length === 0) {
		throw new Error(
			"All messages were empty or contained only unsupported content and were dropped. Bedrock requires at least one non-empty message.",
		);
	}

	const toolConfig = transformToolConfig(claudeRequest);

	return {
		messages: transformedMessages,
		system: systemPrompt,
		inferenceConfig: {
			maxTokens: claudeRequest.max_tokens,
			temperature: claudeRequest.temperature,
			topP: claudeRequest.top_p,
			stopSequences: claudeRequest.stop_sequences,
		},
		// Omit the key entirely rather than sending toolConfig: undefined.
		...(toolConfig ? { toolConfig } : {}),
	};
}

/**
 * Detect if request is streaming based on stream parameter in body
 *
 * Per CONTEXT.md decision: "Detection method: Client stream parameter in request body (not headers)"
 * Default: false (non-streaming) when parameter missing
 *
 * @param request - Request object
 * @returns true if streaming mode requested
 */
export async function detectStreamingMode(request: Request): Promise<boolean> {
	try {
		const bodyText = await request.text();
		const body = JSON.parse(bodyText) as { stream?: boolean };
		return body.stream === true; // Default to false if missing
	} catch (error) {
		log.warn(
			`Failed to parse request body for streaming detection: ${(error as Error).message}`,
		);
		return false; // Default to non-streaming on error
	}
}

/**
 * Transform Claude Messages API request to Bedrock ConverseStream API format
 *
 * ConverseStreamCommandInput has the same structure as ConverseCommandInput:
 * - messages
 * - system
 * - inferenceConfig (maxTokens, temperature, topP, stopSequences)
 *
 * The only difference is the command used (ConverseStreamCommand vs ConverseCommand).
 *
 * @param claudeRequest - Claude Messages API request
 * @returns Bedrock ConverseStream API input (modelId added separately)
 */
export function transformStreamingRequest(
	claudeRequest: ClaudeRequest,
): ConverseStreamCommandInput {
	// Bedrock uses same input format for streaming and non-streaming
	// Reuse the existing transformation logic
	const nonStreamingInput = transformMessagesRequest(claudeRequest);

	// ConverseStreamCommandInput has same structure as ConverseCommandInput
	// Cast is safe because fields are identical
	return nonStreamingInput as ConverseStreamCommandInput;
}

/**
 * Check if a model supports streaming
 *
 * Heuristic for determining if model supports streaming:
 * - All Anthropic Claude models support streaming
 * - Check if modelId contains "anthropic" or "claude"
 * - Default to true (attempt streaming, fall back on error)
 *
 * @param modelId - Model identifier
 * @returns true if model likely supports streaming
 */
export function supportsStreaming(modelId: string): boolean {
	// All Claude models support streaming
	if (modelId.includes("anthropic") || modelId.includes("claude")) {
		return true;
	}
	// Default to true, will fall back on error
	return true;
}
