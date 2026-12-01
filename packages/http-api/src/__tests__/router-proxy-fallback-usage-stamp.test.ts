/**
 * Router-level regression test for issue #578: a proxied request is
 * authenticated by APIRouter#handleRequest (which finds no handler for
 * POST /v1/messages and returns null) and then again by the server before the
 * proxy runs. Both go through the router's single AuthService instance, so the
 * request's API key usage must be stamped exactly once.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import "@better-ccflare/core";
import type { Config } from "@better-ccflare/config";
import {
	BunSqlAdapter,
	type DatabaseOperations,
	ensureSchema,
	runMigrations,
} from "@better-ccflare/database";
import { NodeCryptoUtils } from "@better-ccflare/types";
import { APIRouter } from "../router";
import type { APIContext } from "../types";

const RAW_KEY = "sk-test-proxy-fallback-key";

describe("APIRouter — proxy fall-through stamps usage once (#578)", () => {
	let db: Database;
	let router: APIRouter;
	let stamps: string[];

	beforeEach(async () => {
		db = new Database(":memory:");
		ensureSchema(db);
		runMigrations(db);
		const adapter = new BunSqlAdapter(db);
		const hashedKey = await new NodeCryptoUtils().hashApiKey(RAW_KEY);
		stamps = [];
		const dbOps = {
			getAdapter: () => adapter,
			onRequestsDeleted: () => () => {},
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
			},
		} as unknown as DatabaseOperations;
		const context = {
			db: adapter,
			config: {} as unknown as Config,
			dbOps,
			alertService: {},
		} as unknown as APIContext;
		router = new APIRouter(context);
	});

	afterEach(() => {
		db.close();
	});

	it("stamps once when the router falls through and the server re-authenticates", async () => {
		const url = new URL("http://localhost/v1/messages");
		const req = new Request(url, {
			method: "POST",
			headers: { "x-api-key": RAW_KEY },
		});

		const res = await router.handleRequest(url, req);
		expect(res).toBeNull();
		expect(stamps).toEqual(["key-1"]);

		// What the server now does instead of building a second AuthService.
		const authResult = await router.authService.authenticateRequest(
			req,
			url.pathname,
			req.method,
		);
		expect(authResult.isAuthenticated).toBe(true);
		expect(authResult.apiKeyId).toBe("key-1");
		expect(stamps).toEqual(["key-1"]);
	});
});
