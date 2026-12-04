import { Logger } from "@better-ccflare/logger";
import { normalizeOpenAIContent } from "./content";
import type { TransformStreamContext } from "./types";
import { repairTruncatedToolJson } from "./utils";

const log = new Logger("openai-formats");

export interface TransformStreamingResponseOptions {
	contextWindowForModel?: (model: string) => number | undefined;
	fallbackModel?: string;
}

/**
 * Sanitize headers by removing provider-specific headers
 */
export function sanitizeHeaders(headers: Headers): Headers {
	const sanitized = new Headers();

	for (const [key, value] of headers.entries()) {
		// Skip provider-specific headers
		if (
			!key.startsWith("x-ratelimit-") &&
			!key.startsWith("openai-") &&
			key !== "access-control-expose-headers"
		) {
			sanitized.set(key, value);
		}
	}

	// Add back important headers that should be preserved
	sanitized.set(
		"content-type",
		headers.get("content-type") || "application/json",
	);

	return sanitized;
}

/**
 * Emit a single content_block_delta event with the complete accumulated JSON.
 * Mirrors qwen-code's StreamingToolCallParser: buffer all chunks, emit at stream end.
 */
function emitToolCallJson(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	index: number,
	accumulated: string,
) {
	const repair = repairTruncatedToolJson(accumulated);
	const finalJson = accumulated + repair;

	// Validate the result is parseable JSON
	try {
		JSON.parse(finalJson);
	} catch {
		log.warn(
			`Tool call JSON at index ${index} still invalid after repair: ${finalJson.slice(0, 200)}`,
		);
	}

	const contentBlockDelta = {
		type: "content_block_delta",
		index,
		delta: {
			type: "input_json_delta",
			partial_json: finalJson,
		},
	};
	controller.enqueue(encoder.encode(`event: content_block_delta\n`));
	controller.enqueue(
		encoder.encode(`data: ${JSON.stringify(contentBlockDelta)}\n\n`),
	);
}

/**
 * Close the text or thinking block that is currently open, if any.
 *
 * Providers alternate reasoning and text mid-stream (reasoning → text →
 * reasoning) and only one of those two kinds is open at a time, so the open
 * block is tracked by index instead of per-kind "sent start" / "closed" flags:
 * those went stale after a stop and made later deltas target a stopped index.
 */
function closeOpenContentBlock(
	context: TransformStreamContext,
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
) {
	if (context.openBlockIndex === undefined) return;
	const contentBlockStop = {
		type: "content_block_stop",
		index: context.openBlockIndex,
	};
	controller.enqueue(encoder.encode(`event: content_block_stop\n`));
	controller.enqueue(
		encoder.encode(`data: ${JSON.stringify(contentBlockStop)}\n\n`),
	);
	context.openBlockIndex = undefined;
}

/**
 * Close any open text/thinking block and start a new one at the next Anthropic
 * block index. Returns the new block's index.
 */
function openContentBlock(
	context: TransformStreamContext,
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	contentBlock:
		| { type: "thinking"; thinking: string }
		| { type: "text"; text: string },
): number {
	closeOpenContentBlock(context, controller, encoder);
	const index = context.nextBlockIndex++;
	const contentBlockStart = {
		type: "content_block_start",
		index,
		content_block: contentBlock,
	};
	controller.enqueue(encoder.encode(`event: content_block_start\n`));
	controller.enqueue(
		encoder.encode(`data: ${JSON.stringify(contentBlockStart)}\n\n`),
	);
	context.openBlockIndex = index;
	return index;
}

/**
 * Emit content_block_stop for any still-open tool call blocks, then the
 * terminal message_delta and message_stop events.
 * Shared between [DONE] handler and flush handler.
 *
 * @param toolCallBlockIndices - Maps OpenAI tool_call delta index → Anthropic block index.
 *   Pass null when stopReason is "end_turn" (text-only response).
 */
