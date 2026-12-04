import { describe, expect, it } from "bun:test";
import { AsyncDbWriter } from "@better-ccflare/database";
import type { Account, HealthResponse } from "@better-ccflare/types";
import { createHealthHandler } from "../health";

describe("health runtime payload", () => {
	it("returns degraded (200) when all accounts are paused, not a dead container", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "paused1", paused: true, rate_limited_until: null },
				{ name: "paused2", paused: true, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as Record<string, unknown>;

		expect(response.status).toBe(200);
		expect(body.status).toBe("degraded");
		expect(body.accounts).toBe(2);
	});

	it("includes runtime health when callbacks are provided", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
				{ name: "acc2", paused: false, rate_limited_until: null },
				{ name: "acc3", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(
			db,
			config,
			() => ({ healthy: true, failureCount: 0, recentDrops: 0, queuedJobs: 2 }),
			() => ({
				state: "healthy",
			}),
		);

		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(response.status).toBe(200);
		expect(body.status).toBe("ok");
		expect(body.accounts).toBe(3);
		expect(body.strategy).toBe("session");
		expect(body.runtime).toBeDefined();
		expect(body.runtime?.asyncWriter).toEqual({
			healthy: true,
			failureCount: 0,
			recentDrops: 0,
			queuedJobs: 2,
		});
		expect(body.runtime?.usageWorker).toEqual({
			state: "healthy",
		});
	});

	// Audit finding 7: drop counters must reach /health even when the usage
	// worker health fn is not wired.
	it("includes asyncWriter drop counters without a usage worker callback", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config, () => ({
			healthy: true,
			failureCount: 0,
			recentDrops: 3,
			queuedJobs: 0,
			metadataQueuedJobs: 0,
			payloadQueuedJobs: 0,
			payloadBytesPending: 0,
			oldestMetadataAgeMs: 0,
			oldestPayloadAgeMs: 0,
			metadataDropped: 7,
			payloadDropped: 2,
			payloadDroppedBytes: 4096,
		}));

		const response = await handler(new URL("http://localhost/health"));
		const body = (await response.json()) as HealthResponse;

		expect(response.status).toBe(200);
		expect(body.runtime?.asyncWriter?.metadataDropped).toBe(7);
		expect(body.runtime?.asyncWriter?.payloadDropped).toBe(2);
		expect(body.runtime?.asyncWriter?.payloadDroppedBytes).toBe(4096);
		expect(body.runtime?.usageWorker).toBeUndefined();
	});

	it("still degrades status to unhealthy when the async writer is unhealthy and no usage worker is wired", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config, () => ({
			healthy: false,
			failureCount: 5,
			recentDrops: 0,
			queuedJobs: 0,
			metadataQueuedJobs: 0,
			payloadQueuedJobs: 0,
			payloadBytesPending: 0,
			oldestMetadataAgeMs: 0,
			oldestPayloadAgeMs: 0,
			metadataDropped: 0,
			payloadDropped: 0,
			payloadDroppedBytes: 0,
		}));

		const response = await handler(new URL("http://localhost/health"));
		const body = (await response.json()) as HealthResponse;

		expect(response.status).toBe(503);
		expect(body.status).toBe("unhealthy");
		expect(body.runtime?.asyncWriter?.healthy).toBe(false);
	});

	it("omits runtime health when callbacks are not provided", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as Record<string, unknown>;

		expect(body).not.toHaveProperty("runtime");
	});

	// #384: retention cleanup silently swallowed failures into a log line with
	// no way to distinguish "healthy" from "dead for weeks". getRetentionStatus
	// surfaces that via runtime.storage.retention, mirroring how
	// getIntegrityStatus surfaces runtime.storage.integrity.
	it("includes runtime.storage.retention with lastSuccessAt when retention succeeded", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const lastSuccessAt = Date.now() - 60_000;
		const handler = createHealthHandler(
			db,
			config,
			undefined,
			undefined,
			undefined,
			undefined,
			() => ({
				lastSuccessAt,
				lastError: null,
				lastErrorAt: null,
			}),
		);

		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.retention).toEqual({
			lastSuccessAt: new Date(lastSuccessAt).toISOString(),
			lastError: null,
			lastErrorAt: null,
		});
	});

	it("includes runtime.storage.retention with lastError when retention failed", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const lastErrorAt = Date.now() - 5_000;
		const handler = createHealthHandler(
			db,
			config,
			undefined,
			undefined,
			undefined,
			undefined,
			() => ({
				lastSuccessAt: null,
				lastError: "statement timeout",
				lastErrorAt,
			}),
		);

		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.retention).toEqual({
			lastSuccessAt: null,
			lastError: "statement timeout",
			lastErrorAt: new Date(lastErrorAt).toISOString(),
		});
	});

	it("omits runtime.storage.retention when getRetentionStatus is not provided", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.retention).toBeUndefined();
	});

	// Same telemetry gap as retention above, for the adaptive incremental-vacuum
	// backstop: surfaces runtime.storage.vacuum, mirroring runtime.storage.retention
	// and runtime.storage.integrity.
	it("includes runtime.storage.vacuum with reclaim stats when the vacuum ran", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const lastRunAt = Date.now() - 30_000;
		const handler = createHealthHandler(
			db,
			config,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			() => ({
				enabled: true,
				supported: true,
				lastRunAt,
				lastReclaimedPages: 65536,
				lastChunks: 4,
				freelistPages: 12000,
				freelistRatio: 0.12,
				consecutiveBusySkips: 0,
				escalated: false,
				lastError: null,
				catchUpBusySkips: 3,
				catchUpBusySkipsTotal: 17,
			}),
		);

		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.vacuum).toEqual({
			enabled: true,
			supported: true,
			lastRunAt: new Date(lastRunAt).toISOString(),
			lastReclaimedPages: 65536,
			lastChunks: 4,
			freelistPages: 12000,
			freelistRatio: 0.12,
			consecutiveBusySkips: 0,
			escalated: false,
			lastError: null,
			catchUpBusySkips: 3,
			catchUpBusySkipsTotal: 17,
		});
	});

	it("includes runtime.storage.vacuum.lastError when the most recent reclaim attempt failed", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const lastRunAt = Date.now() - 1_000;
		const handler = createHealthHandler(
			db,
			config,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			() => ({
				enabled: true,
				supported: true,
				lastRunAt,
				lastReclaimedPages: 0,
				lastChunks: 1,
				freelistPages: 5000,
				freelistRatio: 0.05,
				consecutiveBusySkips: 0,
				escalated: false,
				lastError: "incremental-vacuum worker timed out after 120000ms",
				catchUpBusySkips: 0,
				catchUpBusySkipsTotal: 0,
			}),
		);

		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.vacuum?.lastError).toBe(
			"incremental-vacuum worker timed out after 120000ms",
		);
	});

	// internal-4: PostgreSQL has no freelist or incremental_vacuum concept —
	// supported: false must be surfaced distinctly from enabled: false (an
	// operator-switch skip), so /health never implies reclaim could run.
	it("reports runtime.storage.vacuum.supported=false on an unsupported backend", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(
			db,
			config,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			() => ({
				enabled: false,
				supported: false,
				lastRunAt: null,
				lastReclaimedPages: 0,
				lastChunks: 0,
				freelistPages: 0,
				freelistRatio: 0,
				consecutiveBusySkips: 0,
				escalated: false,
				lastError: null,
				catchUpBusySkips: 0,
				catchUpBusySkipsTotal: 0,
			}),
		);

		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.vacuum?.supported).toBe(false);
		expect(body.runtime?.storage?.vacuum?.enabled).toBe(false);
	});

	it("reports runtime.storage.vacuum with enabled=false and lastRunAt when disabled by the operator switch", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(
			db,
			config,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			() => ({
				enabled: false,
				supported: true,
				lastRunAt: null,
				lastReclaimedPages: 0,
				lastChunks: 0,
				freelistPages: 0,
				freelistRatio: 0,
				consecutiveBusySkips: 0,
				escalated: false,
				lastError: null,
				catchUpBusySkips: 0,
				catchUpBusySkipsTotal: 0,
			}),
		);

		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.vacuum?.enabled).toBe(false);
		expect(body.runtime?.storage?.vacuum?.lastRunAt).toBeNull();
	});

	it("omits runtime.storage.vacuum when getVacuumStatus is not provided", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.runtime?.storage?.vacuum).toBeUndefined();
	});
});

