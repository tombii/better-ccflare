/**
 * Tests for issue #578: an API key's usage_count incremented by 2 per proxied
 * request because the request was authenticated twice — once by the router's
 * AuthService#authenticateRequest (which returns null for a proxy path, so the
 * server proxies it itself) and again by the server's own AuthService instance
 * before proxying.
 *
 * AuthService#authenticateRequest memoizes one decision per Request object,
 * keyed by path + method, so the same request authenticated twice stamps usage
 * once. Different requests, or the same request authenticated for another
 * path/method, still authenticate (and stamp) as before.
 */
import { describe, expect, it } from "bun:test";
import type { DatabaseOperations } from "@better-ccflare/database";
import { NodeCryptoUtils } from "@better-ccflare/types";
import { AuthService } from "../auth-service";

const RAW_KEY = "sk-test-usage-stamp-key";

/** dbOps whose updateApiKeyUsage records each call into `stamps`, optionally
 * rejecting the write to exercise the failure path. */
async function makeDbOps(
	onStamp: () => Promise<void> = async () => {},
): Promise<{ dbOps: DatabaseOperations; stamps: string[] }> {
	const hashedKey = await new NodeCryptoUtils().hashApiKey(RAW_KEY);
	const stamps: string[] = [];
	const dbOps = {
		countActiveApiKeys: async () => 1,
		getActiveApiKeys: async () => [
			{
				id: "key-1",
				name: "test-key",
				hashedKey,
				prefixLast8: RAW_KEY.slice(-8),
				role: "admin" as const,
			},
		],
		updateApiKeyUsage: async (id: string) => {
			stamps.push(id);
			await onStamp();
		},
	} as unknown as DatabaseOperations;
	return { dbOps, stamps };
}

/** Waits until `predicate` holds, for up to ~1s, so tests never race the scrypt
 * verification that runs inside validateApiKey. */
async function waitFor(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 1000;
	while (!predicate() && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

function proxyRequest(path = "/v1/messages"): Request {
	return new Request(`http://localhost${path}`, {
		method: "POST",
		headers: { "x-api-key": RAW_KEY },
	});
}

describe("AuthService — usage stamped once per request (#578)", () => {
	it("authenticates the same Request twice with one usage stamp", async () => {
		const { dbOps, stamps } = await makeDbOps();
		const auth = new AuthService(dbOps);
		const req = proxyRequest();

		const first = await auth.authenticateRequest(req, "/v1/messages", "POST");
		const second = await auth.authenticateRequest(req, "/v1/messages", "POST");

		expect(first.isAuthenticated).toBe(true);
		expect(second.isAuthenticated).toBe(true);
		expect(second.apiKeyId).toBe(first.apiKeyId);
		expect(first.apiKeyId).toBe("key-1");
		expect(stamps).toEqual(["key-1"]);
	});

	it("shares one pending decision between overlapping calls for the same Request", async () => {
		// The first authentication blocks on this gate until the second call has
		// been started, so both are provably in flight together: a decision
		// recorded only after the first call settles would let the second
		// authenticate (and stamp usage) again.
		let releaseGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		const { dbOps, stamps } = await makeDbOps(() => gate);
		const auth = new AuthService(dbOps);
		const req = proxyRequest();

		const first = auth.authenticateRequest(req, "/v1/messages", "POST");
		const second = auth.authenticateRequest(req, "/v1/messages", "POST");

		await waitFor(() => stamps.length > 0);
		// Give a second, wrongly-started authentication time to stamp.
		await new Promise((resolve) => setTimeout(resolve, 20));
		const stampsWhilePending = stamps.length;
		releaseGate();

		const results = await Promise.all([first, second]);
		expect(stampsWhilePending).toBe(1);
		expect(results.map((result) => result.isAuthenticated)).toEqual([
			true,
			true,
		]);
		expect(results.map((result) => result.apiKeyId)).toEqual([
			"key-1",
			"key-1",
		]);
		expect(stamps).toEqual(["key-1"]);
	});

	it("authenticates two different Requests with the same key twice", async () => {
		const { dbOps, stamps } = await makeDbOps();
		const auth = new AuthService(dbOps);

		const first = await auth.authenticateRequest(
			proxyRequest(),
			"/v1/messages",
			"POST",
		);
		const second = await auth.authenticateRequest(
			proxyRequest(),
			"/v1/messages",
			"POST",
		);

		expect(first.isAuthenticated).toBe(true);
		expect(second.isAuthenticated).toBe(true);
		expect(stamps).toEqual(["key-1", "key-1"]);
	});

	it("re-authenticates the same Request object for a different path", async () => {
		const { dbOps, stamps } = await makeDbOps();
		const auth = new AuthService(dbOps);
		const req = proxyRequest();

		const first = await auth.authenticateRequest(req, "/v1/messages", "POST");
		const second = await auth.authenticateRequest(
			req,
			"/messages/count_tokens",
			"POST",
		);

		expect(first.isAuthenticated).toBe(true);
		expect(second.isAuthenticated).toBe(true);
		expect(stamps).toEqual(["key-1", "key-1"]);
	});

	it("does not leave an unhandled rejection when the usage stamp fails", async () => {
		const { dbOps } = await makeDbOps(async () => {
			throw new Error("db write failed");
		});
		const auth = new AuthService(dbOps);

		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => {
			rejections.push(reason);
		};
		process.on("unhandledRejection", onRejection);
		try {
			const result = await auth.authenticateRequest(
				proxyRequest(),
				"/v1/messages",
				"POST",
			);
			expect(result.isAuthenticated).toBe(true);
			// Give a rejected write a macrotask to surface as unhandled.
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(rejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});
});