function emitStreamEnd(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	contextWindowSize: number | undefined,
	stopReason: "tool_use" | "end_turn",
	promptTokens: number,
	completionTokens: number,
	toolCallBlockIndices: Record<number, number> | null,
	cacheReadInputTokens: number,
	cacheCreationInputTokens: number,
) {
	if (toolCallBlockIndices) {
		// Tool call blocks — use Anthropic block indices (not OpenAI tool_call indices)
		for (const anthropicIdx of Object.values(toolCallBlockIndices)) {
			const contentBlockStop = {
				type: "content_block_stop",
				index: anthropicIdx,
			};
			controller.enqueue(
				encoder.encode(`event: content_block_stop
`),
			);
			controller.enqueue(
				encoder.encode(`data: ${JSON.stringify(contentBlockStop)}

`),
			);
		}
	}

	// Send message_delta with appropriate stop_reason
	const advertisedContextWindow =
		Number.isFinite(promptTokens) &&
		promptTokens >= 0 &&
		typeof contextWindowSize === "number" &&
		Number.isFinite(contextWindowSize) &&
		contextWindowSize > 0
			? contextWindowSize
			: undefined;
	// promptTokens is the upstream cache-inclusive total (OpenAI/xAI semantics);
	// Anthropic's input_tokens and context_window.current_usage.input_tokens are
	// both additive and must exclude the cached subset, otherwise the proxy's
	// usage collector adds input_tokens and cache_read_input_tokens together and
	// records the cached prompt twice.
	const cachedTokens = Math.max(
		0,
		Math.min(cacheReadInputTokens, promptTokens),
	);
	const uncachedInputTokens = Math.max(0, promptTokens - cachedTokens);
	const messageDelta = {
		type: "message_delta",
		delta: {
			stop_reason: stopReason,
			stop_sequence: null,
		},
		usage: {
			input_tokens: uncachedInputTokens,
			output_tokens: completionTokens,
			cache_read_input_tokens: cachedTokens,
			cache_creation_input_tokens: cacheCreationInputTokens,
		},
		...(advertisedContextWindow
			? {
					context_window: {
						// Same additive-normalization as usage above, matching the
						// normalization CodexProvider applies via normalizeCodexInputUsage.
						current_usage: {
							input_tokens: uncachedInputTokens,
							cache_read_input_tokens: cachedTokens,
							cache_creation_input_tokens: cacheCreationInputTokens,
						},
						context_window_size: advertisedContextWindow,
					},
				}
			: {}),
	};
	controller.enqueue(encoder.encode(`event: message_delta\n`));
	controller.enqueue(
		encoder.encode(`data: ${JSON.stringify(messageDelta)}\n\n`),
	);

	// Send message_stop
	const messageStop = {
		type: "message_stop",
	};
	controller.enqueue(encoder.encode(`event: message_stop\n`));
	controller.enqueue(
		encoder.encode(`data: ${JSON.stringify(messageStop)}\n\n`),
	);
}

/**
 * Transform OpenAI Server-Sent Events (SSE) streaming response to Anthropic SSE format.
 *
 * Tool call handling mirrors qwen-code's StreamingToolCallParser:
 * ALL argument chunks are buffered (appended), no deltas are emitted during streaming.
 * The complete accumulated JSON is emitted as a single input_json_delta at [DONE] or flush.
 */
