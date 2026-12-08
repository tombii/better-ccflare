/**
 * Ingress credential masking: when the runtime flag is on, `handleProxyRequest`
 * must scrub credential-shaped strings/fields from the request body before any
 * outbound dispatch. The flag is a runtime global, so every test resets it.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import { setCredentialMaskingEnabled } from "@better-ccflare/core";
import type { Account } from "@better-ccflare/types";
import type { ProxyContext } from "../handlers";
import { handleProxy } from "../proxy";
import * as usageCollectorModule from "../usage-collector";

const REDACTED = "[REDACTED]";
const RAW_ANTHROPIC = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const RAW_AWS = "AKIAABCDEFGHIJKLMNOP";
const RAW_API_KEY = "something-secret";

function secretBody() {
	return {
		model: "claude-haiku-4-5",
		system: `You are a test helper. Anthropic key: ${RAW_ANTHROPIC}`,
		messages: [
			{
				role: "user",
				content: `AWS key ${RAW_AWS} and Anthropic key ${RAW_ANTHROPIC}`,
			},
		],
		api_key: RAW_API_KEY,
		max_tokens: 10,
	};
}

function stubUsageCollector() {
	return spyOn(usageCollectorModule, "getUsageCollector").mockReturnValue({
		handleStart: mock(() => {}),
		handleChunk: mock(() => {}),
		handleEnd: mock(() => Promise.resolve()),
	} as unknown as usageCollectorModule.UsageCollector);
}

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "acc-mask-1",
		name: "mask-test",
		provider: "test-provider",
		api_key: null,
		refresh_token: "refresh-token",
		access_token: "access-token",
		expires_at: Date.now() + 3 * 60 * 60 * 1000,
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
		requires_reauth: false,
		rate_limit_reset: null,
		rate_limit_status: null,
		rate_limit_remaining: null,
		priority: 0,
		auto_fallback_enabled: false,
		auto_refresh_enabled: false,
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
	};
}

/** Mirrors the proven handleProxy harness from auto-refresh-throttle-exemption. */
function makeContext(accounts: Account[]): ProxyContext {
	return {
		strategy: { select: (accs: Account[]) => accs } as never,
		dbOps: {
			getAllAccounts: mock(async () => accounts),
			getActiveComboForFamily: mock(async () => null),
		} as never,
		runtime: { port: 8080, clientId: "test" } as never,
		config: {
			getWebSearchEnabled: () => false,
			getWebSearchBypassHeader: () => true,
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
			getSystemPromptCacheTtl1h: () => false,
			getAgentFrontmatterModelFallback: () => false,
		} as never,
		provider: {
			name: "test-provider",
			canHandle: () => true,
			buildUrl: () => "https://fake.local/v1/messages",
			prepareHeaders: () => new Headers(),
			transformRequestBody: undefined,
			processResponse: async (r: Response) => r,
			parseRateLimit: () => ({
				isRateLimited: false,
				resetTime: undefined,
				statusHeader: undefined,
				remaining: undefined,
			}),
			isStreamingResponse: () => false,
		} as never,
		refreshInFlight: new Map(),
		asyncWriter: { enqueue: mock(() => {}) } as never,
		internalProbeSecret: "test-secret",
	};
}

function makeRequest(body: unknown): Request {
	return new Request("https://proxy.local/v1/messages", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-better-ccflare-bypass-session": "true",
		},
		body: JSON.stringify(body),
	});
}

