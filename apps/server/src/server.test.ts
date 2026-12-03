import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseOperations } from "@better-ccflare/database";
import { Logger, logBus } from "@better-ccflare/logger";
import { resetCodexUsageHistoryThrottle } from "@better-ccflare/proxy";
import type { Account, LogEvent } from "@better-ccflare/types";
import {
	applyUsagePauseThresholds,
	bootstrapMinimaxUsagePolling,
	createRefreshBackedTokenProvider,
	createUsagePollingRestarter,
	createUsageSnapshotRecorder,
	isApiKeyUsagePollingProvider,
	registerMinimaxUsagePolling,
	startApiKeyUsagePolling,
	supportsRefreshBackedUsagePolling,
	supportsUsagePollingForAccount,
	type UsageCacheRegistrar,
	type UsagePollingRestarterDeps,
} from "./server";

describe("supportsRefreshBackedUsagePolling", () => {
	it("includes pollable OAuth providers that need token refresh", () => {
		expect(supportsRefreshBackedUsagePolling("anthropic")).toBe(true);
		expect(supportsRefreshBackedUsagePolling("xai")).toBe(true);
		expect(supportsRefreshBackedUsagePolling("codex")).toBe(true);
	});

	it("does not include providers whose usage is not polled through this path", () => {
		expect(supportsRefreshBackedUsagePolling("qwen")).toBe(false);
		expect(supportsRefreshBackedUsagePolling("nanogpt")).toBe(false);
		expect(supportsRefreshBackedUsagePolling(null)).toBe(false);
	});
});

describe("supportsUsagePollingForAccount", () => {
	it("polls Codex accounts on OpenAI's own ChatGPT endpoint", () => {
		expect(
			supportsUsagePollingForAccount({
				provider: "codex",
				custom_endpoint: null,
			}),
		).toBe(true);
		expect(
			supportsUsagePollingForAccount({
				provider: "codex",
				custom_endpoint: "https://chatgpt.com/backend-api/codex/responses",
			}),
		).toBe(true);
	});

	it("skips Codex accounts pointed at a custom endpoint (nothing to poll there)", () => {
		expect(
			supportsUsagePollingForAccount({
				provider: "codex",
				custom_endpoint: "https://my-gateway.example/v1/responses",
			}),
		).toBe(false);
	});

	it("ignores custom_endpoint for other providers", () => {
		expect(
			supportsUsagePollingForAccount({
				provider: "anthropic",
				custom_endpoint: "https://proxy.example",
			}),
		).toBe(true);
		expect(supportsUsagePollingForAccount({ provider: "qwen" })).toBe(false);
	});
});

describe("createUsageSnapshotRecorder", () => {
	const logger = new Logger("test");

	function makeDbOps() {
		const recorded: Array<{
			accountId: string;
			usage: Record<string, unknown>;
			now: number;
		}> = [];
		const runs: Array<{ sql: string; params: unknown[] }> = [];
		const dbOps = {
			recordUsageSnapshot: async (
				accountId: string,
				usage: Record<string, unknown>,
				now: number,
			) => {
				recorded.push({ accountId, usage, now });
			},
			getAdapter: () => ({
				run: async (sql: string, params: unknown[]) => {
					runs.push({ sql, params });
				},
			}),
		} as unknown as DatabaseOperations;
		return { dbOps, recorded, runs };
	}

	beforeEach(() => {
		resetCodexUsageHistoryThrottle();
	});

	it("writes Codex windows through the Codex history helper and never touches rate_limit_reset", async () => {
		const { dbOps, recorded, runs } = makeDbOps();
		const soon = new Date(Date.now() + 60_000).toISOString();
		const later = new Date(Date.now() + 600_000).toISOString();
		const recorder = createUsageSnapshotRecorder(
			{ id: "acc-codex", name: "Ania Codex", provider: "codex" },
			dbOps,
			logger,
		);

		await recorder("acc-codex", {
			five_hour: { utilization: 12, resets_at: soon },
			seven_day: { utilization: 43, resets_at: later },
		});

		expect(recorded).toHaveLength(1);
		expect(recorded[0].accountId).toBe("acc-codex");
		expect(Object.keys(recorded[0].usage).sort()).toEqual([
			"five_hour",
			"seven_day",
		]);
		// A polled window must not land in accounts.rate_limit_reset: the
		// auto-refresh scheduler gates on `rate_limit_reset <= now` and
		// codexWindowHasReset needs the ELAPSED value to survive until they act
		// on it. A 90s poller writing the next future reset erases it.
		expect(runs).toHaveLength(0);
	});

	it("drops Codex windows without a real reset and writes nothing when none remain", async () => {
		const { dbOps, recorded, runs } = makeDbOps();
		const recorder = createUsageSnapshotRecorder(
			{ id: "acc-codex", name: "Ania Codex", provider: "codex" },
			dbOps,
			logger,
		);

		await recorder("acc-codex", {
			five_hour: { utilization: 0, resets_at: null },
		});

		expect(recorded).toHaveLength(0);
		expect(runs).toHaveLength(0);
	});

	it("writes Anthropic payloads as-is and never touches rate_limit_reset", async () => {
		const { dbOps, recorded, runs } = makeDbOps();
		const recorder = createUsageSnapshotRecorder(
			{ id: "acc-anthropic", name: "Fabian", provider: "anthropic" },
			dbOps,
			logger,
		);
		const data = {
			five_hour: { utilization: 5, resets_at: null },
			seven_day: { utilization: 30, resets_at: null },
		};

		await recorder("acc-anthropic", data);

		expect(recorded).toHaveLength(1);
		expect(recorded[0].usage).toEqual(data);
		expect(runs).toHaveLength(0);
	});

	// Regression coverage for the P2 bug found in review of PR #470 (issue
	// #467): zai/nanogpt/minimax raw payloads use field names
	// (`percentage`/`percentUsed`/numeric `resetAt`) that
	// UsageHistoryRepository's `isWindow()` duck-type check does not
	// recognize (it wants `{ utilization: number, resets_at: string | null
	// }`), so recordSnapshot silently recorded zero rows for these three
	// providers even once the onSnapshot callback fires. The recorder must
	// normalize each provider's payload into that internal shape before
	// calling `dbOps.recordUsageSnapshot`.
	it("normalizes zai's {percentage, resetAt} payload before recording", async () => {
		const { dbOps, recorded } = makeDbOps();
		const recorder = createUsageSnapshotRecorder(
			{ id: "acc-zai", name: "Zai Account", provider: "zai" },
			dbOps,
			logger,
		);

		await recorder("acc-zai", {
			time_limit: null,
			tokens_limit: {
				used: 10,
				remaining: 90,
				percentage: 10,
				resetAt: 1_788_455_420_775,
				type: "tokens_limit",
			},
			tokens_limit_weekly: {
				used: 20,
				remaining: 80,
				percentage: 20,
				resetAt: 1_789_005_906_998,
				type: "tokens_limit_weekly",
			},
		} as unknown as Record<string, unknown>);

		expect(recorded).toHaveLength(1);
		expect(recorded[0].usage).toEqual({
			five_hour: { utilization: 10, resets_at: 1_788_455_420_775 },
			seven_day: { utilization: 20, resets_at: 1_789_005_906_998 },
		});
	});

	it("normalizes nanogpt's 0-1 percentUsed payload before recording", async () => {
		const { dbOps, recorded } = makeDbOps();
		const recorder = createUsageSnapshotRecorder(
			{ id: "acc-nanogpt", name: "NanoGPT Account", provider: "nanogpt" },
			dbOps,
			logger,
		);

		await recorder("acc-nanogpt", {
			active: true,
			limits: { daily: 100, monthly: 1000 },
			enforceDailyLimit: true,
			daily: { used: 10, remaining: 90, percentUsed: 0.1, resetAt: 1000 },
			monthly: { used: 250, remaining: 750, percentUsed: 0.25, resetAt: 2000 },
			state: "active",
			graceUntil: null,
		} as unknown as Record<string, unknown>);

		expect(recorded).toHaveLength(1);
		expect(recorded[0].usage).toEqual({
			five_hour: { utilization: 10, resets_at: 1000 },
			seven_day: { utilization: 25, resets_at: 2000 },
		});
	});

	it("writes nothing for an inactive (PayG) nanogpt account", async () => {
		const { dbOps, recorded } = makeDbOps();
		const recorder = createUsageSnapshotRecorder(
			{ id: "acc-nanogpt", name: "NanoGPT Account", provider: "nanogpt" },
			dbOps,
			logger,
		);

		await recorder("acc-nanogpt", {
			active: false,
			limits: { daily: 100, monthly: 1000 },
			enforceDailyLimit: true,
			daily: { used: 0, remaining: 100, percentUsed: 0, resetAt: 1000 },
			monthly: { used: 0, remaining: 1000, percentUsed: 0, resetAt: 2000 },
			state: "inactive",
			graceUntil: null,
		} as unknown as Record<string, unknown>);

		expect(recorded).toHaveLength(0);
	});

	it("normalizes minimax's numeric resetAt payload before recording, without string date-parsing", async () => {
		const { dbOps, recorded } = makeDbOps();
		const recorder = createUsageSnapshotRecorder(
			{ id: "acc-minimax", name: "Minimax Account", provider: "minimax" },
			dbOps,
			logger,
		);

		await recorder("acc-minimax", {
			five_hour: {
				utilization: 25,
				remainingPercent: 75,
				resetAt: 1_700_000_000_000,
				intervalMs: 5 * 60 * 60 * 1000,
			},
			seven_day: {
				utilization: 10,
				remainingPercent: 90,
				resetAt: 1_700_500_000_000,
				intervalMs: 7 * 24 * 60 * 60 * 1000,
			},
		} as unknown as Record<string, unknown>);

		expect(recorded).toHaveLength(1);
		expect(recorded[0].usage).toEqual({
			five_hour: { utilization: 25, resets_at: 1_700_000_000_000 },
			seven_day: { utilization: 10, resets_at: 1_700_500_000_000 },
		});
	});
});

