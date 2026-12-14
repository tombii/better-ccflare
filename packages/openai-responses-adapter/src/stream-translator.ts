import { Logger } from "@better-ccflare/logger";
import {
	getCustomToolNames,
	getResponseToolIdentity,
	unwrapCustomToolInput,
} from "./custom-tools";
import type { ResponsesTool } from "./types";

const log = new Logger("openai-responses-adapter");

interface State {
	lineBuffer: string;
	hasSentCreated: boolean;
	responseId: string;
	model: string;
	outputIndex: number;
	sequenceNumber: number;
	blockIndexToOutput: Map<number, number>;
	textByBlock: Map<number, string>;
	toolByBlock: Map<
		number,
		{
			callId: string;
			name: string;
			namespace?: string;
			argsBuf: string;
			custom: boolean;
			initialInput: unknown;
		}
	>;
	customToolNames: Set<string>;
	tools: ResponsesTool[];
	inputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	outputTokens: number;
	doneSent: boolean;
	/**
	 * True once the upstream delivered `message_stop`. Without it a stream that
	 * merely closed (e.g. a dropped connection) is truncated, so flush must
	 * report `response.failed` instead of synthesizing a completed response.
	 */
	sawMessageStop: boolean;
	outputItems: Array<Record<string, unknown>>;
	streamError: { type: string; message: string } | null;
}

const encoder = new TextEncoder();

/**
 * OpenAI Responses counts cached prompt tokens inside `input_tokens` (they are
 * a subset, not an addition), unlike Anthropic where they are separate counts.
 */
function buildUsage(state: State): Record<string, unknown> {
	const inputTokens =
		state.inputTokens + state.cacheReadTokens + state.cacheCreationTokens;
	return {
		input_tokens: inputTokens,
		output_tokens: state.outputTokens,
		total_tokens: inputTokens + state.outputTokens,
		input_tokens_details: { cached_tokens: state.cacheReadTokens },
	};
}

function emitSse(
	controller: TransformStreamDefaultController,
	eventType: string,
	data: unknown,
	state: State,
): void {
	const payload = Object.assign(
		{ sequence_number: state.sequenceNumber++ },
		data as object,
	);
	controller.enqueue(
		encoder.encode(`event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`),
	);
}

function emitDone(
	controller: TransformStreamDefaultController,
	state: State,
): void {
	if (state.doneSent) return;
	state.doneSent = true;

	emitSse(
		controller,
		"response.completed",
		{
			type: "response.completed",
			response: {
				id: state.responseId,
				object: "response",
				created_at: Math.floor(Date.now() / 1000),
				model: state.model,
				status: "completed",
				output: state.outputItems,
				usage: buildUsage(state),
			},
		},
		state,
	);
}

function emitFailure(
	controller: TransformStreamDefaultController,
	state: State,
	errType: string,
	errMsg: string,
): void {
	if (state.doneSent) return;
	state.doneSent = true;

	emitSse(
		controller,
		"response.failed",
		{
			type: "response.failed",
			response: {
				id: state.responseId,
				object: "response",
				created_at: Math.floor(Date.now() / 1000),
				model: state.model,
				status: "failed",
				error: { code: errType, message: errMsg },
				output: state.outputItems,
				usage: buildUsage(state),
			},
		},
		state,
	);
}

