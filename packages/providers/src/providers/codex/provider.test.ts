import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { logBus } from "@better-ccflare/logger";
import type { Account } from "@better-ccflare/types";
import {
	clearDerivedProviderModelDefaults,
	setDerivedProviderModelDefaults,
} from "../../provider-model-defaults";
import { fetchCodexUsageOnDemand } from "./on-demand-fetch";
import {
	CODEX_CACHE_KEY_MODE_ENV,
	CODEX_DEFAULT_ENDPOINT,
	CODEX_PING_MODEL,
	CODEX_PROMPT_CACHE_KEY_ENV,
	CODEX_SYNTHETIC_COUNT_TOKENS_ENV,
	CODEX_VERSION,
	CodexProvider,
} from "./provider";
import { normalizeCodexInputUsage, parseCodexUsageHeaders } from "./usage";

const codexAccount = (overrides: Partial<Account> = {}): Account => ({
	id: "codex-1",
	name: "codex-test",
	provider: "codex",
	api_key: null,
	refresh_token: "refresh-token",
	access_token: "access-token",
	expires_at: Date.now() + 60_000,
	request_count: 0,
	total_requests: 0,
	last_used: null,
	created_at: Date.now(),
	rate_limited_until: null,
	rate_limited_reason: null,
	rate_limited_at: null,
	session_start: null,
	session_request_count: 0,
	paused: false,
	rate_limit_reset: null,
	rate_limit_status: null,
	rate_limit_remaining: null,
	priority: 50,
	auto_fallback_enabled: true,
	auto_refresh_enabled: true,
	auto_pause_on_overage_enabled: false,
	peak_hours_pause_enabled: false,
	custom_endpoint: null,
	model_mappings: null,
	cross_region_mode: null,
	model_fallbacks: null,
	billing_type: null,
	pause_reason: null,
	refresh_token_issued_at: null,
	consecutive_rate_limits: 0,
	...overrides,
});

const sseBody = (lines: string[]) => `${lines.join("\n")}\n`;
const eventLine = (name: string, data: unknown) => [
	`event: ${name}`,
	`data: ${typeof data === "string" ? data : JSON.stringify(data)}`,
	"",
];

// The upstream drain (cancelUpstreamOnce -> drainUpstream) now runs detached
// from writer.close() (fire-and-forget, matching the Anthropic
// terminal-recovery pattern): the client-visible stream can reach EOF before
// the background drain has hit its deadline and aborted drainAbort. Poll
// instead of asserting immediately after stream completion.
async function waitForAbort(
	signal: AbortSignal,
	timeoutMs: number,
): Promise<void> {
	const start = Date.now();
	while (!signal.aborted) {
		if (Date.now() - start > timeoutMs) {
			throw new Error("drainAbort did not abort within expected time");
		}
		await Bun.sleep(5);
	}
}

describe("CodexProvider request headers", () => {
	it("removes ingress proxy headers and cookies while preserving Codex session metadata", () => {
		const provider = new CodexProvider();
		const ingressHeaders = {
			"CF-Connecting-IP": "192.0.2.1",
			"CF-IPCountry": "IE",
			"CF-Ray": "ingress-ray",
			"CF-Visitor": '{"scheme":"https"}',
			"CDN-Loop": "cloudflare; loops=1",
			Forwarded: 'for=192.0.2.1;host="proxy.example.com";proto=https',
			"X-Forwarded-For": "192.0.2.1",
			"X-Forwarded-Host": "proxy.example.com",
			"X-Forwarded-Port": "443",
			"X-Forwarded-Proto": "https",
			"X-Real-IP": "192.0.2.1",
			Cookie: "proxy_session=ingress-session; __cf_bm=ingress-cookie",
		};
		const clientMetadata = {
			"content-type": "application/json",
			"session-id": "session-123",
			"x-client-request-id": "request-123",
			"x-codex-turn-metadata": '{"turn_id":"turn-123"}',
		};
		const original = new Headers({
			...ingressHeaders,
			...clientMetadata,
			Authorization: "Bearer proxy-client-token",
			"x-api-key": "proxy-client-key",
			"x-better-ccflare-native-responses": "true",
		});
		const originalEntries = [...original.entries()];

		const prepared = provider.prepareHeaders(original, "upstream-access-token");

		for (const name of Object.keys(ingressHeaders)) {
			expect(prepared.get(name)).toBeNull();
		}
		for (const [name, value] of Object.entries(clientMetadata)) {
			expect(prepared.get(name)).toBe(value);
		}
		expect(prepared.get("authorization")).toBe("Bearer upstream-access-token");
		expect(prepared.get("x-api-key")).toBeNull();
		expect(prepared.get("x-better-ccflare-native-responses")).toBeNull();
		expect(prepared.get("version")).toBe(CODEX_VERSION);
		expect(prepared.get("openai-beta")).toBe("responses=experimental");
		expect(prepared.get("originator")).toBe("codex_cli_rs");
		expect([...original.entries()]).toEqual(originalEntries);
	});
});

describe("CodexProvider stream liveness", () => {
	it("keeps a silent SSE stream alive until response.completed arrives", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 20,
			streamRawSilenceTimeoutMs: 200,
			streamDrainDeadlineMs: 300,
		});
		let upstreamController: ReadableStreamDefaultController<Uint8Array>;
		// After response.completed, cancelUpstreamOnce no longer calls
		// reader.cancel() — it drains the reader via reader.read() instead
		// (issue #382: Bun's reader.cancel() is a documented RSS-leaking
		// no-op). A read() that never resolves is the equivalent
		// never-blocks-finalization hazard under the new drain design: prove
		// it is bounded by streamDrainDeadlineMs and the stream still
		// finalizes.
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				upstreamController = controller;
				controller.enqueue(
					new TextEncoder().encode(
						sseBody(
							eventLine("response.in_progress", {
								type: "response.in_progress",
								response: { id: "resp_silent", model: "gpt-5.6-sol" },
							}),
						),
					),
				);
			},
		});
		const drainAbort = new AbortController();
		const transformed = await provider.processResponse(
			new Response(upstream, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
			undefined,
			drainAbort,
		);
		const reader = transformed.body?.getReader();
		if (!reader) throw new Error("transformed response has no body");
		const decoder = new TextDecoder();

		const first = await reader.read();
		expect(decoder.decode(first.value)).toBe(
			'event: ping\ndata: {"type":"ping"}\n\n',
		);
		const second = await Promise.race([
			reader.read(),
			Bun.sleep(100).then(() => {
				throw new Error("Codex heartbeat did not arrive");
			}),
		]);
		expect(decoder.decode(second.value)).toBe(
			'event: ping\ndata: {"type":"ping"}\n\n',
		);

		upstreamController.enqueue(
			new TextEncoder().encode(
				sseBody(
					eventLine("response.completed", {
						type: "response.completed",
						response: {
							id: "resp_silent",
							model: "gpt-5.6-sol",
							usage: { input_tokens: 1, output_tokens: 0 },
						},
					}),
				),
			),
		);
		// Never resolve the upstream stream after this point: the drain loop's
		// reader.read() calls will hang until streamDrainDeadlineMs fires.

		let terminalBody = "";
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			terminalBody += decoder.decode(value, { stream: true });
		}
		expect(terminalBody).toContain("event: message_stop");
		expect(terminalBody).not.toContain("event: ping");
		// The drain runs detached from writer.close() now, so it may not have
		// hit its deadline yet at stream EOF; wait for it to abort.
		await waitForAbort(drainAbort.signal, 1000);
	});

	it("terminates raw upstream silence after synthetic heartbeats", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 15,
			streamRawSilenceTimeoutMs: 70,
			streamDrainDeadlineMs: 150,
		});
		// No data is ever enqueued, and read() never resolves — the drain loop
		// started by the raw_silence_timeout's cancelUpstreamOnce() call must
		// still be bounded by streamDrainDeadlineMs rather than hanging forever.
		const upstream = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise<void>(() => {});
			},
		});
		const drainAbort = new AbortController();
		const transformed = await provider.processResponse(
			new Response(upstream, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
			undefined,
			drainAbort,
		);

		const body = await Promise.race([
			transformed.text(),
			Bun.sleep(500).then(() => {
				throw new Error("timed-out Codex stream did not terminate");
			}),
		]);
		expect(body).toContain("event: error");
		expect(body).toContain(
			"Codex upstream timed out while waiting for response data.",
		);
		expect(body).not.toContain("rawSilenceTimeoutMs");
		// The drain runs detached from writer.close() now, so it may not have
		// hit its deadline yet at stream EOF; wait for it to abort.
		await waitForAbort(drainAbort.signal, 1000);
	});

	it("does not await a hanging upstream drain after a terminal event", async () => {
		const provider = new CodexProvider({
			streamHeartbeatIntervalMs: 100,
			streamRawSilenceTimeoutMs: 500,
			streamDrainDeadlineMs: 150,
		});
		let readCalls = 0;
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					new TextEncoder().encode(
						sseBody(
							eventLine("response.completed", {
								type: "response.completed",
								response: {
									id: "resp_terminal_cancel",
									model: "gpt-5.6-sol",
									usage: { input_tokens: 1, output_tokens: 0 },
								},
							}),
						),
					),
				);
			},
			// Once the terminal event is processed, cancelUpstreamOnce's
			// drainUpstream() takes over the reader and calls read() in a loop
			// looking for `done`. Simulate a stuck-but-open upstream: the first
			// read() (which delivers the terminal SSE bytes) resolves normally,
			// but any subsequent read() the drain loop issues never resolves.
			pull(_controller) {
				readCalls++;
				if (readCalls === 1) return;
				return new Promise<void>(() => {});
			},
		});
		const drainAbort = new AbortController();
		const transformed = await provider.processResponse(
			new Response(upstream, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
			null,
			undefined,
			drainAbort,
		);
		const body = await Promise.race([
			transformed.text(),
			Bun.sleep(500).then(() => {
				throw new Error("terminal Codex stream did not reach EOF");
			}),
		]);
		expect(body).toContain("event: message_stop");
		// The drain runs detached from writer.close() now, so it may not have
		// hit its deadline yet at stream EOF; wait for it to abort.
		await waitForAbort(drainAbort.signal, 1000);
	});
});

describe("CodexProvider request conversion", () => {
	it("handles messages and synthetic count_tokens paths", () => {
		const provider = new CodexProvider();
		expect(provider.canHandle("/v1/messages")).toBeTrue();
		expect(provider.canHandle("/v1/messages/count_tokens")).toBeTrue();
		expect(provider.canHandle("/v1/complete")).toBeFalse();
	});

	it("forwards Claude reasoning effort to Codex reasoning.effort", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-sonnet-5-0",
				max_tokens: 100,
				reasoning: { effort: "high" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.reasoning).toEqual({ effort: "high", context: "all_turns" });
	});

	it("forwards a client-native output_config.effort to Codex reasoning.effort", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-sonnet-5-0",
				max_tokens: 100,
				output_config: { effort: "high" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.reasoning).toEqual({ effort: "high", context: "all_turns" });
		expect(body.output_config).toBeUndefined();
	});

	it("adds a continuation nudge after Skill tool results", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [
					{ role: "user", content: "load /ce-plan" },
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_skill_1",
								name: "Skill",
								input: { skill: "ce-plan" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "call_skill_1",
								content: [{ type: "text", text: "Successfully loaded skill" }],
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.input).toContainEqual({
			role: "user",
			content: [
				{
					type: "input_text",
					text: "The requested Skill tool has loaded additional instructions. Continue the user's original request now, applying those instructions. Do not wait for another user message.",
				},
			],
		});
	});

	it("does not add a continuation nudge after non-Skill tool results", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [
					{ role: "user", content: "search" },
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_search_1",
								name: "WebSearch",
								input: { query: "news" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "call_search_1",
								content: [{ type: "text", text: "results" }],
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(JSON.stringify(body.input)).not.toContain(
			"Continue the user's original request now",
		);
	});

	it("preserves a Skill continuation nudge at its historical replay boundary", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [
					{ role: "user", content: "load /ce-plan" },
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_skill_1",
								name: "Skill",
								input: { skill: "ce-plan" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "call_skill_1",
								content: [{ type: "text", text: "Successfully loaded skill" }],
							},
						],
					},
					{ role: "assistant", content: "I will apply the plan skill." },
					{ role: "user", content: "continue" },
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(JSON.stringify(body.input)).toContain(
			"Continue the user's original request now",
		);
	});

	it("forwards xhigh reasoning effort to Codex unchanged", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-sonnet-5-0",
				max_tokens: 100,
				reasoning: { effort: "xhigh" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.reasoning).toEqual({ effort: "xhigh", context: "all_turns" });
	});

	it("uses role-appropriate text block types in Codex input", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{ role: "user", content: "hello" },
					{ role: "assistant", content: "hi" },
					{ role: "developer", content: "follow policy" },
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input[0]).toEqual({
			role: "user",
			content: [{ type: "input_text", text: "hello" }],
		});
		expect(body.input[1]).toEqual({
			role: "assistant",
			content: [{ type: "output_text", text: "hi" }],
		});
		expect(body.input[2]).toEqual({
			role: "system",
			content: [{ type: "input_text", text: "follow policy" }],
		});
	});

	it("marks replayed tool call items as completed", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_1",
								name: "search",
								input: { query: "hello" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "call_1",
								content: [{ type: "text", text: "result" }],
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input[0]).toMatchObject({
			type: "function_call",
			call_id: "call_1",
			name: "search",
			arguments: JSON.stringify({ query: "hello" }),
			status: "completed",
		});
		expect(body.input[1]).toMatchObject({
			type: "function_call_output",
			call_id: "call_1",
			output: "result",
			status: "completed",
		});
	});

	it("keeps default Codex reasoning effort when Claude effort is absent", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.reasoning).toEqual({ effort: "medium", context: "all_turns" });
	});

	it("rejects unsupported reasoning effort values", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				reasoning: { effort: "extreme" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		await expect(provider.transformRequestBody(request)).rejects.toThrow(
			"reasoning.effort must be one of: minimal, low, medium, high, xhigh, max",
		);
	});

	it("downgrades efforts unsupported by the mapped Codex model", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ sonnet: "gpt-5.4-mini" }),
		} as Parameters<typeof provider.transformRequestBody>[1];

		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				reasoning: { effort: "xhigh" },
				messages: [{ role: "user", content: "Hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();
		expect(body.reasoning).toEqual({ effort: "medium", context: "all_turns" });
	});

	it("omits empty Read.pages when replaying Anthropic history to Codex", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_read_1",
								name: "Read",
								input: {
									file_path: "/tmp/full.diff",
									offset: 0,
									limit: 2000,
									pages: "",
								},
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input[0]).toMatchObject({
			type: "function_call",
			call_id: "call_read_1",
			name: "Read",
		});
		expect(JSON.parse(body.input[0].arguments)).toEqual({
			file_path: "/tmp/full.diff",
			offset: 0,
			limit: 2000,
		});
	});

	it("normalizes stored WebSearch tool_use input when replaying Anthropic history to Codex", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_search_1",
								name: "WebSearch",
								input: {
									query: "latest earnings",
									allowed_domains: [" investors.example.com ", ""],
									blocked_domains: ["spam.example.com"],
								},
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input[0]).toMatchObject({
			type: "function_call",
			call_id: "call_search_1",
			name: "WebSearch",
		});
		expect(JSON.parse(body.input[0].arguments)).toEqual({
			query: "latest earnings",
			allowed_domains: ["investors.example.com"],
		});
	});

	it("preserves falsy non-object tool_use input when replaying Anthropic history to Codex", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 100,
				messages: [
					{
						role: "assistant",
						content: [
							{
								type: "tool_use",
								id: "call_generic_1",
								name: "generic_tool",
								input: "",
							},
							{
								type: "tool_use",
								id: "call_generic_2",
								name: "generic_tool",
								input: null,
							},
						],
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();

		expect(body.input[0]).toMatchObject({
			type: "function_call",
			call_id: "call_generic_1",
			name: "generic_tool",
		});
		expect(body.input[0].arguments).toBe('""');
		expect(body.input[1]).toMatchObject({
			type: "function_call",
			call_id: "call_generic_2",
			name: "generic_tool",
		});
		expect(body.input[1].arguments).toBe("null");
	});
});