describe("AsyncDbWriter.getHealth", () => {
	it("reports healthy state with zero failures by default", async () => {
		const writer = new AsyncDbWriter();
		const health = writer.getHealth();

		expect(health).toEqual({
			healthy: true,
			failureCount: 0,
			recentDrops: 0,
			queuedJobs: 0,
			metadataQueuedJobs: 0,
			payloadQueuedJobs: 0,
			payloadBytesPending: 0,
			oldestMetadataAgeMs: 0,
			oldestPayloadAgeMs: 0,
			metadataDropped: 0,
			payloadDropped: 0,
			payloadDroppedBytes: 0,
		});

		await writer.dispose();
	});

	it("returns numeric queuedJobs after enqueue", async () => {
		const writer = new AsyncDbWriter();
		writer.enqueue(() => {});

		const health = writer.getHealth();
		expect(typeof health.queuedJobs).toBe("number");
		expect(health.queuedJobs).toBeGreaterThanOrEqual(0);

		await writer.dispose();
	});
});

describe("computePoolStatus", () => {
	it("calculates pool status with mixed account states", async () => {
		const { computePoolStatus } = await import("../health");
		const now = Date.now();

		const accounts = [
			{ name: "available1", paused: false, rate_limited_until: null },
			{ name: "available2", paused: false, rate_limited_until: null },
			{ name: "paused1", paused: true, rate_limited_until: null },
			{ name: "paused2", paused: true, rate_limited_until: null },
			{
				name: "rate-limited",
				paused: false,
				rate_limited_until: now + 3600000,
			},
		] as unknown as Account[];

		const status = computePoolStatus(accounts, now);

		expect(status.configured).toBe(5);
		expect(status.paused).toBe(2);
		expect(status.rate_limited).toBe(1);
		expect(status.routable).toBe(2);
		expect(status.next_available_at).toBe(
			new Date(now + 3600000).toISOString(),
		);
	});

	it("handles empty pool", async () => {
		const { computePoolStatus } = await import("../health");
		const status = computePoolStatus([], Date.now());

		expect(status.configured).toBe(0);
		expect(status.paused).toBe(0);
		expect(status.rate_limited).toBe(0);
		expect(status.routable).toBe(0);
		expect(status.next_available_at).toBeNull();
	});

	it("handles all paused accounts", async () => {
		const { computePoolStatus } = await import("../health");
		const accounts = [
			{ name: "paused1", paused: true, rate_limited_until: null },
			{ name: "paused2", paused: true, rate_limited_until: null },
		] as unknown as Account[];

		const status = computePoolStatus(accounts, Date.now());

		expect(status.configured).toBe(2);
		expect(status.paused).toBe(2);
		expect(status.rate_limited).toBe(0);
		expect(status.routable).toBe(0);
		expect(status.next_available_at).toBeNull();
	});

	it("handles all rate-limited accounts with recovery times", async () => {
		const { computePoolStatus } = await import("../health");
		const now = Date.now();
		const accounts = [
			{
				name: "limited1",
				paused: false,
				rate_limited_until: now + 1800000,
			},
			{
				name: "limited2",
				paused: false,
				rate_limited_until: now + 3600000,
			},
		] as unknown as Account[];

		const status = computePoolStatus(accounts, now);

		expect(status.configured).toBe(2);
		expect(status.paused).toBe(0);
		expect(status.rate_limited).toBe(2);
		expect(status.routable).toBe(0);
		expect(status.next_available_at).toBe(
			new Date(now + 1800000).toISOString(),
		);
	});

	it("ignores expired rate limits", async () => {
		const { computePoolStatus } = await import("../health");
		const now = Date.now();
		const accounts = [
			{
				name: "expired-limit",
				paused: false,
				rate_limited_until: now - 1000,
			},
			{ name: "available", paused: false, rate_limited_until: null },
		] as unknown as Account[];

		const status = computePoolStatus(accounts, now);

		expect(status.rate_limited).toBe(0);
		expect(status.routable).toBe(2);
		expect(status.next_available_at).toBeNull();
	});
});