function processEvent(
	eventType: string,
	data: Record<string, unknown>,
	controller: TransformStreamDefaultController,
	state: State,
): void {
	if (state.streamError) return;
	if (eventType === "message_start") {
		const message = data.message as Record<string, unknown> | undefined;
		const usage = message?.usage as Record<string, number> | undefined;
		if (usage) {
			state.inputTokens = usage.input_tokens ?? state.inputTokens;
			state.cacheReadTokens =
				usage.cache_read_input_tokens ?? state.cacheReadTokens;
			state.cacheCreationTokens =
				usage.cache_creation_input_tokens ?? state.cacheCreationTokens;
		}

		if (!state.hasSentCreated) {
			state.hasSentCreated = true;
			const createdAt = Math.floor(Date.now() / 1000);
			const responseShape = {
				id: state.responseId,
				object: "response",
				created_at: createdAt,
				model: state.model,
				status: "in_progress",
				output: [],
			};
			emitSse(
				controller,
				"response.created",
				{ type: "response.created", response: responseShape },
				state,
			);
			emitSse(
				controller,
				"response.in_progress",
				{ type: "response.in_progress", response: responseShape },
				state,
			);
		}
		return;
	}

	if (eventType === "content_block_start") {
		const blockIndex = data.index as number;
		const contentBlock = data.content_block as Record<string, unknown>;

		// Only allocate an output slot for block types we emit events for.
		// Incrementing unconditionally (e.g. for "thinking" blocks) leaves gaps in
		// output_index that confuse clients expecting a contiguous sequence.
		if (contentBlock.type !== "text" && contentBlock.type !== "tool_use") {
			return;
		}

		const outputIdx = state.outputIndex++;
		state.blockIndexToOutput.set(blockIndex, outputIdx);

		if (contentBlock.type === "text") {
			state.textByBlock.set(blockIndex, "");
			emitSse(
				controller,
				"response.output_item.added",
				{
					type: "response.output_item.added",
					output_index: outputIdx,
					item: {
						type: "message",
						id: `${state.responseId}_msg_${outputIdx}`,
						role: "assistant",
						content: [],
						status: "in_progress",
					},
				},
				state,
			);
			emitSse(
				controller,
				"response.content_part.added",
				{
					type: "response.content_part.added",
					item_id: `${state.responseId}_msg_${outputIdx}`,
					output_index: outputIdx,
					content_index: 0,
					part: { type: "output_text", text: "" },
				},
				state,
			);
		} else if (contentBlock.type === "tool_use") {
			const custom = state.customToolNames.has(contentBlock.name as string);
			const identity = getResponseToolIdentity(
				contentBlock.name as string,
				state.tools,
			);
			state.toolByBlock.set(blockIndex, {
				callId: contentBlock.id as string,
				...identity,
				argsBuf: "",
				custom,
				initialInput: contentBlock.input,
			});
			emitSse(
				controller,
				"response.output_item.added",
				{
					type: "response.output_item.added",
					output_index: outputIdx,
					item: {
						type: custom ? "custom_tool_call" : "function_call",
						id: `${state.responseId}_${custom ? "ctc" : "fc"}_${outputIdx}`,
						call_id: contentBlock.id as string,
						...identity,
						...(custom ? { input: "" } : { arguments: "" }),
						status: "in_progress",
					},
				},
				state,
			);
		}
		return;
	}

	if (eventType === "content_block_delta") {
		const blockIndex = data.index as number;
		const delta = data.delta as Record<string, unknown>;
		const outputIdx = state.blockIndexToOutput.get(blockIndex);

		if (outputIdx === undefined) {
			log.warn(`content_block_delta for unknown block index ${blockIndex}`);
			return;
		}

		if (delta.type === "text_delta") {
			const text = delta.text as string;
			const current = state.textByBlock.get(blockIndex) ?? "";
			state.textByBlock.set(blockIndex, current + text);

			emitSse(
				controller,
				"response.output_text.delta",
				{
					type: "response.output_text.delta",
					item_id: `${state.responseId}_msg_${outputIdx}`,
					output_index: outputIdx,
					content_index: 0,
					delta: text,
				},
				state,
			);
		} else if (delta.type === "input_json_delta") {
			const partial = (delta.partial_json as string) ?? "";
			const tool = state.toolByBlock.get(blockIndex);
			if (tool) {
				tool.argsBuf += partial;
				// Custom input is wrapped in JSON upstream. Wait for the whole
				// string so escaped newlines, quotes and Unicode remain lossless.
				if (tool.custom) return;
				emitSse(
					controller,
					"response.function_call_arguments.delta",
					{
						type: "response.function_call_arguments.delta",
						item_id: `${state.responseId}_fc_${outputIdx}`,
						output_index: outputIdx,
						call_id: tool.callId,
						delta: partial,
					},
					state,
				);
			}
		}
		return;
	}

	if (eventType === "content_block_stop") {
		const blockIndex = data.index as number;
		const outputIdx = state.blockIndexToOutput.get(blockIndex);

		if (outputIdx === undefined) {
			log.warn(`content_block_stop for unknown block index ${blockIndex}`);
			return;
		}

		if (state.textByBlock.has(blockIndex)) {
			const fullText = state.textByBlock.get(blockIndex) ?? "";
			emitSse(
				controller,
				"response.output_text.done",
				{
					type: "response.output_text.done",
					item_id: `${state.responseId}_msg_${outputIdx}`,
					output_index: outputIdx,
					content_index: 0,
					text: fullText,
				},
				state,
			);
			emitSse(
				controller,
				"response.content_part.done",
				{
					type: "response.content_part.done",
					item_id: `${state.responseId}_msg_${outputIdx}`,
					output_index: outputIdx,
					content_index: 0,
					part: { type: "output_text", text: fullText },
				},
				state,
			);
			const doneItem: Record<string, unknown> = {
				type: "message",
				id: `${state.responseId}_msg_${outputIdx}`,
				role: "assistant",
				content: [{ type: "output_text", text: fullText }],
				status: "completed",
			};
			state.outputItems.push(doneItem);
			emitSse(
				controller,
				"response.output_item.done",
				{
					type: "response.output_item.done",
					output_index: outputIdx,
					item: doneItem,
				},
				state,
			);
		} else if (state.toolByBlock.has(blockIndex)) {
			// biome-ignore lint/style/noNonNullAssertion: guarded by the has() check above — TS can't narrow Map.get() from a prior has() call.
			const tool = state.toolByBlock.get(blockIndex)!;
			if (tool.custom) {
				let input: string;
				try {
					input = unwrapCustomToolInput(
						tool.argsBuf ? JSON.parse(tool.argsBuf) : tool.initialInput,
					);
				} catch {
					processEvent(
						"error",
						{
							error: {
								type: "invalid_response_error",
								message:
									"Upstream custom tool call did not contain a text input",
							},
						},
						controller,
						state,
					);
					return;
				}
				const itemId = `${state.responseId}_ctc_${outputIdx}`;
				if (input.length > 0) {
					emitSse(
						controller,
						"response.custom_tool_call_input.delta",
						{
							type: "response.custom_tool_call_input.delta",
							item_id: itemId,
							output_index: outputIdx,
							call_id: tool.callId,
							delta: input,
						},
						state,
					);
				}
				emitSse(
					controller,
					"response.custom_tool_call_input.done",
					{
						type: "response.custom_tool_call_input.done",
						item_id: itemId,
						output_index: outputIdx,
						call_id: tool.callId,
						input,
					},
					state,
				);
				const doneItem = {
					type: "custom_tool_call",
					id: itemId,
					call_id: tool.callId,
					name: tool.name,
					...(tool.namespace ? { namespace: tool.namespace } : {}),
					input,
					status: "completed",
				};
				state.outputItems.push(doneItem);
				emitSse(
					controller,
					"response.output_item.done",
					{
						type: "response.output_item.done",
						output_index: outputIdx,
						item: doneItem,
					},
					state,
				);
				return;
			}
			emitSse(
				controller,
				"response.function_call_arguments.done",
				{
					type: "response.function_call_arguments.done",
					item_id: `${state.responseId}_fc_${outputIdx}`,
					output_index: outputIdx,
					call_id: tool.callId,
					name: tool.name,
					...(tool.namespace ? { namespace: tool.namespace } : {}),
					arguments: tool.argsBuf,
				},
				state,
			);
			const doneItem: Record<string, unknown> = {
				type: "function_call",
				id: `${state.responseId}_fc_${outputIdx}`,
				call_id: tool.callId,
				name: tool.name,
				...(tool.namespace ? { namespace: tool.namespace } : {}),
				arguments: tool.argsBuf,
				status: "completed",
			};
			state.outputItems.push(doneItem);
			emitSse(
				controller,
				"response.output_item.done",
				{
					type: "response.output_item.done",
					output_index: outputIdx,
					item: doneItem,
				},
				state,
			);
		}
		return;
	}

	if (eventType === "message_delta") {
		const usage = data.usage as Record<string, number> | undefined;
		// Prefer the final delta's counts: OpenAI-compatible transforms put the
		// real prompt usage here (message_start carries zeros), while a native
		// Anthropic stream repeats the same input count, so overwriting (rather
		// than adding) avoids double-counting.
		if (usage) {
			state.inputTokens = usage.input_tokens ?? state.inputTokens;
			state.cacheReadTokens =
				usage.cache_read_input_tokens ?? state.cacheReadTokens;
			state.cacheCreationTokens =
				usage.cache_creation_input_tokens ?? state.cacheCreationTokens;
			state.outputTokens = usage.output_tokens ?? 0;
		}
		return;
	}

	if (eventType === "message_stop") {
		state.sawMessageStop = true;
		emitDone(controller, state);
		return;
	}

	if (eventType === "error") {
		const err = data.error as Record<string, unknown> | undefined;
		const errType = (err?.type as string) ?? "api_error";
		const errMsg =
			(err?.message as string) ?? "An error occurred during streaming";
		state.streamError = { type: errType, message: errMsg };
		emitFailure(controller, state, errType, errMsg);
		return;
	}

	// Codex provider emits Anthropic `ping` events as keepalives during
	// long-running requests.  Forward as an SSE comment so the reverse
	// proxy's idle timeout does not kill the connection.
	if (eventType === "ping") {
		controller.enqueue(encoder.encode(": keepalive\n\n"));
		return;
	}
}