describe("CodexProvider.processResponse", () => {
	it("buffers tool-call arguments and emits them once before content_block_stop", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"query":"hel',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: 'lo"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(
			transformedBody.match(/event: content_block_delta/g)?.length ?? 0,
		).toBe(1);
		expect(transformedBody).toContain('"index":0');
		expect(transformedBody).toContain(
			'"partial_json":"{\\"query\\":\\"hello\\"}"',
		);
		const deltaPos = transformedBody.indexOf("event: content_block_delta");
		const stopPos = transformedBody.indexOf("event: content_block_stop");
		expect(deltaPos).toBeGreaterThanOrEqual(0);
		expect(stopPos).toBeGreaterThan(deltaPos);
		expect(transformedBody).toContain('"stop_reason":"tool_use"');
	});

	it("omits empty Read.pages from streaming tool-call arguments", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "Read" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"file_path":"/tmp/full.diff","offset":0,',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '"limit":2000,"pages":""}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "Read" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(transformedBody).toContain(
			'"partial_json":"{\\"file_path\\":\\"/tmp/full.diff\\",\\"offset\\":0,\\"limit\\":2000}"',
		);
		expect(transformedBody).not.toContain('\\"pages\\"');
	});

	it("omits invalid WebSearch domain filters from streaming tool-call arguments", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "WebSearch" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"query":"earnings","allowed_domains":[],',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '"blocked_domains":[""]}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "WebSearch" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(transformedBody).toContain(
			'"partial_json":"{\\"query\\":\\"earnings\\"}"',
		);
		expect(transformedBody).not.toContain("allowed_domains");
		expect(transformedBody).not.toContain("blocked_domains");
	});

	it("uses the function_call block index rather than the current text block index", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 1,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"query":"hel',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: 'lo"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const deltaLine = transformedBody
			.split("\n")
			.find(
				(line) =>
					line.includes('"type":"content_block_delta"') &&
					line.includes('"input_json_delta"'),
			);

		expect(deltaLine).not.toBeUndefined();
		expect(deltaLine).toContain('"index":0');
		expect(deltaLine).toContain('"partial_json":"{\\"query\\":\\"hello\\"}"');
	});

	it("does not emit premature content_block_stop for function-call when text block opens concurrently", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 1,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"q":1}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const events = transformedBody
			.split("\n")
			.filter((l) => l.startsWith("data:"))
			.map(
				(l) =>
					JSON.parse(l.slice("data:".length).trim()) as Record<string, unknown>,
			);

		// Collect events for block index 0 in order
		const block0Events = events
			.filter(
				(e) =>
					(e.type === "content_block_start" ||
						e.type === "content_block_stop" ||
						e.type === "content_block_delta") &&
					(e.index === 0 ||
						(e.type === "content_block_start" &&
							(e.content_block as Record<string, unknown>)?.type ===
								"tool_use")),
			)
			.map((e) => e.type);

		// Must be: start → delta → stop (no premature stop before delta)
		expect(block0Events).toEqual([
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
		]);

		// Text block (index 1) must come after function-call block opens
		const block1Start = events.findIndex(
			(e) => e.type === "content_block_start" && e.index === 1,
		);
		const block0Stop = events.findIndex(
			(e) => e.type === "content_block_stop" && e.index === 0,
		);
		expect(block1Start).toBeGreaterThan(-1);
		expect(block0Stop).toBeGreaterThan(block1Start);
	});

	it("includes input_tokens when model metadata is unavailable", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "unknown-model" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "unknown-model",
					usage: {
						input_tokens: 12,
						output_tokens: 3,
						input_tokens_details: { cached_tokens: 4 },
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).not.toBeUndefined();
		expect(messageDeltaLine).not.toContain('"context_window"');
		expect(messageDeltaLine).toContain('"usage":{');
		expect(messageDeltaLine).toContain('"output_tokens":3');
		// Codex's input_tokens (12) is cache-inclusive; Anthropic's input_tokens
		// is additive and excludes the 4 cached tokens, which are reported
		// separately as cache_read_input_tokens.
		expect(messageDeltaLine).toContain('"input_tokens":8');
		expect(messageDeltaLine).toContain('"cache_read_input_tokens":4');
	});

	it("translates cached input usage additively so input_tokens excludes cache reads", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.3-codex" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.3-codex",
					usage: {
						input_tokens: 100,
						output_tokens: 20,
						input_tokens_details: { cached_tokens: 60 },
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"')) as string;
		const payload = JSON.parse(messageDeltaLine.slice("data: ".length));

		expect(payload.usage.cache_read_input_tokens).toBe(60);
		expect(payload.usage.input_tokens).toBe(40);
		// The additive input_tokens plus the cache read must reconstruct the
		// original cache-inclusive total Codex reported.
		expect(
			payload.usage.input_tokens + payload.usage.cache_read_input_tokens,
		).toBe(100);
	});

	it("normalizes message_delta usage and delta defaults when missing", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 5, output_tokens: 2 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).not.toBeUndefined();
		const dataPrefix = "data: ";
		expect(messageDeltaLine?.startsWith(dataPrefix)).toBeTrue();
		const payload = JSON.parse(
			(messageDeltaLine as string).slice(dataPrefix.length),
		);
		expect(payload.usage.input_tokens).toBe(5);
		expect(payload.usage.output_tokens).toBe(2);
		expect(payload.usage.cache_read_input_tokens).toBe(0);
		expect(payload.usage.cache_creation_input_tokens).toBe(0);
		expect(payload.delta.stop_reason).toBe("end_turn");
		expect(payload.delta.stop_sequence).toBe(null);
	});

	it("successful JSON responses pass through unchanged", async () => {
		const provider = new CodexProvider();
		const body = JSON.stringify({
			type: "message",
			message: { role: "assistant", content: [] },
		});
		const response = new Response(body, {
			status: 200,
			headers: { "content-type": "application/json" },
		});

		const transformed = await provider.processResponse(response, null);
		expect(transformed.headers.get("content-type")).toContain(
			"application/json",
		);
		expect(await transformed.text()).toBe(body);
	});

	it("returns Anthropic JSON for non-streaming requests when upstream returns SSE", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_1";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "Hi" }),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 7, output_tokens: 2 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-better-ccflare-request-id": requestId,
				"x-better-ccflare-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		expect(transformed.headers.get("content-type")).toContain(
			"application/json",
		);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;
		expect(payload.type).toBe("message");
		expect(payload.role).toBe("assistant");
		expect(payload.content).toEqual([{ type: "text", text: "Hi" }]);
		expect(payload.usage).toEqual({
			input_tokens: 7,
			output_tokens: 2,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
		});
	});

	it("preserves tool_use content in non-streaming SSE->JSON conversion", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_tool_1";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				tools: [
					{
						name: "search",
						description: "search",
						input_schema: {
							type: "object",
							properties: { query: { type: "string" } },
						},
					},
				],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_tool", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: '{"query":"hel',
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: 'lo"}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 9, output_tokens: 4 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-better-ccflare-request-id": requestId,
				"x-better-ccflare-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;
		expect(payload.content).toEqual([
			{
				type: "tool_use",
				id: "call_1",
				name: "search",
				input: { query: "hello" },
			},
		]);
		expect(payload.stop_reason).toBe("tool_use");
	});

	it("omits invalid WebSearch domain filters from non-streaming tool_use input", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_websearch_domains";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				tools: [
					{
						name: "WebSearch",
						description: "search",
						input_schema: {
							type: "object",
							properties: {
								allowed_domains: { type: "array", items: { type: "string" } },
								blocked_domains: { type: "array", items: { type: "string" } },
							},
						},
					},
				],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_tool", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "WebSearch" },
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta:
					'{"query":"earnings","allowed_domains":["reuters.com"],"blocked_domains":["seekingalpha.com"]}',
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "WebSearch" },
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 9, output_tokens: 4 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-better-ccflare-request-id": requestId,
				"x-better-ccflare-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;
		expect(payload.content).toEqual([
			{
				type: "tool_use",
				id: "call_1",
				name: "WebSearch",
				input: { query: "earnings", allowed_domains: ["reuters.com"] },
			},
		]);
	});

	it("preserves non-object tool arguments in non-streaming SSE-to-JSON conversion", async () => {
		const provider = new CodexProvider();
		const requestId = "req_non_stream_non_object_tool_input";
		const originalRequest = new Request("https://example.test/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-request-id": requestId,
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 16,
				stream: false,
				tools: [
					{
						name: "generic_tool",
						description: "generic",
						input_schema: { type: "object" },
					},
				],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		});
		await provider.transformRequestBody(originalRequest);

		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_tool", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: {
					type: "function_call",
					call_id: "call_1",
					name: "generic_tool",
				},
				output_index: 0,
			}),
			...eventLine("response.function_call_arguments.delta", {
				delta: "null",
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: {
					type: "function_call",
					call_id: "call_1",
					name: "generic_tool",
				},
				output_index: 0,
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 9, output_tokens: 4 },
				},
			}),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-better-ccflare-request-id": requestId,
				"x-better-ccflare-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const payload = JSON.parse(await transformed.text()) as Record<
			string,
			unknown
		>;
		expect(payload.content).toEqual([
			{
				type: "tool_use",
				id: "call_1",
				name: "generic_tool",
				input: null,
			},
		]);
	});

	it("maps response.completed usage into Claude-compatible context_window using model metadata", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.3-codex" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.3-codex",
					usage: {
						input_tokens: 100,
						output_tokens: 50,
						input_tokens_details: {
							cached_tokens: 25,
							cache_creation_input_tokens: 10,
						},
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).toContain('"context_window"');
		expect(messageDeltaLine).toContain('"cache_read_input_tokens":25');
		expect(messageDeltaLine).toContain('"cache_creation_input_tokens":10');
		expect(messageDeltaLine).toContain('"context_window_size":272000');
	});

	it("reports the 372k context_window for GPT-5.6 models", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.6-sol" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol",
					usage: { input_tokens: 100, output_tokens: 50 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).toContain('"context_window_size":372000');
	});

	it("resolves dated model variants to their family context window", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.6-sol-2026-05-13" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.6-sol-2026-05-13",
					usage: { input_tokens: 100, output_tokens: 50 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).toContain('"context_window_size":372000');
	});

	it("omits context_window when model metadata is unavailable", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "unknown-model" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "unknown-model",
					usage: {
						input_tokens: 12,
						output_tokens: 3,
						input_tokens_details: { cached_tokens: 4 },
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).not.toContain('"context_window"');
		expect(messageDeltaLine).toContain('"output_tokens":3');
	});

	it("fallback message_start includes top-level usage", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
		]);
		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageStartLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_start"'));
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageStartLine).not.toBeUndefined();
		const payload = JSON.parse(
			(messageStartLine as string).slice("data: ".length),
		);
		expect(payload.usage.input_tokens).toBe(0);
		expect(payload.usage.output_tokens).toBe(0);
		expect(payload.usage.cache_read_input_tokens).toBe(0);
		expect(payload.usage.cache_creation_input_tokens).toBe(0);
		expect(payload.message.usage.input_tokens).toBe(0);
		expect(payload.message.usage.output_tokens).toBe(0);
		expect(messageDeltaLine).not.toBeUndefined();
		expect(messageDeltaLine).toContain('"usage":{');
		expect(messageDeltaLine).toContain('"input_tokens":0');
		expect(messageDeltaLine).toContain('"output_tokens":0');
		expect(messageDeltaLine).toContain(
			'"delta":{"stop_reason":"end_turn","stop_sequence":null,"usage":{',
		);
	});

	it("includes cache_creation_input_tokens in synthesized context_window when present", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: {
						input_tokens: 42,
						output_tokens: 7,
						input_tokens_details: {
							cached_tokens: 5,
							cache_creation_input_tokens: 9,
						},
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();
		const messageDeltaLine = transformedBody
			.split("\n")
			.find((line) => line.includes('"type":"message_delta"'));

		expect(messageDeltaLine).not.toBeUndefined();
		expect(messageDeltaLine).toContain('"cache_creation_input_tokens":9');
		expect(messageDeltaLine).toContain('"context_window"');
		expect(messageDeltaLine).toContain('"context_window_size":272000');
	});

	it("treats successful missing-content-type SSE bodies as streams", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 2, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {},
		});

		const transformed = await provider.processResponse(response, null);
		expect(transformed.headers.get("content-type")).toContain(
			"text/event-stream",
		);
		const transformedBody = await transformed.text();
		expect(transformedBody).toContain("event: message_start");
		expect(transformedBody).toContain("event: message_delta");
		expect(transformedBody).toContain(
			'"usage":{"input_tokens":2,"output_tokens":1',
		);
	});

	it("passes through successful missing-content-type unknown bodies", async () => {
		const provider = new CodexProvider();
		const response = new Response("ok", {
			status: 200,
			headers: {},
		});

		const transformed = await provider.processResponse(response, null);
		expect(transformed.headers.get("content-type")).toBeNull();
		expect(await transformed.text()).toBe("ok");
	});

	it("returns Anthropic JSON for non-streaming missing-content-type SSE bodies", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_test", model: "gpt-5.4" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "hello" }),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.4",
					usage: { input_tokens: 2, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "x-better-ccflare-request-stream": "false" },
		});

		const transformed = await provider.processResponse(response, null);
		expect(transformed.headers.get("content-type")).toContain(
			"application/json",
		);
		const payload = await transformed.json();
		expect(payload.content).toEqual([{ type: "text", text: "hello" }]);
		expect(payload.usage).toEqual({
			input_tokens: 2,
			output_tokens: 1,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
		});
	});

	it("surfaces Codex SSE errors instead of fabricating an empty streaming success", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_failed", model: "gpt-5.5" },
			}),
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						code: "context_length_exceeded",
						message: "Input is too large",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		expect(transformedBody).toContain("event: error");
		expect(transformedBody).toContain("Input is too large");
		expect(transformedBody).toContain("context_length_exceeded");
		expect(transformedBody).not.toContain("event: message_delta");
		expect(transformedBody).not.toContain("event: message_stop");
	});

	it("closes an open content block before surfacing a streaming Codex error", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_failed", model: "gpt-5.5" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "message" },
				output_index: 0,
			}),
			...eventLine("response.content_part.added", {
				part: { type: "output_text" },
			}),
			...eventLine("response.output_text.delta", { delta: "partial" }),
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						message: "Codex failed after partial output",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const transformedBody = await transformed.text();

		const stopPos = transformedBody.indexOf("event: content_block_stop");
		const errorPos = transformedBody.indexOf("event: error");
		expect(stopPos).toBeGreaterThan(-1);
		expect(errorPos).toBeGreaterThan(stopPos);
		expect(transformedBody).toContain("Codex failed after partial output");
	});

	it("surfaces Codex SSE errors as JSON errors for non-streaming clients", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_failed", model: "gpt-5.5" },
			}),
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						message: "Codex failed",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-better-ccflare-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(400);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "Codex failed",
			},
		});
	});

	it("maps non-streaming Codex context-window SSE errors to non-retryable bad requests", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_failed", model: "gpt-5.5" },
			}),
			...eventLine("error", {
				type: "error",
				code: "context_length_exceeded",
				message: "Input is too large",
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-better-ccflare-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(400);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "Prompt is too long. Codex reported: Input is too large",
				code: "context_length_exceeded",
			},
		});
	});

	it("maps generic Codex error events to a valid Anthropic api_error type", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("error", {
				type: "error",
				code: "some_other_code",
				message: "Generic Codex failure",
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-better-ccflare-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(502);
		expect(body.error.type).toBe("api_error");
		expect(body.error.code).toBe("some_other_code");
	});

	it("maps Codex rate-limited status to a non-streaming 429", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.failed", {
				response: {
					status: "rate_limited",
					error: {
						type: "error",
						message: "Rate limited by Codex",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-better-ccflare-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(429);
		expect(body.error.type).toBe("rate_limit_error");
		expect(body.error.status).toBe("rate_limited");
	});

	it("does not emit terminal events after response.failed when response.completed follows", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_failed", model: "gpt-5.5" },
			}),
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: { type: "invalid_request_error", message: "Context exceeded" },
				},
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.5",
					usage: { input_tokens: 5, output_tokens: 0 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain("event: error");
		expect(body).not.toContain("event: message_delta");
		expect(body).not.toContain("event: message_stop");
	});

	it("passes through non-streaming error responses", async () => {
		const provider = new CodexProvider();
		const response = new Response('{"error":"bad_request"}', {
			status: 400,
			headers: { "content-type": "application/json" },
		});

		const processed = await provider.processResponse(response, null);

		expect(processed.status).toBe(400);
		expect(await processed.text()).toBe('{"error":"bad_request"}');
	});

	it("maps response.incomplete with a content_filter reason to a refusal stop_reason", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_incomplete", model: "gpt-5.5" },
			}),
			...eventLine("response.incomplete", {
				response: {
					model: "gpt-5.5",
					status: "incomplete",
					incomplete_details: { reason: "content_filter" },
					usage: { input_tokens: 3, output_tokens: 1 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain('"stop_reason":"refusal"');
		expect(body).toContain("event: message_delta");
		expect(body).toContain("event: message_stop");
	});

	it("maps response.incomplete with a non-content_filter reason to max_tokens", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_incomplete", model: "gpt-5.5" },
			}),
			...eventLine("response.incomplete", {
				response: {
					model: "gpt-5.5",
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
					usage: { input_tokens: 3, output_tokens: 512 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain('"stop_reason":"max_tokens"');
	});

	it("treats a response.completed event carrying status incomplete the same as response.incomplete", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_incomplete", model: "gpt-5.5" },
			}),
			...eventLine("response.completed", {
				response: {
					model: "gpt-5.5",
					status: "incomplete",
					incomplete_details: { reason: "unknown_future_reason" },
					usage: { input_tokens: 3, output_tokens: 10 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain('"stop_reason":"max_tokens"');
	});

	it("never resolves an incomplete response with a pending tool call to a success stop_reason", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.created", {
				response: { id: "resp_incomplete", model: "gpt-5.5" },
			}),
			...eventLine("response.output_item.added", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.output_item.done", {
				item: { type: "function_call", call_id: "call_1", name: "search" },
				output_index: 0,
			}),
			...eventLine("response.incomplete", {
				response: {
					model: "gpt-5.5",
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
					usage: { input_tokens: 3, output_tokens: 50 },
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).not.toContain('"stop_reason":"tool_use"');
		expect(body).not.toContain('"stop_reason":"end_turn"');
		expect(body).toContain('"stop_reason":"max_tokens"');
	});

	it("normalizes the subscription endpoint context-window message for streaming clients", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						message:
							"Your input exceeds the context window of this model. Please adjust your input and try again.",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.text();

		expect(body).toContain(
			"Prompt is too long. Codex reported: Your input exceeds the context window of this model. Please adjust your input and try again.",
		);
	});

	it("normalizes the subscription endpoint context-window message for non-streaming clients", async () => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("response.failed", {
				response: {
					status: "failed",
					error: {
						type: "invalid_request_error",
						message:
							"Your input exceeds the context window of this model. Please adjust your input and try again.",
					},
				},
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-better-ccflare-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = await transformed.json();

		expect(transformed.status).toBe(400);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message:
					"Prompt is too long. Codex reported: Your input exceeds the context window of this model. Please adjust your input and try again.",
			},
		});
	});
});