describe("computeHealthStatus three-state logic", () => {
	it("returns ok when runtime healthy and routable accounts exist", async () => {
		const { computeHealthStatus } = await import("../health");
		const pool = {
			configured: 3,
			paused: 1,
			rate_limited: 0,
			routable: 2,
			usage_exhausted: 0,
			next_available_at: null,
		};

		const status = computeHealthStatus(true, pool);
		expect(status).toBe("ok");
	});

	it("returns degraded when routable is 0 but next_available_at is set", async () => {
		const { computeHealthStatus } = await import("../health");
		const pool = {
			configured: 2,
			paused: 0,
			rate_limited: 2,
			routable: 0,
			usage_exhausted: 0,
			next_available_at: new Date(Date.now() + 3600000).toISOString(),
		};

		const status = computeHealthStatus(true, pool);
		expect(status).toBe("degraded");
	});

	it("returns unhealthy when runtime is broken", async () => {
		const { computeHealthStatus } = await import("../health");
		const pool = {
			configured: 3,
			paused: 0,
			rate_limited: 0,
			routable: 3,
			usage_exhausted: 0,
			next_available_at: null,
		};

		const status = computeHealthStatus(false, pool);
		expect(status).toBe("unhealthy");
	});

	it("returns unhealthy when configured is 0", async () => {
		const { computeHealthStatus } = await import("../health");
		const pool = {
			configured: 0,
			paused: 0,
			rate_limited: 0,
			routable: 0,
			usage_exhausted: 0,
			next_available_at: null,
		};

		const status = computeHealthStatus(true, pool);
		expect(status).toBe("unhealthy");
	});

	it("returns degraded when routable is 0 with no recovery time", async () => {
		const { computeHealthStatus } = await import("../health");
		const pool = {
			configured: 2,
			paused: 2,
			rate_limited: 0,
			routable: 0,
			usage_exhausted: 0,
			next_available_at: null,
		};

		const status = computeHealthStatus(true, pool);
		expect(status).toBe("degraded");
	});
});

