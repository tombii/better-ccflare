import { describe, expect, it } from "bun:test";
import type { Config } from "@better-ccflare/config";
import type { DatabaseOperations } from "@better-ccflare/database";
import { forceResetRateLimit, isReauthSupportedProvider } from "../account";

const config = {
	getRuntime: () => ({ port: 8080 }),
	getLocalControlSecret: () => "test-local-control-secret",
} as unknown as Config;

describe("isReauthSupportedProvider", () => {
	it("supports console (claude-console-api) accounts", () => {
		expect(isReauthSupportedProvider("claude-console-api")).toBe(true);
	});

	it("still supports the existing OAuth providers", () => {
		for (const provider of ["anthropic", "qwen", "xai", "codebuddy"]) {
			expect(isReauthSupportedProvider(provider)).toBe(true);
		}
	});

	it("rejects providers without an OAuth re-authentication flow", () => {
		expect(isReauthSupportedProvider("zai")).toBe(false);
	});
});

describe("forceResetRateLimit", () => {
	it("awaits the database write before reporting the outcome", async () => {
		let writeSettled = false;
		const dbOps = {
			getAdapter: () => ({
				get: async () => ({ id: "acct-1", name: "console-account" }),
			}),
			// Resolves on the next ticks and reports failure, so a missing
			// await treats the pending Promise as truthy and reports success.
			forceResetAccountRateLimit: () =>
				new Promise<boolean>((resolve) => {
					setTimeout(() => {
						writeSettled = true;
						resolve(false);
					}, 5);
				}),
		} as unknown as DatabaseOperations;

		const result = await forceResetRateLimit(dbOps, "console-account", config);

		expect(writeSettled).toBe(true);
		expect(result.success).toBe(false);
		expect(result.message).toContain("Failed to reset rate limit");
	});
});
