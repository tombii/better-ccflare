import { describe, expect, it } from "bun:test";
import {
	assertValidOAuthState,
	createOAuthCallbackHandler,
	parseOAuthCallback,
} from "../../utils/oauth-callback-state";

function fakeResponse() {
	const captured: { status?: number; body?: string } = {};
	return {
		captured,
		writeHead(status: number, _headers: Record<string, string>) {
			captured.status = status;
		},
		end(body: string) {
			captured.body = body;
		},
	};
}

describe("Codex OAuth callback state validation", () => {
	it("accepts a callback whose state matches the expected value", () => {
		expect(() =>
			assertValidOAuthState("expected-state", "expected-state"),
		).not.toThrow();
		expect(
			parseOAuthCallback(
				"/auth/callback?code=auth-code&state=expected-state",
				"expected-state",
			),
		).toEqual({ code: "auth-code", state: "expected-state" });
	});

	it("rejects a callback whose state does not match", () => {
		expect(() =>
			assertValidOAuthState("attacker-state", "expected-state"),
		).toThrow(/state/i);
		expect(() =>
			parseOAuthCallback(
				"/auth/callback?code=injected-code&state=attacker-state",
				"expected-state",
			),
		).toThrow(/state/i);
	});

	it("rejects a callback with no state (fail closed)", () => {
		expect(() =>
			parseOAuthCallback("/auth/callback?code=auth-code", "expected-state"),
		).toThrow(/state/i);
		expect(() =>
			parseOAuthCallback(
				"/auth/callback?code=auth-code&state=expected-state",
				null,
			),
		).toThrow(/state/i);
	});

	it("rejects a callback with no authorization code", () => {
		expect(() =>
			parseOAuthCallback(
				"/auth/callback?state=expected-state",
				"expected-state",
			),
		).toThrow(/code/i);
	});
});

describe("Codex callback HTTP handler", () => {
	it("responds with a failure page and rejects on a mismatched state", () => {
		const res = fakeResponse();
		let resolved: { code: string; state: string } | null = null;
		let rejected: Error | null = null;

		const handler = createOAuthCallbackHandler(
			"expected-state",
			(error, result) => {
				if (error) {
					rejected = error;
				} else {
					resolved = result ?? null;
				}
			},
		);

		handler(
			{ url: "/auth/callback?code=injected-code&state=attacker-state" },
			res,
		);

		expect(res.captured.status).toBe(400);
		expect(res.captured.body).not.toMatch(/successful/i);
		expect(rejected).toBeInstanceOf(Error);
		expect(resolved).toBeNull();
	});

	it("responds with a success page and resolves on a matching state", () => {
		const res = fakeResponse();
		let resolved: { code: string; state: string } | null = null;
		let rejected: Error | null = null;

		const handler = createOAuthCallbackHandler(
			"expected-state",
			(error, result) => {
				if (error) {
					rejected = error;
				} else {
					resolved = result ?? null;
				}
			},
		);

		handler({ url: "/auth/callback?code=auth-code&state=expected-state" }, res);

		expect(res.captured.status).toBe(200);
		expect(res.captured.body).toMatch(/successful/i);
		expect(rejected).toBeNull();
		expect(resolved).toEqual({ code: "auth-code", state: "expected-state" });
	});
});