describe("CodexProvider upstream error code classification", () => {
	const errorForCode = async (code: string) => {
		const provider = new CodexProvider();
		const upstreamBody = sseBody([
			...eventLine("error", {
				type: "error",
				code,
				message: `Codex reported ${code}`,
			}),
		]);

		const response = new Response(upstreamBody, {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"x-better-ccflare-request-stream": "false",
			},
		});

		const transformed = await provider.processResponse(response, null);
		const body = (await transformed.json()) as {
			error: { type: string; code?: string };
		};
		return { status: transformed.status, body };
	};

	it("maps insufficient_quota to rate_limit_error", async () => {
		const { status, body } = await errorForCode("insufficient_quota");
		expect(body.error.type).toBe("rate_limit_error");
		expect(status).toBe(429);
	});

	it("maps server_is_overloaded to overloaded_error", async () => {
		const { status, body } = await errorForCode("server_is_overloaded");
		expect(body.error.type).toBe("overloaded_error");
		expect(status).toBe(529);
	});

	it("maps slow_down to overloaded_error", async () => {
		const { status, body } = await errorForCode("slow_down");
		expect(body.error.type).toBe("overloaded_error");
		expect(status).toBe(529);
	});

	it("maps cyber_policy to invalid_request_error", async () => {
		const { status, body } = await errorForCode("cyber_policy");
		expect(body.error.type).toBe("invalid_request_error");
		expect(status).toBe(400);
	});

	it("maps usage_not_included to permission_error", async () => {
		const { status, body } = await errorForCode("usage_not_included");
		expect(body.error.type).toBe("permission_error");
		expect(status).toBe(403);
	});

	it("maps server_error to api_error", async () => {
		const { status, body } = await errorForCode("server_error");
		expect(body.error.type).toBe("api_error");
		expect(status).toBe(502);
	});
});

describe("CodexProvider.transformRequestBody", () => {
	it("returns a synthetic Anthropic count_tokens response", async () => {
		const provider = new CodexProvider();
		const url = provider.buildUrl("/v1/messages/count_tokens", "");
		const request = new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				messages: [{ role: "user", content: "hello world" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(transformed.headers.get("content-type")).toContain(
			"application/json",
		);
		expect(transformed.headers.get("x-better-ccflare-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-better-ccflare-synthetic-status")).toBe(
			"200",
		);
		expect(body.input_tokens).toBeNumber();
		expect(body.input_tokens).toBeGreaterThan(0);
		expect(body).not.toHaveProperty("input");
		expect(body).not.toHaveProperty("stream");
		expect(body).not.toHaveProperty("store");
	});

	it("estimates count_tokens from prompt material instead of the full JSON envelope", async () => {
		const provider = new CodexProvider();
		const url = provider.buildUrl("/v1/messages/count_tokens", "");
		const request = new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.input_tokens).toBeGreaterThan(0);
		expect(body.input_tokens).toBeLessThan(10);
	});

	describe("CCFLARE_CODEX_SYNTHETIC_COUNT_TOKENS gate (issue #444)", () => {
		afterEach(() => {
			delete process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV];
		});

		const countTokensRequest = () => {
			const provider = new CodexProvider();
			const url = provider.buildUrl("/v1/messages/count_tokens", "");
			const request = new Request(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-3-7-sonnet",
					messages: [{ role: "user", content: "hello world" }],
				}),
			});
			return { provider, request };
		};

		it("returns the character-based estimate when the env var is unset (default behavior)", async () => {
			delete process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV];
			const { provider, request } = countTokensRequest();

			const transformed = await provider.transformRequestBody(
				request,
				undefined,
			);
			const body = await transformed.json();

			expect(transformed.headers.get("x-better-ccflare-synthetic-status")).toBe(
				"200",
			);
			expect(body.input_tokens).toBeNumber();
			expect(body.input_tokens).toBeGreaterThan(0);
		});

		it('returns a 501 not_implemented_error when set to "0"', async () => {
			process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV] = "0";
			const { provider, request } = countTokensRequest();

			const transformed = await provider.transformRequestBody(
				request,
				undefined,
			);
			const body = await transformed.json();

			expect(
				transformed.headers.get("x-better-ccflare-synthetic-response"),
			).toBe("true");
			expect(transformed.headers.get("x-better-ccflare-synthetic-status")).toBe(
				"501",
			);
			expect(body).toEqual({
				type: "error",
				error: {
					type: "not_implemented_error",
					message:
						"Codex does not support count_tokens; synthetic estimates are disabled (CCFLARE_CODEX_SYNTHETIC_COUNT_TOKENS=0).",
				},
			});
		});

		it('falls back to the estimate for any non-"0" value (regression guard)', async () => {
			process.env[CODEX_SYNTHETIC_COUNT_TOKENS_ENV] = "1";
			const { provider, request } = countTokensRequest();

			const transformed = await provider.transformRequestBody(
				request,
				undefined,
			);
			const body = await transformed.json();

			expect(transformed.headers.get("x-better-ccflare-synthetic-status")).toBe(
				"200",
			);
			expect(body.input_tokens).toBeNumber();
			expect(body.input_tokens).toBeGreaterThan(0);
		});
	});

	it("returns a synthetic error for malformed count_tokens requests", async () => {
		const provider = new CodexProvider();
		const url = provider.buildUrl("/v1/messages/count_tokens", "");
		const request = new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{not-json",
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(transformed.headers.get("x-better-ccflare-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-better-ccflare-synthetic-status")).toBe(
			"400",
		);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "Codex count_tokens requires a valid JSON request body.",
			},
		});
	});

	it("returns a synthetic error for non-JSON count_tokens requests", async () => {
		const provider = new CodexProvider();
		const url = provider.buildUrl("/v1/messages/count_tokens", "");
		const request = new Request(url, {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: "hello",
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(transformed.headers.get("x-better-ccflare-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-better-ccflare-synthetic-status")).toBe(
			"400",
		);
		expect(body.error.message).toBe(
			"Codex count_tokens requires an application/json request body.",
		);
	});

	it("maps max_tokens according to the resolved Codex endpoint contract", async () => {
		const cases = [
			{
				name: "custom endpoint",
				endpoint: "https://codex.example.com/v1/responses",
				expectedMaxOutputTokens: 4096,
			},
			{
				name: "canonical subscription endpoint",
				endpoint: "https://chatgpt.com/backend-api/codex/responses",
				expectedMaxOutputTokens: undefined,
			},
			{
				name: "canonical subscription endpoint with trailing slash",
				endpoint: "https://chatgpt.com/backend-api/codex/responses/",
				expectedMaxOutputTokens: undefined,
			},
			{
				name: "canonical subscription endpoint with query",
				endpoint:
					"https://chatgpt.com/backend-api/codex/responses?feature=request-contract",
				expectedMaxOutputTokens: undefined,
			},
		] as const;

		for (const testCase of cases) {
			const provider = new CodexProvider();
			const account = codexAccount({ custom_endpoint: testCase.endpoint });
			const request = new Request(testCase.endpoint, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-3-7-sonnet",
					max_tokens: 4096,
					messages: [{ role: "user", content: "hello" }],
				}),
			});

			const transformed = await provider.transformRequestBody(request, account);
			const body = await transformed.json();

			expect(body.max_output_tokens, testCase.name).toBe(
				testCase.expectedMaxOutputTokens,
			);
		}
	});

	it("preserves custom endpoint max_tokens: 0 as max_output_tokens: 1", async () => {
		const provider = new CodexProvider();
		const endpoint = "https://codex.example.com/v1/responses";
		const request = new Request(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 0,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(
			request,
			codexAccount({ custom_endpoint: endpoint }),
		);
		const body = await transformed.json();

		expect(body.max_output_tokens).toBe(1);
	});

	it("rejects max_tokens: 0 locally for the canonical subscription endpoint", async () => {
		const provider = new CodexProvider();
		const endpoint = "https://chatgpt.com/backend-api/codex/responses";
		const request = new Request(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 0,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(
			request,
			codexAccount({ custom_endpoint: endpoint }),
		);
		const body = await transformed.json();

		expect(transformed.headers.get("x-better-ccflare-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-better-ccflare-synthetic-status")).toBe(
			"400",
		);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "Codex subscription endpoint does not support max_tokens: 0.",
			},
		});
	});

	it("rejects negative max_tokens locally for the canonical subscription endpoint", async () => {
		const provider = new CodexProvider();
		const endpoint = "https://chatgpt.com/backend-api/codex/responses";
		const request = new Request(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: -1,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(
			request,
			codexAccount({ custom_endpoint: endpoint }),
		);
		const body = await transformed.json();

		expect(transformed.headers.get("x-better-ccflare-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-better-ccflare-synthetic-status")).toBe(
			"400",
		);
		expect(body).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "Codex subscription endpoint does not support max_tokens: -1.",
			},
		});
	});

	// The compiled default map is gone: it could not know what a subscription
	// is entitled to, and pointing sonnet at a model the plan refuses is how a
	// routine request came back 400. With no account — hence no listing — the
	// family is left alone rather than guessed at.
	it("leaves a sonnet-family model alone when nothing knows better", async () => {
		// The derived map is process-wide: without this, a case that seeded it
		// earlier would make this one pass or fail for the wrong reason.
		clearDerivedProviderModelDefaults();
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.model).toBe("claude-3-7-sonnet");
	});

	// Regression: mapModel translates by substring and had no branch for
	// `fable`, so the family was not resolvable at all. It is resolvable now —
	// what it resolves TO comes from the account, not from a constant.
	it("resolves a fable-family model from the account listing", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-fable-5",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		// What the account's own listing implied, recorded when it was read.
		setDerivedProviderModelDefaults("codex", "acc-1", {
			fable: "gpt-5.6-sol",
			opus: "gpt-5.6-sol",
			sonnet: "gpt-5.6-terra",
			haiku: "gpt-5.6-luna",
		});
		const account = {
			id: "acc-1",
			provider: "codex",
		} as Parameters<typeof provider.transformRequestBody>[1];

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.6-sol");
	});

	it("uses account sonnet mapping for sonnet-family models", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ sonnet: "gpt-5.3-codex" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.3-codex");
	});

	it("uses first model when account mapping value is an ordered array", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({
				sonnet: ["gpt-5.3-codex", "gpt-5.4"],
			}),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.3-codex");
	});

	// Before, this asserted the compiled fallback. Now the fallback IS the
	// account's listing, so the test says which model that listing implied.
	it("fills families missing from the account mappings from its listing", async () => {
		setDerivedProviderModelDefaults("codex", "acc-1", {
			fable: "gpt-5.6-sol",
			opus: "gpt-5.6-sol",
			sonnet: "gpt-5.6-terra",
			haiku: "gpt-5.6-luna",
		});
		const provider = new CodexProvider();
		const account = {
			// The derived map is keyed by account: two accounts of the same
			// provider can be on different plans, so there is nothing to look up
			// without an id.
			id: "acc-1",
			model_mappings: JSON.stringify({ sonnet: "gpt-5.3-codex" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-haiku",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		// The account maps some families explicitly; the ones it does not are
		// filled from its own listing, never from a constant.
		expect(body.model).toBe("gpt-5.6-luna");
	});

	it("passes through unknown model names unchanged", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "gpt-5.4-mini",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.4-mini");
	});

	it("prefers an explicit account model mapping over the raw passthrough model", async () => {
		const provider = new CodexProvider();
		const account = {
			model_mappings: JSON.stringify({ sonnet: "gpt-5.3-codex" }),
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-native-responses": "true",
			},
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
				__better_ccflare_codex_passthrough: { model: "gpt-5.4-mini" },
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.3-codex");
	});

	it("restores the raw passthrough model over a family-tier default", async () => {
		setDerivedProviderModelDefaults("codex", "acc-1", {
			fable: "gpt-5.6-sol",
			opus: "gpt-5.6-sol",
			sonnet: "gpt-5.6-terra",
			haiku: "gpt-5.6-luna",
		});
		const provider = new CodexProvider();
		const account = {
			id: "acc-1",
		} as Parameters<typeof provider.transformRequestBody>[1];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-native-responses": "true",
			},
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
				__better_ccflare_codex_passthrough: { model: "gpt-5.4-mini" },
			}),
		});

		const transformed = await provider.transformRequestBody(request, account);
		const body = await transformed.json();

		expect(body.model).toBe("gpt-5.4-mini");
	});

	it("resolves reasoning effort against the model actually sent", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-native-responses": "true",
			},
			body: JSON.stringify({
				model: "claude-3-7-sonnet",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
				reasoning: { effort: "high" },
				__better_ccflare_codex_passthrough: { model: "gpt-5.4-mini" },
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		// "claude-3-7-sonnet" supports "high"; "gpt-5.4-mini" — the model that
		// actually ships — only supports up to "medium".
		expect(body.model).toBe("gpt-5.4-mini");
		expect(body.reasoning.effort).toBe("medium");
	});

	it("flags custom tools declared only via a Responses Lite additional_tools input item", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-native-responses": "true",
			},
			body: JSON.stringify({
				model: "gpt-5.4-mini",
				max_tokens: 10,
				messages: [{ role: "user", content: "hello" }],
				__better_ccflare_codex_passthrough: {
					additional_tools: [
						{
							type: "additional_tools",
							tools: [{ type: "custom", name: "shell" }],
						},
					],
				},
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);

		expect(transformed.headers.get("x-better-ccflare-codex-custom-tools")).toBe(
			"true",
		);
	});

	it("forces StructuredOutput tool_choice when the Claude Code schema tool is present", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-haiku-4-5-20251001",
				max_tokens: 10,
				messages: [{ role: "user", content: "return structured output" }],
				tools: [
					{
						name: "StructuredOutput",
						description: "Return the validated payload.",
						input_schema: {
							type: "object",
							additionalProperties: false,
							properties: { ok: { type: "boolean" } },
							required: ["ok"],
						},
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.tools.map((t: { name: string }) => t.name)).toContain(
			"StructuredOutput",
		);
		expect(body.tool_choice).toEqual({
			type: "function",
			name: "StructuredOutput",
		});
	});

	it("does not force tool_choice for ordinary tool-enabled requests", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-haiku-4-5-20251001",
				max_tokens: 10,
				messages: [{ role: "user", content: "read a file" }],
				tools: [
					{
						name: "Read",
						description: "Read a file.",
						input_schema: {
							type: "object",
							properties: { file_path: { type: "string" } },
							required: ["file_path"],
						},
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request, undefined);
		const body = await transformed.json();

		expect(body.tool_choice).toBeUndefined();
	});

	it.each([
		[{ type: "auto" }, "auto"],
		[{ type: "any" }, "required"],
		[{ type: "none" }, "none"],
		[
			{ type: "tool", name: "Read" },
			{ type: "function", name: "Read" },
		],
	] as const)(
		"maps Anthropic tool_choice %j to Codex",
		async (toolChoice, expected) => {
			const provider = new CodexProvider();
			const request = new Request("https://example.com/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "claude-opus-4-8",
					max_tokens: 10,
					messages: [{ role: "user", content: "read a file" }],
					tools: [
						{
							name: "Read",
							description: "Read a file.",
							input_schema: { type: "object" },
						},
					],
					tool_choice: toolChoice,
				}),
			});

			const transformed = await provider.transformRequestBody(request);
			const body = await transformed.json();
			expect(body.tool_choice).toEqual(expected);
		},
	);

	it("preserves explicit tool_choice precedence over StructuredOutput fallback", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [{ role: "user", content: "return text" }],
				tools: [
					{
						name: "StructuredOutput",
						description: "Return structured output.",
						input_schema: { type: "object" },
					},
				],
				tool_choice: { type: "none" },
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		expect(body.tool_choice).toBe("none");
	});

	it("sanitizes tool input_schema: strips lookaround pattern and $schema", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [{ role: "user", content: "send an email" }],
				tools: [
					{
						name: "send_email",
						description: "Send an email.",
						input_schema: {
							$schema: "http://json-schema.org/draft-07/schema#",
							type: "object",
							properties: {
								to: {
									type: "array",
									items: {
										type: "string",
										pattern:
											"^(?!\\.)(?!.*\\.\\.)([A-Za-z0-9_'+\\-\\.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$",
									},
								},
							},
							required: ["to"],
						},
					},
				],
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.json();
		const params = body.tools[0].parameters;
		expect(params).not.toHaveProperty("$schema");
		expect(params.type).toBe("object");
		expect(params.required).toEqual(["to"]);
		const items = params.properties.to.items;
		expect(items).not.toHaveProperty("pattern");
		expect(items.type).toBe("string");
	});

	it("rejects a named tool_choice that is absent from tools", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-opus-4-8",
				max_tokens: 10,
				messages: [{ role: "user", content: "search" }],
				tools: [
					{
						name: "Read",
						description: "Read a file.",
						input_schema: { type: "object" },
					},
				],
				tool_choice: { type: "tool", name: "WebSearch" },
			}),
		});

		await expect(provider.transformRequestBody(request)).rejects.toThrow(
			"tool_choice references unknown tool: WebSearch",
		);
	});
});

