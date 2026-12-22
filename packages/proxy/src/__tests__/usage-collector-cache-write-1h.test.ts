import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as core from "@better-ccflare/core";
import {
	DatabaseFactory,
	type DatabaseOperations,
} from "@better-ccflare/database";
import { UsageCollector } from "../usage-collector";
import type { StartMessage } from "../worker-messages";

// Bundled Haiku 4.5: input $1, cache_write $1.25 per 1M tokens.
const MODEL = core.CLAUDE_MODEL_IDS.HAIKU_4_5;

let collector: UsageCollector;
let db: DatabaseOperations;
let writes: Array<() => Promise<void>>;
let offline: string | undefined;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

beforeEach(() => {
	offline = process.env.CF_PRICING_OFFLINE;
	process.env.CF_PRICING_OFFLINE = "1";
	fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
	core.resetNanoGPTPricingCacheForTest();
	core.setCostTrackingEnabled(true);
	DatabaseFactory.reset();
	DatabaseFactory.initialize(":memory:");
	db = DatabaseFactory.getInstance();
	writes = [];
	collector = new UsageCollector(
		db,
		{
			enqueue: (write: () => Promise<void>) => writes.push(write),
			canAcceptPayload: () => false,
			recordPayloadDrop: () => {},
		} as never,
		() => false,
		() => {},
	);
});

afterEach(() => {
	collector.dispose();
	DatabaseFactory.reset();
	fetchSpy.mockRestore();
	if (offline === undefined) delete process.env.CF_PRICING_OFFLINE;
	else process.env.CF_PRICING_OFFLINE = offline;
});

function start(id: string, isStream: boolean) {
	collector.handleStart({
		type: "start",
		messageId: id,
		requestId: id,
		accountId: null,
		method: "POST",
		path: "/v1/messages",
		timestamp: Date.now(),
		requestHeaders: {},
		requestBody: null,
		project: null,
		responseStatus: 200,
		responseHeaders: {},
		isStream,
		providerName: "anthropic-compatible",
		accountBillingType: null,
		accountAutoPauseOnOverageEnabled: null,
		accountName: null,
		agentUsed: null,
		comboName: null,
		apiKeyId: null,
		apiKeyName: null,
		retryAttempt: 0,
		failoverAttempts: 0,
	} satisfies StartMessage);
}

async function record(shape: "stream" | "json", usage: object) {
	const id = `${shape}-request`;
	start(id, shape === "stream");
	if (shape === "stream") {
		const events = [
			["message_start", { message: { model: MODEL, usage } }],
			["message_delta", { usage: { output_tokens: 0 } }],
		] as const;
		collector.handleChunk(
			id,
			new TextEncoder().encode(
				events
					.map(
						([type, data]) =>
							`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
					)
					.join(""),
			),
		);
	}
	await collector.handleEnd({
		type: "end",
		requestId: id,
		success: true,
		responseBody:
			shape === "json"
				? Buffer.from(JSON.stringify({ model: MODEL, usage })).toString(
						"base64",
					)
				: null,
	});
	for (const write of writes) await write();
	const rows = await db.getAdapter().query<{
		cache_creation_1h_input_tokens: number | null;
		cost_usd: number;
	}>(
		"SELECT cache_creation_1h_input_tokens, cost_usd FROM requests WHERE id = ?",
		[id],
	);
	return rows[0];
}

describe.each(["stream", "json"] as const)(
	"UsageCollector - 1h cache writes (%s)",
	(shape) => {
		it("stores the reported 1h portion and prices it at 2x input", async () => {
			const row = await record(shape, {
				cache_creation_input_tokens: 1_000_000,
				cache_creation: {
					ephemeral_5m_input_tokens: 600_000,
					ephemeral_1h_input_tokens: 400_000,
				},
			});

			expect(row?.cache_creation_1h_input_tokens).toBe(400_000);
			expect(row?.cost_usd).toBeCloseTo(0.6 * 1.25 + 0.4 * 2, 10);
		});

		it("stores a reported zero as 0", async () => {
			const row = await record(shape, {
				cache_creation_input_tokens: 1_000_000,
				cache_creation: {
					ephemeral_5m_input_tokens: 1_000_000,
					ephemeral_1h_input_tokens: 0,
				},
			});

			expect(row?.cache_creation_1h_input_tokens).toBe(0);
			expect(row?.cost_usd).toBeCloseTo(1.25, 10);
		});

		it("leaves the column NULL when the upstream reports no breakdown", async () => {
			const row = await record(shape, {
				cache_creation_input_tokens: 1_000_000,
			});

			expect(row?.cache_creation_1h_input_tokens).toBeNull();
			expect(row?.cost_usd).toBeCloseTo(1.25, 10);
		});
	},
);
