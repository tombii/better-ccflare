import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "@better-ccflare/config";
import type { APIContext } from "../../types";
import { createAlertsConfigSetHandler } from "../alerts";

const ENV_KEYS = [
	"ALERT_DAILY_SPEND_USD",
	"ALERT_TOKENS_PER_HOUR",
	"ALERT_REQUEST_TOKENS",
	"ALERT_ANOMALY_ENABLED",
	"ALERT_ANOMALY_INTERVAL_MINUTES",
	"ALERT_ANOMALY_BASELINE_WINDOW_MINUTES",
	"ALERT_ANOMALY_LOOP_MIN_REQUESTS",
	"ALERT_COOLDOWN_MINUTES",
	"ALERT_WEBHOOK_URL",
] as const;

describe("POST /api/alerts/config non-finite guard", () => {
	afterEach(() => {
		for (const key of ENV_KEYS) delete process.env[key];
	});

	function makeContext(): {
		context: APIContext;
		config: Config;
		cleanup: () => void;
	} {
		for (const key of ENV_KEYS) delete process.env[key];
		const dir = mkdtempSync(join(tmpdir(), "better-ccflare-alerts-nan-"));
		const config = new Config(join(dir, "config.json"));
		return {
			context: { config } as unknown as APIContext,
			config,
			cleanup: () => rmSync(dir, { recursive: true, force: true }),
		};
	}

	function jsonRequest(body: unknown): Request {
		return new Request("http://localhost/api/alerts/config", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	it("rejects a string numeric field with 400 and leaves config unchanged", async () => {
		const { context, config, cleanup } = makeContext();
		try {
			config.setAlertDailySpendUsd(50);
			const handler = createAlertsConfigSetHandler(context);
			const res = await handler(jsonRequest({ dailySpendUsd: "x" }));
			expect(res.status).toBe(400);
			expect(config.getAlertDailySpendUsd()).toBe(50);
		} finally {
			cleanup();
		}
	});

	it("rejects NaN in a numeric field with 400 and leaves config unchanged", async () => {
		const { context, config, cleanup } = makeContext();
		try {
			config.setAlertAnomalyIntervalMinutes(30);
			const handler = createAlertsConfigSetHandler(context);
			const req = {
				json: async () => ({ anomalyIntervalMinutes: Number.NaN }),
			} as unknown as Request;
			const res = await handler(req);
			expect(res.status).toBe(400);
			expect(config.getAlertAnomalyIntervalMinutes()).toBe(30);
		} finally {
			cleanup();
		}
	});

	it("accepts a valid finite payload with 200 and applies it", async () => {
		const { context, config, cleanup } = makeContext();
		try {
			const handler = createAlertsConfigSetHandler(context);
			const res = await handler(
				jsonRequest({ dailySpendUsd: 123, cooldownMinutes: 45 }),
			);
			expect(res.status).toBe(200);
			expect(config.getAlertDailySpendUsd()).toBe(123);
			expect(config.getAlertCooldownMinutes()).toBe(45);
		} finally {
			cleanup();
		}
	});
});
