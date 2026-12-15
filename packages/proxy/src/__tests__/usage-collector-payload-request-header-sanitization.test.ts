/**
 * Refusal-path payloads must not persist the client's raw auth headers.
 * `preparePayloadForFinalization` writes `startMessage.requestHeaders` into the
 * stored payload JSON, and refusal paths pass the incoming request headers
 * verbatim. Assert the stored payload is sanitized there too.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";

import {
	AsyncDbWriter,
	DatabaseFactory,
	type DatabaseOperations,
} from "@better-ccflare/database";
import { UsageCollector } from "../usage-collector";
import type { StartMessage } from "../worker-messages";

const TEST_DB_PATH = `${process.env.TMPDIR || "/tmp"}/test-usage-collector-payload-header-sanitization.db`;

type StoredPayload = {
	request?: { headers?: Record<string, string> };
};

describe("UsageCollector - stored payload request headers are sanitized", () => {
	let dbOps: DatabaseOperations;
	let asyncWriter: AsyncDbWriter;
	let collector: UsageCollector;

	beforeAll(() => {
		try {
			if (existsSync(TEST_DB_PATH)) unlinkSync(TEST_DB_PATH);
		} catch (error) {
			console.warn("Failed to clean up existing test database:", error);
		}
		DatabaseFactory.initialize(TEST_DB_PATH);
		dbOps = DatabaseFactory.getInstance();
		asyncWriter = new AsyncDbWriter();
		collector = new UsageCollector(
			dbOps,
			asyncWriter,
			() => true, // store payloads
			() => {},
		);
	});

	afterAll(async () => {
		collector.dispose();
		try {
			if (existsSync(TEST_DB_PATH)) unlinkSync(TEST_DB_PATH);
		} catch (error) {
			console.warn("Failed to clean up existing test database:", error);
		}
	});

	function makeStart(
		overrides: Partial<StartMessage> & { requestId: string },
	): StartMessage {
		return {
			type: "start",
			messageId: `msg-${overrides.requestId}`,
			accountId: null,
			method: "POST",
			path: "/v1/messages",
			timestamp: Date.now(),
			requestHeaders: {},
			requestBody: null,
			project: null,
			responseStatus: 429,
			responseHeaders: {},
			isStream: false,
			providerName: "anthropic",
			accountBillingType: null,
			accountAutoPauseOnOverageEnabled: null,
			accountName: null,
			agentUsed: null,
			comboName: null,
			apiKeyId: null,
			apiKeyName: null,
			retryAttempt: 0,
			failoverAttempts: 0,
			...overrides,
		};
	}

	test("drops authorization, x-api-key and cookie from the persisted payload", async () => {
		const requestId = "payload-header-sanitize-refusal";
		collector.handleStart(
			makeStart({
				requestId,
				requestHeaders: {
					authorization: "Bearer secret",
					"x-api-key": "secret",
					cookie: "s=1",
					"content-type": "application/json",
				},
			}),
		);
		await collector.handleEnd({ type: "end", requestId, success: false });
		await collector.drain();

		const payload = (await dbOps.getRequestPayload(
			requestId,
		)) as StoredPayload | null;
		expect(payload).not.toBeNull();

		const serialized = JSON.stringify(payload);
		expect(serialized).not.toContain("Bearer secret");
		expect(serialized).not.toContain("secret");
		expect(serialized).not.toContain("s=1");

		expect(payload?.request?.headers?.["content-type"]).toBe(
			"application/json",
		);
		expect(payload?.request?.headers?.authorization).toBeUndefined();
		expect(payload?.request?.headers?.["x-api-key"]).toBeUndefined();
		expect(payload?.request?.headers?.cookie).toBeUndefined();
	});

	test("does nothing when request headers are undefined", async () => {
		const requestId = "payload-header-sanitize-undefined";
		const start = makeStart({ requestId }) as StartMessage;
		start.requestHeaders = undefined as unknown as Record<string, string>;
		collector.handleStart(start);
		await collector.handleEnd({ type: "end", requestId, success: false });
		await collector.drain();

		const payload = (await dbOps.getRequestPayload(
			requestId,
		)) as StoredPayload | null;
		expect(payload).not.toBeNull();
		expect(payload?.request?.headers).toBeUndefined();
	});
});