describe("CodexProvider prompt_cache_key derivation", () => {
	afterEach(() => {
		delete process.env[CODEX_PROMPT_CACHE_KEY_ENV];
		delete process.env[CODEX_CACHE_KEY_MODE_ENV];
	});

	const transform = async (
		payload: Record<string, unknown>,
		account?: Account,
	) => {
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "claude-3-5-sonnet-20241022",
				max_tokens: 10,
				metadata: {
					user_id: JSON.stringify({
						session_id: "11111111-1111-4111-8111-111111111111",
					}),
				},
				messages: [{ role: "user", content: "hello" }],
				...payload,
			}),
		});
		return new CodexProvider()
			.transformRequestBody(request, account)
			.then((r) => r.json());
	};

	it("attaches prompt_cache_key by default", async () => {
		const body = await transform({});
		expect(body.prompt_cache_key).toMatch(/^ccflare-convo-[0-9a-f]{48}$/);
	});

	it("omits prompt_cache_key when explicitly disabled via =0", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "0";
		const body = await transform({});
		expect(body.prompt_cache_key).toBeUndefined();
	});

	it("attaches prompt_cache_key when the account targets OpenAI's real endpoint", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		const noAccount = await transform({});
		const openaiAccount = await transform(
			{},
			codexAccount({ custom_endpoint: "https://api.openai.com/v1" }),
		);
		expect(noAccount.prompt_cache_key).toMatch(/^ccflare-convo-[0-9a-f]{48}$/);
		expect(openaiAccount.prompt_cache_key).toMatch(
			/^ccflare-convo-[0-9a-f]{48}$/,
		);
	});

	it("omits prompt_cache_key for custom/self-hosted OpenAI-compatible endpoints even when enabled", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		const body = await transform(
			{},
			codexAccount({
				custom_endpoint: "https://my-openai-proxy.example.com/v1",
			}),
		);
		expect(body.prompt_cache_key).toBeUndefined();
	});

	it("conversation keys are stable across turns and distinct across conversations", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		const turn1 = await transform({
			system: "main loop system prompt",
			messages: [{ role: "user", content: "task A" }],
		});
		// Same conversation one turn later: identical first message, longer tail.
		const turn2 = await transform({
			system: "main loop system prompt",
			messages: [
				{ role: "user", content: "task A" },
				{ role: "assistant", content: "working on it" },
				{ role: "user", content: "continue" },
			],
		});
		// Sibling subagent: same session and system, different first message.
		const sibling = await transform({
			system: "main loop system prompt",
			messages: [{ role: "user", content: "task B" }],
		});
		// Different agent type: same first message, different system prompt.
		const otherAgent = await transform({
			system: "subagent system prompt",
			messages: [{ role: "user", content: "task A" }],
		});

		expect(turn1.prompt_cache_key).toMatch(/^ccflare-convo-[0-9a-f]{48}$/);
		expect((turn1.prompt_cache_key as string).length).toBeLessThanOrEqual(64);
		expect(turn1.prompt_cache_key).not.toContain("11111111");
		expect(turn2.prompt_cache_key).toBe(turn1.prompt_cache_key);
		expect(sibling.prompt_cache_key).not.toBe(turn1.prompt_cache_key);
		expect(otherAgent.prompt_cache_key).not.toBe(turn1.prompt_cache_key);
	});

	it("session mode keys the whole session identically", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		process.env[CODEX_CACHE_KEY_MODE_ENV] = "session";
		const first = await transform({
			messages: [{ role: "user", content: "task A" }],
		});
		const other = await transform({
			messages: [{ role: "user", content: "completely different task" }],
		});
		expect(first.prompt_cache_key).toMatch(/^ccflare-session-[0-9a-f]{48}$/);
		expect(other.prompt_cache_key).toBe(first.prompt_cache_key);
	});

	it("differing session ids produce differing keys, case-insensitively", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		const withSession = (sessionId: string) =>
			transform({
				metadata: { user_id: JSON.stringify({ session_id: sessionId }) },
			});
		const lower = await withSession("11111111-1111-4111-8111-111111111111");
		const upper = await withSession(
			"11111111-1111-4111-8111-111111111111".toUpperCase(),
		);
		const different = await withSession("22222222-2222-4222-8222-222222222222");
		expect(upper.prompt_cache_key).toBe(lower.prompt_cache_key);
		expect(different.prompt_cache_key).not.toBe(lower.prompt_cache_key);
	});

	it("omits prompt_cache_key for malformed session metadata", async () => {
		process.env[CODEX_PROMPT_CACHE_KEY_ENV] = "1";
		const noMeta = await transform({ metadata: { user_id: "not-json" } });
		expect(noMeta.prompt_cache_key).toBeUndefined();
		const badUuid = await transform({
			metadata: { user_id: JSON.stringify({ session_id: "not-a-uuid" }) },
		});
		expect(badUuid.prompt_cache_key).toBeUndefined();
	});
});