describe("registerMinimaxUsagePolling", () => {
	function makeAccount(
		overrides: Partial<{
			id: string;
			name: string;
			provider: string;
			api_key: string | null;
		}> = {},
	) {
		return {
			id: "acc-1",
			name: "minimax-account-1",
			provider: "minimax",
			api_key: "test-key",
			...overrides,
		} as unknown as Parameters<typeof registerMinimaxUsagePolling>[0];
	}

	function makeRegistrar() {
		const startPolling = mock(
			(
				_accountId: string,
				_tokenProvider: () => Promise<string>,
				_provider: string,
				_intervalMs: number,
				..._rest: unknown[]
			) => {},
		);
		return {
			registrar: { startPolling } as unknown as UsageCacheRegistrar,
			startPolling,
		};
	}

	function makeDbOps(): DatabaseOperations {
		return {
			recordUsageSnapshot: async () => {},
			getAccount: async () => null,
		} as unknown as DatabaseOperations;
	}

	it("registers polling for a Minimax account with an API key", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = registerMinimaxUsagePolling(
			makeAccount(),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(true);
		expect(startPolling).toHaveBeenCalledTimes(1);
		const call = startPolling.mock.calls[0];
		expect(call?.[0]).toBe("acc-1");
		expect(call?.[2]).toBe("minimax");
		expect(call?.[3]).toBe(30_000);
		expect(typeof call?.[1]).toBe("function");
	});

	it("passes an onSnapshot callback to startPolling as the 9th argument", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = registerMinimaxUsagePolling(
			makeAccount(),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(true);
		const call = startPolling.mock.calls[0];
		// Positional args: accountId, tokenProvider, provider, intervalMs,
		// customEndpoint, onWindowReset, onCapacityRestored, onStaleWeeklyReset,
		// onSnapshot.
		expect(typeof call?.[8]).toBe("function");
	});

	it("the registered token provider returns the account's API key", async () => {
		const { registrar, startPolling } = makeRegistrar();
		registerMinimaxUsagePolling(
			makeAccount({ api_key: "secret-key" }),
			registrar,
			30_000,
			makeDbOps(),
		);

		const tokenProvider = startPolling.mock.calls[0]?.[1];
		expect(await tokenProvider()).toBe("secret-key");
	});

	it("does not register polling for non-Minimax accounts", () => {
		const { registrar, startPolling } = makeRegistrar();
		// The block calls registerMinimaxUsagePolling only for accounts where
		// accounts.filter((a) => a.provider === "minimax") matched, so the
		// helper itself is the load-bearing gate. If the filter goes away and
		// this helper is called for every provider, the false return here is
		// what keeps the wrong accounts from being polled.
		expect(
			registerMinimaxUsagePolling(
				makeAccount({ provider: "zai", api_key: "k" }),
				registrar,
				30_000,
				makeDbOps(),
			),
		).toBe(false);
		expect(
			registerMinimaxUsagePolling(
				makeAccount({ provider: "nanogpt", api_key: "k" }),
				registrar,
				30_000,
				makeDbOps(),
			),
		).toBe(false);
		expect(
			registerMinimaxUsagePolling(
				makeAccount({ provider: "anthropic", api_key: "k" }),
				registrar,
				30_000,
				makeDbOps(),
			),
		).toBe(false);
		expect(startPolling).toHaveBeenCalledTimes(0);
	});

	it("does not register polling when a Minimax account has no API key", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = registerMinimaxUsagePolling(
			makeAccount({ api_key: null }),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(false);
		expect(startPolling).toHaveBeenCalledTimes(0);
	});

	it("does not register polling when a Minimax account has an empty API key", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = registerMinimaxUsagePolling(
			makeAccount({ api_key: "" }),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(false);
		expect(startPolling).toHaveBeenCalledTimes(0);
	});
});