export function transformStreamingResponse(
	response: Response,
	options: TransformStreamingResponseOptions = {},
): Response {
	if (!response.body) {
		return response;
	}

	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	// Use pipeThrough to transform the stream while preserving clonability.
	// Streaming state lives in this closure variable (rather than `this` on the
	// handler object) so it can be fully typed without `any` — the DOM lib's
	// Transformer callbacks don't allow attaching arbitrary properties to `this`.
	let streamContext: TransformStreamContext | null = null;
	const transformedBody = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			start(_controller) {
				// Initialize context object for streaming state
				streamContext = {
					buffer: "",
					hasStarted: false,
					extractedModel: options.fallbackModel || "unknown",
					contextWindowSize: undefined,
					hasSentStart: false,
					hasSeenFinishReason: false,
					hasEmittedError: false,
					promptTokens: 0,
					completionTokens: 0,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					encounteredToolCall: false,
					toolCallAccumulators: {},
					nextBlockIndex: 0,
					toolCallBlockIndices: {},
					maxToolCallLength: 1_000_000,
					maxToolCallIndex: 100,
				};
			},
			transform(chunk, controller) {
				try {
					if (!streamContext) {
						log.error("TransformStream context not initialized");
						return;
					}
					// Bind to a non-null local so TypeScript's null-narrowing holds for
					// the rest of this call. The outer `streamContext` is itself
					// reassigned later in this same function (on [DONE]) and in
					// `flush`, which would otherwise widen it back to `T | null` at
					// every use below.
					const context = streamContext;
					if (context.hasEmittedError) return;
					// Decode the chunk and add to buffer
					context.buffer += decoder.decode(chunk, { stream: true });
					const lines = context.buffer.split("\n");
					// Keep incomplete line in buffer
					context.buffer = lines.pop() || "";

					for (const line of lines) {
						if (context.hasEmittedError) break;
						const trimmed = line.trim();
						if (!trimmed?.startsWith("data:")) continue;

						const dataStr = trimmed.slice(5).trim();

						// Handle [DONE] marker
						if (dataStr === "[DONE]") {
							if (context.encounteredToolCall) {
								// A text/thinking block may have opened after the tool
								// calls started; close it before the tool blocks.
								closeOpenContentBlock(context, controller, encoder);
								// Emit buffered JSON for all tool calls, then stop events.
								// Use Anthropic block indices (from toolCallBlockIndices), not OpenAI tool_call indices.
								for (const [openaiIdx, anthropicIdx] of Object.entries(
									context.toolCallBlockIndices,
								)) {
									const numIdx = Number.parseInt(openaiIdx, 10);
									const accumulated =
										context.toolCallAccumulators[numIdx] || "";
									emitToolCallJson(
										controller,
										encoder,
										anthropicIdx,
										accumulated,
									);
								}
								emitStreamEnd(
									controller,
									encoder,
									context.contextWindowSize,
									"tool_use",
									context.promptTokens,
									context.completionTokens,
									context.toolCallBlockIndices,
									context.cacheReadInputTokens,
									context.cacheCreationInputTokens,
								);
							} else if (context.hasSentStart) {
								// Close whichever text/thinking block is still open (a
								// no-op when the stream carried only empty content) and
								// still emit message_delta/message_stop so the client
								// never sees an unterminated message. Gated on
								// hasSentStart because [DONE] is handled before
								// message_start is emitted, so a body of only `[DONE]`
								// never started a message.
								closeOpenContentBlock(context, controller, encoder);
								emitStreamEnd(
									controller,
									encoder,
									context.contextWindowSize,
									"end_turn",
									context.promptTokens,
									context.completionTokens,
									null,
									context.cacheReadInputTokens,
									context.cacheCreationInputTokens,
								);
							}

							// Cleanup entire context after stream completion
							streamContext = null;
							continue;
						}

						// Parse OpenAI chunk
						try {
							const data = JSON.parse(dataStr);

							// A gateway can answer HTTP 200 and then report the failure
							// in-band. Surface it as an Anthropic error frame and end the
							// message there — falling through would finish the message as
							// a successful (empty) end_turn.
							if (data.error) {
								const upstreamError = data.error as {
									type?: string;
									message?: string;
								};
								const errorEvent = {
									type: "error",
									error: {
										type: upstreamError.type || "api_error",
										message: upstreamError.message || "Upstream provider error",
									},
								};
								controller.enqueue(encoder.encode(`event: error\n`));
								controller.enqueue(
									encoder.encode(`data: ${JSON.stringify(errorEvent)}\n\n`),
								);
								context.hasEmittedError = true;
								continue;
							}

							// Truthy, not `!= null`: some senders emit `finish_reason: ""` on
							// every chunk to mean "still generating", and treating that as a
							// declaration would finish a dropped connection as a success.
							if (data.choices?.[0]?.finish_reason) {
								context.hasSeenFinishReason = true;
							}

							// Extract model from first chunk
							if (!context.hasStarted && data.model) {
								context.extractedModel = data.model;
								context.contextWindowSize = options.contextWindowForModel?.(
									data.model,
								);
								context.hasStarted = true;
							}

							// Extract usage data if present (typically in last chunk before [DONE])
							if (data.usage) {
								if (data.usage.prompt_tokens) {
									context.promptTokens = data.usage.prompt_tokens;
								}
								if (data.usage.completion_tokens) {
									context.completionTokens = data.usage.completion_tokens;
								}
								// Extract cache statistics from prompt_tokens_details (Qwen/DashScope)
								if (data.usage.prompt_tokens_details) {
									const details = data.usage.prompt_tokens_details as {
										cache_creation_input_tokens?: number;
										cached_tokens?: number;
									};
									if (details.cache_creation_input_tokens) {
										context.cacheCreationInputTokens =
											details.cache_creation_input_tokens;
									}
									if (details.cached_tokens) {
										context.cacheReadInputTokens = details.cached_tokens;
									}
								}
							}

							// Send message_start on first chunk
							if (!context.hasSentStart) {
								context.hasSentStart = true;
								const messageStart = {
									type: "message_start",
									message: {
										id: `msg_${Date.now()}`,
										type: "message",
										role: "assistant",
										content: [],
										model: context.extractedModel,
										stop_reason: null,
										stop_sequence: null,
										usage: {
											input_tokens: 0,
											output_tokens: 0,
										},
									},
								};
								controller.enqueue(encoder.encode(`event: message_start\n`));
								controller.enqueue(
									encoder.encode(`data: ${JSON.stringify(messageStart)}\n\n`),
								);

								// Send ping
								const ping = { type: "ping" };
								controller.enqueue(encoder.encode(`event: ping\n`));
								controller.enqueue(
									encoder.encode(`data: ${JSON.stringify(ping)}\n\n`),
								);
							}

							const delta = data.choices?.[0]?.delta;

							// reasoning_content and content can coexist in one delta, and a
							// delta can also carry the start of a tool call — handle
							// thinking and text first so nothing is dropped and the block
							// order matches the non-streaming converter (thinking → text
							// → tool_use). The tool branch below closes the open
							// text/thinking block before it opens its tool_use block.
							// CodeBuddy emits the same text as `reasoning` for some models;
							// prefer whichever is non-empty since the other may be "".
							const reasoningText =
								delta?.reasoning_content ||
								(delta as { reasoning?: unknown } | undefined)?.reasoning;
							// Some gateways (Mistral/GLM) stream `content` as an array of
							// blocks; reasoning_content wins when both carry thinking.
							const normalized = normalizeOpenAIContent(delta?.content);
							const thinkingText =
								typeof reasoningText === "string" && reasoningText
									? reasoningText
									: normalized.thinking;
							if (thinkingText) {
								// DeepSeek/reasoning providers emit reasoning_content before
								// text. A new block opens when none was started yet, or when
								// the previous one was already closed (reasoning can resume
								// after text).
								let thinkingIndex = context.thinkingBlockIndex;
								if (
									thinkingIndex === undefined ||
									context.openBlockIndex !== thinkingIndex
								) {
									thinkingIndex = openContentBlock(
										context,
										controller,
										encoder,
										{ type: "thinking", thinking: "" },
									);
									context.thinkingBlockIndex = thinkingIndex;
								}
								const thinkingDelta = {
									type: "content_block_delta",
									index: thinkingIndex,
									delta: { type: "thinking_delta", thinking: thinkingText },
								};
								controller.enqueue(
									encoder.encode(`event: content_block_delta\n`),
								);
								controller.enqueue(
									encoder.encode(`data: ${JSON.stringify(thinkingDelta)}\n\n`),
								);
							}
							if (normalized.hasContent) {
								// Same reopening rule for text: monotonic nextBlockIndex keeps
								// the block clear of tool_use blocks and of an earlier,
								// already-closed text block.
								let textIndex = context.textBlockIndex;
								if (
									textIndex === undefined ||
									context.openBlockIndex !== textIndex
								) {
									textIndex = openContentBlock(context, controller, encoder, {
										type: "text",
										text: "",
									});
									context.textBlockIndex = textIndex;
								}
								const contentBlockDelta = {
									type: "content_block_delta",
									index: textIndex,
									delta: { type: "text_delta", text: normalized.text },
								};
								controller.enqueue(
									encoder.encode(`event: content_block_delta\n`),
								);
								controller.enqueue(
									encoder.encode(
										`data: ${JSON.stringify(contentBlockDelta)}\n\n`,
									),
								);
							}

							// Handle tool call deltas — always buffer, never emit.
							// An empty array means "no tool calls in this delta" (CodeBuddy
							// sends `"tool_calls": []` on every chunk); it is simply skipped
							// here, and the text/reasoning above already ran.
							if (delta?.tool_calls?.length) {
								for (const toolCall of delta.tool_calls) {
									context.encounteredToolCall = true;
									const idx = toolCall.index;

									// Validate tool call index bounds
									if (
										typeof idx !== "number" ||
										idx < 0 ||
										idx >= context.maxToolCallIndex
									) {
										log.warn(
											`Invalid tool call index: ${idx} (max: ${context.maxToolCallIndex})`,
										);
										continue;
									}

									// Send content_block_start on first tool call chunk.
									// Assign a monotonic Anthropic block index — do NOT reuse the
									// OpenAI tool_call delta index, which always starts at 0 and
									// would collide with a text content block also at index 0.
									if (context.toolCallAccumulators[idx] === undefined) {
										if (!toolCall.id || !toolCall.function?.name) {
											log.warn(
												`Missing tool call id or name for index: ${idx}`,
											);
											continue;
										}
										closeOpenContentBlock(context, controller, encoder);
										context.toolCallAccumulators[idx] = "";
										const anthropicBlockIdx = context.nextBlockIndex++;
										context.toolCallBlockIndices[idx] = anthropicBlockIdx;
										const contentBlockStart = {
											type: "content_block_start",
											index: anthropicBlockIdx,
											content_block: {
												type: "tool_use",
												id: toolCall.id,
												name: toolCall.function.name,
												input: {},
											},
										};
										controller.enqueue(
											encoder.encode(`event: content_block_start\n`),
										);
										controller.enqueue(
											encoder.encode(
												`data: ${JSON.stringify(contentBlockStart)}\n\n`,
											),
										);
									}

									// Buffer argument chunk (mirrors qwen-code's StreamingToolCallParser:
									// currentBuffer + chunk, emit complete JSON at stream end)
									const newArgs = toolCall.function?.arguments || "";
									const accumulated =
										(context.toolCallAccumulators[idx] || "") + newArgs;
									if (accumulated.length > context.maxToolCallLength) {
										log.warn(
											`Tool call arguments exceed max length for index ${idx} (${accumulated.length}/${context.maxToolCallLength})`,
										);
										continue;
									}
									context.toolCallAccumulators[idx] = accumulated;
								}
							}
						} catch (_parseError) {
							// Ignore JSON parse errors for malformed chunks
						}
					}
				} catch (error) {
					log.error("Error in transform:", error);
				}
			},
			flush(controller) {
				// An in-band error already terminated the message; appending
				// end_turn/message_stop here would report it as a success.
				if (!streamContext || streamContext.hasEmittedError) return;
				// Bind to a non-null local so TypeScript's null-narrowing holds for
				// the rest of this call (see `transform` above for why).
				const context = streamContext;

				// Stream ended without [DONE] (e.g. timeout/truncation).
				// Emit buffered JSON + stop events so the client gets a valid response.
				if (
					context.encounteredToolCall &&
					Object.keys(context.toolCallAccumulators).length > 0
				) {
					log.warn(
						"Stream terminated without [DONE] — emitting buffered tool calls + stop events",
					);
					closeOpenContentBlock(context, controller, encoder);
					for (const [openaiIdx, anthropicIdx] of Object.entries(
						context.toolCallBlockIndices,
					)) {
						const numIdx = Number.parseInt(openaiIdx, 10);
						const accumulated = context.toolCallAccumulators[numIdx] || "";
						emitToolCallJson(controller, encoder, anthropicIdx, accumulated);
					}
					emitStreamEnd(
						controller,
						encoder,
						context.contextWindowSize,
						"tool_use",
						context.promptTokens,
						context.completionTokens,
						context.toolCallBlockIndices,
						context.cacheReadInputTokens,
						context.cacheCreationInputTokens,
					);
				} else if (
					context.hasSentStart &&
					(context.textBlockIndex !== undefined ||
						context.thinkingBlockIndex !== undefined ||
						context.hasSeenFinishReason)
				) {
					// A stream with no block at all is only finished when the upstream
					// declared finish_reason: without [DONE], a body that merely closed
					// (role-only chunk then EOF) is a dropped connection, and
					// terminating it here would record a truncated response as a
					// successful empty one. Leaving it unterminated lets terminal
					// recovery classify it as truncated.
					log.warn("Stream terminated without [DONE] — closing the open block");
					closeOpenContentBlock(context, controller, encoder);
					emitStreamEnd(
						controller,
						encoder,
						context.contextWindowSize,
						"end_turn",
						context.promptTokens,
						context.completionTokens,
						null,
						context.cacheReadInputTokens,
						context.cacheCreationInputTokens,
					);
				}

				streamContext = null;
			},
		}),
	);

	return new Response(transformedBody, {
		status: response.status,
		statusText: response.statusText,
		headers: sanitizeHeaders(response.headers),
	});
}