describe("CodexProvider native Responses preservation", () => {
	const inputItem = (text: string) => ({
		type: "message",
		role: "user",
		content: [{ type: "input_text", text }],
	});

	const transformContinuationTurn = async (
		provider: CodexProvider,
		options: {
			requestId: string;
			input: unknown[];
			account?: Account;
			model?: string;
			sessionId?: string;
			instructions?: string;
			continuation?: boolean;
			callerIdentityDigest?: string;
			promptCacheOptions?: Record<string, unknown>;
			cacheControlsApplied?: boolean;
			tools?: unknown[];
			toolChoice?: unknown;
			parallelToolCalls?: boolean;
			reasoning?: Record<string, unknown>;
			additionalTools?: unknown[];
			nativeFields?: Record<string, unknown>;
		},
	) => {
		const model = options.model ?? "gpt-5.6-sol";
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-request-id": options.requestId,
				"x-better-ccflare-native-responses": "true",
				"session-id": options.sessionId ?? "session-stable",
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 4096,
				messages: [{ role: "user", content: "fallback" }],
				__better_ccflare_codex_passthrough: {
					model,
					native_input: options.input,
					native_instructions: options.instructions ?? "stable instructions",
					prompt_cache_key: "stable-cache-key",
					...(options.promptCacheOptions === undefined
						? {}
						: { prompt_cache_options: options.promptCacheOptions }),
					caller_identity_digest:
						options.callerIdentityDigest ?? "a".repeat(64),
					...(options.cacheControlsApplied
						? { cache_controls_applied: true }
						: {}),
					...(options.tools === undefined ? {} : { tools: options.tools }),
					...(options.toolChoice === undefined
						? {}
						: { tool_choice: options.toolChoice }),
					...(options.parallelToolCalls === undefined
						? {}
						: { parallel_tool_calls: options.parallelToolCalls }),
					...(options.reasoning === undefined
						? {}
						: { reasoning: options.reasoning }),
					...(options.additionalTools === undefined
						? {}
						: { additional_tools: options.additionalTools }),
					...(options.nativeFields ?? {}),
					...(options.continuation === false
						? {}
						: { continuation_strategy: "previous_response_id" }),
				},
			}),
		});
		const transformed = await provider.transformRequestBody(
			request,
			options.account ?? codexAccount(),
		);
		expect(transformed.headers.has("x-better-ccflare-request-id")).toBeFalse();
		return transformed.json();
	};

	const completeContinuationTurn = async (
		provider: CodexProvider,
		requestId: string,
		responseId: string,
		output: unknown[] = [],
	) => {
		const nativeSse = sseBody(
			eventLine("response.completed", {
				type: "response.completed",
				response: { id: responseId, status: "completed", output },
			}),
		);
		const response = await provider.processResponse(
			new Response(nativeSse, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-better-ccflare-native-responses": "true",
					"x-better-ccflare-request-id": requestId,
				},
			}),
			null,
		);
		const continuation = response.headers.get(
			"x-better-ccflare-codex-continuation",
		);
		await response.text();
		return continuation;
	};

	it("forwards native input, continuation, cache options, and identity headers", async () => {
		const provider = new CodexProvider();
		const nativeInput = [
			{
				type: "message",
				role: "developer",
				content: [
					{
						type: "input_text",
						text: "stable",
						prompt_cache_breakpoint: { mode: "explicit" },
					},
				],
			},
			{
				type: "function_call_output",
				call_id: "call_1",
				output: "done",
			},
		];
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"session-id": "session-123",
				"x-client-request-id": "request-123",
				"x-better-ccflare-native-responses": "true",
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 4096,
				messages: [{ role: "user", content: "translated fallback" }],
				__better_ccflare_codex_passthrough: {
					model: "gpt-5.6-sol",
					native_input: nativeInput,
					native_instructions: "native instructions",
					previous_response_id: "resp_previous",
					prompt_cache_key: "cache-key",
					prompt_cache_options: {
						ttl: "30m",
						comparison_response_id: "resp_compare",
					},
				},
			}),
		});

		const transformed = await provider.transformRequestBody(request);
		const body = await transformed.clone().json();
		expect(body.input).toEqual(nativeInput);
		expect(body.instructions).toBe("native instructions");
		expect(body.previous_response_id).toBe("resp_previous");
		expect(body.prompt_cache_key).toBe("cache-key");
		expect(body.prompt_cache_options).toEqual({
			ttl: "30m",
			comparison_response_id: "resp_compare",
		});

		const prepared = provider.prepareHeaders(
			transformed.headers,
			"access-token",
		);
		expect(prepared.get("session-id")).toBe("session-123");
		expect(prepared.get("x-client-request-id")).toBe("request-123");
		expect(prepared.get("x-better-ccflare-native-responses")).toBeNull();
	});

	it("restores native built-in tools, exact tool choice, reasoning fields, and parallel true", async () => {
		const provider = new CodexProvider();
		const customAccount = codexAccount({
			custom_endpoint: "https://codex.example.com/v1/responses",
		});
		const nativeTools = [
			{ type: "web_search_preview", search_context_size: "high" },
		];
		const nativeToolChoice = { type: "web_search_preview" };
		const nativeReasoning = {
			effort: "high",
			summary: "detailed",
			context: "this_turn",
		};
		const additionalTools = [
			{ type: "additional_tools", tools: [{ type: "custom", name: "shell" }] },
		];
		const nativeGenerationFields = {
			text: { format: { type: "json_schema", name: "answer" } },
			temperature: 0.25,
			top_p: 0.8,
			truncation: "auto",
			include: ["reasoning.encrypted_content"],
			metadata: { workflow: "cache-test" },
			service_tier: "priority",
			context_management: [{ type: "compaction", compact_threshold: 100_000 }],
			max_output_tokens: 2048,
		};
		const body = await transformContinuationTurn(provider, {
			requestId: "request-native-controls",
			input: [...additionalTools, inputItem("find it")],
			account: customAccount,
			continuation: false,
			tools: nativeTools,
			toolChoice: nativeToolChoice,
			parallelToolCalls: true,
			reasoning: nativeReasoning,
			additionalTools,
			nativeFields: nativeGenerationFields,
		});
		expect(body.tools).toEqual(nativeTools);
		expect(body.tool_choice).toEqual(nativeToolChoice);
		expect(body.parallel_tool_calls).toBe(true);
		expect(body.reasoning).toEqual(nativeReasoning);
		for (const [field, value] of Object.entries(nativeGenerationFields)) {
			expect(body[field]).toEqual(value);
		}
		expect(
			body.input.filter(
				(item: { type?: string }) => item.type === "additional_tools",
			),
		).toHaveLength(1);
	});

	it("preserves current Codex client controls on the subscription endpoint", async () => {
		const provider = new CodexProvider();
		for (const nativeFields of [
			{
				stream_options: { reasoning_summary_delivery: "sequential_cutoff" },
				client_metadata: { turn_id: "turn-123", empty_value: "" },
				access_programs: { cyber: "standard" },
			},
			{ client_metadata: {} },
			{},
		]) {
			const body = await transformContinuationTurn(provider, {
				requestId: "request-codex-client-controls",
				input: [inputItem("hello")],
				continuation: false,
				nativeFields,
			});
			expect(body.stream).toBe(true);
			expect(body.stream_options).toEqual(nativeFields.stream_options);
			expect(body.client_metadata).toEqual(nativeFields.client_metadata);
			expect(body.access_programs).toEqual(nativeFields.access_programs);
		}
	});

	it("rejects native max_output_tokens on the canonical subscription endpoint", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-native-responses": "true",
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 2048,
				messages: [{ role: "user", content: "fallback" }],
				__better_ccflare_codex_passthrough: {
					model: "gpt-5.6-sol",
					native_input: [inputItem("hello")],
					max_output_tokens: 2048,
				},
			}),
		});

		const transformed = await provider.transformRequestBody(
			request,
			codexAccount(),
		);
		expect(transformed.headers.get("x-better-ccflare-synthetic-response")).toBe(
			"true",
		);
		expect(transformed.headers.get("x-better-ccflare-synthetic-status")).toBe(
			"400",
		);
		expect(await transformed.json()).toEqual({
			type: "error",
			error: {
				type: "invalid_request_error",
				message:
					"Native Responses max_output_tokens is not supported by the canonical Codex subscription endpoint.",
			},
		});
	});

	it("ignores a caller-supplied private passthrough outside the trusted native route", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "gpt-5.6-sol",
				max_tokens: 10,
				system: "trusted instructions",
				messages: [{ role: "user", content: "trusted input" }],
				__better_ccflare_codex_passthrough: {
					model: "attacker-model",
					native_input: [inputItem("attacker native input")],
					native_instructions: "attacker instructions",
					previous_response_id: "resp_cross_tenant",
					prompt_cache_options: { ttl: "30m" },
					tools: [{ type: "custom", name: "attacker-tool" }],
					stream_options: { reasoning_summary_delivery: "sequential_cutoff" },
					client_metadata: { turn_id: "injected-turn" },
					access_programs: { cyber: "daybreak_red" },
					store: true,
				},
			}),
		});
		const transformed = await provider.transformRequestBody(
			request,
			codexAccount(),
		);
		const body = await transformed.json();
		expect(body.model).toBe("gpt-5.6-sol");
		expect(body.input).toEqual([
			{
				role: "user",
				content: [{ type: "input_text", text: "trusted input" }],
			},
		]);
		expect(body.instructions).toBe("trusted instructions");
		expect(body.previous_response_id).toBeUndefined();
		expect(body.prompt_cache_options).toBeUndefined();
		expect(body.tools).toBeUndefined();
		expect(body.stream_options).toBeUndefined();
		expect(body.client_metadata).toBeUndefined();
		expect(body.access_programs).toBeUndefined();
		expect(body.store).toBe(false);
	});

	it("passes native Responses SSE through with response IDs and diagnostics intact", async () => {
		const provider = new CodexProvider();
		const nativeSse = sseBody(
			eventLine("response.completed", {
				type: "response.completed",
				response: {
					id: "resp_native",
					prompt_cache_diagnostics: {
						type: "cache_miss",
						reason: "prefix_changed",
						cache_missed_tokens: 1024,
					},
				},
			}),
		);
		const response = await provider.processResponse(
			new Response(nativeSse, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-better-ccflare-native-responses": "true",
				},
			}),
			null,
		);

		expect(response.headers.get("x-better-ccflare-codex-response-format")).toBe(
			"responses-api",
		);
		expect(await response.text()).toBe(nativeSse);
	});

	it("commits continuation from a terminal SSE event with repeated data fields", async () => {
		const provider = new CodexProvider();
		const firstInput = [inputItem("first")];
		await transformContinuationTurn(provider, {
			requestId: "request-multiline-sse",
			input: firstInput,
		});

		const terminal = JSON.stringify({
			type: "response.completed",
			response: {
				id: "resp_multiline_sse",
				status: "completed",
				output: [],
			},
		});
		const splitAt = terminal.indexOf('"response"');
		const nativeSse = [
			"event: response.completed\n",
			`data: ${terminal.slice(0, splitAt)}\n`,
			`data: ${terminal.slice(splitAt)}\n\n`,
		].join("");
		const response = await provider.processResponse(
			new Response(nativeSse, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-better-ccflare-native-responses": "true",
					"x-better-ccflare-request-id": "request-multiline-sse",
				},
			}),
			null,
		);
		expect(await response.text()).toBe(nativeSse);

		const next = await transformContinuationTurn(provider, {
			requestId: "request-after-multiline-sse",
			input: [...firstInput, inputItem("second")],
		});
		expect(next.previous_response_id).toBe("resp_multiline_sse");
		expect(next.input).toEqual([inputItem("second")]);
	});

	it("commits continuation when terminal type is carried only in SSE data", async () => {
		const provider = new CodexProvider();
		const firstInput = [inputItem("first data-only")];
		await transformContinuationTurn(provider, {
			requestId: "request-data-only-sse",
			input: firstInput,
		});
		const terminal = JSON.stringify({
			type: "response.completed",
			response: {
				id: "resp_data_only_sse",
				status: "completed",
				output: [],
			},
		});
		const response = await provider.processResponse(
			new Response(`data: ${terminal}\n\n`, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-better-ccflare-native-responses": "true",
					"x-better-ccflare-request-id": "request-data-only-sse",
				},
			}),
			null,
		);
		await response.text();
		const next = await transformContinuationTurn(provider, {
			requestId: "request-after-data-only-sse",
			input: [...firstInput, inputItem("second")],
		});
		expect(next.previous_response_id).toBe("resp_data_only_sse");
		expect(next.input).toEqual([inputItem("second")]);
	});

	it("invalidates continuation when SSE event and data terminal types conflict", async () => {
		for (const [eventName, dataType, status] of [
			["response.failed", "response.completed", "completed"],
			["response.completed", "response.failed", "failed"],
			["response.completed", "response.created", "completed"],
		] as const) {
			const provider = new CodexProvider();
			const base = [inputItem(`${eventName}:${dataType}`)];
			const requestId = `request-conflict-${eventName}-${dataType}`;
			await transformContinuationTurn(provider, {
				requestId,
				input: base,
			});
			const response = await provider.processResponse(
				new Response(
					eventLine(eventName, {
						type: dataType,
						response: { id: "resp_conflict", status, output: [] },
					}),
					{
						status: 200,
						headers: {
							"content-type": "text/event-stream",
							"x-better-ccflare-native-responses": "true",
							"x-better-ccflare-request-id": requestId,
						},
					},
				),
				null,
			);
			await response.text();
			const next = await transformContinuationTurn(provider, {
				requestId: `${requestId}-next`,
				input: [...base, inputItem("tail")],
			});
			expect(next.previous_response_id).toBeUndefined();
			expect(next.input).toHaveLength(2);
		}
	});

	it("advances only after a realistic native lifecycle reaches clean EOF", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("realistic lifecycle")];
		await transformContinuationTurn(provider, {
			requestId: "request-realistic-lifecycle",
			input: base,
		});
		const nativeSse = sseBody([
			...eventLine("response.created", {
				type: "response.created",
				response: { id: "resp_lifecycle", status: "in_progress" },
			}),
			...eventLine("response.output_item.added", {
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", role: "assistant", content: [] },
			}),
			...eventLine("response.completed", {
				type: "response.completed",
				response: {
					id: "resp_lifecycle",
					status: "completed",
					output: [],
				},
			}),
		]);
		const response = await provider.processResponse(
			new Response(nativeSse, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-better-ccflare-native-responses": "true",
					"x-better-ccflare-request-id": "request-realistic-lifecycle",
				},
			}),
			null,
		);
		await response.text();
		const next = await transformContinuationTurn(provider, {
			requestId: "request-after-realistic-lifecycle",
			input: [...base, inputItem("tail")],
		});
		expect(next.previous_response_id).toBe("resp_lifecycle");
		expect(next.input).toEqual([inputItem("tail")]);
	});

	it("does not advance on a later failure, duplicate completion, truncation, or stream error", async () => {
		const completed = eventLine("response.completed", {
			type: "response.completed",
			response: {
				id: "resp_must_not_commit",
				status: "completed",
				output: [],
			},
		});
		const corruptions: Array<{
			name: string;
			body: string | ReadableStream<Uint8Array>;
			rejects?: boolean;
		}> = [
			{
				name: "completed-then-failed",
				body: sseBody([
					...completed,
					...eventLine("response.failed", {
						type: "response.failed",
						response: { status: "failed" },
					}),
				]),
			},
			{
				name: "completed-then-incomplete",
				body: sseBody([
					...completed,
					...eventLine("response.incomplete", {
						type: "response.incomplete",
						response: { status: "incomplete" },
					}),
				]),
			},
			{
				name: "duplicate-completed",
				body: sseBody([...completed, ...completed]),
			},
			{
				name: "valid-nonterminal-after-completed",
				body: sseBody([
					...completed,
					...eventLine("response.output_item.done", {
						type: "response.output_item.done",
						output_index: 0,
						item: { type: "message", status: "completed" },
					}),
				]),
			},
			{
				name: "malformed-after-completed",
				body: `${sseBody(completed)}event: response.output_item.done\ndata: {not-json}\n\n`,
			},
			{
				name: "truncated-completed",
				body: completed.slice(0, -1).join("\n"),
			},
			{
				name: "stream-error-after-completed",
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(sseBody(completed)));
						controller.error(new Error("upstream stream failure"));
					},
				}),
				rejects: true,
			},
		];
		for (const corruption of corruptions) {
			const provider = new CodexProvider();
			const retained = provider as unknown as {
				pendingContinuationByRequest: Map<string, unknown>;
			};
			const base = [inputItem(corruption.name)];
			const requestId = `request-${corruption.name}`;
			await transformContinuationTurn(provider, { requestId, input: base });
			expect(retained.pendingContinuationByRequest.has(requestId)).toBe(true);
			const response = await provider.processResponse(
				new Response(corruption.body, {
					status: 200,
					headers: {
						"content-type": "text/event-stream",
						"x-better-ccflare-native-responses": "true",
						"x-better-ccflare-request-id": requestId,
					},
				}),
				null,
			);
			if (corruption.rejects) {
				await expect(response.text()).rejects.toThrow(
					"upstream stream failure",
				);
			} else {
				await response.text();
			}
			expect(retained.pendingContinuationByRequest.has(requestId)).toBe(false);
			const next = await transformContinuationTurn(provider, {
				requestId: `${requestId}-next`,
				input: [...base, inputItem("tail")],
			});
			expect(next.previous_response_id).toBeUndefined();
			expect(next.input).toHaveLength(2);
		}
	});

	it("deletes pending continuation state when the downstream cancels before EOF", async () => {
		const provider = new CodexProvider();
		const requestId = "request-downstream-cancel";
		await transformContinuationTurn(provider, {
			requestId,
			input: [inputItem("base")],
		});
		const retained = provider as unknown as {
			pendingContinuationByRequest: Map<string, unknown>;
		};
		expect(retained.pendingContinuationByRequest.has(requestId)).toBe(true);

		const completed = sseBody(
			eventLine("response.completed", {
				type: "response.completed",
				response: {
					id: "resp_must_not_commit_after_cancel",
					status: "completed",
					output: [],
				},
			}),
		);
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(completed));
				controller.close();
			},
		});
		const response = await provider.processResponse(
			new Response(upstream, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-better-ccflare-native-responses": "true",
					"x-better-ccflare-request-id": requestId,
				},
			}),
			null,
		);
		const reader = response.body?.getReader();
		expect(reader).toBeDefined();
		await reader?.read();
		await reader?.cancel("client disconnected");
		expect(retained.pendingContinuationByRequest.has(requestId)).toBe(false);

		const next = await transformContinuationTurn(provider, {
			requestId: "request-after-downstream-cancel",
			input: [inputItem("base"), inputItem("tail")],
		});
		expect(next.previous_response_id).toBeUndefined();
		expect(next.input).toHaveLength(2);
	});

	it("cold-starts with full input, then sends only exact ordered growth", async () => {
		const provider = new CodexProvider();
		const firstInput = [inputItem("first")];
		const upstreamAssistant = {
			type: "message",
			id: "msg_first",
			role: "assistant",
			status: "completed",
			phase: "final_answer",
			content: [
				{
					type: "output_text",
					text: "first answer",
					annotations: [{ type: "url_citation", url: "https://example.com" }],
				},
			],
		};
		const replayedAssistant = {
			...upstreamAssistant,
			content: [{ type: "output_text", text: "first answer", annotations: [] }],
		};
		const first = await transformContinuationTurn(provider, {
			requestId: "request-first",
			input: firstInput,
		});
		expect(first.input).toEqual(firstInput);
		expect(first.previous_response_id).toBeUndefined();
		expect(
			await completeContinuationTurn(provider, "request-first", "resp_first", [
				upstreamAssistant,
			]),
		).toBe("cold");

		const suffix = inputItem("second");
		const second = await transformContinuationTurn(provider, {
			requestId: "request-second",
			input: [...firstInput, replayedAssistant, suffix],
		});
		expect(second.input).toEqual([suffix]);
		expect(second.previous_response_id).toBe("resp_first");
		expect(
			await completeContinuationTurn(provider, "request-second", "resp_second"),
		).toBe("hit");
	});

	it("matches replayed reasoning and function calls but refuses missing or tampered assistant replay", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("use a tool")];
		const reasoning = {
			type: "reasoning",
			id: "rs_1",
			summary: [{ type: "summary_text", text: "checking" }],
			encrypted_content: "opaque-signed-reasoning",
		};
		const upstreamCall = {
			type: "function_call",
			id: "fc_1",
			call_id: "call_1",
			name: "Read",
			arguments: '{"path":"README.md"}',
			status: "completed",
		};
		await transformContinuationTurn(provider, {
			requestId: "request-tool-seed",
			input: base,
		});
		await completeContinuationTurn(
			provider,
			"request-tool-seed",
			"resp_tool_seed",
			[reasoning, upstreamCall],
		);

		const replayedCall = { ...upstreamCall } as Record<string, unknown>;
		delete replayedCall.status;
		const toolResult = {
			type: "function_call_output",
			call_id: "call_1",
			output: "contents",
		};
		const exact = await transformContinuationTurn(provider, {
			requestId: "request-tool-exact",
			input: [...base, reasoning, replayedCall, toolResult],
		});
		expect(exact.input).toEqual([toolResult]);
		expect(exact.previous_response_id).toBe("resp_tool_seed");

		const missing = await transformContinuationTurn(provider, {
			requestId: "request-tool-missing",
			input: [...base, toolResult],
		});
		expect(missing.previous_response_id).toBeUndefined();
		expect(missing.input).toHaveLength(2);

		const tampered = await transformContinuationTurn(provider, {
			requestId: "request-tool-tampered",
			input: [
				...base,
				{ ...reasoning, encrypted_content: "tampered" },
				replayedCall,
				toolResult,
			],
		});
		expect(tampered.previous_response_id).toBeUndefined();
		expect(tampered.input).toHaveLength(4);
	});

	it("never applies server continuation without the exact control", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("base")];
		await transformContinuationTurn(provider, {
			requestId: "request-controlled-seed",
			input: base,
		});
		await completeContinuationTurn(
			provider,
			"request-controlled-seed",
			"resp_controlled_seed",
		);

		const uncontrolled = await transformContinuationTurn(provider, {
			requestId: "request-uncontrolled",
			input: [...base, inputItem("tail")],
			continuation: false,
		});
		expect(uncontrolled.input).toHaveLength(2);
		expect(uncontrolled.previous_response_id).toBeUndefined();
	});

	it("strips a caller response id when controlled continuation lacks trusted identity", async () => {
		const provider = new CodexProvider();
		const request = new Request("https://example.com/v1/messages", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-better-ccflare-request-id": "request-untrusted",
				"x-better-ccflare-native-responses": "true",
				"session-id": "shared-session",
			},
			body: JSON.stringify({
				model: "claude-sonnet-4-5",
				max_tokens: 4096,
				messages: [{ role: "user", content: "fallback" }],
				__better_ccflare_codex_passthrough: {
					model: "gpt-5.6-sol",
					native_input: [inputItem("full request")],
					previous_response_id: "resp_attacker_supplied",
					continuation_strategy: "previous_response_id",
				},
			}),
		});
		const transformed = await provider.transformRequestBody(
			request,
			codexAccount(),
		);
		const body = await transformed.json();
		expect(body.input).toEqual([inputItem("full request")]);
		expect(body.previous_response_id).toBeUndefined();
	});

	it("commits JSON terminal responses but never advances on failed SSE", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("base")];
		await transformContinuationTurn(provider, {
			requestId: "request-json-seed",
			input: base,
		});
		const jsonResponse = await provider.processResponse(
			new Response(
				JSON.stringify({
					id: "resp_json_seed",
					status: "completed",
					output: [],
				}),
				{
					status: 200,
					headers: {
						"content-type": "application/json",
						"x-better-ccflare-native-responses": "true",
						"x-better-ccflare-request-id": "request-json-seed",
					},
				},
			),
			null,
		);
		expect(
			jsonResponse.headers.get("x-better-ccflare-codex-response-format"),
		).toBe("responses-api");
		await jsonResponse.text();
		const afterJson = await transformContinuationTurn(provider, {
			requestId: "request-after-json",
			input: [...base, inputItem("tail")],
		});
		expect(afterJson.previous_response_id).toBe("resp_json_seed");

		const failedProvider = new CodexProvider();
		await transformContinuationTurn(failedProvider, {
			requestId: "request-failed-seed",
			input: base,
		});
		const failed = await failedProvider.processResponse(
			new Response(
				sseBody(
					eventLine("response.failed", {
						type: "response.failed",
						response: { id: "resp_failed", status: "failed" },
					}),
				),
				{
					status: 200,
					headers: {
						"content-type": "text/event-stream",
						"x-better-ccflare-native-responses": "true",
						"x-better-ccflare-request-id": "request-failed-seed",
					},
				},
			),
			null,
		);
		await failed.text();
		const afterFailure = await transformContinuationTurn(failedProvider, {
			requestId: "request-after-failure",
			input: [...base, inputItem("tail")],
		});
		expect(afterFailure.input).toHaveLength(2);
		expect(afterFailure.previous_response_id).toBeUndefined();
	});

	it("does not commit JSON or SSE completions with a missing response status", async () => {
		const base = [inputItem("base")];
		for (const format of ["json", "sse"] as const) {
			const provider = new CodexProvider();
			const requestId = `request-missing-status-${format}`;
			await transformContinuationTurn(provider, { requestId, input: base });
			const upstreamBody =
				format === "json"
					? JSON.stringify({ id: `resp_${format}`, output: [] })
					: sseBody(
							eventLine("response.completed", {
								type: "response.completed",
								response: { id: `resp_${format}`, output: [] },
							}),
						);
			const response = await provider.processResponse(
				new Response(upstreamBody, {
					status: 200,
					headers: {
						"content-type":
							format === "json" ? "application/json" : "text/event-stream",
						"x-better-ccflare-native-responses": "true",
						"x-better-ccflare-request-id": requestId,
					},
				}),
				null,
			);
			await response.text();
			const next = await transformContinuationTurn(provider, {
				requestId: `${requestId}-next`,
				input: [...base, inputItem("tail")],
			});
			expect(next.previous_response_id).toBeUndefined();
			expect(next.input).toHaveLength(2);
		}
	});

	it("deletes pending continuation state after malformed native JSON", async () => {
		const provider = new CodexProvider();
		const requestId = "request-malformed-json";
		await transformContinuationTurn(provider, {
			requestId,
			input: [inputItem("base")],
		});
		const retained = provider as unknown as {
			pendingContinuationByRequest: Map<string, unknown>;
		};
		expect(retained.pendingContinuationByRequest.has(requestId)).toBe(true);
		const response = await provider.processResponse(
			new Response("{malformed", {
				status: 200,
				headers: {
					"content-type": "application/json",
					"x-better-ccflare-native-responses": "true",
					"x-better-ccflare-request-id": requestId,
				},
			}),
			null,
		);
		await response.text();
		expect(retained.pendingContinuationByRequest.has(requestId)).toBe(false);
	});

	it("fails closed to full input on prefix or configuration mismatch", async () => {
		const provider = new CodexProvider();
		const original = [inputItem("first")];
		await transformContinuationTurn(provider, {
			requestId: "request-seed",
			input: original,
		});
		await completeContinuationTurn(provider, "request-seed", "resp_seed");

		const prefixMismatch = await transformContinuationTurn(provider, {
			requestId: "request-prefix-mismatch",
			input: [inputItem("changed"), inputItem("tail")],
		});
		expect(prefixMismatch.input).toEqual([
			inputItem("changed"),
			inputItem("tail"),
		]);
		expect(prefixMismatch.previous_response_id).toBeUndefined();

		const configMismatch = await transformContinuationTurn(provider, {
			requestId: "request-config-mismatch",
			input: [...original, inputItem("tail")],
			instructions: "changed instructions",
		});
		expect(configMismatch.input).toEqual([...original, inputItem("tail")]);
		expect(configMismatch.previous_response_id).toBeUndefined();
	});

	it("binds continuation to native cache and execution semantics", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("base")];
		const nativeConfig = {
			account: codexAccount({
				custom_endpoint: "https://codex.example.com/v1/responses",
			}),
			tools: [{ type: "web_search_preview", search_context_size: "high" }],
			toolChoice: { type: "web_search_preview" },
			parallelToolCalls: true,
			reasoning: {
				effort: "high",
				summary: "detailed",
				context: "this_turn",
			},
			promptCacheOptions: {
				comparison_response_id: "resp_comparison_a",
			},
			nativeFields: {
				text: { format: { type: "text" } },
				temperature: 0.25,
				top_p: 0.8,
				truncation: "auto",
				include: ["reasoning.encrypted_content"],
				metadata: { workflow: "cache-test" },
				service_tier: "priority",
				context_management: [{ type: "compaction" }],
				max_output_tokens: 2048,
			},
		};
		await transformContinuationTurn(provider, {
			requestId: "request-config-seed",
			input: base,
			...nativeConfig,
		});
		await completeContinuationTurn(
			provider,
			"request-config-seed",
			"resp_config_seed",
		);

		const exact = await transformContinuationTurn(provider, {
			requestId: "request-config-exact",
			input: [...base, inputItem("tail")],
			...nativeConfig,
		});
		expect(exact.previous_response_id).toBe("resp_config_seed");
		expect(exact.input).toEqual([inputItem("tail")]);

		for (const changed of [
			{ ...nativeConfig, toolChoice: "none" },
			{ ...nativeConfig, parallelToolCalls: false },
			{
				...nativeConfig,
				reasoning: { ...nativeConfig.reasoning, summary: "concise" },
			},
			{
				...nativeConfig,
				promptCacheOptions: {
					comparison_response_id: "resp_comparison_b",
				},
			},
			{
				...nativeConfig,
				nativeFields: {
					...nativeConfig.nativeFields,
					temperature: 0.5,
				},
			},
		]) {
			const mismatch = await transformContinuationTurn(provider, {
				requestId: `request-config-mismatch-${JSON.stringify(changed)}`,
				input: [...base, inputItem("tail")],
				...changed,
			});
			expect(mismatch.previous_response_id).toBeUndefined();
			expect(mismatch.input).toHaveLength(2);
		}
	});

	it("reuses continuation while forwarding each response's client controls", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("base")];
		await transformContinuationTurn(provider, {
			requestId: "request-client-metadata-seed",
			input: base,
			nativeFields: {
				client_metadata: { turn_id: "turn-1" },
				access_programs: { cyber: "standard" },
			},
		});
		await completeContinuationTurn(
			provider,
			"request-client-metadata-seed",
			"resp_client_metadata_seed",
		);

		const next = await transformContinuationTurn(provider, {
			requestId: "request-client-metadata-next",
			input: [...base, inputItem("tail")],
			nativeFields: {
				client_metadata: { turn_id: "turn-2" },
				access_programs: { cyber: "standard" },
			},
		});
		expect(next.previous_response_id).toBe("resp_client_metadata_seed");
		expect(next.input).toEqual([inputItem("tail")]);
		expect(next.client_metadata).toEqual({ turn_id: "turn-2" });

		const changed = await transformContinuationTurn(provider, {
			requestId: "request-access-program-change",
			input: [...base, inputItem("tail")],
			nativeFields: {
				access_programs: { cyber: "daybreak_blue" },
				stream_options: { reasoning_summary_delivery: "sequential_cutoff" },
			},
		});
		expect(changed.previous_response_id).toBe("resp_client_metadata_seed");
		expect(changed.input).toEqual([inputItem("tail")]);
		expect(changed.client_metadata).toBeUndefined();
		expect(changed.access_programs).toEqual({ cyber: "daybreak_blue" });
		expect(changed.stream_options).toEqual({
			reasoning_summary_delivery: "sequential_cutoff",
		});
	});

	it("treats absent and empty prompt cache options as the same configuration", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("base")];
		await transformContinuationTurn(provider, {
			requestId: "request-empty-options-seed",
			input: base,
		});
		await completeContinuationTurn(
			provider,
			"request-empty-options-seed",
			"resp_empty_options",
		);
		const next = await transformContinuationTurn(provider, {
			requestId: "request-empty-options-next",
			input: [...base, inputItem("tail")],
			promptCacheOptions: {},
		});
		expect(next.previous_response_id).toBe("resp_empty_options");
	});

	it("isolates continuation by selected account and resolved model", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("base")];
		const accountA = codexAccount({ id: "account-a" });
		await transformContinuationTurn(provider, {
			requestId: "request-account-a",
			input: base,
			account: accountA,
		});
		await completeContinuationTurn(
			provider,
			"request-account-a",
			"resp_account_a",
		);

		const otherAccount = await transformContinuationTurn(provider, {
			requestId: "request-account-b",
			input: [...base, inputItem("tail")],
			account: codexAccount({ id: "account-b" }),
		});
		expect(otherAccount.input).toHaveLength(2);
		expect(otherAccount.previous_response_id).toBeUndefined();

		const otherModel = await transformContinuationTurn(provider, {
			requestId: "request-other-model",
			input: [...base, inputItem("tail")],
			account: accountA,
			model: "gpt-5.6-terra",
		});
		expect(otherModel.input).toHaveLength(2);
		expect(otherModel.previous_response_id).toBeUndefined();
	});

	it("isolates the same session by authenticated front-door key digest", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("base")];
		await transformContinuationTurn(provider, {
			requestId: "request-key-a",
			input: base,
			callerIdentityDigest: "a".repeat(64),
		});
		await completeContinuationTurn(provider, "request-key-a", "resp_key_a");

		const keyB = await transformContinuationTurn(provider, {
			requestId: "request-key-b",
			input: [...base, inputItem("tail")],
			callerIdentityDigest: "b".repeat(64),
		});
		expect(keyB.input).toHaveLength(2);
		expect(keyB.previous_response_id).toBeUndefined();
	});

	it("uses generation compare-and-swap so a late completion cannot replace a newer chain", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("base")];
		await transformContinuationTurn(provider, {
			requestId: "request-race-a",
			input: base,
		});
		await transformContinuationTurn(provider, {
			requestId: "request-race-b",
			input: base,
		});
		await completeContinuationTurn(provider, "request-race-b", "resp_newer");
		await completeContinuationTurn(provider, "request-race-a", "resp_late");

		const next = await transformContinuationTurn(provider, {
			requestId: "request-race-next",
			input: [...base, inputItem("tail")],
		});
		expect(next.previous_response_id).toBe("resp_newer");
	});

	it("emits payload-blind response attestations before streaming", async () => {
		const provider = new CodexProvider();
		const base = [
			{
				type: "message",
				role: "developer",
				content: [
					{
						type: "input_text",
						text: "private policy",
						prompt_cache_breakpoint: { mode: "explicit" },
					},
				],
			},
			inputItem("private base"),
		];
		await transformContinuationTurn(provider, {
			requestId: "request-attest-seed",
			input: base,
			sessionId: "private-session",
			cacheControlsApplied: true,
			promptCacheOptions: { ttl: "30m" },
		});
		const nativeSse = sseBody(
			eventLine("response.completed", {
				type: "response.completed",
				response: { id: "resp_attest", status: "completed", output: [] },
			}),
		);
		const response = await provider.processResponse(
			new Response(nativeSse, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-better-ccflare-native-responses": "true",
					"x-better-ccflare-request-id": "request-attest-seed",
				},
			}),
			null,
		);
		expect(response.headers.get("x-better-ccflare-transport-used")).toBe("sse");
		expect(response.headers.get("x-better-ccflare-continuation-used")).toBe(
			"false",
		);
		expect(response.headers.get("x-better-ccflare-continuation-result")).toBe(
			"cold",
		);
		expect(
			response.headers.get("x-better-ccflare-cache-controls-applied"),
		).toBe("true");
		expect(
			response.headers.get("x-better-ccflare-previous-response-present"),
		).toBe("false");
		expect(
			response.headers.get("x-better-ccflare-stable-prefix-digest"),
		).toMatch(/^[0-9a-f]{64}$/);
		expect(response.headers.get("x-better-ccflare-session-digest")).toMatch(
			/^[0-9a-f]{64}$/,
		);
		expect(JSON.stringify(Object.fromEntries(response.headers))).not.toContain(
			"private",
		);
		await response.text();
	});

	it("attests exact cache controls on both cold and suffix-only hit turns", async () => {
		const provider = new CodexProvider();
		const base = [
			{
				type: "message",
				role: "developer",
				content: [
					{
						type: "input_text",
						text: "stable policy",
						prompt_cache_breakpoint: { mode: "explicit" },
					},
				],
			},
			inputItem("first turn"),
		];
		const controls = {
			cacheControlsApplied: true,
			promptCacheOptions: { ttl: "30m" },
		};
		const firstBody = await transformContinuationTurn(provider, {
			requestId: "request-cache-attest-cold",
			input: base,
			...controls,
		});
		expect(firstBody.input).toEqual(base);

		const cold = await provider.processResponse(
			new Response(
				sseBody(
					eventLine("response.completed", {
						type: "response.completed",
						response: {
							id: "resp_cache_attest_cold",
							status: "completed",
							output: [],
						},
					}),
				),
				{
					status: 200,
					headers: {
						"content-type": "text/event-stream",
						"x-better-ccflare-native-responses": "true",
						"x-better-ccflare-request-id": "request-cache-attest-cold",
					},
				},
			),
			null,
		);
		expect(cold.headers.get("x-better-ccflare-continuation-result")).toBe(
			"cold",
		);
		expect(cold.headers.get("x-better-ccflare-cache-controls-applied")).toBe(
			"true",
		);
		await cold.text();

		const suffix = inputItem("second turn");
		const secondBody = await transformContinuationTurn(provider, {
			requestId: "request-cache-attest-hit",
			input: [...base, suffix],
			...controls,
		});
		expect(secondBody.previous_response_id).toBe("resp_cache_attest_cold");
		expect(secondBody.input).toEqual([suffix]);
		expect(JSON.stringify(secondBody.input)).not.toContain(
			"prompt_cache_breakpoint",
		);

		const hit = await provider.processResponse(
			new Response(
				sseBody(
					eventLine("response.completed", {
						type: "response.completed",
						response: {
							id: "resp_cache_attest_hit",
							status: "completed",
							output: [],
						},
					}),
				),
				{
					status: 200,
					headers: {
						"content-type": "text/event-stream",
						"x-better-ccflare-native-responses": "true",
						"x-better-ccflare-request-id": "request-cache-attest-hit",
					},
				},
			),
			null,
		);
		expect(hit.headers.get("x-better-ccflare-continuation-result")).toBe("hit");
		expect(hit.headers.get("x-better-ccflare-cache-controls-applied")).toBe(
			"true",
		);
		await hit.text();
	});

	it("attests cache controls false for extra options or inexact breakpoint shapes", async () => {
		for (const [name, promptCacheOptions, breakpoint] of [
			[
				"comparison",
				{ ttl: "30m", comparison_response_id: "resp_compare" },
				{ mode: "explicit" },
			],
			["unknown-option", { ttl: "30m", future: true }, { mode: "explicit" }],
			["extra-breakpoint", { ttl: "30m" }, { mode: "explicit", future: true }],
			["invalid-breakpoint", { ttl: "30m" }, { mode: "implicit" }],
		] as const) {
			const provider = new CodexProvider();
			const input = [
				{
					type: "message",
					role: "developer",
					content: [
						{
							type: "input_text",
							text: "policy",
							prompt_cache_breakpoint: breakpoint,
						},
					],
				},
				inputItem("turn"),
			];
			const requestId = `request-cache-inexact-${name}`;
			await transformContinuationTurn(provider, {
				requestId,
				input,
				cacheControlsApplied: true,
				promptCacheOptions,
			});
			const response = await provider.processResponse(
				new Response(
					sseBody(
						eventLine("response.completed", {
							type: "response.completed",
							response: {
								id: `resp_${name}`,
								status: "completed",
								output: [],
							},
						}),
					),
					{
						status: 200,
						headers: {
							"content-type": "text/event-stream",
							"x-better-ccflare-native-responses": "true",
							"x-better-ccflare-request-id": requestId,
						},
					},
				),
				null,
			);
			expect(
				response.headers.get("x-better-ccflare-cache-controls-applied"),
			).toBe("false");
			await response.text();
		}
	});

	it("attests a continuation hit before streaming the continued response", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("base")];
		await transformContinuationTurn(provider, {
			requestId: "request-attest-hit-seed",
			input: base,
		});
		await completeContinuationTurn(
			provider,
			"request-attest-hit-seed",
			"resp_attest_hit_seed",
		);
		await transformContinuationTurn(provider, {
			requestId: "request-attest-hit-next",
			input: [...base, inputItem("tail")],
		});
		const response = await provider.processResponse(
			new Response(
				sseBody(
					eventLine("response.completed", {
						type: "response.completed",
						response: {
							id: "resp_attest_hit_next",
							status: "completed",
							output: [],
						},
					}),
				),
				{
					status: 200,
					headers: {
						"content-type": "Text/Event-Stream; charset=utf-8",
						"x-better-ccflare-native-responses": "true",
						"x-better-ccflare-request-id": "request-attest-hit-next",
						"x-better-ccflare-continuation-result": "attacker-value",
						"x-better-ccflare-cache-controls-applied": "true",
					},
				},
			),
			null,
		);
		expect(response.headers.get("x-better-ccflare-transport-used")).toBe("sse");
		expect(response.headers.get("x-better-ccflare-continuation-used")).toBe(
			"true",
		);
		expect(response.headers.get("x-better-ccflare-continuation-result")).toBe(
			"hit",
		);
		expect(
			response.headers.get("x-better-ccflare-cache-controls-applied"),
		).toBe("false");
		expect(
			response.headers.get("x-better-ccflare-previous-response-present"),
		).toBe("true");
		await response.text();
	});

	it("keeps pending continuation through a retryable 529 and commits the successful retry", async () => {
		const provider = new CodexProvider();
		const base = [inputItem("base")];
		await transformContinuationTurn(provider, {
			requestId: "request-529",
			input: base,
		});
		const overloaded = await provider.processResponse(
			new Response("event: error\ndata: {}\n\n", {
				status: 529,
				headers: {
					"content-type": "text/event-stream",
					"x-better-ccflare-native-responses": "true",
					"x-better-ccflare-request-id": "request-529",
				},
			}),
			null,
		);
		expect(overloaded.status).toBe(529);
		await overloaded.text();
		await completeContinuationTurn(provider, "request-529", "resp_after_529");
		const next = await transformContinuationTurn(provider, {
			requestId: "request-after-529",
			input: [...base, inputItem("tail")],
		});
		expect(next.previous_response_id).toBe("resp_after_529");
	});

	it("cold-starts after expiry and after a provider restart", async () => {
		let now = 1_000;
		const provider = new CodexProvider({
			continuationTtlMs: 100,
			now: () => now,
		});
		const base = [inputItem("base")];
		await transformContinuationTurn(provider, {
			requestId: "request-expiry-seed",
			input: base,
		});
		await completeContinuationTurn(
			provider,
			"request-expiry-seed",
			"resp_expiry_seed",
		);
		now += 101;
		const expired = await transformContinuationTurn(provider, {
			requestId: "request-expired",
			input: [...base, inputItem("tail")],
		});
		expect(expired.input).toHaveLength(2);
		expect(expired.previous_response_id).toBeUndefined();

		const restarted = await transformContinuationTurn(new CodexProvider(), {
			requestId: "request-restarted",
			input: [...base, inputItem("tail")],
		});
		expect(restarted.input).toHaveLength(2);
		expect(restarted.previous_response_id).toBeUndefined();
	});

	it("retains and logs only payload-blind continuation metadata", async () => {
		const events: Array<{ msg: string; data?: unknown }> = [];
		const listener = (event: { msg: string; data?: unknown }) => {
			if (event.msg.startsWith("Codex ")) events.push(event);
		};
		logBus.on("log", listener);
		const provider = new CodexProvider();
		try {
			await transformContinuationTurn(provider, {
				requestId: "request-private",
				input: [inputItem("private-prompt-material")],
				sessionId: "private-session-name",
			});
			await completeContinuationTurn(
				provider,
				"request-private",
				"resp_private_identifier",
				[
					{
						type: "message",
						id: "msg_private",
						role: "assistant",
						status: "completed",
						content: [
							{ type: "output_text", text: "private-response-material" },
						],
					},
				],
			);
		} finally {
			logBus.off("log", listener);
		}
		const retained = provider as unknown as {
			continuationByLane: Map<string, unknown>;
			pendingContinuationByRequest: Map<string, unknown>;
		};
		const serializedState = JSON.stringify([
			...retained.continuationByLane.entries(),
			...retained.pendingContinuationByRequest.entries(),
		]);
		expect(serializedState).not.toContain("private-prompt-material");
		expect(serializedState).not.toContain("private-session-name");
		expect(serializedState).not.toContain("private-response-material");
		const serializedEvents = JSON.stringify(events);
		expect(serializedEvents).not.toContain("private-prompt-material");
		expect(serializedEvents).not.toContain("private-session-name");
		expect(serializedEvents).not.toContain("resp_private_identifier");
	});
});