// Greptile #350 P2: when a Minimax account has a null/empty api_key, the
// caller MUST emit a WARN naming the account, so the operator is told the
// real reason ("missing credential") and not the misleading "no Minimax
// accounts found" that the inline bootstrap summary used to print. These
// tests pin the warning emission AND assert that no API key material
// (value, prefix, suffix, full string) leaks into any log output — the
// only account identifier in the message is `account.name` (or `id`).
describe("registerMinimaxUsagePolling — warns on missing API key (Greptile #350 P2)", () => {
	let captured: LogEvent[] = [];
	const handler = (event: LogEvent) => {
		captured.push(event);
	};

	beforeEach(() => {
		captured = [];
		logBus.on("log", handler);
	});

	afterEach(() => {
		logBus.off("log", handler);
	});

	function makeAccount(
		overrides: Partial<{
			id: string;
			name: string;
			provider: string;
			api_key: string | null;
		}> = {},
	) {
		return {
			id: "acc-1",
			name: "minimax-account-1",
			provider: "minimax",
			api_key: "test-key",
			...overrides,
		} as unknown as Parameters<typeof registerMinimaxUsagePolling>[0];
	}

	function makeRegistrar() {
		const startPolling = mock(
			(
				_accountId: string,
				_tokenProvider: () => Promise<string>,
				_provider: string,
				_intervalMs: number,
				..._rest: unknown[]
			) => {},
		);
		return {
			registrar: { startPolling } as unknown as UsageCacheRegistrar,
			startPolling,
		};
	}

	function makeDbOps(): DatabaseOperations {
		return {
			recordUsageSnapshot: async () => {},
			getAccount: async () => null,
		} as unknown as DatabaseOperations;
	}

	function findWarn(messages: string[]): string | undefined {
		return captured
			.filter((e) => e.level === "WARN")
			.map((e) => e.msg)
			.find((m) => messages.some((needle) => m.includes(needle)));
	}

	it("emits a WARN naming the account when the API key is null", () => {
		const { registrar } = makeRegistrar();
		const logger = new Logger("MinimaxPollingTest");
		const result = registerMinimaxUsagePolling(
			makeAccount({ name: "primary", api_key: null }),
			registrar,
			30_000,
			makeDbOps(),
			logger,
		);

		expect(result).toBe(false);
		const warn = findWarn(["primary", "no API key"]);
		expect(warn).toBeDefined();
		expect(warn).toMatch(/Minimax account primary has no API key/);
	});

	it("emits a WARN naming the account when the API key is an empty string", () => {
		const { registrar } = makeRegistrar();
		const logger = new Logger("MinimaxPollingTest");
		const result = registerMinimaxUsagePolling(
			makeAccount({ name: "secondary", api_key: "" }),
			registrar,
			30_000,
			makeDbOps(),
			logger,
		);

		expect(result).toBe(false);
		const warn = findWarn(["secondary", "no API key"]);
		expect(warn).toBeDefined();
		expect(warn).toMatch(/Minimax account secondary has no API key/);
	});

	it("does NOT emit any WARN when a Minimax account has a usable API key", () => {
		const { registrar } = makeRegistrar();
		const logger = new Logger("MinimaxPollingTest");
		const result = registerMinimaxUsagePolling(
			makeAccount({ api_key: "real-key" }),
			registrar,
			30_000,
			makeDbOps(),
			logger,
		);

		expect(result).toBe(true);
		const warnings = captured.filter((e) => e.level === "WARN");
		expect(warnings.length).toBe(0);
	});

	it("does NOT emit any WARN when a non-Minimax account is filtered out", () => {
		const { registrar } = makeRegistrar();
		const logger = new Logger("MinimaxPollingTest");
		const result = registerMinimaxUsagePolling(
			makeAccount({ name: "zai-row", provider: "zai", api_key: "k" }),
			registrar,
			30_000,
			makeDbOps(),
			logger,
		);

		expect(result).toBe(false);
		const warnings = captured.filter((e) => e.level === "WARN");
		expect(warnings.length).toBe(0);
	});

	it("never includes the API key value (or any substring) in any log line", () => {
		const { registrar } = makeRegistrar();
		const logger = new Logger("MinimaxPollingTest");
		// Use a distinctive marker so a substring leak would be unambiguous.
		const MARKER = "SECRET-MARKER-7c1a9f";
		registerMinimaxUsagePolling(
			makeAccount({ name: "leak-check", api_key: null }),
			registrar,
			30_000,
			makeDbOps(),
			logger,
		);
		// Re-register with a marker in the key — must NOT appear in any log.
		registerMinimaxUsagePolling(
			makeAccount({ id: "acc-2", name: "with-key", api_key: MARKER }),
			registrar,
			30_000,
			makeDbOps(),
			logger,
		);

		const allMessages = captured.map((e) => e.msg).join("\n");
		const allData = JSON.stringify(captured.map((e) => e.data ?? null));
		expect(allMessages).not.toContain(MARKER);
		expect(allData).not.toContain(MARKER);
	});

	it("falls back to account.id when account.name is null/undefined", () => {
		const { registrar } = makeRegistrar();
		const logger = new Logger("MinimaxPollingTest");
		const result = registerMinimaxUsagePolling(
			makeAccount({
				id: "id-only-42",
				name: undefined as unknown as string,
				api_key: null,
			}),
			registrar,
			30_000,
			makeDbOps(),
			logger,
		);

		expect(result).toBe(false);
		const warn = findWarn(["id-only-42", "no API key"]);
		expect(warn).toBeDefined();
		expect(warn).toMatch(/Minimax account id-only-42 has no API key/);
	});

	it("remains a no-op when no logger is provided (back-compat for existing callers)", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = registerMinimaxUsagePolling(
			makeAccount({ api_key: null }),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(false);
		expect(startPolling).toHaveBeenCalledTimes(0);
		// No crash, no warning emitted — caller's responsibility to surface.
	});
});