function parseAndProcessChunk(
	rawEvents: string[],
	controller: TransformStreamDefaultController,
	state: State,
): void {
	for (const rawEvent of rawEvents) {
		if (!rawEvent.trim()) continue;

		const lines = rawEvent.split(/\r?\n/);
		let eventType = "";
		let dataStr = "";

		for (const line of lines) {
			if (line.startsWith("event: ")) {
				eventType = line.slice(7).trim();
			} else if (line.startsWith("data: ")) {
				dataStr = line.slice(6).trim();
			}
		}

		if (!eventType || !dataStr) continue;

		try {
			const data = JSON.parse(dataStr) as Record<string, unknown>;
			processEvent(eventType, data, controller, state);
		} catch {
			// Upstream SSE data can contain prompt or tool payloads. Keep parse
			// diagnostics deliberately payload-blind, including the event field.
			log.warn("Failed to parse upstream SSE event data");
		}
	}
}

export function translateAnthropicStreamToResponses(
	anthropicResponse: Response,
	responseId: string,
	model: string,
	tools?: ResponsesTool[],
): Response {
	if (!anthropicResponse.body) {
		return new Response(null, { status: anthropicResponse.status });
	}

	// Per-request decoder: TextDecoder is stateful (buffers incomplete UTF-8
	// sequences across chunks), so a shared singleton would corrupt concurrent streams.
	const decoder = new TextDecoder();

	const state: State = {
		lineBuffer: "",
		hasSentCreated: false,
		responseId,
		model,
		outputIndex: 0,
		sequenceNumber: 0,
		blockIndexToOutput: new Map(),
		textByBlock: new Map(),
		toolByBlock: new Map(),
		customToolNames: getCustomToolNames(tools),
		tools: tools ?? [],
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		outputTokens: 0,
		doneSent: false,
		sawMessageStop: false,
		outputItems: [],
		streamError: null,
	};

	const transformedBody = anthropicResponse.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				try {
					state.lineBuffer += decoder.decode(chunk, { stream: true });

					// Split into frames (delimited by \r?\n\r?\n), keep the trailing
					// partial frame buffered. The delimiter is two or four bytes
					// depending on framing, so track each match's own length rather
					// than assuming 2 — otherwise a CRLF stream leaks "\r\n" into the
					// next frame. Reuses this single scan for both boundary discovery
					// and frame extraction instead of re-splitting the same text.
					const rawEvents: string[] = [];
					let cursor = 0;
					for (const match of state.lineBuffer.matchAll(/\r?\n\r?\n/g)) {
						rawEvents.push(state.lineBuffer.slice(cursor, match.index));
						cursor = match.index + match[0].length;
					}
					if (cursor === 0) return;

					state.lineBuffer = state.lineBuffer.slice(cursor);
					parseAndProcessChunk(rawEvents, controller, state);
				} catch (err) {
					log.warn(`Stream transform error: ${String(err)}`);
				}
			},

			flush(controller) {
				try {
					// Flush remaining buffered UTF-8 bytes and release decoder's internal buffer
					const remaining = decoder.decode();
					if (remaining) state.lineBuffer += remaining;

					// Process any remaining buffered content
					if (state.lineBuffer.trim()) {
						parseAndProcessChunk([state.lineBuffer], controller, state);
						state.lineBuffer = "";
					}
					// A stream that never delivered message_stop was truncated
					// upstream; report it as failed rather than synthesizing a
					// completed response. A prior upstream error already emitted
					// response.failed (doneSent guard).
					if (state.sawMessageStop) {
						emitDone(controller, state);
					} else {
						emitFailure(
							controller,
							state,
							"api_error",
							"Upstream stream ended before message_stop",
						);
					}
				} catch (err) {
					log.warn(`Stream flush error: ${String(err)}`);
				}
			},
		}),
	);

	return new Response(transformedBody, {
		status: anthropicResponse.status,
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
		},
	});
}