describe("normalizeCodexInputUsage", () => {
	it("subtracts cached tokens from the cache-inclusive total", () => {
		const result = normalizeCodexInputUsage(100, 60);
		expect(result.totalInputTokens).toBe(100);
		expect(result.inputTokens).toBe(40);
		expect(result.cacheReadInputTokens).toBe(60);
	});

	it("treats a missing or non-numeric total as zero", () => {
		expect(normalizeCodexInputUsage(undefined, 5)).toEqual({
			totalInputTokens: 0,
			inputTokens: 0,
			cacheReadInputTokens: 0,
		});
		expect(normalizeCodexInputUsage(Number.NaN, 5)).toEqual({
			totalInputTokens: 0,
			inputTokens: 0,
			cacheReadInputTokens: 0,
		});
	});

	it("treats a missing or negative cached count as zero", () => {
		expect(normalizeCodexInputUsage(10, undefined)).toEqual({
			totalInputTokens: 10,
			inputTokens: 10,
			cacheReadInputTokens: 0,
		});
		expect(normalizeCodexInputUsage(10, -5)).toEqual({
			totalInputTokens: 10,
			inputTokens: 10,
			cacheReadInputTokens: 0,
		});
	});

	it("clamps a cached count larger than the total instead of going negative", () => {
		const result = normalizeCodexInputUsage(10, 25);
		expect(result.inputTokens).toBe(0);
		expect(result.cacheReadInputTokens).toBe(10);
	});
});

