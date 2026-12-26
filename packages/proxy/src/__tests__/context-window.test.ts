import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	setSystemTime,
	spyOn,
} from "bun:test";
import type { Account, ComboWithSlots } from "@better-ccflare/types";
import type { ProxyContext } from "../handlers";
import {
	COMPACT_BEFORE_LARGER_FALLBACK_ENV_VAR,
	estimateInputTokens,
	getModelContextWindow,
	MODEL_CONTEXT_WINDOWS_ENV_VAR,
	resetCompactionRequestsForTests,
	SESSION_ID_HEADERS_ENV_VAR,
} from "../handlers/context-window";
import {
	markModelCooling,
	resetModelCooldownsForTests,
} from "../handlers/model-cooldown";
import { handleProxy } from "../proxy";
import * as usageCollectorModule from "../usage-collector";
import { preserveTestEnv } from "./preserve-test-env";

preserveTestEnv([
	COMPACT_BEFORE_LARGER_FALLBACK_ENV_VAR,
	MODEL_CONTEXT_WINDOWS_ENV_VAR,
	SESSION_ID_HEADERS_ENV_VAR,
]);

const REQUESTED = "claude-haiku-4-5";
const HOUR = 60 * 60 * 1000;

function stubUsageCollector() {
	return spyOn(usageCollectorModule, "getUsageCollector").mockReturnValue({
		handleStart: mock(() => {}),
		handleChunk: mock(() => {}),
		handleEnd: mock(() => Promise.resolve()),
	} as unknown as usageCollectorModule.UsageCollector);
}

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "acc-1",
		name: "account-one",
		provider: "test-provider",
		api_key: "test-key",
		refresh_token: null,
		access_token: null,
		expires_at: null,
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
		priority: 0,
		auto_fallback_enabled: false,
		auto_refresh_enabled: false,
		auto_pause_on_overage_enabled: false,
		custom_endpoint: null,
		model_mappings: null,
		cross_region_mode: null,
		model_fallbacks: null,
		consecutive_rate_limits: 0,
		...overrides,
	} as Account;
}

function makeCombo(slots: ComboWithSlots["slots"]): ComboWithSlots {
	return {
		id: "combo-test",
		name: "test-combo",
		description: null,
		enabled: true,
		created_at: Date.now(),
		updated_at: Date.now(),
		slots,
	};
}

function slot(
	id: string,
	accountId: string,
	model: string,
	priority: number,
): ComboWithSlots["slots"][number] {
	return {
		id,
		combo_id: "combo-test",
		account_id: accountId,
		model,
		priority,
		enabled: true,
	};
}

function makeContext(
	accounts: Account[],
	opts: {
		combo?: ComboWithSlots | null;
		sessionFallback?: boolean;
	} = {},
): ProxyContext {
	return {
		strategy: {
			select: (accs: Account[]) => {
				const now = Date.now();
				return accs.filter(
					(acc) =>
						!acc.paused &&
						!acc.requires_reauth &&
						(!acc.rate_limited_until || acc.rate_limited_until <= now),
				);
			},
		} as never,
		dbOps: {
			getAllAccounts: mock(async () => accounts),
			getActiveComboForFamily: mock(async () => opts.combo ?? null),
			markAccountRateLimited: mock(() =>
				Promise.resolve({ consecutiveRateLimits: 1, applied: true }),
			),
			saveRequest: mock(() => Promise.resolve()),
			updateAccountUsage: mock(() => Promise.resolve()),
			getAdapter: mock(() => ({
				run: mock(() => Promise.resolve()),
				get: mock(() => Promise.resolve(null)),
			})),
		} as never,
		runtime: { port: 8080, clientId: "test" } as never,
		config: {
			getWebSearchEnabled: () => false,
			getWebSearchBypassHeader: () => true,
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
			getSystemPromptCacheTtl1h: () => false,
			getAgentFrontmatterModelFallback: () => false,
			getComboSessionFallback: () => opts.sessionFallback ?? false,
			getModelScopedCapacityRouting: () => "off",
			getStorePayloads: () => false,
		} as never,
		provider: {
			name: "test-provider",
			canHandle: () => true,
			buildUrl: (path: string, _query: string, account?: Account) =>
				`https://${account?.name ?? "unknown"}.upstream.test${path}`,
			prepareHeaders: () => new Headers(),
			transformRequestBody: undefined,
			processResponse: async (r: Response) => r,
			parseRateLimit: (response: Response) => ({
				isRateLimited: response.status === 429,
				resetTime: Number(response.headers.get("x-reset")) || undefined,
				statusHeader: undefined,
				remaining: undefined,
			}),
			isStreamingResponse: () => false,
		} as never,
		refreshInFlight: new Map(),
		asyncWriter: { enqueue: mock(() => {}) } as never,
	};
}