describe("HTTP status codes", () => {
	it("returns 200 when status is ok", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;
		const response = await createHealthHandler(
			db,
			config,
		)(new URL("http://localhost/health"));
		expect(response.status).toBe(200);
	});

	it("returns 200 when degraded (no routable, has recovery time)", async () => {
		const db = {
			getAllAccounts: async () => [
				{
					name: "acc1",
					paused: false,
					rate_limited_until: Date.now() + 3600000,
				},
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;
		const response = await createHealthHandler(
			db,
			config,
		)(new URL("http://localhost/health"));
		const body = (await response.json()) as Record<string, unknown>;
		expect(body.status).toBe("degraded");
		expect(response.status).toBe(200);
	});

	it("returns 503 when unhealthy (broken runtime)", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;
		const response = await createHealthHandler(db, config, () => ({
			healthy: false,
			failureCount: 1,
			queuedJobs: 0,
			metadataDropped: 0,
			payloadDropped: 0,
			payloadDroppedBytes: 0,
		}))(new URL("http://localhost/health"));
		const body = (await response.json()) as Record<string, unknown>;
		expect(body.status).toBe("unhealthy");
		expect(response.status).toBe(503);
	});

	it("returns 200 when some accounts rate-limited but routable accounts exist", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "available", paused: false, rate_limited_until: null },
				{
					name: "limited",
					paused: false,
					rate_limited_until: Date.now() + 3600000,
				},
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;
		const config = {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;
		const response = await createHealthHandler(
			db,
			config,
		)(new URL("http://localhost/health"));
		const body = (await response.json()) as Record<string, unknown>;
		expect(body.status).toBe("ok");
		expect(response.status).toBe(200);
	});
});

