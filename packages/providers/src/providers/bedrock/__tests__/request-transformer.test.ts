import { describe, expect, it } from "bun:test";
import {
	transformMessagesRequest,
	transformStreamingRequest,
} from "../request-transformer";

const weatherSchema = {
	type: "object",
	properties: { city: { type: "string" } },
	required: ["city"],
};

const weatherTool = {
	name: "get_weather",
	description: "Get the weather for a city",
	input_schema: weatherSchema,
};

describe("transformMessagesRequest tool mapping", () => {
	it("maps Anthropic tools to Bedrock toolConfig", () => {
		const result = transformMessagesRequest({
			model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
			messages: [{ role: "user", content: "What's the weather?" }],
			max_tokens: 100,
			tools: [weatherTool],
		});

		expect(result.toolConfig?.tools?.[0]).toEqual({
			toolSpec: {
				name: "get_weather",
				description: "Get the weather for a city",
				inputSchema: { json: weatherSchema },
			},
		});
	});

	it("maps tool_choice auto/any/tool and omits unmappable choices", () => {
		const base = {
			model: "m",
			messages: [{ role: "user" as const, content: "hi" }],
			max_tokens: 10,
			tools: [weatherTool],
		};

		expect(
			transformMessagesRequest({
				...base,
				tool_choice: { type: "auto" },
			}).toolConfig?.toolChoice,
		).toEqual({ auto: {} });

		expect(
			transformMessagesRequest({
				...base,
				tool_choice: { type: "any" },
			}).toolConfig?.toolChoice,
		).toEqual({ any: {} });

		expect(
			transformMessagesRequest({
				...base,
				tool_choice: { type: "tool", name: "get_weather" },
			}).toolConfig?.toolChoice,
		).toEqual({ tool: { name: "get_weather" } });

		expect(
			transformMessagesRequest({
				...base,
				tool_choice: { type: "none" },
			}).toolConfig?.toolChoice,
		).toBeUndefined();
	});

	it("omits toolConfig entirely when tool_choice is none", () => {
		const result = transformMessagesRequest({
			model: "m",
			messages: [{ role: "user", content: "hi" }],
			max_tokens: 10,
			tools: [weatherTool],
			tool_choice: { type: "none" },
		});

		expect(result).not.toHaveProperty("toolConfig");
	});

	it("omits toolConfig when there are no tools", () => {
		const result = transformMessagesRequest({
			model: "m",
			messages: [{ role: "user", content: "hi" }],
			max_tokens: 10,
		});

		expect(result).not.toHaveProperty("toolConfig");
	});
});

describe("transformMessagesRequest content block mapping", () => {
	const base = {
		model: "m",
		max_tokens: 100,
		tools: [weatherTool],
		messages: [
			{ role: "user", content: "What's the weather?" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I'll check." },
					{
						type: "tool_use",
						id: "toolu_1",
						name: "get_weather",
						input: { city: "Paris" },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_1",
						content: "sunny",
					},
				],
			},
		],
	};

	it("preserves assistant tool_use blocks", () => {
		const result = transformMessagesRequest(base);
		expect(result.messages?.[1]?.content).toEqual([
			{ text: "I'll check." },
			{
				toolUse: {
					toolUseId: "toolu_1",
					name: "get_weather",
					input: { city: "Paris" },
				},
			},
		]);
	});

	it("preserves user tool_result blocks with string content", () => {
		const result = transformMessagesRequest(base);
		expect(result.messages?.[2]?.content).toEqual([
			{ toolResult: { toolUseId: "toolu_1", content: [{ text: "sunny" }] } },
		]);
	});

	it("maps nested text tool_result content and error status", () => {
		const result = transformMessagesRequest({
			...base,
			messages: [
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "toolu_1",
							content: [
								{ type: "text", text: "first" },
								{ type: "text", text: "second" },
							],
							is_error: true,
						},
					],
				},
			],
		});

		expect(result.messages?.[0]?.content).toEqual([
			{
				toolResult: {
					toolUseId: "toolu_1",
					content: [{ text: "first" }, { text: "second" }],
					status: "error",
				},
			},
		]);
	});

	it("keeps a text fallback for unmappable tool_result content", () => {
		const imageBlock = {
			type: "image",
			source: { type: "base64", media_type: "image/png", data: "AAAA" },
		};
		const result = transformMessagesRequest({
			...base,
			messages: [
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "toolu_1",
							content: [imageBlock],
						},
					],
				},
			],
		});

		const content = result.messages?.[0]?.content as Array<{
			toolResult?: { content: Array<{ text?: string }> };
		}>;
		expect(content[0]?.toolResult?.content[0]?.text).toBe(
			JSON.stringify(imageBlock),
		);
	});

	it("drops messages that end up with no mappable content", () => {
		const result = transformMessagesRequest({
			model: "m",
			max_tokens: 10,
			messages: [
				{ role: "user", content: "hi" },
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "hmm" }],
				},
			],
		});
		expect(result.messages).toHaveLength(1);
	});
});

describe("transformStreamingRequest", () => {
	it("carries tools and tool blocks through the streaming path", () => {
		const result = transformStreamingRequest({
			model: "m",
			max_tokens: 100,
			tools: [weatherTool],
			messages: [
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "toolu_1",
							name: "get_weather",
							input: { city: "Paris" },
						},
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_1", content: "sunny" },
					],
				},
			],
		});

		expect(result.toolConfig?.tools?.[0]?.toolSpec?.name).toBe("get_weather");
		expect(result.messages?.[1]?.content).toEqual([
			{ toolResult: { toolUseId: "toolu_1", content: [{ text: "sunny" }] } },
		]);
	});
});
