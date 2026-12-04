import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	mock,
} from "bun:test";
import crypto from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import type { DatabaseOperations } from "@better-ccflare/database";
import { DatabaseOperations as DirectDbOps } from "@better-ccflare/database";
import {
	createAnthropicReauthCallbackHandler,
	createAnthropicReauthInitHandler,
} from "../oauth";

// Reauth must bind the OAuth session to the account id. Looking the account up
// by name in the callback lets a deleted (or renamed) account's tokens land on
// whichever account now holds that name.

const DB_PATH = `${process.env.TMPDIR || "/tmp"}/test-reauth-account-id.db`;

// The callback exchanges the code with Anthropic once it has resolved the
// account. Stub the flow so the tests never reach the network; the spy records
// which account id the handler chose to update.
const completeReauthSpy = mock(
	async (
		_params: { sessionId: string; code: string; name: string; id: string },
		_flowData: unknown,
	) => {},
);
const beginSpy = mock(() => ({
	sessionId: crypto.randomUUID(),
	authUrl: "https://example.test/authorize",
	pkce: { verifier: "test-verifier", challenge: "test-challenge" },
}));

const actualOAuthFlow = await import("@better-ccflare/oauth-flow");
mock.module("@better-ccflare/oauth-flow", () => ({
	...actualOAuthFlow,
	createOAuthFlow: async () => ({
		begin: beginSpy,
		completeReauth: completeReauthSpy,
	}),
}));

afterAll(() => {
	mock.module("@better-ccflare/oauth-flow", () => actualOAuthFlow);
});

describe("Anthropic reauth binds the session to an account id", () => {
	let dbOps: DatabaseOperations;
	const stubConfig = {
		getRuntime: () => ({ clientId: "test-client-id" }),
	} as unknown as import("@better-ccflare/config").Config;

	beforeAll(() => {
		if (existsSync(DB_PATH)) unlinkSync(DB_PATH);
		dbOps = new DirectDbOps(DB_PATH);
	});

	afterAll(async () => {
		await dbOps.close();
		try {
			if (existsSync(DB_PATH)) unlinkSync(DB_PATH);
		} catch {
			// best-effort cleanup
		}
	});

	beforeEach(() => {
		completeReauthSpy.mockClear();
	});

	async function insertAccount(
		id: string,
		name: string,
		refreshToken = "refresh-token",
	) {
		await dbOps.getAdapter().run(
			`INSERT INTO accounts (id, name, provider, refresh_token, access_token, created_at)
			 VALUES (?, ?, 'anthropic', ?, 'access-token', ?)`,
			[id, name, refreshToken, Date.now()],
		);
	}

	async function refreshTokenOf(id: string): Promise<string | null> {
		const row = await dbOps
			.getAdapter()
			.get<{ refresh_token: string | null }>(
				"SELECT refresh_token FROM accounts WHERE id = ?",
				[id],
			);
		return row?.refresh_token ?? null;
	}

	function initRequest(accountId: string): Request {
		return new Request("http://localhost/api/oauth/reauth/anthropic", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ accountId }),
		});
	}

	function callbackRequest(sessionId: string): Request {
		return new Request("http://localhost/api/oauth/reauth/anthropic/callback", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ sessionId, code: "auth-code" }),
		});
	}

	it("stores the account id in the reauth session", async () => {
		const accountId = crypto.randomUUID();
		await insertAccount(accountId, "dup-init");

		const handler = createAnthropicReauthInitHandler(dbOps, stubConfig);
		const res = await handler(initRequest(accountId));
		expect(res.status).toBe(200);

		const { sessionId } = (await res.json()) as { sessionId: string };
		const session = await dbOps.getOAuthSession(sessionId);
		expect(session?.accountId).toBe(accountId);
	});

	it("does not update a different account that reused the deleted account's name", async () => {
		const originalId = crypto.randomUUID();
		const replacementId = crypto.randomUUID();
		const sessionId = crypto.randomUUID();

		await insertAccount(originalId, "dup-callback", "original-token");
		await dbOps.createOAuthSession(
			sessionId,
			"dup-callback",
			"verifier",
			"claude-oauth",
			undefined,
			0,
			10,
			originalId,
		);

		// Original account is deleted; a new account takes the same name.
		await dbOps
			.getAdapter()
			.run("DELETE FROM accounts WHERE id = ?", [originalId]);
		await insertAccount(replacementId, "dup-callback", "replacement-token");

		const handler = createAnthropicReauthCallbackHandler(dbOps, stubConfig);
		const res = await handler(callbackRequest(sessionId));

		expect(res.status).toBe(400);
		expect((await res.json()).error).toMatch(/not found/i);
		expect(completeReauthSpy).not.toHaveBeenCalled();
		expect(await refreshTokenOf(replacementId)).toBe("replacement-token");
	});

	it("updates the original account by id even after it was renamed", async () => {
		const originalId = crypto.randomUUID();
		const replacementId = crypto.randomUUID();
		const sessionId = crypto.randomUUID();

		await insertAccount(originalId, "original-name");
		await dbOps.createOAuthSession(
			sessionId,
			"original-name",
			"verifier",
			"claude-oauth",
			undefined,
			0,
			10,
			originalId,
		);

		// The original is renamed and another account takes its old name.
		await dbOps
			.getAdapter()
			.run("UPDATE accounts SET name = 'renamed-account' WHERE id = ?", [
				originalId,
			]);
		await insertAccount(replacementId, "original-name", "replacement-token");

		const handler = createAnthropicReauthCallbackHandler(dbOps, stubConfig);
		const res = await handler(callbackRequest(sessionId));

		expect(res.status).toBe(200);
		expect(completeReauthSpy).toHaveBeenCalledTimes(1);
		expect(completeReauthSpy.mock.calls[0]?.[0].id).toBe(originalId);
		expect(await refreshTokenOf(replacementId)).toBe("replacement-token");
	});
});
