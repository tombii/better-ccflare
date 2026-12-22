/**
 * Tests for the SearchApi adapter.
 *
 * `globalThis.fetch` is stubbed for every test — there are no real network
 * calls, and nothing here touches Anthropic.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
	createSearchApiAdapter,
	SEARCHAPI_SEARCH_URL,
	SearchApiSearchError,
} from "../adapters/searchapi";
import type { WebToolAdapterConfig, WebToolSearchRequest } from "../types";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

interface CapturedCall {
	url: string;
	init: RequestInit;
}

let calls: CapturedCall[] = [];

function stubFetch(
	responder: (call: CapturedCall) => Response | Promise<Response>,
): void {
	calls = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const call: CapturedCall = { url: String(input), init: init ?? {} };
		calls.push(call);
		return responder(call);
	}) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function headersOf(call: CapturedCall): Headers {
	return new Headers(call.init.headers as HeadersInit | undefined);
}

function urlParamsOf(call: CapturedCall): URLSearchParams {
	return new URL(call.url).searchParams;
}

function organic(url: string, domain?: string): Record<string, unknown> {
	const result: Record<string, unknown> = {
		title: `t ${url}`,
		link: url,
		snippet: "s",
		position: 1,
	};
	if (domain) result.domain = domain;
	return result;
}

const adapter = createSearchApiAdapter();

const baseConfig: WebToolAdapterConfig = {
	apiKey: "searchapi-canary-key-4321",
	maxResults: 10,
	extraConfig: {},
};

function request(
	overrides: Partial<WebToolSearchRequest> = {},
): WebToolSearchRequest {
	return { query: "hello world", maxResults: 5, ...overrides };
}

describe("searchapi adapter — request shape", () => {
	it("sends GET to the documented URL with Bearer auth and the base params", async () => {
		stubFetch(() => jsonResponse({ organic_results: [] }));

		await adapter.search(request(), baseConfig);

		expect(calls).toHaveLength(1);
		const [call] = calls;
		expect(call.url).toContain(SEARCHAPI_SEARCH_URL);
		expect(call.init.method).toBe("GET");
		// SearchApi uses Bearer auth
		expect(headersOf(call).get("Authorization")).toBe(
			"Bearer searchapi-canary-key-4321",
		);
		expect(call.init.signal).toBeInstanceOf(AbortSignal);

		const params = urlParamsOf(call);
		expect(params.get("engine")).toBe("google");
		expect(params.get("q")).toBe("hello world");
	});

	it("does not send num parameter (Google deprecated it)", async () => {
		stubFetch(() => jsonResponse({ organic_results: [] }));

		await adapter.search(request({ maxResults: 5 }), baseConfig);

		const params = urlParamsOf(calls[0]);
		expect(params.has("num")).toBe(false);
	});

	it("clamps results to 10 (Google's page size) on our side", async () => {
		stubFetch(() =>
			jsonResponse({
				organic_results: Array.from({ length: 15 }, (_, i) =>
					organic(`https://example.com/${i}`),
				),
			}),
		);

		const hits = await adapter.search(request({ maxResults: 15 }), baseConfig);

		// Even though we requested 15 and got 15, we cap at 10
		expect(hits).toHaveLength(10);
	});

	it("the provider's configured maxResults caps the search", async () => {
		stubFetch(() =>
			jsonResponse({
				organic_results: Array.from({ length: 10 }, (_, i) =>
					organic(`https://example.com/${i}`),
				),
			}),
		);
		const capped = { ...baseConfig, maxResults: 3 };

		const hits = await adapter.search(request({ maxResults: 10 }), capped);

		expect(hits).toHaveLength(3);
	});

	it("forwards gl, hl and time_period only when configured", async () => {
		stubFetch(() => jsonResponse({ organic_results: [] }));

		await adapter.search(request(), {
			...baseConfig,
			extraConfig: { gl: "de", hl: "de", time_period: "last_day" },
		});
		await adapter.search(request(), baseConfig);

		const params1 = urlParamsOf(calls[0]);
		expect(params1.get("gl")).toBe("de");
		expect(params1.get("hl")).toBe("de");
		expect(params1.get("time_period")).toBe("last_day");

		const params2 = urlParamsOf(calls[1]);
		expect(params2.has("gl")).toBe(false);
		expect(params2.has("hl")).toBe(false);
		expect(params2.has("time_period")).toBe(false);
	});
});

describe("searchapi adapter — response mapping", () => {
	it("maps organic_results entries onto the normalised hit shape", async () => {
		stubFetch(() =>
			jsonResponse({
				organic_results: [
					{
						title: "First",
						link: "https://example.com/1",
						snippet: "a snippet",
						date: "Jan 2, 2026",
						position: 1,
						domain: "example.com",
					},
					{ title: "No link", snippet: "dropped" },
					{ link: "https://example.com/3", domain: "example.com" },
					{ title: "Empty link", link: "", snippet: "dropped" },
				],
			}),
		);

		const hits = await adapter.search(request(), baseConfig);

		expect(hits).toEqual([
			{
				title: "First",
				url: "https://example.com/1",
				snippet: "a snippet",
				publishedDate: "Jan 2, 2026",
			},
			{ title: "", url: "https://example.com/3" },
		]);
	});

	it("returns at most maxResults hits", async () => {
		stubFetch(() =>
			jsonResponse({
				organic_results: [
					organic("https://example.com/a"),
					organic("https://example.com/b"),
					organic("https://example.com/c"),
				],
			}),
		);

		const hits = await adapter.search(request({ maxResults: 2 }), baseConfig);

		expect(hits.map((hit) => hit.url)).toEqual([
			"https://example.com/a",
			"https://example.com/b",
		]);
	});

	it("treats 'Google didn't return any results' error as empty search", async () => {
		stubFetch(() =>
			jsonResponse({ error: "Google didn't return any results." }),
		);

		const hits = await adapter.search(request(), baseConfig);

		expect(hits).toEqual([]);
	});

	it("throws when a 200 has no organic_results and no error", async () => {
		stubFetch(() => jsonResponse({ search_metadata: { status: "Success" } }));

		let caught: unknown;
		try {
			await adapter.search(request(), baseConfig);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(SearchApiSearchError);
		const typed = caught as SearchApiSearchError;
		expect(typed.status).toBe(502);
		expect(typed.message).toMatch(/organic results/i);
	});

	it("throws on other error messages in a 200 response", async () => {
		stubFetch(() => jsonResponse({ error: "Invalid parameter: foo" }));

		await expect(adapter.search(request(), baseConfig)).rejects.toThrow(
			/Invalid parameter: foo/,
		);
	});

	it("throws on a non-object payload", async () => {
		stubFetch(() => jsonResponse(null));

		await expect(adapter.search(request(), baseConfig)).rejects.toBeInstanceOf(
			SearchApiSearchError,
		);
	});

	it("keeps an explicit empty organic_results array as a valid empty search", async () => {
		stubFetch(() => jsonResponse({ organic_results: [] }));

		expect(await adapter.search(request(), baseConfig)).toEqual([]);
	});
});

describe("searchapi adapter — domain post-filtering with goto links", () => {
	// Many Google links are `google.com/goto?url=...` redirects with an
	// encrypted token. The domain filter uses the `domain` field from the
	// response rather than parsing the link URL.
	const payload = {
		organic_results: [
			{
				...organic("https://www.google.com/goto?url=abc123"),
				domain: "example.com",
			},
			{
				...organic("https://www.google.com/goto?url=def456"),
				domain: "www.example.com",
			},
			{
				...organic("https://www.google.com/goto?url=ghi789"),
				domain: "docs.example.com",
			},
			{
				...organic("https://www.google.com/goto?url=jkl012"),
				domain: "example.org",
			},
			{
				...organic("https://notexample.com/e"),
				domain: "notexample.com",
			},
		],
	};

	it("keeps only allowlisted hosts, matching subdomains too via domain field", async () => {
		stubFetch(() => jsonResponse(payload));

		const hits = await adapter.search(
			request({ allowedDomains: ["example.com"] }),
			baseConfig,
		);

		// Even though the URLs are google.com/goto, the domain field is used
		expect(hits.map((hit) => hit.url)).toEqual([
			"https://www.google.com/goto?url=abc123",
			"https://www.google.com/goto?url=def456",
			"https://www.google.com/goto?url=ghi789",
		]);
	});

	it("matches domains case-insensitively", async () => {
		stubFetch(() => jsonResponse(payload));

		const hits = await adapter.search(
			request({ allowedDomains: ["EXAMPLE.COM"] }),
			baseConfig,
		);

		expect(hits).toHaveLength(3);
	});

	it("drops blocked hosts and their subdomains via domain field", async () => {
		stubFetch(() => jsonResponse(payload));

		const hits = await adapter.search(
			request({ blockedDomains: ["example.com"] }),
			baseConfig,
		);

		expect(hits.map((hit) => hit.url)).toEqual([
			"https://www.google.com/goto?url=jkl012",
			"https://notexample.com/e",
		]);
	});

	it("prefers the allowlist and ignores the blocklist when both are set", async () => {
		stubFetch(() => jsonResponse(payload));

		const hits = await adapter.search(
			request({
				allowedDomains: ["example.com"],
				blockedDomains: ["example.com"],
			}),
			baseConfig,
		);

		expect(hits).toHaveLength(3);
	});

	it("normalizes domain values with scheme or trailing dot before blocking", async () => {
		stubFetch(() =>
			jsonResponse({
				organic_results: [
					organic("https://x/1", "https://example.com/"),
					organic("https://x/2", "example.com."),
					organic("https://x/3", "other.org"),
				],
			}),
		);

		const hits = await adapter.search(
			request({ blockedDomains: ["example.com"] }),
			baseConfig,
		);

		expect(hits.map((hit) => hit.url)).toEqual(["https://x/3"]);
	});

	it("normalizes a domain value with a scheme before allowlisting", async () => {
		stubFetch(() =>
			jsonResponse({
				organic_results: [organic("https://x/1", "https://example.com/")],
			}),
		);

		const hits = await adapter.search(
			request({ allowedDomains: ["example.com"] }),
			baseConfig,
		);

		expect(hits.map((hit) => hit.url)).toEqual(["https://x/1"]);
	});

	it("falls back to link URL when domain field is missing", async () => {
		const payloadWithoutDomain = {
			organic_results: [
				organic("https://example.com/a"),
				organic("https://example.org/b"),
			],
		};
		stubFetch(() => jsonResponse(payloadWithoutDomain));

		const hits = await adapter.search(
			request({ allowedDomains: ["example.com"] }),
			baseConfig,
		);

		expect(hits.map((hit) => hit.url)).toEqual(["https://example.com/a"]);
	});
});

describe("searchapi adapter — errors", () => {
	it("throws a typed error carrying the HTTP status", async () => {
		stubFetch(() => jsonResponse({ error: "Rate limit exceeded" }, 429));

		let caught: unknown;
		try {
			await adapter.search(request(), baseConfig);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(SearchApiSearchError);
		const typed = caught as SearchApiSearchError;
		expect(typed.status).toBe(429);
		expect(typed.name).toBe("SearchApiSearchError");
		expect(typed.message).toContain("429");
		expect(typed.message).not.toContain(baseConfig.apiKey as string);
	});

	it("keeps auth, payment and rate-limit statuses distinguishable", async () => {
		for (const status of [401, 402, 429, 500]) {
			stubFetch(() => jsonResponse({ error: "nope" }, status));
			let caught: unknown;
			try {
				await adapter.search(request(), baseConfig);
			} catch (error) {
				caught = error;
			}
			expect((caught as SearchApiSearchError).status).toBe(status);
		}
	});

	it("surfaces an abort as a status-408 error", async () => {
		globalThis.fetch = (async () => {
			const error = new Error("aborted");
			error.name = "AbortError";
			throw error;
		}) as typeof fetch;

		let caught: unknown;
		try {
			await adapter.search(
				request({ signal: AbortSignal.abort() }),
				baseConfig,
			);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(SearchApiSearchError);
		expect((caught as SearchApiSearchError).status).toBe(408);
	});

	it("refuses to call out without an API key", async () => {
		stubFetch(() => jsonResponse({ organic_results: [] }));

		await expect(
			adapter.search(request(), { ...baseConfig, apiKey: null }),
		).rejects.toThrow("requires an API key");
		expect(calls).toHaveLength(0);
	});
});

describe("searchapi adapter — test()", () => {
	it("sends a minimal probe and reports ok with latency", async () => {
		stubFetch(() => jsonResponse({ organic_results: [] }));

		const result = await adapter.test(baseConfig);

		expect(result.ok).toBe(true);
		expect(result.error).toBeUndefined();
		expect(result.latencyMs).toBeGreaterThanOrEqual(0);
		expect(calls).toHaveLength(1);
		expect(headersOf(calls[0]).get("Authorization")).toBe(
			"Bearer searchapi-canary-key-4321",
		);
		const params = urlParamsOf(calls[0]);
		expect(params.get("engine")).toBe("google");
		expect(params.get("q")).toBe("better-ccflare connectivity test");
	});

	it("returns ok:false on a server error without throwing", async () => {
		stubFetch(() => jsonResponse({ error: "kaput" }, 500));

		const result = await adapter.test(baseConfig);

		expect(result.ok).toBe(false);
		expect(result.error).toContain("500");
		expect(result.error).not.toContain(baseConfig.apiKey as string);
	});

	it("returns ok:false on an unexpected shape", async () => {
		stubFetch(() => jsonResponse("not an object"));

		const result = await adapter.test(baseConfig);

		expect(result.ok).toBe(false);
		expect(result.error).toBe("unexpected response shape");
	});

	it("returns ok:false when organic_results is missing", async () => {
		for (const body of [{}, { search_metadata: { status: "Success" } }]) {
			stubFetch(() => jsonResponse(body));

			const result = await adapter.test(baseConfig);

			expect(result.ok).toBe(false);
			expect(result.error).toBe("unexpected response shape");
		}
	});

	it("returns ok:true for the no-results error (valid empty search)", async () => {
		stubFetch(() =>
			jsonResponse({ error: "Google didn't return any results." }),
		);

		const result = await adapter.test(baseConfig);

		expect(result.ok).toBe(true);
	});

	it("returns ok:false for other API errors in 200 response", async () => {
		stubFetch(() => jsonResponse({ error: "Invalid API key." }));

		const result = await adapter.test(baseConfig);

		expect(result.ok).toBe(false);
		expect(result.error).toBe("Invalid API key.");
	});

	it("returns ok:false when no key is stored, with no outbound call", async () => {
		stubFetch(() => jsonResponse({ organic_results: [] }));

		const result = await adapter.test({ ...baseConfig, apiKey: null });

		expect(result.ok).toBe(false);
		expect(result.error).toBe("no API key configured");
		expect(calls).toHaveLength(0);
	});
});