const large = makeAccount({ id: "large", name: "large" });
const small = makeAccount({ id: "small", name: "small" });
const medium = makeAccount({ id: "medium", name: "medium" });
const combo = makeCombo([
	slot("s1", "large", REQUESTED, 1),
	slot("s2", "small", "small-model", 2),
	slot("s3", "medium", "vendor/medium-model", 3),
]);

async function run(opts: {
	accounts?: Account[];
	tokens: number;
	path?: string;
	native?: boolean;
	upstream?: (account: string) => Response;
	sessionFallback?: boolean;
	combo?: ComboWithSlots;
	session?: string;
	headers?: Record<string, string>;
}) {
	// Copies, because routing records failures on the account objects.
	const accounts = (opts.accounts ?? [large, small, medium]).map((account) => ({
		...account,
	}));
	const fetched: string[] = [];
	const collector = stubUsageCollector();
	const realFetch = globalThis.fetch;
	globalThis.fetch = mock(async (input: unknown) => {
		const url = input instanceof Request ? input.url : String(input);
		const account = new URL(url).hostname.split(".")[0];
		fetched.push(account);
		return opts.upstream?.(account) ?? Response.json({ id: "msg_1" });
	}) as unknown as typeof fetch;
	const url = new URL(`https://proxy.local${opts.path ?? "/v1/messages"}`);
	try {
		const response = await handleProxy(
			new Request(url, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...opts.headers },
				body: JSON.stringify({
					model: REQUESTED,
					max_tokens: 16,
					messages: [{ role: "user", content: "x".repeat(opts.tokens * 4) }],
					...(opts.session && { metadata: { user_id: opts.session } }),
				}),
			}),
			url,
			makeContext(accounts, {
				combo: opts.combo ?? combo,
				sessionFallback: opts.sessionFallback,
			}),
			undefined,
			undefined,
			opts.native ? { trustedNativeResponses: true } : undefined,
		);
		return { status: response.status, fetched, body: await response.json() };
	} catch (error) {
		return {
			status: (error as { statusCode?: number }).statusCode,
			fetched,
			body: null,
		};
	} finally {
		globalThis.fetch = realFetch;
		collector.mockRestore();
	}
}

const outFor = (ms: number) => ({
	...large,
	rate_limited_until: Date.now() + ms,
});