describe("bootstrapMinimaxUsagePolling", () => {
	let captured: LogEvent[] = [];
	const handler = (event: LogEvent) => {
		captured.push(event);
	};

	beforeEach(() => {
		captured = [];
		logBus.on("log", handler);
	});

	afterEach(() => {
		logBus.off("log", handler);
	});

	function makeAccount(
		overrides: Partial<{
			id: string;
			name: string;
			provider: string;
			api_key: string | null;
		}> = {},
	) {
		return {
			id: "acc-1",
			name: "acc-1",
			provider: "minimax",
			api_key: "test-key",
			...overrides,
		} as unknown as Parameters<typeof bootstrapMinimaxUsagePolling>[0][number];
	}

	function makeRegistrar() {
		const startPolling = mock(
			(
				_accountId: string,
				_tokenProvider: () => Promise<string>,
				_provider: string,
				_intervalMs: number,
				..._rest: unknown[]
			) => {},
		);
		return {
			registrar: { startPolling } as unknown as UsageCacheRegistrar,
			startPolling,
		};
	}

	function makeDbOps(): DatabaseOperations {
		return {
			recordUsageSnapshot: async () => {},
			getAccount: async () => null,
		} as unknown as DatabaseOperations;
	}

	// This is the regression test for PR #347. The inline bootstrap block in
	// startServer() (around line 1637 pre-refactor) filtered `accounts` for
	// provider === "minimax" and called `registerMinimaxUsagePolling` for each
	// match. The original PR landed a working fetcher + helper but never
	// exercised the wiring path that actually invokes it at startup — mirroring
	// PR #346's "shipped a working fetcher that nothing called" bug. This test
	// pins the wiring: given a realistic mixed-provider account list (the same
	// shape `startServer()` passes), it must register polling for Minimax
	// accounts and nothing else. If the inline bootstrap block in startServer()
	// is removed (and this helper is also removed, since nothing else imports
	// it), the import below fails and every test in this file goes RED.

	it("registers polling for Minimax accounts and ignores other providers", () => {
		const { registrar, startPolling } = makeRegistrar();
		const accounts = [
			makeAccount({ id: "zai-1", name: "zai-1", provider: "zai" }),
			makeAccount({
				id: "minimax-1",
				name: "minimax-1",
				provider: "minimax",
				api_key: "minimax-key-1",
			}),
			makeAccount({ id: "nanogpt-1", name: "nanogpt-1", provider: "nanogpt" }),
			makeAccount({
				id: "minimax-2",
				name: "minimax-2",
				provider: "minimax",
				api_key: "minimax-key-2",
			}),
			makeAccount({
				id: "anthropic-1",
				name: "anthropic-1",
				provider: "anthropic",
			}),
		];

		const registered = bootstrapMinimaxUsagePolling(
			accounts,
			registrar,
			30_000,
			makeDbOps(),
		);

		// Only the two Minimax accounts should appear in the registered list,
		// proving the filter on `provider === "minimax"` is actually applied
		// to the full account list, not just whatever the helper receives.
		expect(registered).toEqual(["minimax-1", "minimax-2"]);
		// And the registrar must have been driven exactly twice — once per
		// Minimax account, never for the zai/nanogpt/anthropic rows that are
		// sitting in the same array.
		expect(startPolling).toHaveBeenCalledTimes(2);
		const calledIds = startPolling.mock.calls.map((c) => c[0]);
		expect(calledIds).toEqual(["minimax-1", "minimax-2"]);
	});

	it("does not register polling when the account list has no Minimax accounts", () => {
		const { registrar, startPolling } = makeRegistrar();
		const accounts = [
			makeAccount({ id: "zai-1", provider: "zai" }),
			makeAccount({ id: "nanogpt-1", provider: "nanogpt" }),
			makeAccount({ id: "anthropic-1", provider: "anthropic" }),
		];

		const registered = bootstrapMinimaxUsagePolling(
			accounts,
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(registered).toEqual([]);
		expect(startPolling).toHaveBeenCalledTimes(0);
	});

	it("registers polling only for Minimax accounts with API keys and skips the rest", () => {
		const { registrar, startPolling } = makeRegistrar();
		const accounts = [
			makeAccount({
				id: "minimax-no-key",
				name: "no-key",
				provider: "minimax",
				api_key: null,
			}),
			makeAccount({
				id: "minimax-empty-key",
				name: "empty-key",
				provider: "minimax",
				api_key: "",
			}),
			makeAccount({
				id: "minimax-good",
				name: "good",
				provider: "minimax",
				api_key: "real-key",
			}),
		];

		const registered = bootstrapMinimaxUsagePolling(
			accounts,
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(registered).toEqual(["minimax-good"]);
		expect(startPolling).toHaveBeenCalledTimes(1);
		expect(startPolling.mock.calls[0]?.[0]).toBe("minimax-good");
	});

	it("forwards the configured interval to every registered Minimax account", () => {
		const { registrar, startPolling } = makeRegistrar();
		const accounts = [
			makeAccount({
				id: "minimax-a",
				name: "a",
				provider: "minimax",
				api_key: "k1",
			}),
			makeAccount({
				id: "minimax-b",
				name: "b",
				provider: "minimax",
				api_key: "k2",
			}),
		];

		bootstrapMinimaxUsagePolling(accounts, registrar, 12_345, makeDbOps());

		expect(startPolling).toHaveBeenCalledTimes(2);
		for (const call of startPolling.mock.calls) {
			expect(call[3]).toBe(12_345);
		}
	});

	// Greptile #350 P2 (companion to the registerMinimaxUsagePolling suite):
	// the helper must propagate the logger so per-account WARNs surface from
	// the bootstrap path used by startServer(). Same key-leak guarantee.
	it("emits one WARN per Minimax account missing an API key, naming each account", () => {
		const { registrar } = makeRegistrar();
		const logger = new Logger("MinimaxPollingTest");
		const accounts = [
			makeAccount({
				id: "minimax-null",
				name: "alpha",
				provider: "minimax",
				api_key: null,
			}),
			makeAccount({
				id: "minimax-empty",
				name: "beta",
				provider: "minimax",
				api_key: "",
			}),
			makeAccount({
				id: "minimax-good",
				name: "gamma",
				provider: "minimax",
				api_key: "real-key",
			}),
		];

		const registered = bootstrapMinimaxUsagePolling(
			accounts,
			registrar,
			30_000,
			makeDbOps(),
			logger,
		);

		expect(registered).toEqual(["minimax-good"]);
		const warnings = captured.filter((e) => e.level === "WARN");
		expect(warnings.length).toBe(2);
		const warningMsgs = warnings.map((e) => e.msg);
		expect(
			warningMsgs.some((m) => m.includes("alpha") && m.includes("no API key")),
		).toBe(true);
		expect(
			warningMsgs.some((m) => m.includes("beta") && m.includes("no API key")),
		).toBe(true);
		expect(warningMsgs.some((m) => m.includes("gamma"))).toBe(false);
	});

	it("does not WARN when no Minimax accounts are present at all", () => {
		const { registrar } = makeRegistrar();
		const logger = new Logger("MinimaxPollingTest");
		const accounts = [
			makeAccount({ id: "zai-1", provider: "zai" }),
			makeAccount({ id: "nanogpt-1", provider: "nanogpt" }),
		];

		const registered = bootstrapMinimaxUsagePolling(
			accounts,
			registrar,
			30_000,
			makeDbOps(),
			logger,
		);

		expect(registered).toEqual([]);
		const warnings = captured.filter((e) => e.level === "WARN");
		expect(warnings.length).toBe(0);
	});

	it("never leaks the API key value through bootstrap-level WARN emissions", () => {
		const { registrar } = makeRegistrar();
		const logger = new Logger("MinimaxPollingTest");
		const MARKER = "BOOTSTRAP-MARKER-deadbeef";
		const accounts = [
			makeAccount({
				id: "leak-1",
				name: "leak-1",
				provider: "minimax",
				api_key: null,
			}),
			makeAccount({
				id: "leak-2",
				name: "leak-2",
				provider: "minimax",
				api_key: MARKER, // must NOT appear anywhere in any log
			}),
		];

		bootstrapMinimaxUsagePolling(
			accounts,
			registrar,
			30_000,
			makeDbOps(),
			logger,
		);

		const allMessages = captured.map((e) => e.msg).join("\n");
		const allData = JSON.stringify(captured.map((e) => e.data ?? null));
		expect(allMessages).not.toContain(MARKER);
		expect(allData).not.toContain(MARKER);
	});
});

describe("readShutdownDrainMs", () => {
	const { readShutdownDrainMs, SHUTDOWN_DRAIN_MS_ENV } = require("./server");

	it("defaults to 60s and parses overrides", () => {
		delete process.env[SHUTDOWN_DRAIN_MS_ENV];
		expect(readShutdownDrainMs()).toBe(60_000);
		process.env[SHUTDOWN_DRAIN_MS_ENV] = "5000";
		expect(readShutdownDrainMs()).toBe(5_000);
		process.env[SHUTDOWN_DRAIN_MS_ENV] = "0";
		expect(readShutdownDrainMs()).toBe(0);
		process.env[SHUTDOWN_DRAIN_MS_ENV] = "nonsense";
		expect(readShutdownDrainMs()).toBe(60_000);
		delete process.env[SHUTDOWN_DRAIN_MS_ENV];
	});

	it("rejects numeric prefixes and clamps oversized values", () => {
		const { MAX_SHUTDOWN_DRAIN_MS } = require("./server");
		// parseInt would read "1abc" as a 1ms drain; treat it as invalid.
		process.env[SHUTDOWN_DRAIN_MS_ENV] = "1abc";
		expect(readShutdownDrainMs()).toBe(60_000);
		// Values beyond the clamp would overflow setTimeout's 32-bit delay and
		// make the watchdog fire immediately.
		process.env[SHUTDOWN_DRAIN_MS_ENV] = "99999999999";
		expect(readShutdownDrainMs()).toBe(MAX_SHUTDOWN_DRAIN_MS);
		// Beyond MAX_SAFE_INTEGER must still clamp, not fall back to 60s.
		process.env[SHUTDOWN_DRAIN_MS_ENV] = "9007199254740992";
		expect(readShutdownDrainMs()).toBe(MAX_SHUTDOWN_DRAIN_MS);
		delete process.env[SHUTDOWN_DRAIN_MS_ENV];
	});
});

describe("trackStreamForShutdown", () => {
	const { trackStreamForShutdown, abortInflightStreams } = require("./server");

	const endlessResponse = () =>
		new Response(
			new ReadableStream<Uint8Array>({
				async pull(controller) {
					controller.enqueue(new TextEncoder().encode("tick\n"));
					await new Promise((r) => setTimeout(r, 20));
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		);

	it("errors tracked never-ending streams on abort", async () => {
		const wrapped = trackStreamForShutdown(endlessResponse());
		const reader = wrapped.body?.getReader();
		if (!reader) throw new Error("wrapped response lost its body");
		await reader.read(); // stream is live
		const first = abortInflightStreams();
		expect(first.aborted).toBe(1);
		await first.settled;
		await expect(
			(async () => {
				while (true) {
					const { done } = await reader.read();
					if (done) break;
				}
			})(),
		).rejects.toThrow(/drain deadline/);
		// Registry is drained; a second sweep has nothing to abort.
		const second = abortInflightStreams();
		expect(second.aborted).toBe(0);
		await second.settled;
	});

	it("unregisters streams that complete normally", async () => {
		const wrapped = trackStreamForShutdown(
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("done"));
						controller.close();
					},
				}),
			),
		);
		expect(await wrapped.text()).toBe("done");
		const result = abortInflightStreams();
		expect(result.aborted).toBe(0);
		await result.settled;
	});

	it("passes non-stream responses through untouched", () => {
		const plain = new Response(null, { status: 204 });
		expect(trackStreamForShutdown(plain)).toBe(plain);
	});

	it("resolves abort settlements after source cancellation, not a fixed sleep", async () => {
		let cancelResolved = false;
		const delayedCancelResponse = () =>
			new Response(
				new ReadableStream<Uint8Array>({
					async pull(controller) {
						controller.enqueue(new TextEncoder().encode("tick\n"));
						await new Promise((r) => setTimeout(r, 20));
					},
					async cancel() {
						await new Promise((r) => setTimeout(r, 30));
						cancelResolved = true;
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);

		const wrapped = trackStreamForShutdown(delayedCancelResponse());
		const reader = wrapped.body?.getReader();
		if (!reader) throw new Error("wrapped response lost its body");
		await reader.read();
		const { aborted, settled } = abortInflightStreams();
		expect(aborted).toBe(1);
		expect(cancelResolved).toBe(false);
		await settled;
		expect(cancelResolved).toBe(true);
		reader.cancel().catch(() => {});
	});
});

// Structural guard: assert that startServer() actually invokes
// bootstrapMinimaxUsagePolling in its source. This is the negative control
// for PR #347 — the previous unit-test guard only failed when the EXPORTED
// HELPER was removed, not when the call site was deleted. The realistic
// regression is someone removing the inline bootstrap block in startServer()
// while the helper still sits in the module unused. With this guard, the
// test goes RED the moment the call site disappears, even if the helper
// stays intact.
//
// Why this is structural and not behavioral: startServer() is a full
// process lifecycle (DB init, network bind, signal handlers, dashboard
// wiring, TLS). It is not realistic to invoke it in a unit test without
// dragging in the whole runtime, so this test reads the source file off
// disk and verifies the invocation is present inside startServer()'s body.
// Brittle to renames of either `startServer` or `bootstrapMinimaxUsagePolling`,
// which is by design — if either name changes, the engineer must update
// this guard and confirm the wiring is still in place.
describe("startServer() wiring guards", () => {
	function readStartServerBody(): string {
		const src = readFileSync(join(import.meta.dir, "server.ts"), "utf8");
		const match = src.match(
			/export\s+default\s+async\s+function\s+startServer\b/,
		);
		if (!match || match.index === undefined) {
			throw new Error(
				"startServer default export not found in server.ts — update the wiring guard string",
			);
		}
		// startServer's signature is `startServer(options?: { ... }) {`.
		// Skip past the parameter list by tracking paren depth so we don't
		// latch onto the inline type-literal `{` that opens `options?:`.
		let parenDepth = 0;
		let pastParens = -1;
		for (let i = match.index; i < src.length; i++) {
			const ch = src[i];
			if (ch === "(") parenDepth++;
			else if (ch === ")") {
				parenDepth--;
				if (parenDepth === 0) {
					pastParens = i;
					break;
				}
			}
		}
		if (pastParens < 0) {
			throw new Error("startServer parameter list never closed");
		}
		const openIdx = src.indexOf("{", pastParens);
		if (openIdx < 0) {
			throw new Error("startServer body opening brace not found");
		}
		// Balance braces to find the matching close. Template strings,
		// regex literals, and comments can carry unbalanced braces, but
		// server.ts is well-formed enough that a depth counter is reliable
		// for this function — it does not contain raw `{` inside a template
		// that would fool the simple counter.
		let depth = 0;
		for (let i = openIdx; i < src.length; i++) {
			const ch = src[i];
			if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					return src.slice(openIdx, i + 1);
				}
			}
		}
		throw new Error("startServer body closing brace not found");
	}

	// The regression we are guarding: PR #347 shipped a working fetcher and
	// a working helper, but the inline bootstrap block in startServer() —
	// the actual production wiring — was the thing missing test coverage.
	// Removing that block (lines ~1670-1688 in server.ts) and keeping the
	// helper exported would not have failed the unit tests in this file
	// before this guard landed. With this guard, deleting that block while
	// leaving the helper intact goes RED.
	it("invokes bootstrapMinimaxUsagePolling inside startServer()", () => {
		const body = readStartServerBody();
		// Match an actual call: `<identifier> (`. Just matching the bare
		// identifier would also pass if someone left a stale comment naming
		// the helper, so we require the opening paren.
		expect(body).toMatch(/bootstrapMinimaxUsagePolling\s*\(/);
	});

	it("passes accounts, usageCache, and the configured poll interval to bootstrapMinimaxUsagePolling", () => {
		const body = readStartServerBody();
		// Check that the call site carries the same arguments the surrounding
		// zai/kilo blocks pass. This catches the regression where someone
		// replaces the full call with a stub like `bootstrapMinimaxUsagePolling()`
		// that compiles and lints but never actually wires the cache.
		//
		// The naive non-greedy `\(([\s\S]*?)\)` stops at the FIRST closing
		// paren, which belongs to the nested `config.getUsagePollIntervalMs()`
		// call, silently truncating the argument list before dbOps/logger. Find
		// the call site's opening paren and balance depth manually instead.
		const callStart = body.search(/bootstrapMinimaxUsagePolling\s*\(/);
		expect(callStart).toBeGreaterThanOrEqual(0);
		const openIdx = body.indexOf("(", callStart);
		let depth = 0;
		let closeIdx = -1;
		for (let i = openIdx; i < body.length; i++) {
			if (body[i] === "(") depth++;
			else if (body[i] === ")") {
				depth--;
				if (depth === 0) {
					closeIdx = i;
					break;
				}
			}
		}
		expect(closeIdx).toBeGreaterThan(openIdx);
		const args = body.slice(openIdx + 1, closeIdx);
		// Split on top-level commas only, so `config.getUsagePollIntervalMs()`
		// stays one argument instead of being split on a comma that doesn't
		// exist inside it (defensive — there is none today, but this keeps the
		// guard correct if that call ever takes an argument).
		const argList: string[] = [];
		let argDepth = 0;
		let current = "";
		for (const ch of args) {
			if (ch === "(") argDepth++;
			if (ch === ")") argDepth--;
			if (ch === "," && argDepth === 0) {
				argList.push(current.trim());
				current = "";
			} else {
				current += ch;
			}
		}
		if (current.trim()) argList.push(current.trim());
		expect(argList.length).toBe(5);
		// First two arguments must be the live runtime objects, not the
		// string literals "accounts" / "usageCache".
		expect(argList[0]).toBe("accounts");
		expect(argList[1]).toBe("usageCache");
		// Third argument must flow through the configured poll interval —
		// i.e. not a hardcoded numeric literal.
		expect(argList[2]).not.toMatch(/^\d+$/);
		// Fourth argument must be the live dbOps instance, used to build the
		// onSnapshot recorder — not a stub or a string literal.
		expect(argList[3]).toBe("dbOps");
		// Fifth argument is the logger, forwarded for per-account "no API key"
		// warnings — not omitted or a string literal.
		expect(argList[4]).toBe("log");
	});

	// Same structural guard, for the two PR #487 wiring points. The reviewer
	// finding on that PR was that the factory tests and the helper tests can
	// all stay green while the call sites in startServer() are deleted — which
	// is precisely how the original OpenRouter gap shipped (a passing fetcher
	// test plus no server-side registration). These guards go RED the moment
	// either invocation leaves startServer(), even with every helper intact.
	it("registers the usage-polling restarter via createUsagePollingRestarter inside startServer()", () => {
		const body = readStartServerBody();
		expect(body).toMatch(/registerPollingRestarter\s*\(/);
		// Require the factory call, not just the register call: passing a bare
		// inline arrow here would compile while bypassing the tested factory.
		expect(body).toMatch(/createUsagePollingRestarter\s*\(/);
	});

	it("bootstraps API-key provider polling via startApiKeyUsagePolling inside startServer()", () => {
		const body = readStartServerBody();
		// Without this, an OpenRouter account present at boot is never polled
		// until something else registers it — the exact reported symptom.
		expect(body).toMatch(/startApiKeyUsagePolling\s*\(/);
		// The boot loop must iterate the shared provider list rather than
		// hardcoding a single provider, or adding a provider to the list would
		// silently not take effect at boot.
		expect(body).toMatch(/API_KEY_USAGE_POLLING_PROVIDERS/);
	});

	// /api/debug/* leaks heap snapshots; the socket-peer check must live in the
	// fetch handler itself, ahead of auth/SPA, or non-loopback callers reach the
	// admin-key gate first and the SPA catch-all can shadow the path.
	it("gates /api/debug/* on the socket peer inside the fetch handler", () => {
		const body = readStartServerBody();
		expect(body).toMatch(/url\.pathname\s*===\s*"\/api\/debug"/);
		expect(body).toMatch(/url\.pathname\.startsWith\("\/api\/debug\/"\)/);
		expect(body).toMatch(/requestIP\s*\(\s*req\s*\)/);
		expect(body).toMatch(/isDebugAccessAllowed\s*\(/);
		expect(body).toMatch(/CCFLARE_DEBUG_ALLOW_LAN/);
		// The check must precede the API router and the proxy fallback.
		const guardIdx = body.indexOf("isDebugAccessAllowed");
		expect(guardIdx).toBeGreaterThanOrEqual(0);
		expect(guardIdx).toBeLessThan(body.indexOf("apiRouter.handleRequest"));
		// Client headers must never feed the decision.
		expect(body).not.toMatch(/x-forwarded-for|x-real-ip/i);
	});
});

describe("createRefreshBackedTokenProvider", () => {
	function makePollingAccount(overrides: Partial<Account> = {}): Account {
		return {
			id: "acc-1",
			name: "Paused Codex",
			provider: "codex",
			access_token: "stale-at",
			refresh_token: "stale-rt",
			expires_at: 1,
			paused: true,
			...overrides,
		} as unknown as Account;
	}

	it("never touches the persisted pause state of a paused account", async () => {
		// The old wrapper called resumeAccount() + pauseAccount() around the
		// refresh, and pauseAccount defaults reason="manual", which erased an
		// automatic pause reason and blocked auto-resume.
		const calls: string[] = [];
		const account = makePollingAccount();
		const provider = createRefreshBackedTokenProvider(account, {
			getAccount: async (accountId) => {
				calls.push(`getAccount:${accountId}`);
				return makePollingAccount({ paused: true });
			},
			getValidAccessToken: async () => {
				calls.push("getValidAccessToken");
				return "fresh-token";
			},
		});

		expect(await provider()).toBe("fresh-token");
		expect(calls).toEqual(["getAccount:acc-1", "getValidAccessToken"]);
		expect(account.paused).toBe(true);
	});

	it("syncs rotated tokens from the database before refreshing", async () => {
		const account = makePollingAccount();
		let seen: Account | null = null;
		const provider = createRefreshBackedTokenProvider(account, {
			getAccount: async () =>
				makePollingAccount({
					access_token: "rotated-at",
					refresh_token: "rotated-rt",
					expires_at: 99,
				}),
			getValidAccessToken: async (acc) => {
				seen = acc;
				return acc.access_token ?? "";
			},
		});

		expect(await provider()).toBe("rotated-at");
		expect(seen).toBe(account);
		expect(account.refresh_token).toBe("rotated-rt");
		expect(account.expires_at).toBe(99);
	});

	it("falls through to the in-memory account when the row is gone", async () => {
		const account = makePollingAccount({ access_token: "in-memory" });
		const provider = createRefreshBackedTokenProvider(account, {
			getAccount: async () => null,
			getValidAccessToken: async (acc) => acc.access_token ?? "",
		});

		expect(await provider()).toBe("in-memory");
		expect(account.access_token).toBe("in-memory");
	});

	it("propagates a database failure instead of swallowing it", async () => {
		let tokenCalls = 0;
		const provider = createRefreshBackedTokenProvider(makePollingAccount(), {
			getAccount: async () => {
				throw new Error("db offline");
			},
			getValidAccessToken: async () => {
				tokenCalls += 1;
				return "never";
			},
		});

		await expect(provider()).rejects.toThrow("db offline");
		expect(tokenCalls).toBe(0);
	});
});

describe("applyUsagePauseThresholds", () => {
	const logger = new Logger("test");

	/**
	 * A DatabaseOperations stand-in that serves one account row and records the
	 * pause/resume calls made against it.
	 */
	function makeDbOps(account: Partial<Account> | null) {
		const paused: Array<{ accountId: string; reason: string }> = [];
		const resumed: string[] = [];
		const dbOps = {
			getAccount: async () =>
				account === null
					? null
					: ({
							id: "acc-1",
							name: "Primary",
							provider: "anthropic",
							paused: false,
							pause_reason: null,
							usage_pause_five_hour_threshold: null,
							usage_pause_weekly_threshold: null,
							usage_pause_five_hour_enabled: false,
							usage_pause_weekly_enabled: false,
							...account,
						} as Account),
			pauseAccountForUsageThreshold: async (
				accountId: string,
				reason: string,
			) => {
				paused.push({ accountId, reason });
			},
			resumeAccountFromUsageThreshold: async (
				accountId: string,
				reason: string,
			) => {
				resumed.push(`${accountId}:${reason}`);
			},
			pauseAccount: async () => {
				throw new Error("must use the guarded pause write");
			},
			resumeAccount: async () => {
				throw new Error("must use the guarded resume write");
			},
		} as unknown as DatabaseOperations;
		return { dbOps, paused, resumed };
	}

	it("pauses the account once a configured window reaches its threshold", async () => {
		const { dbOps, paused, resumed } = makeDbOps({
			usage_pause_five_hour_threshold: 80,
			usage_pause_five_hour_enabled: true,
		});

		await applyUsagePauseThresholds(
			"acc-1",
			{ five_hour: { utilization: 84, resets_at: null } },
			dbOps,
			logger,
		);

		expect(paused).toStrictEqual([
			{ accountId: "acc-1", reason: "usage_threshold" },
		]);
		expect(resumed).toStrictEqual([]);
	});

	it("leaves an account with no thresholds alone", async () => {
		const { dbOps, paused, resumed } = makeDbOps({});

		await applyUsagePauseThresholds(
			"acc-1",
			{ five_hour: { utilization: 99, resets_at: null } },
			dbOps,
			logger,
		);

		expect(paused).toStrictEqual([]);
		expect(resumed).toStrictEqual([]);
	});

	it("resumes an account it paused once the window has rolled over", async () => {
		const { dbOps, paused, resumed } = makeDbOps({
			usage_pause_five_hour_threshold: 80,
			usage_pause_five_hour_enabled: true,
			paused: true,
			pause_reason: "usage_threshold",
		});

		await applyUsagePauseThresholds(
			"acc-1",
			{ five_hour: { utilization: 0, resets_at: null } },
			dbOps,
			logger,
		);

		expect(resumed).toStrictEqual(["acc-1:usage_threshold"]);
		expect(paused).toStrictEqual([]);
	});

	it("does not resume an account someone paused by hand", async () => {
		const { dbOps, resumed } = makeDbOps({
			usage_pause_five_hour_threshold: 80,
			usage_pause_five_hour_enabled: true,
			paused: true,
			pause_reason: "manual",
		});

		await applyUsagePauseThresholds(
			"acc-1",
			{ five_hour: { utilization: 0, resets_at: null } },
			dbOps,
			logger,
		);

		expect(resumed).toStrictEqual([]);
	});

	it("reads thresholds from the database, not from the cached poller row", async () => {
		const { dbOps, paused } = makeDbOps({
			usage_pause_weekly_threshold: 50,
			usage_pause_weekly_enabled: true,
		});

		await applyUsagePauseThresholds(
			"acc-1",
			{ limits: [{ kind: "weekly_all", percent: 61, resets_at: null }] },
			dbOps,
			logger,
		);

		expect(paused).toStrictEqual([
			{ accountId: "acc-1", reason: "usage_threshold" },
		]);
	});

	it("swallows database failures so the snapshot path keeps working", async () => {
		const dbOps = {
			getAccount: async () => {
				throw new Error("db offline");
			},
		} as unknown as DatabaseOperations;

		expect(
			applyUsagePauseThresholds("acc-1", {}, dbOps, logger),
		).resolves.toBeUndefined();
	});

	it("does nothing for an account that no longer exists", async () => {
		const { dbOps, paused, resumed } = makeDbOps(null);

		await applyUsagePauseThresholds(
			"acc-gone",
			{ five_hour: { utilization: 99, resets_at: null } },
			dbOps,
			logger,
		);

		expect(paused).toStrictEqual([]);
		expect(resumed).toStrictEqual([]);
	});

	// Regression: readUsageUtilization needs the account's provider to parse
	// zai/nanogpt-shaped payloads. Without threading account.provider through,
	// this zai payload would be read with the Anthropic-shaped parser, get
	// null for both windows, and never trigger a pause — even though the
	// zai-shaped percentage is well above the configured threshold.
	it("passes account.provider through so provider-shaped payloads (zai) are parsed", async () => {
		const { dbOps, paused, resumed } = makeDbOps({
			provider: "zai",
			usage_pause_five_hour_threshold: 90,
			usage_pause_five_hour_enabled: true,
		});

		await applyUsagePauseThresholds(
			"acc-1",
			{ tokens_limit: { percentage: 95 }, tokens_limit_weekly: null },
			dbOps,
			logger,
		);

		expect(paused).toStrictEqual([
			{ accountId: "acc-1", reason: "usage_threshold" },
		]);
		expect(resumed).toStrictEqual([]);
	});
});

describe("applyUsagePauseThresholds — switched-off windows", () => {
	const logger = new Logger("test");

	it("does not pause on a percentage whose window is switched off", async () => {
		const paused: Array<{ accountId: string; reason: string }> = [];
		const dbOps = {
			getAccount: async () =>
				({
					id: "acc-1",
					name: "Primary",
					provider: "anthropic",
					paused: false,
					pause_reason: null,
					// The number is remembered, but the window is off.
					usage_pause_five_hour_threshold: 10,
					usage_pause_five_hour_enabled: false,
					usage_pause_weekly_threshold: null,
					usage_pause_weekly_enabled: false,
				}) as unknown as Account,
			pauseAccountForUsageThreshold: async (
				accountId: string,
				reason: string,
			) => {
				paused.push({ accountId, reason });
			},
		} as unknown as DatabaseOperations;

		await applyUsagePauseThresholds(
			"acc-1",
			{ five_hour: { utilization: 99, resets_at: null } },
			dbOps,
			logger,
		);

		expect(paused).toStrictEqual([]);
	});
});

// shouldRunVacuumCatchUp() moved to ./vacuum-scheduler.test.ts alongside the
// module it now lives in (internal-5).

describe("isApiKeyUsagePollingProvider", () => {
	it("accepts every API-key usage-polling provider", () => {
		expect(isApiKeyUsagePollingProvider("kilo")).toBe(true);
		expect(isApiKeyUsagePollingProvider("openrouter")).toBe(true);
		expect(isApiKeyUsagePollingProvider("nanogpt")).toBe(true);
		expect(isApiKeyUsagePollingProvider("zai")).toBe(true);
		expect(isApiKeyUsagePollingProvider("minimax")).toBe(true);
		expect(isApiKeyUsagePollingProvider("tokenharbor")).toBe(true);
	});

	it("rejects refresh-backed providers and everything that is not a provider", () => {
		// anthropic/codex/xai are refresh-backed: their accounts carry
		// access/refresh tokens, not an api_key, and the restarter handles them
		// on the other branch.
		expect(isApiKeyUsagePollingProvider("anthropic")).toBe(false);
		expect(isApiKeyUsagePollingProvider("codex")).toBe(false);
		expect(isApiKeyUsagePollingProvider("xai")).toBe(false);
		expect(isApiKeyUsagePollingProvider("qwen")).toBe(false);
		expect(isApiKeyUsagePollingProvider("alibaba-coding-plan")).toBe(false);
		expect(isApiKeyUsagePollingProvider(null)).toBe(false);
		expect(isApiKeyUsagePollingProvider(undefined)).toBe(false);
		expect(isApiKeyUsagePollingProvider("")).toBe(false);
	});
});

// Shared wiring for API-key providers (Kilo, OpenRouter, NanoGPT, Zai). The
// boot bootstrap loop in startServer() and the runtime polling restarter both
// call this, so these tests pin the per-provider positional contract of
// startPolling — the one thing that silently regresses if the helper is
// rewritten without matching the original inline blocks.
describe("startApiKeyUsagePolling", () => {
	function makeAccount(
		overrides: Partial<{
			id: string;
			name: string;
			provider: string;
			api_key: string | null;
			custom_endpoint: string | null;
		}> = {},
	) {
		return {
			id: "acc-1",
			name: "api-key-account-1",
			provider: "openrouter",
			api_key: "test-key",
			custom_endpoint: null,
			...overrides,
		} as unknown as Parameters<typeof startApiKeyUsagePolling>[0];
	}

	function makeRegistrar() {
		const startPolling = mock(
			(
				_accountId: string,
				_tokenProvider: () => Promise<string>,
				_provider: string,
				_intervalMs: number,
				..._rest: unknown[]
			) => {},
		);
		return {
			registrar: { startPolling } as unknown as UsageCacheRegistrar,
			startPolling,
		};
	}

	function makeDbOps(): DatabaseOperations {
		return {
			recordUsageSnapshot: async () => {},
			getAccount: async () => null,
			resetAccountSession: async () => {},
		} as unknown as DatabaseOperations;
	}

	it("does not register polling for a refresh-backed provider", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = startApiKeyUsagePolling(
			makeAccount({ provider: "anthropic", api_key: null }),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(false);
		expect(startPolling).toHaveBeenCalledTimes(0);
	});

	it("does not register polling when the account has no API key", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = startApiKeyUsagePolling(
			makeAccount({ provider: "openrouter", api_key: null }),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(false);
		expect(startPolling).toHaveBeenCalledTimes(0);
	});

	it("registers OpenRouter polling without an onSnapshot callback", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = startApiKeyUsagePolling(
			makeAccount({ id: "or-1", name: "openrouter-1", provider: "openrouter" }),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(true);
		expect(startPolling).toHaveBeenCalledTimes(1);
		const call = startPolling.mock.calls[0];
		expect(call?.[0]).toBe("or-1");
		expect(call?.[2]).toBe("openrouter");
		expect(call?.[3]).toBe(30_000);
		// OpenRouter is a credit-balance provider: the balance comes from its own
		// key endpoint, so there is no window history to snapshot. Arg 9
		// (onSnapshot) must stay undefined or the dashboard would fill with
		// meaningless rows.
		expect(call?.[8]).toBeUndefined();
	});

	it("registers Kilo polling without an onSnapshot callback", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = startApiKeyUsagePolling(
			makeAccount({ id: "kilo-1", name: "kilo-1", provider: "kilo" }),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(true);
		expect(startPolling).toHaveBeenCalledTimes(1);
		const call = startPolling.mock.calls[0];
		expect(call?.[0]).toBe("kilo-1");
		expect(call?.[2]).toBe("kilo");
		expect(call?.[3]).toBe(30_000);
		expect(call?.[8]).toBeUndefined();
	});

	it("passes NanoGPT's custom endpoint (arg 5) and records snapshots (arg 9)", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = startApiKeyUsagePolling(
			makeAccount({
				id: "ng-1",
				name: "nanogpt-1",
				provider: "nanogpt",
				custom_endpoint: "https://nano-gpt.example/api",
			}),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(true);
		const call = startPolling.mock.calls[0];
		expect(call?.[2]).toBe("nanogpt");
		// NanoGPT's usage endpoint is relative to the account's custom endpoint.
		expect(call?.[4]).toBe("https://nano-gpt.example/api");
		expect(typeof call?.[8]).toBe("function");
	});

	it("passes TokenHarbor its custom endpoint and an onSnapshot but no window reset", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = startApiKeyUsagePolling(
			makeAccount({
				id: "th-1",
				name: "tokenharbor-1",
				provider: "tokenharbor",
				custom_endpoint: "https://tokenharbor.ai",
			}),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(true);
		const call = startPolling.mock.calls[0];
		expect(call?.[2]).toBe("tokenharbor");
		// TokenHarbor's usage endpoint is relative to the account's endpoint.
		expect(call?.[4]).toBe("https://tokenharbor.ai");
		// Both allowances share one 7-day window, so no session reset callback.
		expect(call?.[5]).toBeUndefined();
		expect(typeof call?.[8]).toBe("function");
	});

	it("passes Zai an onWindowReset (arg 6) and an onSnapshot (arg 9)", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = startApiKeyUsagePolling(
			makeAccount({ id: "zai-1", name: "zai-1", provider: "zai" }),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(true);
		const call = startPolling.mock.calls[0];
		expect(call?.[2]).toBe("zai");
		// Zai resets its session when the quota window rolls over, and records
		// snapshots so applyUsagePauseThresholds can act on them.
		expect(typeof call?.[5]).toBe("function");
		expect(typeof call?.[8]).toBe("function");
	});

	it("the registered token provider returns the account's API key", async () => {
		const { registrar, startPolling } = makeRegistrar();
		startApiKeyUsagePolling(
			makeAccount({ provider: "openrouter", api_key: "secret-key" }),
			registrar,
			30_000,
			makeDbOps(),
		);

		const tokenProvider = startPolling.mock.calls[0]?.[1];
		expect(await tokenProvider()).toBe("secret-key");
	});

	it("delegates Minimax to the Minimax wiring, registering exactly once", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = startApiKeyUsagePolling(
			makeAccount({ id: "mm-1", name: "minimax-1", provider: "minimax" }),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(true);
		expect(startPolling).toHaveBeenCalledTimes(1);
		const call = startPolling.mock.calls[0];
		expect(call?.[0]).toBe("mm-1");
		expect(call?.[2]).toBe("minimax");
		expect(typeof call?.[8]).toBe("function");
	});

	it("registers OpenCode Go polling with snapshots but no window-reset callback", () => {
		const { registrar, startPolling } = makeRegistrar();
		const result = startApiKeyUsagePolling(
			makeAccount({
				id: "oc-1",
				name: "opencode-go-1",
				provider: "opencode-go",
			}),
			registrar,
			30_000,
			makeDbOps(),
		);

		expect(result).toBe(true);
		expect(startPolling).toHaveBeenCalledTimes(1);
		const call = startPolling.mock.calls[0];
		expect(call?.[0]).toBe("oc-1");
		expect(call?.[2]).toBe("opencode-go");
		expect(call?.[3]).toBe(30_000);
		expect(call?.[4]).toBeUndefined();
		// Go has no session stickiness, so no onWindowReset (arg 6); snapshots
		// (arg 9) are recorded so usage history and pause thresholds work.
		expect(call?.[5]).toBeUndefined();
		expect(typeof call?.[8]).toBe("function");
	});
});

// The regression these tests exist for: the `registerPollingRestarter` callback
// is the ONLY path that registers polling for an account added at runtime, and
// it used to be an inline closure inside startServer() that no test could reach.
// PR #487 shipped with OpenRouter never polled — the helpers below it were all
// individually tested and green, but nothing ran the wiring that calls them.
// These tests drive the real callback returned by createUsagePollingRestarter,
// so deleting the API-key branch inside it goes RED.
describe("createUsagePollingRestarter", () => {
	const INTERVAL_MS = 90_000;

	function makeAccount(overrides: Partial<Account> = {}): Account {
		return {
			id: "acc-1",
			name: "account-1",
			provider: "openrouter",
			api_key: "sk-test",
			access_token: null,
			refresh_token: null,
			custom_endpoint: null,
			...overrides,
		} as unknown as Account;
	}

	function makeHarness(account: Account | null) {
		const startPolling = mock((..._args: unknown[]) => {});
		const stopPolling = mock((_accountId: string) => {});
		const startRefreshBackedPolling = mock(
			(_account: Account, _intervalMs: number) => {},
		);
		// A mock logger keeps the callback's log lines out of the test output and
		// lets a case assert on the level chosen (info vs debug vs warn) if needed.
		const log = {
			info: mock((..._args: unknown[]) => {}),
			warn: mock((..._args: unknown[]) => {}),
			debug: mock((..._args: unknown[]) => {}),
		};
		const dbOps = {
			getAccount: async () => account,
			recordUsageSnapshot: async () => {},
			resetAccountSession: async () => {},
		} as unknown as DatabaseOperations;
		const restarter = createUsagePollingRestarter({
			serverId: "server-8081",
			dbOps,
			usageCache: {
				startPolling,
				stopPolling,
			} as unknown as UsagePollingRestarterDeps["usageCache"],
			startRefreshBackedPolling,
			intervalMs: INTERVAL_MS,
			log: log as unknown as Logger,
		});
		return {
			restarter,
			startPolling,
			stopPolling,
			startRefreshBackedPolling,
			log,
		};
	}

	it("registers polling for a runtime-added OpenRouter account (PR #487 regression)", async () => {
		const account = makeAccount({
			id: "or-1",
			name: "openrouter-1",
			provider: "openrouter",
			api_key: "sk-test",
		});
		const { restarter, startPolling } = makeHarness(account);

		const result = await restarter("or-1");

		expect(result).toBe(true);
		expect(startPolling).toHaveBeenCalledTimes(1);
		const call = startPolling.mock.calls[0];
		expect(call?.[0]).toBe("or-1");
		expect(call?.[2]).toBe("openrouter");
		expect(call?.[3]).toBe(INTERVAL_MS);
		const tokenProvider = call?.[1] as () => Promise<string>;
		expect(await tokenProvider()).toBe("sk-test");
	});

	it("registers polling for a runtime-added Kilo account", async () => {
		const account = makeAccount({
			id: "kilo-1",
			name: "kilo-1",
			provider: "kilo",
			api_key: "kilo-key",
		});
		const { restarter, startPolling } = makeHarness(account);

		const result = await restarter("kilo-1");

		expect(result).toBe(true);
		expect(startPolling).toHaveBeenCalledTimes(1);
		const call = startPolling.mock.calls[0];
		expect(call?.[0]).toBe("kilo-1");
		expect(call?.[2]).toBe("kilo");
		const tokenProvider = call?.[1] as () => Promise<string>;
		expect(await tokenProvider()).toBe("kilo-key");
	});

	it("returns false and registers nothing when an API-key account has no key", async () => {
		const account = makeAccount({
			id: "or-2",
			name: "openrouter-2",
			provider: "openrouter",
			api_key: null,
		});
		const { restarter, startPolling } = makeHarness(account);

		const result = await restarter("or-2");

		expect(result).toBe(false);
		expect(startPolling).toHaveBeenCalledTimes(0);
	});

	it("starts refresh-backed polling for an anthropic account with a token", async () => {
		const account = makeAccount({
			id: "an-1",
			name: "primary",
			provider: "anthropic",
			api_key: null,
			access_token: "access-token",
		});
		const { restarter, stopPolling, startRefreshBackedPolling } =
			makeHarness(account);

		const result = await restarter("an-1");

		expect(result).toBe(true);
		// The refresh-backed path stops any stale poller first, then hands the
		// account to startUsagePollingWithRefresh via the injected starter.
		expect(stopPolling).toHaveBeenCalledWith("an-1");
		expect(startRefreshBackedPolling).toHaveBeenCalledTimes(1);
		expect(startRefreshBackedPolling.mock.calls[0]?.[0]).toBe(account);
		expect(startRefreshBackedPolling.mock.calls[0]?.[1]).toBe(INTERVAL_MS);
	});

	it("returns false for a non-pollable provider (qwen)", async () => {
		const account = makeAccount({
			id: "qw-1",
			name: "qwen-1",
			provider: "qwen",
			api_key: "sk-qwen",
		});
		const { restarter, startPolling, startRefreshBackedPolling } =
			makeHarness(account);

		const result = await restarter("qw-1");

		expect(result).toBe(false);
		expect(startPolling).toHaveBeenCalledTimes(0);
		expect(startRefreshBackedPolling).toHaveBeenCalledTimes(0);
	});

	it("returns false for an unknown account", async () => {
		const { restarter, startPolling, startRefreshBackedPolling, log } =
			makeHarness(null);

		const result = await restarter("missing-1");

		expect(result).toBe(false);
		expect(startPolling).toHaveBeenCalledTimes(0);
		expect(startRefreshBackedPolling).toHaveBeenCalledTimes(0);
		expect(log.warn).toHaveBeenCalledTimes(1);
	});

	it("returns false for a refresh-backed account with no tokens", async () => {
		const account = makeAccount({
			id: "an-2",
			name: "no-tokens",
			provider: "anthropic",
			api_key: null,
			access_token: null,
			refresh_token: null,
		});
		const { restarter, startRefreshBackedPolling, stopPolling } =
			makeHarness(account);

		const result = await restarter("an-2");

		expect(result).toBe(false);
		expect(startRefreshBackedPolling).toHaveBeenCalledTimes(0);
		// No poller was started, so nothing should have been torn down either.
		expect(stopPolling).toHaveBeenCalledTimes(0);
	});
});
