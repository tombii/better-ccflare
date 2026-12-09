/**
 * Stored response-body credential masking: the payload persisted for a
 * completed request must scrub credential patterns from the response body
 * when the runtime flag is on, without disturbing usage fields.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { setCredentialMaskingEnabled } from "@better-ccflare/core";
import {
	AsyncDbWriter,
	DatabaseFactory,
	type DatabaseOperations,
} from "@better-ccflare/database";
import { UsageCollector } from "../usage-collector";
import type { StartMessage } from "../worker-messages";

const TEST_DB_PATH = `${process.env.TMPDIR || "/tmp"}/test-usage-collector-credential-masking.db`;
const REDACTED = "[REDACTED]";
const RAW_KEY = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA";

type StoredPayload = {
	response?: { body?: string | null };
};

describe("UsageCollector - stored response body credential masking", () => {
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
			() => true,
			() => {},
		);
	});

	afterAll(async () => {
		collector.dispose();
		try {
			if (existsSync(TEST_DB_PATH)) unlinkSync(TEST_DB_PATH);
		} catch (error) {
			console.warn("Failed to clean up test database:", error);
		}
	});

	afterEach(() => {
		setCredentialMaskingEnabled(false);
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
			responseStatus: 200,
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

	async function storedResponseBody(requestId: string): Promise<string> {
		const payload = (await dbOps.getRequestPayload(
			requestId,
		)) as StoredPayload | null;
		if (!payload?.response?.body) throw new Error("response body missing");
		return Buffer.from(payload.response.body, "base64").toString("utf8");
	}

	function responseJson() {
		return JSON.stringify({
			key: RAW_KEY,
			usage: { input_tokens: 5, output_tokens: 7 },
		});
	}

	test("masks the stored non-stream response body when the flag is on", async () => {
		setCredentialMaskingEnabled(true);
		const requestId = "mask-nonstream-on";
		collector.handleStart(makeStart({ requestId }));
		await collector.handleEnd({
			type: "end",
			requestId,
			success: true,
			responseBody: Buffer.from(responseJson()).toString("base64"),
		});
		await collector.drain();

		const body = await storedResponseBody(requestId);
		expect(body).not.toContain(RAW_KEY);
		expect(body).toContain(REDACTED);
		expect(body).toContain('"input_tokens":5');
		expect(body).toContain('"output_tokens":7');
	});

	test("keeps the raw key in the stored non-stream response body when the flag is off", async () => {
		const requestId = "mask-nonstream-off";
		collector.handleStart(makeStart({ requestId }));
		await collector.handleEnd({
			type: "end",
			requestId,
			success: true,
			responseBody: Buffer.from(responseJson()).toString("base64"),
		});
		await collector.drain();

		const body = await storedResponseBody(requestId);
		expect(body).toContain(RAW_KEY);
		expect(body).not.toContain(REDACTED);
	});

	test("masks the stored streaming response body when the flag is on", async () => {
		setCredentialMaskingEnabled(true);
		const requestId = "mask-stream-on";
		collector.handleStart(makeStart({ requestId, isStream: true }));
		collector.handleChunk(
			requestId,
			new TextEncoder().encode(`data: ${responseJson()}\n\n`),
		);
		await collector.handleEnd({ type: "end", requestId, success: true });
		await collector.drain();

		const body = await storedResponseBody(requestId);
		expect(body).not.toContain(RAW_KEY);
		expect(body).toContain(REDACTED);
		expect(body).toContain('"input_tokens":5');
		expect(body).toContain('"output_tokens":7');
	});

	test("masks named-key secrets stored in a non-stream response body", async () => {
		setCredentialMaskingEnabled(true);
		const requestId = "mask-named-keys";
		const body = JSON.stringify({
			access_token: "opaque-value",
			password: "hunter2",
			usage: { input_tokens: 5, output_tokens: 7 },
		});
		collector.handleStart(makeStart({ requestId }));
		await collector.handleEnd({
			type: "end",
			requestId,
			success: true,
			responseBody: Buffer.from(body).toString("base64"),
		});
		await collector.drain();

		const stored = await storedResponseBody(requestId);
		expect(stored.split(REDACTED).length - 1).toBe(2);
		expect(stored).toContain('"input_tokens":5');
		expect(stored).toContain('"output_tokens":7');
		expect(stored).not.toContain("opaque-value");
		expect(stored).not.toContain("hunter2");
	});

	test("masks a key split across streaming chunks", async () => {
		setCredentialMaskingEnabled(true);
		const requestId = "mask-stream-split";
		collector.handleStart(makeStart({ requestId, isStream: true }));
		collector.handleChunk(
			requestId,
			new TextEncoder().encode(
				'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"sk-ant-"}}\n',
			),
		);
		collector.handleChunk(
			requestId,
			new TextEncoder().encode(
				'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"api03-abcdefghijklmnopqrstuvwxyz0123456789"}}\n',
			),
		);
		await collector.handleEnd({ type: "end", requestId, success: true });
		await collector.drain();

		const body = await storedResponseBody(requestId);
		expect(body).not.toContain(RAW_KEY);
		const parts = body
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => JSON.parse(line.slice(6)) as { delta: { text: string } })
			.map((event) => event.delta.text);
		expect(parts.join("")).toBe(REDACTED);
	});
});