describe("?detail=1 parameter", () => {
	it("includes accounts_detail array when detail=1", async () => {
		const db = {
			getAllAccounts: async () => [
				{
					name: "acc1",
					paused: false,
					rate_limited_until: null,
					rate_limited_reason: null,
					rate_limited_at: null,
				},
				{
					name: "acc2",
					paused: true,
					rate_limited_until: null,
					rate_limited_reason: null,
					rate_limited_at: null,
				},
				{
					name: "acc3",
					paused: false,
					rate_limited_until: Date.now() + 3600000,
					rate_limited_reason: "upstream_429_with_reset",
					rate_limited_at: Date.now() - 60000,
				},
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health?detail=1");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.accounts_detail).toBeDefined();
		expect(body.accounts_detail).toHaveLength(3);
		expect(body.accounts_detail?.[0]).toEqual({
			name: "acc1",
			status: "available",
			rate_limited_until: null,
			rate_limited_reason: null,
			rate_limited_at: null,
		});
		expect(body.accounts_detail[1]).toEqual({
			name: "acc2",
			status: "paused",
			rate_limited_until: null,
			rate_limited_reason: null,
			rate_limited_at: null,
		});
		expect(body.accounts_detail[2]).toEqual({
			name: "acc3",
			status: "rate_limited",
			rate_limited_until: expect.any(Number),
			rate_limited_reason: "upstream_429_with_reset",
			rate_limited_at: expect.any(Number),
		});
	});

	it("omits accounts_detail when detail parameter absent", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health");
		const response = await handler(url);
		const body = (await response.json()) as Record<string, unknown>;

		expect(body).not.toHaveProperty("accounts_detail");
	});

	it("shows available status for accounts with expired rate limits", async () => {
		const db = {
			getAllAccounts: async () => [
				{
					name: "expired",
					paused: false,
					rate_limited_until: Date.now() - 1000,
				},
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health?detail=1");
		const response = await handler(url);
		const body = (await response.json()) as HealthResponse;

		expect(body.accounts_detail?.[0].status).toBe("available");
		expect(body.accounts_detail?.[0].rate_limited_until).toBeNull();
	});

	it("returns normal health response without accounts_detail when detail=1 but HEALTH_DETAIL_ENABLED is false", async () => {
		const db = {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => false,
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);
		const url = new URL("http://localhost/health?detail=1");
		const response = await handler(url);
		const body = (await response.json()) as Record<string, unknown>;

		expect(response.status).toBe(200);
		expect(body.status).toBe("ok");
		expect(body.pool).toBeDefined();
		expect(body.accounts_detail).toBeUndefined();
	});
});

describe("cache isolation between detail and non-detail", () => {
	it("does not serve cached detail response to non-detail request", async () => {
		let callCount = 0;
		const db = {
			getAllAccounts: async () => {
				callCount++;
				return [
					{ name: `acc-${callCount}`, paused: false, rate_limited_until: null },
				];
			},
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);

		// First request with detail=1
		const detailResp = await handler(
			new URL("http://localhost/health?detail=1"),
		);
		const detailBody = (await detailResp.json()) as HealthResponse;
		expect(detailBody.accounts_detail).toBeDefined();
		expect(detailBody.accounts_detail?.[0].name).toBe("acc-1");
		expect(callCount).toBe(1);

		// Second request without detail — should NOT hit the detail cache
		const normalResp = await handler(new URL("http://localhost/health"));
		const normalBody = (await normalResp.json()) as Record<string, unknown>;
		expect(normalBody).not.toHaveProperty("accounts_detail");
		expect(callCount).toBe(2);
	});

	it("does not serve cached non-detail response to detail request", async () => {
		let callCount = 0;
		const db = {
			getAllAccounts: async () => {
				callCount++;
				return [
					{ name: `acc-${callCount}`, paused: false, rate_limited_until: null },
				];
			},
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);

		// First request without detail
		const normalResp = await handler(new URL("http://localhost/health"));
		const normalBody = (await normalResp.json()) as Record<string, unknown>;
		expect(normalBody).not.toHaveProperty("accounts_detail");
		expect(callCount).toBe(1);

		// Second request with detail=1 — should NOT hit the non-detail cache
		const detailResp = await handler(
			new URL("http://localhost/health?detail=1"),
		);
		const detailBody = (await detailResp.json()) as HealthResponse;
		expect(detailBody.accounts_detail).toBeDefined();
		expect(callCount).toBe(2);
	});

	it("caches same-mode repeated requests (hits cache, no extra DB call)", async () => {
		let callCount = 0;
		const db = {
			getAllAccounts: async () => {
				callCount++;
				return [
					{ name: `acc-${callCount}`, paused: false, rate_limited_until: null },
				];
			},
		} as unknown as import("@better-ccflare/database").DatabaseOperations;

		const config = {
			getStrategy: () => "session",
			getHealthDetailEnabled: () => true,
		} as unknown as import("@better-ccflare/config").Config;

		const handler = createHealthHandler(db, config);

		const resp1 = await handler(new URL("http://localhost/health"));
		const body1 = (await resp1.json()) as Record<string, unknown>;
		expect(body1.accounts_detail).toBeUndefined();
		expect(callCount).toBe(1);

		// Repeated non-detail request — should hit cache
		const resp2 = await handler(new URL("http://localhost/health"));
		const body2 = (await resp2.json()) as Record<string, unknown>;
		expect(body2.accounts_detail).toBeUndefined();
		expect(callCount).toBe(1); // no extra DB call
	});
});

describe("health build-time provenance", () => {
	const ENV_KEYS = [
		"CCFLARE_GIT_SHA",
		"CCFLARE_GIT_REF",
		"CCFLARE_BUILD_DATE",
		"CCFLARE_VERSION",
		"BETTER_CCFLARE_VERSION",
		"npm_package_version",
	] as const;

	function snapshotEnv() {
		const saved: Record<string, string | undefined> = {};
		for (const k of ENV_KEYS) saved[k] = process.env[k];
		return saved;
	}

	function restoreEnv(saved: Record<string, string | undefined>) {
		for (const k of ENV_KEYS) {
			const v = saved[k];
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}

	function makeConfig() {
		return {
			getStrategy: () => "session",
		} as unknown as import("@better-ccflare/config").Config;
	}

	function makeDb() {
		return {
			getAllAccounts: async () => [
				{ name: "acc1", paused: false, rate_limited_until: null },
			],
		} as unknown as import("@better-ccflare/database").DatabaseOperations;
	}

	it("reports build-time provenance when env vars are set", async () => {
		const saved = snapshotEnv();
		process.env.CCFLARE_GIT_SHA = "abcdef1234567890abcdef1234567890abcdef12";
		process.env.CCFLARE_GIT_REF = "deploy/test";
		process.env.CCFLARE_BUILD_DATE = "2026-08-01T00:00:00Z";
		process.env.CCFLARE_VERSION = "9.9.9-test";
		delete process.env.BETTER_CCFLARE_VERSION;
		delete process.env.npm_package_version;
		try {
			const handler = createHealthHandler(makeDb(), makeConfig());
			const response = await handler(new URL("http://localhost/health"));
			const body = (await response.json()) as {
				version?: string;
				git_sha?: string;
				git_ref?: string;
				build_date?: string;
			};
			expect(response.status).toBe(200);
			expect(body.version).toBe("9.9.9-test");
			expect(body.git_sha).toBe("abcdef1234567890abcdef1234567890abcdef12");
			expect(body.git_ref).toBe("deploy/test");
			expect(body.build_date).toBe("2026-08-01T00:00:00Z");
		} finally {
			restoreEnv(saved);
		}
	});

	it("reports 'unknown' for provenance fields when env vars are unset", async () => {
		const saved = snapshotEnv();
		for (const k of ENV_KEYS) delete process.env[k];
		try {
			const handler = createHealthHandler(makeDb(), makeConfig());
			const response = await handler(new URL("http://localhost/health"));
			const body = (await response.json()) as {
				version?: string;
				git_sha?: string;
				git_ref?: string;
				build_date?: string;
			};
			expect(response.status).toBe(200);
			expect(body.git_sha).toBe("unknown");
			expect(body.git_ref).toBe("unknown");
			expect(body.build_date).toBe("unknown");
			expect(body.version).toBe("unknown");
		} finally {
			restoreEnv(saved);
		}
	});
});