describe("context windows", () => {
	beforeEach(() => {
		resetModelCooldownsForTests();
		process.env[MODEL_CONTEXT_WINDOWS_ENV_VAR] = JSON.stringify({
			[REQUESTED]: 1_000,
			"small-model": 1_000,
			"medium-model": 5_000,
		});
	});
	afterEach(() => resetModelCooldownsForTests());

	it("never applies the estimate to the requested model", async () => {
		const result = await run({ tokens: 20_000 });
		expect(result.status).toBe(200);
		expect(result.fetched).toEqual(["large"]);
	});

	it("uses the first substitute when the request fits", async () => {
		const result = await run({
			accounts: [outFor(HOUR), small, medium],
			tokens: 500,
		});
		expect(result.fetched).toEqual(["small"]);
	});

	it("skips a substitute that is too small for one that fits", async () => {
		const result = await run({
			accounts: [outFor(HOUR), small, medium],
			tokens: 3_000,
		});
		expect(result.status).toBe(200);
		expect(result.fetched).toEqual(["medium"]);
	});

	it("does not skip a model with an unknown window", async () => {
		delete process.env[MODEL_CONTEXT_WINDOWS_ENV_VAR];
		const result = await run({
			accounts: [outFor(HOUR), small, medium],
			tokens: 20_000,
		});
		expect(result.fetched).toEqual(["small"]);
	});

	it("answers a long outage with the Anthropic overflow error", async () => {
		const result = await run({
			accounts: [outFor(HOUR), small, medium],
			tokens: 20_000,
		});
		expect(result.status).toBe(400);
		expect(result.fetched).toEqual([]);
		expect(result.body.error.type).toBe("invalid_request_error");
		expect(result.body.error.message).toMatch(
			/^prompt is too long: \d+ tokens > 5000 maximum$/,
		);
	});

	it.each([{ path: "/v1/chat/completions" }, { native: true }])(
		"answers OpenAI formats with context_length_exceeded: %p",
		async (format) => {
			const result = await run({
				accounts: [outFor(HOUR), small, medium],
				tokens: 20_000,
				...format,
			});
			expect(result.status).toBe(400);
			expect(result.body.error.code).toBe("context_length_exceeded");
		},
	);

	it("keeps a short outage of the larger model retryable", async () => {
		const result = await run({
			accounts: [outFor(60_000), small, medium],
			tokens: 20_000,
		});
		expect(result.status).toBe(503);
		expect(result.fetched).toEqual([]);
	});

	it("honours a long model-level cooldown", async () => {
		markModelCooling("large", REQUESTED, Date.now() + HOUR);
		const result = await run({ tokens: 20_000 });
		expect(result.status).toBe(400);
	});

	it("keeps a failed attempt on the larger model retryable", async () => {
		const result = await run({
			tokens: 20_000,
			upstream: () => Response.json({ error: {} }, { status: 500 }),
		});
		expect(result.status).toBe(503);
		expect(new Set(result.fetched)).toEqual(new Set(["large"]));
	});

	const overflowFrom =
		(...tooSmall: string[]) =>
		(account: string) =>
			tooSmall.includes(account)
				? Response.json(
						{ error: "prompt is too long (736356 tokens > 500000 tokens)" },
						{ status: 400 },
					)
				: Response.json({ id: "msg_1" });

	it("tries the next substitute when an upstream reports overflow", async () => {
		const result = await run({
			accounts: [outFor(HOUR), small, medium],
			tokens: 500,
			upstream: overflowFrom("small"),
		});
		expect(result.status).toBe(200);
		expect(result.fetched).toEqual(["small", "medium"]);
	});

	it("answers with the upstream's figures when every substitute overflows", async () => {
		const result = await run({
			accounts: [outFor(HOUR), small, medium],
			tokens: 500,
			upstream: overflowFrom("small", "medium"),
		});
		expect(result.status).toBe(400);
		expect(result.body.error.message).toContain(
			"736356 tokens > 500000 tokens",
		);
	});

	it("forwards the requested model's own overflow error", async () => {
		const result = await run({
			tokens: 500,
			upstream: overflowFrom("large"),
		});
		expect(result.status).toBe(400);
		expect(result.fetched).toEqual(["large"]);
	});

	describe("compacting for the preferred substitute", () => {
		const claudeOut = () => [outFor(HOUR), small, medium];
		beforeEach(() => {
			resetCompactionRequestsForTests();
			process.env[COMPACT_BEFORE_LARGER_FALLBACK_ENV_VAR] = "1";
		});
		afterEach(() => setSystemTime());

		it("is off by default", async () => {
			delete process.env[COMPACT_BEFORE_LARGER_FALLBACK_ENV_VAR];
			const result = await run({
				accounts: claudeOut(),
				tokens: 3_000,
				session: "s1",
			});
			expect(result.fetched).toEqual(["medium"]);
		});

		it("asks once, serves the summary elsewhere, then returns to it", async () => {
			const session = "s1";
			const first = await run({
				accounts: claudeOut(),
				tokens: 3_000,
				session,
			});
			expect(first.status).toBe(400);
			expect(first.fetched).toEqual([]);
			expect(first.body.error.message).toMatch(/ tokens > 1000 maximum$/);

			const summary = await run({
				accounts: claudeOut(),
				tokens: 3_000,
				session,
			});
			expect(summary.fetched).toEqual(["medium"]);

			const compacted = await run({
				accounts: claudeOut(),
				tokens: 500,
				session,
			});
			expect(compacted.fetched).toEqual(["small"]);
		});

		it("asks again once the grace period is over", async () => {
			const request = { tokens: 3_000, session: "s1" };
			await run({ accounts: claudeOut(), ...request });
			setSystemTime(Date.now() + 11 * 60 * 1000);
			const later = await run({ accounts: claudeOut(), ...request });
			expect(later.status).toBe(400);
		});

		it("tracks sessions separately", async () => {
			await run({ accounts: claudeOut(), tokens: 3_000, session: "s1" });
			const other = await run({
				accounts: claudeOut(),
				tokens: 3_000,
				session: "s2",
			});
			expect(other.status).toBe(400);
		});

		it("does not ask when the preferred substitute is unavailable", async () => {
			const result = await run({
				accounts: [
					outFor(HOUR),
					{ ...small, rate_limited_until: Date.now() + 60_000 },
					medium,
				],
				tokens: 3_000,
				session: "s1",
			});
			expect(result.fetched).toEqual(["medium"]);
		});

		it("does not ask when the larger model returns soon", async () => {
			const result = await run({
				accounts: [outFor(60_000), small, medium],
				tokens: 3_000,
				session: "s1",
			});
			expect(result.fetched).toEqual(["medium"]);
		});

		it("ignores a short outage further down the order", async () => {
			const result = await run({
				accounts: [
					outFor(HOUR),
					small,
					{ ...medium, rate_limited_until: Date.now() + 60_000 },
				],
				tokens: 3_000,
				session: "s1",
			});
			expect(result.status).toBe(400);
		});

		it("asks when the upstream reports the overflow", async () => {
			const request = {
				tokens: 500,
				session: "s1",
				upstream: overflowFrom("small"),
			};
			const first = await run({ accounts: claudeOut(), ...request });
			expect(first.status).toBe(400);
			expect(first.fetched).toEqual(["small"]);
			const summary = await run({ accounts: claudeOut(), ...request });
			expect(summary.fetched).toEqual(["small", "medium"]);
		});

		it("reads the session from an operator-listed header only", async () => {
			const request = { tokens: 3_000, headers: { "x-my-session": "s1" } };
			const unlisted = await run({ accounts: claudeOut(), ...request });
			expect(unlisted.fetched).toEqual(["medium"]);
			process.env[SESSION_ID_HEADERS_ENV_VAR] = "x-other, X-My-Session";
			const listed = await run({ accounts: claudeOut(), ...request });
			expect(listed.status).toBe(400);
		});
	});

	it("matches model ids without vendor prefix, routing suffix or case", () => {
		expect(getModelContextWindow("Vendor/Medium-Model")).toBe(5_000);
		expect(getModelContextWindow("other")).toBeNull();
	});

	it("counts an image flat, not by its encoded size", () => {
		const image = {
			type: "image",
			source: { type: "base64", data: "A".repeat(1_000_000) },
		};
		const estimate = estimateInputTokens({
			messages: [{ role: "user", content: [image] }],
		});
		expect(estimate).toBeGreaterThan(1_600);
		expect(estimate).toBeLessThan(1_700);
	});
});
