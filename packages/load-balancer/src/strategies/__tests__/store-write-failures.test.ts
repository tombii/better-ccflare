/**
 * Strategies fire store writes (session reset / auto-unpause resume) without
 * awaiting them because selection runs on the synchronous request path. The
 * production store is async, so a rejected write (PostgreSQL blip, shutdown)
 * used to become an unhandled promise rejection — which exits the process
 * under Bun. These tests pin down that every such write failure is logged at
 * WARN and never escapes as an unhandled rejection.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	LeastUsedStrategy,
	SessionAffinityStrategy,
	SessionDrainSoonestStrategy,
	SessionStrategy,
} from "@better-ccflare/load-balancer";
import { logBus } from "@better-ccflare/logger";
import type {
	Account,
	LoadBalancingStrategy,
	LogEvent,
	RequestMeta,
	StrategyStore,
} from "@better-ccflare/types";

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "a",
		name: "a",
		provider: "anthropic",
		api_key: null,
		refresh_token: "r",
		access_token: "t",
		expires_at: Date.now() + 3_600_000,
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
		peak_hours_pause_enabled: false,
		custom_endpoint: null,
		model_mappings: null,
		cross_region_mode: null,
		model_fallbacks: null,
		billing_type: null,
		pause_reason: null,
		refresh_token_issued_at: null,
		...overrides,
	};
}

/** Production store shape: the writes are async and reject. */
class RejectingStore implements StrategyStore {
	resetAccountSession(): Promise<void> {
		return Promise.reject(new Error("boom"));
	}

	resumeAccount(): Promise<void> {
		return Promise.reject(new Error("boom"));
	}
}

const meta: RequestMeta = {
	id: "req-1",
	headers: new Headers(),
	timestamp: Date.now(),
} as unknown as RequestMeta;

/** Let the rejected promises' .catch handlers (and any unhandledRejection event) run. */
const flushAsync = (): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, 20));

let unhandled: unknown[] = [];
let warnings: LogEvent[] = [];
let onUnhandled: (reason: unknown) => void;
let onLog: (event: LogEvent) => void;

beforeEach(() => {
	unhandled = [];
	warnings = [];
	onUnhandled = (reason) => unhandled.push(reason);
	onLog = (event) => {
		if (event.level === "WARN") warnings.push(event);
	};
	process.on("unhandledRejection", onUnhandled);
	logBus.on("log", onLog);
});

afterEach(() => {
	process.off("unhandledRejection", onUnhandled);
	logBus.off("log", onLog);
});

function initialize(strategy: LoadBalancingStrategy): void {
	strategy.initialize(new RejectingStore());
}

function expectFailureHandled(accountId: string): void {
	expect(unhandled).toEqual([]);
	expect(
		warnings.some(
			(event) =>
				event.msg.includes("boom") && event.msg.toLowerCase().includes("fail"),
		),
	).toBe(true);
	// The warning names the account so operators can tell which write failed.
	expect(warnings.some((event) => event.msg.includes(accountId))).toBe(true);
}

describe("strategy store write failures", () => {
	describe("resetAccountSession", () => {
		it("SessionStrategy logs and swallows a rejected reset", async () => {
			const strategy = new SessionStrategy();
			initialize(strategy);
			const account = makeAccount({
				id: "reset-account",
				name: "reset-account",
			});

			let result: Account[] = [];
			expect(() => {
				result = strategy.select([account], meta);
			}).not.toThrow();
			await flushAsync();

			expect(result[0]).toBe(account);
			expectFailureHandled("reset-account");
		});

		it("SessionDrainSoonestStrategy logs and swallows a rejected reset", async () => {
			const strategy = new SessionDrainSoonestStrategy();
			initialize(strategy);
			const account = makeAccount({
				id: "drain-reset-account",
				name: "drain-reset-account",
			});

			let result: Account[] = [];
			expect(() => {
				result = strategy.select([account], meta);
			}).not.toThrow();
			await flushAsync();

			expect(result[0]).toBe(account);
			expectFailureHandled("drain-reset-account");
		});
	});

	describe("resumeAccount", () => {
		// Every strategy auto-unpauses eligible accounts during select().
		const resumers: Array<[string, () => LoadBalancingStrategy]> = [
			["SessionStrategy", () => new SessionStrategy()],
			["SessionDrainSoonestStrategy", () => new SessionDrainSoonestStrategy()],
			["LeastUsedStrategy", () => new LeastUsedStrategy()],
			["SessionAffinityStrategy", () => new SessionAffinityStrategy()],
		];

		for (const [name, create] of resumers) {
			it(`${name} logs and swallows a rejected resume`, async () => {
				const strategy = create();
				initialize(strategy);
				const account = makeAccount({
					id: "resume-account",
					name: "resume-account",
					paused: true,
					pause_reason: "overage",
					auto_fallback_enabled: true,
					rate_limit_reset: Date.now() - 2_000,
				});

				let result: Account[] = [];
				expect(() => {
					result = strategy.select([account], meta);
				}).not.toThrow();
				await flushAsync();

				expect(result[0]).toBe(account);
				expectFailureHandled("resume-account");
			});
		}
	});
});