describe("parseCodexUsageHeaders", () => {
	it("normalizes primary and secondary codex quota headers", () => {
		const headers = new Headers({
			"x-codex-primary-used-percent": "11",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-at": "1775000000",
			"x-codex-secondary-used-percent": "4",
			"x-codex-secondary-window-minutes": "300",
			"x-codex-secondary-reset-at": "1774600000",
		});

		const usage = parseCodexUsageHeaders(headers);

		expect(usage).not.toBeNull();
		expect(usage?.five_hour).toEqual({
			utilization: 4,
			resets_at: new Date(1774600000 * 1000).toISOString(),
		});
		expect(usage?.seven_day).toEqual({
			utilization: 11,
			resets_at: new Date(1775000000 * 1000).toISOString(),
		});
	});

	it("treats zero secondary window as an empty placeholder", () => {
		const headers = new Headers({
			"x-codex-primary-used-percent": "11",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-at": "1775000000",
			"x-codex-secondary-used-percent": "0",
			"x-codex-secondary-window-minutes": "0",
			"x-codex-secondary-reset-at": "1774600000",
		});

		const usage = parseCodexUsageHeaders(headers);

		expect(usage).toEqual({
			five_hour: {
				utilization: 0,
				resets_at: new Date(1774600000 * 1000).toISOString(),
			},
			seven_day: {
				utilization: 11,
				resets_at: new Date(1775000000 * 1000).toISOString(),
			},
		});
	});

	it("returns null when no Codex usage headers are present", () => {
		expect(parseCodexUsageHeaders(new Headers())).toBeNull();
	});

	it("drops invalid reset timestamps instead of throwing", () => {
		const headers = new Headers({
			"x-codex-primary-used-percent": "12",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-at": "1e309",
		});

		const usage = parseCodexUsageHeaders(headers);

		expect(usage).toEqual({
			five_hour: { utilization: 12, resets_at: null },
		});
		// An unreported window is omitted, never minted as 0%.
		expect(Object.keys(usage ?? {})).toEqual(["five_hour"]);
	});

	it("omits the five_hour window when the headers carry only the weekly one", () => {
		// Pro accounts have reported only a weekly window since 2026-07-12.
		const headers = new Headers({
			"x-codex-primary-used-percent": "43",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-at": "1789806916",
		});

		const usage = parseCodexUsageHeaders(headers);

		expect(Object.keys(usage ?? {})).toEqual(["seven_day"]);
		expect(usage?.seven_day).toEqual({
			utilization: 43,
			resets_at: new Date(1789806916 * 1000).toISOString(),
		});
		expect(usage?.five_hour).toBeUndefined();
	});

	it("omits a legacy reset-only 5-hour header that carries no percentage", () => {
		// A reset time alone says nothing about consumption. Minting 0% here
		// painted a full bar on the dashboard for an account whose usage was
		// simply unknown.
		const headers = new Headers({
			"x-codex-5h-reset-at": "1774600000",
			"x-codex-7d-reset-at": "1775000000",
		});

		expect(parseCodexUsageHeaders(headers)).toBeNull();
	});

	it("fills a reset-only window when the caller states the utilization", () => {
		// A 429 is a real "exhausted" signal, so the traffic path passes 100.
		const headers = new Headers({
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-at": "1774600000",
		});

		const usage = parseCodexUsageHeaders(headers, { defaultUtilization: 100 });

		expect(usage?.five_hour).toEqual({
			utilization: 100,
			resets_at: new Date(1774600000 * 1000).toISOString(),
		});
	});

	it("omits a window whose percentage header is missing when no default is given", () => {
		const headers = new Headers({
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-at": "1774600000",
			"x-codex-secondary-used-percent": "43",
			"x-codex-secondary-window-minutes": "10080",
			"x-codex-secondary-reset-at": "1775000000",
		});

		const usage = parseCodexUsageHeaders(headers);

		expect(Object.keys(usage ?? {})).toEqual(["seven_day"]);
		expect(usage?.five_hour).toBeUndefined();
	});
});

describe("parseCodexUsageHeaders reset-after handling", () => {
	it("uses the supplied base time for relative reset headers", () => {
		const baseTimeMs = Date.UTC(2026, 2, 27, 16, 0, 0);
		const headers = new Headers({
			"x-codex-primary-used-percent": "12",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-after-seconds": "600",
		});

		const usage = parseCodexUsageHeaders(headers, {
			baseTimeMs,
			allowRelativeResetAfter: true,
		});

		expect(usage?.five_hour?.resets_at).toBe(
			new Date(baseTimeMs + 600_000).toISOString(),
		);
	});
});

