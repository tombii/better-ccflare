import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "./index";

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

const ORIGINAL_ENV: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) {
	ORIGINAL_ENV[key] = process.env[key];
}

function makeConfig(): { config: Config; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "better-ccflare-config-"));
	return {
		config: new Config(join(dir, "config.json")),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

describe("alert config settings", () => {
	afterEach(() => {
		for (const key of ENV_KEYS) {
			const original = ORIGINAL_ENV[key];
			if (original === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = original;
			}
		}
	});

	it("returns defaults when nothing is configured", () => {
		for (const key of ENV_KEYS) {
			delete process.env[key];
		}
		const { config, cleanup } = makeConfig();

		try {
			expect(config.getAlertDailySpendUsd()).toBe(0);
			expect(config.getAlertTokensPerHour()).toBe(0);
			expect(config.getAlertRequestTokens()).toBe(0);
			expect(config.getAlertAnomalyEnabled()).toBe(false);
			expect(config.getAlertAnomalyIntervalMinutes()).toBe(15);
			expect(config.getAlertAnomalyBaselineWindowMinutes()).toBe(1440);
			expect(config.getAlertAnomalyLoopMinRequests()).toBe(25);
			expect(config.getAlertCooldownMinutes()).toBe(60);
			expect(config.getAlertWebhookUrl()).toBe("");
		} finally {
			cleanup();
		}
	});

	it("honors environment variable overrides", () => {
		process.env.ALERT_DAILY_SPEND_USD = "25.5";
		process.env.ALERT_TOKENS_PER_HOUR = "500000";
		process.env.ALERT_REQUEST_TOKENS = "200000";
		process.env.ALERT_ANOMALY_ENABLED = "true";
		process.env.ALERT_ANOMALY_INTERVAL_MINUTES = "30";
		process.env.ALERT_ANOMALY_BASELINE_WINDOW_MINUTES = "720";
		process.env.ALERT_ANOMALY_LOOP_MIN_REQUESTS = "40";
		process.env.ALERT_COOLDOWN_MINUTES = "120";
		process.env.ALERT_WEBHOOK_URL = "https://example.com/hook";
		const { config, cleanup } = makeConfig();

		try {
			expect(config.getAlertDailySpendUsd()).toBe(25.5);
			expect(config.getAlertTokensPerHour()).toBe(500000);
			expect(config.getAlertRequestTokens()).toBe(200000);
			expect(config.getAlertAnomalyEnabled()).toBe(true);
			expect(config.getAlertAnomalyIntervalMinutes()).toBe(30);
			expect(config.getAlertAnomalyBaselineWindowMinutes()).toBe(720);
			expect(config.getAlertAnomalyLoopMinRequests()).toBe(40);
			expect(config.getAlertCooldownMinutes()).toBe(120);
			expect(config.getAlertWebhookUrl()).toBe("https://example.com/hook");
		} finally {
			cleanup();
		}
	});

	it("treats non-true anomaly env values as disabled", () => {
		process.env.ALERT_ANOMALY_ENABLED = "disabled";
		const { config, cleanup } = makeConfig();

		try {
			expect(config.getAlertAnomalyEnabled()).toBe(false);
		} finally {
			cleanup();
		}
	});

	it("clamps out-of-range environment values", () => {
		process.env.ALERT_DAILY_SPEND_USD = "-5";
		process.env.ALERT_TOKENS_PER_HOUR = "9999999999";
		process.env.ALERT_REQUEST_TOKENS = "-100";
		process.env.ALERT_ANOMALY_INTERVAL_MINUTES = "2";
		process.env.ALERT_ANOMALY_BASELINE_WINDOW_MINUTES = "10";
		process.env.ALERT_ANOMALY_LOOP_MIN_REQUESTS = "9999";
		process.env.ALERT_COOLDOWN_MINUTES = "0";
		const { config, cleanup } = makeConfig();

		try {
			expect(config.getAlertDailySpendUsd()).toBe(0);
			expect(config.getAlertTokensPerHour()).toBe(1_000_000_000);
			expect(config.getAlertRequestTokens()).toBe(0);
			expect(config.getAlertAnomalyIntervalMinutes()).toBe(5);
			expect(config.getAlertAnomalyBaselineWindowMinutes()).toBe(60);
			expect(config.getAlertAnomalyLoopMinRequests()).toBe(1000);
			expect(config.getAlertCooldownMinutes()).toBe(1);
		} finally {
			cleanup();
		}
	});

	it("clamps out-of-range config-file values via setters", () => {
		for (const key of ENV_KEYS) {
			delete process.env[key];
		}
		const { config, cleanup } = makeConfig();

		try {
			config.setAlertDailySpendUsd(2_000_000);
			expect(config.getAlertDailySpendUsd()).toBe(1_000_000);

			config.setAlertAnomalyIntervalMinutes(3);
			expect(config.getAlertAnomalyIntervalMinutes()).toBe(5);

			config.setAlertAnomalyIntervalMinutes(99999);
			expect(config.getAlertAnomalyIntervalMinutes()).toBe(1440);

			config.setAlertAnomalyBaselineWindowMinutes(1);
			expect(config.getAlertAnomalyBaselineWindowMinutes()).toBe(60);

			config.setAlertAnomalyBaselineWindowMinutes(999999);
			expect(config.getAlertAnomalyBaselineWindowMinutes()).toBe(43200);

			config.setAlertAnomalyLoopMinRequests(1);
			expect(config.getAlertAnomalyLoopMinRequests()).toBe(5);

			config.setAlertAnomalyLoopMinRequests(99999);
			expect(config.getAlertAnomalyLoopMinRequests()).toBe(1000);

			config.setAlertCooldownMinutes(0);
			expect(config.getAlertCooldownMinutes()).toBe(1);
		} finally {
			cleanup();
		}
	});

	it("persists setter values readable by getters", () => {
		for (const key of ENV_KEYS) {
			delete process.env[key];
		}
		const { config, cleanup } = makeConfig();

		try {
			config.setAlertDailySpendUsd(50);
			config.setAlertTokensPerHour(1_000_000);
			config.setAlertRequestTokens(300_000);
			config.setAlertAnomalyEnabled(true);
			config.setAlertCooldownMinutes(45);
			config.setAlertWebhookUrl("https://hooks.example.com/alert");

			expect(config.getAlertDailySpendUsd()).toBe(50);
			expect(config.getAlertTokensPerHour()).toBe(1_000_000);
			expect(config.getAlertRequestTokens()).toBe(300_000);
			expect(config.getAlertAnomalyEnabled()).toBe(true);
			expect(config.getAlertCooldownMinutes()).toBe(45);
			expect(config.getAlertWebhookUrl()).toBe(
				"https://hooks.example.com/alert",
			);
		} finally {
			cleanup();
		}
	});

	it("ignores non-finite values in numeric setters", () => {
		for (const key of ENV_KEYS) {
			delete process.env[key];
		}
		const { config, cleanup } = makeConfig();

		try {
			const setters = [
				{
					name: "dailySpendUsd",
					set: (v: number) => config.setAlertDailySpendUsd(v),
					get: () => config.getAlertDailySpendUsd(),
					initial: 50,
					valid: 75,
				},
				{
					name: "tokensPerHour",
					set: (v: number) => config.setAlertTokensPerHour(v),
					get: () => config.getAlertTokensPerHour(),
					initial: 1000,
					valid: 2000,
				},
				{
					name: "requestTokens",
					set: (v: number) => config.setAlertRequestTokens(v),
					get: () => config.getAlertRequestTokens(),
					initial: 1000,
					valid: 2000,
				},
				{
					name: "anomalyIntervalMinutes",
					set: (v: number) => config.setAlertAnomalyIntervalMinutes(v),
					get: () => config.getAlertAnomalyIntervalMinutes(),
					initial: 30,
					valid: 45,
				},
				{
					name: "anomalyBaselineWindowMinutes",
					set: (v: number) => config.setAlertAnomalyBaselineWindowMinutes(v),
					get: () => config.getAlertAnomalyBaselineWindowMinutes(),
					initial: 720,
					valid: 960,
				},
				{
					name: "loopMinRequests",
					set: (v: number) => config.setAlertAnomalyLoopMinRequests(v),
					get: () => config.getAlertAnomalyLoopMinRequests(),
					initial: 30,
					valid: 40,
				},
				{
					name: "cooldownMinutes",
					set: (v: number) => config.setAlertCooldownMinutes(v),
					get: () => config.getAlertCooldownMinutes(),
					initial: 90,
					valid: 120,
				},
			] as const;

			for (const s of setters) {
				s.set(s.initial);
				expect(s.get()).toBe(s.initial);

				s.set(Number.NaN);
				expect(s.get()).toBe(s.initial);
				expect(Number.isFinite(s.get())).toBe(true);

				s.set(Number.POSITIVE_INFINITY);
				expect(s.get()).toBe(s.initial);
				expect(Number.isFinite(s.get())).toBe(true);

				s.set(Number.NEGATIVE_INFINITY);
				expect(s.get()).toBe(s.initial);
				expect(Number.isFinite(s.get())).toBe(true);

				s.set(s.valid);
				expect(s.get()).toBe(s.valid);
			}
		} finally {
			cleanup();
		}
	});

	it("accepts an empty webhook URL (disabled) and rejects invalid ones", () => {
		for (const key of ENV_KEYS) {
			delete process.env[key];
		}
		const { config, cleanup } = makeConfig();

		try {
			expect(() => config.setAlertWebhookUrl("")).not.toThrow();
			expect(config.getAlertWebhookUrl()).toBe("");

			expect(() => config.setAlertWebhookUrl("not-a-url")).toThrow();
			expect(() => config.setAlertWebhookUrl("ftp://example.com")).toThrow();
			expect(() =>
				config.setAlertWebhookUrl("http://example.com/hook"),
			).not.toThrow();
		} finally {
			cleanup();
		}
	});

	it("includes alert settings in getAllSettings()", () => {
		for (const key of ENV_KEYS) {
			delete process.env[key];
		}
		const { config, cleanup } = makeConfig();

		try {
			const settings = config.getAllSettings();
			expect(settings.alert_daily_spend_usd).toBe(0);
			expect(settings.alert_tokens_per_hour).toBe(0);
			expect(settings.alert_request_tokens).toBe(0);
			expect(settings.alert_anomaly_enabled).toBe(false);
			expect(settings.alert_anomaly_interval_minutes).toBe(15);
			expect(settings.alert_anomaly_baseline_window_minutes).toBe(1440);
			expect(settings.alert_anomaly_loop_min_requests).toBe(25);
			expect(settings.alert_cooldown_minutes).toBe(60);
			expect(settings.alert_webhook_url).toBe("");
		} finally {
			cleanup();
		}
	});
});
