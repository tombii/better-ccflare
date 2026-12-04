/**
 * Regression test (audit item 12, fixes #15/#13): when the AsyncDbWriter
 * metadata queue is full, enqueue() drops the request row. The collector must
 * then NOT enqueue that request's payload (its `request_payloads.id` FK would
 * fail and the failed job would hide the drop), and must instead record the
 * payload bytes as a real payload drop so health/payloadDropped stays truthful.
 */
import { afterAll, describe, expect, test } from "bun:test";
import type { RequestResponse } from "@better-ccflare/types";
import { UsageCollector } from "../usage-collector";
import type { StartMessage } from "../worker-messages";

type TestableCollector = {
	pendingPayloadBytes: number;
	pendingPayloadCount: number;
};

function makeStart(requestId: string): StartMessage {
	return {
		type: "start",
		messageId: `msg-${requestId}`,
		accountId: null,
		method: "POST",
		path: "/v1/messages",
		timestamp: Date.now(),
		requestHeaders: {},
		requestBody: Buffer.from("hello").toString("base64"),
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
		requestId,
	};
}

describe("UsageCollector - metadata queue overflow", () => {
	const droppedBytes: number[] = [];
	const enqueuedPayloads: string[] = [];
	let metadataEnqueueCalls = 0;

	const dbOps = {
		async saveRequest(): Promise<void> {},
		async saveRequestPayloadRaw(): Promise<void> {},
	};

	// Fake writer: every metadata enqueue is rejected, as if
	// METADATA_QUEUE_CAP were already reached.
	const asyncWriter = {
		enqueue(): boolean {
			metadataEnqueueCalls++;
			return false;
		},
		canAcceptPayload(): boolean {
			return true;
		},
		recordPayloadDrop(bytes: number): void {
			droppedBytes.push(bytes);
		},
		enqueuePayload(requestId: string): boolean {
			enqueuedPayloads.push(requestId);
			return true;
		},
		async dispose(): Promise<void> {},
	};

	const collector = new UsageCollector(
		dbOps as never,
		asyncWriter as never,
		() => true, // store payloads
		(_summary: RequestResponse) => {},
	);

	afterAll(() => {
		collector.dispose();
	});

	test("dropped request row suppresses its payload and records the drop", async () => {
		const requestId = "metadata-overflow-1";
		collector.handleStart(makeStart(requestId));

		const testable = collector as unknown as TestableCollector;
		expect(testable.pendingPayloadBytes).toBe(0);
		expect(testable.pendingPayloadCount).toBe(0);

		await collector.handleEnd({
			type: "end",
			requestId,
			success: true,
			responseBody: Buffer.from('{"ok":true}').toString("base64"),
		});

		expect(metadataEnqueueCalls).toBe(1);
		// The row was dropped, so its payload must not be queued (FK would fail).
		expect(enqueuedPayloads).toEqual([]);
		// The discarded payload is still counted as a drop, with its byte size.
		expect(droppedBytes.length).toBe(1);
		expect(droppedBytes[0]).toBeGreaterThan(0);
		// Bounded pending accounting must not leak the reserved payload.
		expect(testable.pendingPayloadBytes).toBe(0);
		expect(testable.pendingPayloadCount).toBe(0);
	});
});