describe("fetchCodexUsageOnDemand", () => {
	let originalFetch: typeof fetch;
	let originalSetTimeout: typeof setTimeout;
	let originalClearTimeout: typeof clearTimeout;
	let recorded: { url: string; init: RequestInit } | null;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		originalSetTimeout = globalThis.setTimeout;
		originalClearTimeout = globalThis.clearTimeout;
		recorded = null;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		globalThis.setTimeout = originalSetTimeout;
		globalThis.clearTimeout = originalClearTimeout;
	});

	const makeMockFetch = (response: Response) => {
		return async (input: RequestInfo | URL, init?: RequestInit) => {
			recorded = { url: String(input), init: init ?? {} };
			return response;
		};
	};

	it("retains max_output_tokens: 1 for a valid non-default custom endpoint", async () => {
		globalThis.fetch = makeMockFetch(
			new Response("event: ignored\n\n", {
				status: 200,
				headers: {
					"x-codex-primary-used-percent": "11",
					"x-codex-primary-window-minutes": "10080",
					"x-codex-primary-reset-at": "1775000000",
					"x-codex-secondary-used-percent": "4",
					"x-codex-secondary-window-minutes": "300",
					"x-codex-secondary-reset-at": "1774600000",
				},
			}),
		) as unknown as typeof fetch;

		const result = await fetchCodexUsageOnDemand(
			"test-token",
			"https://example.test/codex/responses",
		);

		expect(recorded).not.toBeNull();
		expect(recorded?.url).toBe("https://example.test/codex/responses");
		expect(recorded?.init.method).toBe("POST");

		const body = JSON.parse(recorded?.init.body as string);
		expect(body.stream).toBe(true);
		expect(body.store).toBe(false);
		expect(body.max_output_tokens).toBe(1);
		expect(body.reasoning?.effort).toBe("low");
		expect(body.input).toHaveLength(1);
		expect(body.input[0].role).toBe("user");

		const headersInit = recorded?.init.headers as Record<string, string>;
		const headers = new Headers(headersInit);
		expect(headers.get("Authorization")).toBe("Bearer test-token");
		expect(headers.get("Version")).toBe(CODEX_VERSION);
		expect(headers.get("Openai-Beta")).toBe("responses=experimental");
		expect(headers.get("User-Agent")).toContain(`codex-cli/${CODEX_VERSION}`);
		expect(headers.get("originator")).toBe("codex_cli_rs");
		expect(headers.get("Content-Type")).toBe("application/json");

		expect(result.data?.five_hour).toEqual({
			utilization: 4,
			resets_at: new Date(1774600000 * 1000).toISOString(),
		});
		expect(result.data?.seven_day).toEqual({
			utilization: 11,
			resets_at: new Date(1775000000 * 1000).toISOString(),
		});
		expect(result.response.status).toBe(200);
		expect(result.response.headers.get("x-codex-primary-reset-at")).toBe(
			"1775000000",
		);
	});

	it("pings with a model and effort the subscription endpoint still accepts", async () => {
		// A stale ping model is fatal in a way a stale effort is not: the
		// subscription endpoint rejects an unknown model *before* quota
		// accounting, so its 400 carries no `x-codex-*` headers at all and the
		// manual refresh fails with nothing to show. An unsupported reasoning
		// effort is rejected after accounting, so the headers still arrive.
		globalThis.fetch = makeMockFetch(
			new Response("event: ignored\n\n", { status: 200 }),
		) as unknown as typeof fetch;

		await fetchCodexUsageOnDemand("test-token", CODEX_DEFAULT_ENDPOINT);

		const body = JSON.parse(recorded?.init.body as string);
		expect(body.model).toBe(CODEX_PING_MODEL);
		// Rejected by the subscription endpoint for ChatGPT accounts.
		expect(CODEX_PING_MODEL).not.toBe("gpt-5-codex");
		// Rejected by the current model family.
		expect(body.reasoning?.effort).not.toBe("minimal");
	});

	// The refresher asks the account which models it actually has and pings the
	// cheapest of them, so the compiled-in name cannot silently outlive the plan
	// and the probe does not spend frontier quota on a request it throws away.
	it("pings the model the caller resolved from the account's own listing", async () => {
		globalThis.fetch = makeMockFetch(
			new Response("event: ignored\n\n", { status: 200 }),
		) as unknown as typeof fetch;

		await fetchCodexUsageOnDemand(
			"test-token",
			CODEX_DEFAULT_ENDPOINT,
			"gpt-9-nano",
		);

		const body = JSON.parse(recorded?.init.body as string);
		expect(body.model).toBe("gpt-9-nano");
		// Pinned regardless of the model: the cheapest effort every model accepts,
		// and one a model dislikes still returns the usage headers anyway.
		expect(body.reasoning?.effort).toBe("low");
	});

	// A blank model reaches the endpoint as a missing one — the same
	// 400-without-headers dead end the whole fix is about.
	it("falls back to the compiled-in model when handed a blank one", async () => {
		for (const blank of ["", "   "]) {
			globalThis.fetch = makeMockFetch(
				new Response("event: ignored\n\n", { status: 200 }),
			) as unknown as typeof fetch;

			await fetchCodexUsageOnDemand(
				"test-token",
				CODEX_DEFAULT_ENDPOINT,
				blank,
			);

			const body = JSON.parse(recorded?.init.body as string);
			expect(body.model).toBe(CODEX_PING_MODEL);
		}
	});

	it("omits max_output_tokens for default subscription endpoint variants", async () => {
		const endpoints = [
			CODEX_DEFAULT_ENDPOINT,
			`${CODEX_DEFAULT_ENDPOINT}/?source=manual-refresh`,
		];

		for (const endpoint of endpoints) {
			globalThis.fetch = makeMockFetch(
				new Response("event: ignored\n\n", { status: 200 }),
			) as unknown as typeof fetch;

			await fetchCodexUsageOnDemand("test-token", endpoint);

			// Preserve configured query and fragment components in the fetch URL.
			expect(recorded?.url).toBe(endpoint);
			const body = JSON.parse(recorded?.init.body as string);
			expect(body).not.toHaveProperty("max_output_tokens");
		}
	});

	it("falls back from an invalid endpoint and applies subscription rules", async () => {
		globalThis.fetch = makeMockFetch(
			new Response("event: ignored\n\n", { status: 200 }),
		) as unknown as typeof fetch;

		await fetchCodexUsageOnDemand("test-token", "not-a-valid-endpoint");

		expect(recorded?.url).toBe(CODEX_DEFAULT_ENDPOINT);
		const body = JSON.parse(recorded?.init.body as string);
		expect(body).not.toHaveProperty("max_output_tokens");
	});

	it("aborts a pending refresh on timeout and clears the timer", async () => {
		let timeoutCallback: (() => void) | null = null;
		let clearTimeoutCalls = 0;
		let observedSignal: AbortSignal | null = null;
		globalThis.setTimeout = ((callback: () => void) => {
			timeoutCallback = callback;
			return 1 as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		globalThis.clearTimeout = (() => {
			clearTimeoutCalls++;
		}) as typeof clearTimeout;
		globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
			observedSignal = init?.signal ?? null;
			return new Promise<Response>((_resolve, reject) => {
				observedSignal?.addEventListener(
					"abort",
					() => reject(new DOMException("Aborted", "AbortError")),
					{ once: true },
				);
			});
		}) as typeof fetch;

		const refresh = fetchCodexUsageOnDemand("test-token");
		await Promise.resolve();
		expect(timeoutCallback).not.toBeNull();
		timeoutCallback?.();

		await expect(refresh).rejects.toThrow("Aborted");
		expect(observedSignal?.aborted).toBe(true);
		expect(clearTimeoutCalls).toBe(1);
	});

	it("aborts before body cancellation and preserves the response when cancel throws", async () => {
		let cancelCalled = 0;
		let signalWasAbortedDuringCancel = false;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				cancel() {
					cancelCalled++;
					signalWasAbortedDuringCancel =
						recorded?.init.signal?.aborted ?? false;
					throw new Error("cancel failed");
				},
			}),
			{
				status: 429,
				headers: {
					"x-codex-primary-used-percent": "42",
					"x-codex-primary-window-minutes": "300",
					"x-codex-primary-reset-at": "1775000000",
				},
			},
		);
		globalThis.fetch = makeMockFetch(response) as unknown as typeof fetch;

		const result = await fetchCodexUsageOnDemand("test-token");

		expect(cancelCalled).toBe(1);
		expect(signalWasAbortedDuringCancel).toBe(true);
		expect(recorded?.init.signal?.aborted).toBe(true);
		expect(result.response.status).toBe(429);
		expect(result.response.headers.get("x-codex-primary-reset-at")).toBe(
			"1775000000",
		);
		expect(result.data?.five_hour.utilization).toBe(42);
	});

	it("returns null data when no Codex usage headers are present", async () => {
		globalThis.fetch = makeMockFetch(
			new Response("event: ignored\n\n", { status: 200 }),
		) as unknown as typeof fetch;

		const result = await fetchCodexUsageOnDemand(
			"test-token",
			"https://example.test/codex/responses",
		);

		expect(result.data).toBeNull();
		expect(result.response.status).toBe(200);
	});

	it("preserves headers and status on a 429 so callers can persist rate_limit_reset", async () => {
		globalThis.fetch = makeMockFetch(
			new Response("rate limited", {
				status: 429,
				headers: {
					"x-codex-primary-used-percent": "100",
					"x-codex-primary-window-minutes": "300",
					"x-codex-primary-reset-at": "1775000000",
					"x-codex-secondary-used-percent": "82",
					"x-codex-secondary-window-minutes": "10080",
					"x-codex-secondary-reset-at": "1774700000",
				},
			}),
		) as unknown as typeof fetch;

		const result = await fetchCodexUsageOnDemand(
			"test-token",
			"https://example.test/codex/responses",
		);

		expect(result.response.status).toBe(429);
		expect(result.data?.five_hour.utilization).toBe(100);
		expect(result.data?.five_hour.resets_at).toBe(
			new Date(1775000000 * 1000).toISOString(),
		);
		expect(result.response.headers.get("x-codex-primary-reset-at")).toBe(
			"1775000000",
		);
	});

	it("rejects an empty access token before issuing a request", async () => {
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;

		await expect(fetchCodexUsageOnDemand("")).rejects.toThrow(
			/non-empty access token/,
		);
		expect(called).toBe(false);
	});
});

describe("CodexProvider.parseRateLimit", () => {
	const epochSeconds = (ms: number) => String(Math.floor(ms / 1000));

	const rateLimitResponse = (status: number, headers: Record<string, string>) =>
		new Response(null, { status, headers });

	it("benches until the exhausted weekly window resets, not the empty 5h one", () => {
		const now = Date.now();
		const fiveHourReset = now + 60 * 60 * 1000;
		const weeklyReset = now + 4 * 24 * 60 * 60 * 1000;
		const provider = new CodexProvider();

		const info = provider.parseRateLimit(
			rateLimitResponse(429, {
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-used-percent": "0",
				"x-codex-primary-reset-at": epochSeconds(fiveHourReset),
				"x-codex-secondary-window-minutes": "10080",
				"x-codex-secondary-used-percent": "100",
				"x-codex-secondary-reset-at": epochSeconds(weeklyReset),
			}),
		);

		expect(info.isRateLimited).toBe(true);
		expect(info.resetTime).toBeGreaterThanOrEqual(weeklyReset - 1000);
		expect(info.resetTime).toBeLessThanOrEqual(weeklyReset + 1000);
	});

	it("takes the later reset when both windows are exhausted", () => {
		const now = Date.now();
		const fiveHourReset = now + 60 * 60 * 1000;
		const weeklyReset = now + 4 * 24 * 60 * 60 * 1000;
		const provider = new CodexProvider();

		const info = provider.parseRateLimit(
			rateLimitResponse(429, {
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-reset-at": epochSeconds(fiveHourReset),
				"x-codex-secondary-window-minutes": "10080",
				"x-codex-secondary-used-percent": "100",
				"x-codex-secondary-reset-at": epochSeconds(weeklyReset),
			}),
		);

		expect(info.isRateLimited).toBe(true);
		expect(info.resetTime).toBeGreaterThanOrEqual(weeklyReset - 1000);
		expect(info.resetTime).toBeLessThanOrEqual(weeklyReset + 1000);
	});

	it("uses the exhausted 5h window even when the weekly one resets later", () => {
		const now = Date.now();
		const fiveHourReset = now + 2 * 60 * 60 * 1000;
		const weeklyReset = now + 4 * 24 * 60 * 60 * 1000;
		const provider = new CodexProvider();

		const info = provider.parseRateLimit(
			rateLimitResponse(429, {
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-reset-at": epochSeconds(fiveHourReset),
				"x-codex-secondary-window-minutes": "10080",
				"x-codex-secondary-used-percent": "30",
				"x-codex-secondary-reset-at": epochSeconds(weeklyReset),
			}),
		);

		expect(info.isRateLimited).toBe(true);
		expect(info.resetTime).toBeGreaterThanOrEqual(fiveHourReset - 1000);
		expect(info.resetTime).toBeLessThanOrEqual(fiveHourReset + 1000);
	});

	it("keeps the sooner reset when no used-percent header says which window is exhausted", () => {
		const now = Date.now();
		const fiveHourReset = now + 60 * 60 * 1000;
		const weeklyReset = now + 4 * 24 * 60 * 60 * 1000;
		const provider = new CodexProvider();

		const info = provider.parseRateLimit(
			rateLimitResponse(429, {
				"x-codex-primary-reset-at": epochSeconds(fiveHourReset),
				"x-codex-secondary-reset-at": epochSeconds(weeklyReset),
			}),
		);

		expect(info.isRateLimited).toBe(true);
		expect(info.resetTime).toBeGreaterThanOrEqual(fiveHourReset - 1000);
		expect(info.resetTime).toBeLessThanOrEqual(fiveHourReset + 1000);
	});

	it("falls back to one hour when the 429 carries no codex headers", () => {
		const before = Date.now();
		const provider = new CodexProvider();

		const info = provider.parseRateLimit(rateLimitResponse(429, {}));

		expect(info.isRateLimited).toBe(true);
		expect(info.resetTime).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
		expect(info.resetTime).toBeLessThan(before + 60 * 60 * 1000 + 5000);
		// That hour is ours, not the upstream's: it must not be treated as the
		// account's quota window by the cooldown path.
		expect(info.resetIsInferred).toBe(true);
	});

	it("marks a reported window as NOT inferred", () => {
		const weeklyReset = Date.now() + 4 * 24 * 60 * 60 * 1000;
		const provider = new CodexProvider();

		const info = provider.parseRateLimit(
			rateLimitResponse(429, {
				"x-codex-secondary-window-minutes": "10080",
				"x-codex-secondary-used-percent": "100",
				"x-codex-secondary-reset-at": epochSeconds(weeklyReset),
			}),
		);

		expect(info.resetIsInferred).toBe(false);
	});

	it("keeps the sooner reset on a non-429 response", () => {
		const now = Date.now();
		const fiveHourReset = now + 60 * 60 * 1000;
		const weeklyReset = now + 4 * 24 * 60 * 60 * 1000;
		const provider = new CodexProvider();

		const info = provider.parseRateLimit(
			rateLimitResponse(200, {
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-used-percent": "0",
				"x-codex-primary-reset-at": epochSeconds(fiveHourReset),
				"x-codex-secondary-window-minutes": "10080",
				"x-codex-secondary-used-percent": "100",
				"x-codex-secondary-reset-at": epochSeconds(weeklyReset),
			}),
		);

		expect(info.isRateLimited).toBe(false);
		expect(info.resetTime).toBeGreaterThanOrEqual(fiveHourReset - 1000);
		expect(info.resetTime).toBeLessThanOrEqual(fiveHourReset + 1000);
	});
});