function captureFetch() {
	const bodies: string[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const asRequest = input instanceof Request ? input : null;
		const rawBody = asRequest ? asRequest.body : (init?.body ?? null);
		bodies.push(
			rawBody instanceof ReadableStream
				? await new Response(rawBody).text()
				: typeof rawBody === "string"
					? rawBody
					: "",
		);
		return new Response(
			JSON.stringify({
				type: "message",
				id: "msg_1",
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				model: "claude-haiku-4-5",
				usage: { input_tokens: 1, output_tokens: 1 },
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}) as typeof globalThis.fetch;
	return {
		bodies,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

beforeEach(() => {
	stubUsageCollector();
});

afterEach(() => {
	mock.restore();
	setCredentialMaskingEnabled(false);
});

describe("handleProxyRequest — outbound request credential masking", () => {
	it("masks credentials in the outbound body when the flag is on", async () => {
		setCredentialMaskingEnabled(true);
		const captured = captureFetch();
		try {
			const response = await handleProxy(
				makeRequest(secretBody()),
				new URL("https://proxy.local/v1/messages"),
				makeContext([makeAccount()]),
			);
			expect(response.status).toBe(200);
			expect(captured.bodies.length).toBe(1);

			const raw = captured.bodies[0];
			expect(raw).not.toContain(RAW_ANTHROPIC);
			expect(raw).not.toContain(RAW_AWS);
			expect(raw).not.toContain(RAW_API_KEY);
			expect(raw).toContain(REDACTED);

			const sent = JSON.parse(raw) as {
				model: string;
				system: string;
				messages: Array<{ role: string; content: string }>;
				api_key: string;
			};
			expect(sent.model).toBe("claude-haiku-4-5");
			expect(sent.system).toContain(REDACTED);
			expect(sent.messages).toHaveLength(1);
			expect(sent.messages[0].role).toBe("user");
			expect(sent.messages[0].content).toContain(REDACTED);
			expect(sent.api_key).toBe(REDACTED);
		} finally {
			captured.restore();
		}
	});

	it("leaves the outbound body byte-identical when the flag is off", async () => {
		const input = secretBody();
		const captured = captureFetch();
		try {
			const response = await handleProxy(
				makeRequest(input),
				new URL("https://proxy.local/v1/messages"),
				makeContext([makeAccount()]),
			);
			expect(response.status).toBe(200);
			expect(captured.bodies.length).toBe(1);
			expect(JSON.parse(captured.bodies[0])).toEqual(input);
			expect(captured.bodies[0]).toBe(JSON.stringify(input));
			expect(captured.bodies[0]).toContain(RAW_ANTHROPIC);
			expect(captured.bodies[0]).toContain(RAW_AWS);
		} finally {
			captured.restore();
		}
	});
});

describe("handleProxyRequest — empty-pool passthrough credential masking", () => {
	let savedPassthrough: string | undefined;

	beforeEach(() => {
		savedPassthrough = process.env.CCFLARE_PASSTHROUGH_ON_EMPTY_POOL;
		process.env.CCFLARE_PASSTHROUGH_ON_EMPTY_POOL = "1";
	});

	afterEach(() => {
		if (savedPassthrough === undefined) {
			delete process.env.CCFLARE_PASSTHROUGH_ON_EMPTY_POOL;
		} else {
			process.env.CCFLARE_PASSTHROUGH_ON_EMPTY_POOL = savedPassthrough;
		}
	});

	it("masks credentials when the request is passed through with an empty pool", async () => {
		setCredentialMaskingEnabled(true);
		const captured = captureFetch();
		try {
			const response = await handleProxy(
				makeRequest(secretBody()),
				new URL("https://proxy.local/v1/messages"),
				makeContext([]),
			);
			expect(response.status).toBe(200);
			expect(captured.bodies.length).toBe(1);
			expect(captured.bodies[0]).not.toContain(RAW_ANTHROPIC);
			expect(captured.bodies[0]).not.toContain(RAW_AWS);
			expect(captured.bodies[0]).not.toContain(RAW_API_KEY);
			expect(captured.bodies[0]).toContain(REDACTED);
			const sent = JSON.parse(captured.bodies[0]) as {
				messages: Array<{ content: string }>;
			};
			expect(sent.messages[0].content).toContain(REDACTED);
		} finally {
			captured.restore();
		}
	});
});
