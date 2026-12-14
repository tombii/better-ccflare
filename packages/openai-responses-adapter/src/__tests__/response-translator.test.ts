import { describe, expect, test } from "bun:test";
import { translateRequestToAnthropic } from "../request-translator";
import { translateAnthropicResponseToResponses } from "../response-translator";
import type { AnthropicResponse } from "../types";

function makeBaseResponse(
	overrides: Partial<AnthropicResponse> = {},
): AnthropicResponse {
	return {
		id: "msg_base",
		type: "message",
		role: "assistant",
		model: "claude-3-5-sonnet-20241022",
		content: [],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage: { input_tokens: 10, output_tokens: 20 },
		...overrides,
	};
}

describe("translateAnthropicResponseToResponses", () => {
	test("custom patch calls round-trip raw text and retain ordinary function calls", () => {
		const patch =
			'*** Begin Patch\n*** Add File: hello.txt\n+"héllo"\\world\n*** End Patch';
		const tools = [
			{ type: "custom" as const, name: "apply_patch" },
			{ type: "function" as const, name: "read_file" },
		];
		const result = translateAnthropicResponseToResponses(
			makeBaseResponse({
				content: [
					{
						type: "tool_use",
						id: "call_patch",
						name: "apply_patch",
						input: { input: patch },
					},
					{
						type: "tool_use",
						id: "call_read",
						name: "read_file",
						input: { path: "hello.txt" },
					},
				],
			}),
			"resp_custom",
			"gpt-5.4",
			tools,
		);
		expect(result.output).toEqual([
			{
				type: "custom_tool_call",
				id: "resp_custom_ctc_0",
				call_id: "call_patch",
				name: "apply_patch",
				input: patch,
				status: "completed",
			},
			{
				type: "function_call",
				id: "resp_custom_fc_1",
				call_id: "call_read",
				name: "read_file",
				arguments: '{"path":"hello.txt"}',
				status: "completed",
			},
		]);
		const replay = translateRequestToAnthropic({
			model: "gpt-5.4",
			tools,
			input: [
				...result.output,
				{
					type: "custom_tool_call_output",
					call_id: "call_patch",
					output: "Patch applied",
				},
				{
					type: "function_call_output",
					call_id: "call_read",
					output: "File contents",
				},
			],
		});
		expect(replay.messages[0].content).toEqual([
			{
				type: "tool_use",
				id: "call_patch",
				name: "apply_patch",
				input: { input: patch },
			},
			{
				type: "tool_use",
				id: "call_read",
				name: "read_file",
				input: { path: "hello.txt" },
			},
		]);
		expect(replay.messages[1].content).toEqual([
			{
				type: "tool_result",
				tool_use_id: "call_patch",
				content: "Patch applied",
			},
			{
				type: "tool_result",
				tool_use_id: "call_read",
				content: "File contents",
			},
		]);
	});

	test("rejects malformed custom tool input instead of emitting an executable call", () => {
		expect(() =>
			translateAnthropicResponseToResponses(
				makeBaseResponse({
					content: [
						{
							type: "tool_use",
							id: "call_patch",
							name: "apply_patch",
							input: { input: 42 },
						},
					],
				}),
				"resp_custom",
				"gpt-5.4",
				[{ type: "custom", name: "apply_patch" }],
			),
		).toThrow("Upstream custom tool call did not contain a text input");
	});

	test("text-only response → single OutputMessageItem in output[]", () => {
		const resp = makeBaseResponse({
			content: [{ type: "text", text: "Hello world" }],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_001",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.output).toHaveLength(1);
		const item = result.output[0];
		expect(item.type).toBe("message");
		if (item.type === "message") {
			expect(item.id).toBe("resp_001_msg_0");
			expect(item.role).toBe("assistant");
			expect(item.status).toBe("completed");
			expect(item.content).toHaveLength(1);
			expect(item.content[0].type).toBe("output_text");
			if (item.content[0].type === "output_text") {
				expect(item.content[0].text).toBe("Hello world");
			}
		}
	});

	test("tool use response → single OutputFunctionCallItem, arguments is valid JSON string", () => {
		const resp = makeBaseResponse({
			content: [
				{
					type: "tool_use",
					id: "toolu_abc",
					name: "get_weather",
					input: { city: "London" },
				},
			],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_002",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.output).toHaveLength(1);
		const item = result.output[0];
		expect(item.type).toBe("function_call");
		if (item.type === "function_call") {
			expect(item.id).toBe("resp_002_fc_0");
			expect(item.call_id).toBe("toolu_abc");
			expect(item.name).toBe("get_weather");
			expect(item.status).toBe("completed");
			expect(() => JSON.parse(item.arguments)).not.toThrow();
			expect(JSON.parse(item.arguments)).toEqual({ city: "London" });
		}
	});

	test("mixed response (text + tool) → two items, message first", () => {
		const resp = makeBaseResponse({
			content: [
				{ type: "text", text: "Sure, let me check." },
				{
					type: "tool_use",
					id: "toolu_xyz",
					name: "search",
					input: { query: "weather" },
				},
			],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_003",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.output).toHaveLength(2);
		expect(result.output[0].type).toBe("message");
		expect(result.output[1].type).toBe("function_call");

		const msg = result.output[0];
		if (msg.type === "message") {
			expect(msg.content[0].type === "output_text" && msg.content[0].text).toBe(
				"Sure, let me check.",
			);
		}

		const fc = result.output[1];
		if (fc.type === "function_call") {
			expect(fc.call_id).toBe("toolu_xyz");
			expect(fc.name).toBe("search");
		}
	});

	test("multiple tool_use blocks → multiple OutputFunctionCallItem entries", () => {
		const resp = makeBaseResponse({
			content: [
				{
					type: "tool_use",
					id: "toolu_1",
					name: "tool_a",
					input: { x: 1 },
				},
				{
					type: "tool_use",
					id: "toolu_2",
					name: "tool_b",
					input: { y: 2 },
				},
			],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_004",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.output).toHaveLength(2);
		expect(result.output[0].type).toBe("function_call");
		expect(result.output[1].type).toBe("function_call");

		const fc0 = result.output[0];
		const fc1 = result.output[1];
		if (fc0.type === "function_call") {
			expect(fc0.id).toBe("resp_004_fc_0");
			expect(fc0.call_id).toBe("toolu_1");
			expect(fc0.name).toBe("tool_a");
		}
		if (fc1.type === "function_call") {
			expect(fc1.id).toBe("resp_004_fc_1");
			expect(fc1.call_id).toBe("toolu_2");
			expect(fc1.name).toBe("tool_b");
		}
	});

	test("usage fields map correctly (input_tokens, output_tokens, total = sum)", () => {
		const resp = makeBaseResponse({
			content: [{ type: "text", text: "hi" }],
			usage: { input_tokens: 42, output_tokens: 17 },
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_005",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.usage).toBeDefined();
		expect(result.usage?.input_tokens).toBe(42);
		expect(result.usage?.output_tokens).toBe(17);
		expect(result.usage?.total_tokens).toBe(59);
		expect(result.usage?.input_tokens_details).toEqual({ cached_tokens: 0 });
	});

	test("usage includes cache tokens in input_tokens and input_tokens_details", () => {
		const resp = makeBaseResponse({
			content: [{ type: "text", text: "hi" }],
			usage: {
				input_tokens: 50,
				cache_read_input_tokens: 1000,
				cache_creation_input_tokens: 20,
				output_tokens: 30,
			},
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_005b",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.usage?.input_tokens).toBe(1070);
		expect(result.usage?.output_tokens).toBe(30);
		expect(result.usage?.total_tokens).toBe(1100);
		expect(result.usage?.input_tokens_details).toEqual({ cached_tokens: 1000 });
	});

	test("response id, object, status fields are present and correct", () => {
		const resp = makeBaseResponse({
			content: [{ type: "text", text: "ok" }],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_006",
			"my-model",
		);

		expect(result.id).toBe("resp_006");
		expect(result.object).toBe("response");
		expect(result.status).toBe("completed");
		expect(result.model).toBe("my-model");
		expect(typeof result.created_at).toBe("number");
		expect(result.created_at).toBeGreaterThan(0);
	});

	test("multiple text blocks → one OutputMessageItem per block", () => {
		const resp = makeBaseResponse({
			content: [
				{ type: "text", text: "Hello " },
				{ type: "text", text: "world" },
			],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_007",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.output).toHaveLength(2);
		const item0 = result.output[0];
		const item1 = result.output[1];
		expect(item0.type).toBe("message");
		expect(item1.type).toBe("message");
		if (item0.type === "message") {
			expect(item0.id).toBe("resp_007_msg_0");
			expect(
				item0.content[0].type === "output_text" && item0.content[0].text,
			).toBe("Hello ");
		}
		if (item1.type === "message") {
			expect(item1.id).toBe("resp_007_msg_1");
			expect(
				item1.content[0].type === "output_text" && item1.content[0].text,
			).toBe("world");
		}
	});
});
