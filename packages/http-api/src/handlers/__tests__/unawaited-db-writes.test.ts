import { describe, expect, it, mock, spyOn } from "bun:test";
import { agentRegistry } from "@better-ccflare/agents";
import { ValidationError } from "@better-ccflare/core";
import { BadRequest } from "@better-ccflare/http-common";
import {
	createAccountForceResetRateLimitHandler,
	createAccountPriorityUpdateHandler,
} from "../accounts";
import {
	createAgentPreferenceUpdateHandler,
	createBulkAgentPreferenceUpdateHandler,
} from "../agents";
import { createOAuthInitHandler } from "../oauth";

/**
 * Regression tests for audit finding: handler responses must not be produced
 * before the database write is known to have completed, and a rejected write
 * must not escape as an unhandled rejection (which terminates the Bun process).
 */

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Invoke `fn`, then give any unhandled rejection a macrotask to surface. */
async function captureRejections(fn: () => Promise<void>): Promise<unknown[]> {
	const rejections: unknown[] = [];
	const onRejection = (reason: unknown) => {
		rejections.push(reason);
	};
	process.on("unhandledRejection", onRejection);
	try {
		await fn();
		await new Promise((resolve) => setTimeout(resolve, 20));
		return rejections;
	} finally {
		process.off("unhandledRejection", onRejection);
	}
}

describe("createAccountPriorityUpdateHandler write persistence", () => {
	const makeHandler = (updateAccountPriority: () => Promise<void>) => {
		const dbOps = {
			getAdapter: () => ({ get: async () => ({ id: "a1" }) }),
			updateAccountPriority: mock(updateAccountPriority),
		};
		return createAccountPriorityUpdateHandler(dbOps as never);
	};
	const call = (handler: ReturnType<typeof makeHandler>) =>
		handler(
			new Request("http://x/api/accounts/a1/priority", {
				method: "POST",
				body: JSON.stringify({ priority: 1 }),
			}),
			"a1",
		);

	it("returns 5xx and no unhandled rejection when the write rejects", async () => {
		const handler = makeHandler(() =>
			Promise.reject(new Error("write failed")),
		);
		const rejections = await captureRejections(async () => {
			const res = await call(handler);
			expect(res.status).toBe(500);
			const body = (await res.json()) as { success?: boolean };
			expect(body.success).not.toBe(true);
		});
		expect(rejections).toEqual([]);
	});

	it("does not respond until the write settles", async () => {
		const gate = deferred<void>();
		const handler = makeHandler(() => gate.promise);
		let responded = false;
		const responsePromise = call(handler).then((res) => {
			responded = true;
			return res;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(responded).toBe(false);
		gate.resolve();
		expect((await responsePromise).status).toBe(200);
	});
});

describe("createAgentPreferenceUpdateHandler write persistence", () => {
	const makeHandler = (setAgentPreference: () => Promise<void>) => {
		const dbOps = {
			setAgentPreference: mock(setAgentPreference),
		};
		return createAgentPreferenceUpdateHandler(dbOps as never, undefined);
	};
	const call = (handler: ReturnType<typeof makeHandler>) =>
		handler(
			new Request("http://x/api/agents/a1/preference", {
				method: "POST",
				body: JSON.stringify({ model: "claude-sonnet-4-5" }),
			}),
			"a1",
		);

	it("returns 5xx and no unhandled rejection when the write rejects", async () => {
		const handler = makeHandler(() =>
			Promise.reject(new Error("write failed")),
		);
		const rejections = await captureRejections(async () => {
			const res = await call(handler);
			expect(res.status).toBe(500);
			const body = (await res.json()) as { success?: boolean };
			expect(body.success).not.toBe(true);
		});
		expect(rejections).toEqual([]);
	});

	it("does not respond until the write settles", async () => {
		const gate = deferred<void>();
		const handler = makeHandler(() => gate.promise);
		let responded = false;
		const responsePromise = call(handler).then((res) => {
			responded = true;
			return res;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(responded).toBe(false);
		gate.resolve();
		expect((await responsePromise).status).toBe(200);
	});

	it("returns 400 for a malformed JSON body", async () => {
		const handler = makeHandler(async () => {});
		const res = await handler(
			new Request("http://x/api/agents/a1/preference", {
				method: "POST",
				body: "not-json",
			}),
			"a1",
		);
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error?: string };
		expect(body.error).toBe("Invalid JSON body");
	});
});

describe("createBulkAgentPreferenceUpdateHandler error mapping", () => {
	const makeHandler = (setBulkAgentPreferences: () => Promise<void>) => {
		const dbOps = {
			setBulkAgentPreferences: mock(setBulkAgentPreferences),
		};
		return createBulkAgentPreferenceUpdateHandler(dbOps as never, undefined);
	};
	const call = (handler: ReturnType<typeof makeHandler>) =>
		handler(
			new Request("http://x/api/agents/bulk-preference", {
				method: "POST",
				body: JSON.stringify({ model: "claude-sonnet-4-5" }),
			}),
		);

	it("returns a generic 500 when the write rejects instead of leaking the DB error", async () => {
		const getAgents = spyOn(agentRegistry, "getAgents").mockResolvedValueOnce([
			{ id: "a1" } as never,
		]);
		try {
			const handler = makeHandler(() =>
				Promise.reject(new Error("db write exploded")),
			);
			const rejections = await captureRejections(async () => {
				const res = await call(handler);
				expect(res.status).toBe(500);
				const body = (await res.json()) as { error?: string };
				expect(body.error).toBe("Failed to update agent preferences");
				expect(body.error).not.toContain("db write exploded");
			});
			expect(rejections).toEqual([]);
		} finally {
			getAgents.mockRestore();
		}
	});

	it("keeps 400 for an explicit HttpError", async () => {
		const getAgents = spyOn(agentRegistry, "getAgents").mockRejectedValueOnce(
			BadRequest("invalid agent input"),
		);
		try {
			const handler = makeHandler(async () => {});
			const res = await call(handler);
			expect(res.status).toBe(400);
			const body = (await res.json()) as { error?: string };
			expect(body.error).toBe("invalid agent input");
		} finally {
			getAgents.mockRestore();
		}
	});

	it("preserves a thrown ValidationError and its 4xx message", async () => {
		const getAgents = spyOn(agentRegistry, "getAgents").mockRejectedValueOnce(
			new ValidationError("model is invalid", "model"),
		);
		try {
			const handler = makeHandler(async () => {});
			const res = await call(handler);
			expect(res.status).toBe(400);
			const body = (await res.json()) as { error?: string };
			expect(body.error).toBe("model is invalid");
		} finally {
			getAgents.mockRestore();
		}
	});

	it("returns 400 for a malformed JSON body", async () => {
		const handler = makeHandler(async () => {});
		const res = await handler(
			new Request("http://x/api/agents/bulk-preference", {
				method: "POST",
				body: "not-json",
			}),
		);
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error?: string };
		expect(body.error).toBe("Invalid JSON body");
	});
});

describe("createAccountForceResetRateLimitHandler write persistence", () => {
	const makeHandler = (forceResetAccountRateLimit: () => Promise<boolean>) => {
		const dbOps = {
			getAdapter: () => ({
				get: async () => ({
					id: "a1",
					name: "acct",
					provider: "anthropic",
					access_token: null,
				}),
			}),
			forceResetAccountRateLimit: mock(forceResetAccountRateLimit),
		};
		return createAccountForceResetRateLimitHandler(dbOps as never);
	};
	const call = (handler: ReturnType<typeof makeHandler>) =>
		handler(
			new Request("http://x/api/accounts/a1/force-reset-rate-limit", {
				method: "POST",
			}),
			"a1",
		);

	it("returns 5xx and no unhandled rejection when the write rejects", async () => {
		const handler = makeHandler(() =>
			Promise.reject(new Error("write failed")),
		);
		const rejections = await captureRejections(async () => {
			const res = await call(handler);
			expect(res.status).toBe(500);
			const body = (await res.json()) as { success?: boolean };
			expect(body.success).not.toBe(true);
		});
		expect(rejections).toEqual([]);
	});

	it("returns the existing error response when the write reports failure", async () => {
		const handler = makeHandler(async () => false);
		const res = await call(handler);
		expect(res.status).toBe(500);
		const body = (await res.json()) as { error?: string };
		expect(body.error).toContain("Failed to reset rate limit state");
	});

	it("does not respond until the write settles", async () => {
		const gate = deferred<boolean>();
		const handler = makeHandler(() => gate.promise);
		let responded = false;
		const responsePromise = call(handler).then((res) => {
			responded = true;
			return res;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(responded).toBe(false);
		gate.resolve(true);
		expect((await responsePromise).status).toBe(200);
	});
});

describe("createOAuthInitHandler session persistence", () => {
	const makeHandler = (createOAuthSession: () => Promise<void>) => {
		const dbOps = {
			getAllAccounts: async () => [],
			createOAuthSession: mock(createOAuthSession),
		};
		return createOAuthInitHandler(dbOps as never);
	};
	const call = (handler: ReturnType<typeof makeHandler>) =>
		handler(
			new Request("http://x/api/oauth/init", {
				method: "POST",
				body: JSON.stringify({ name: "acct", mode: "claude-oauth" }),
			}),
		);

	it("returns 5xx and no unhandled rejection when the write rejects", async () => {
		const handler = makeHandler(() =>
			Promise.reject(new Error("write failed")),
		);
		const rejections = await captureRejections(async () => {
			const res = await call(handler);
			expect(res.status).toBe(500);
			const body = (await res.json()) as { success?: boolean };
			expect(body.success).not.toBe(true);
		});
		expect(rejections).toEqual([]);
	});

	it("does not respond until the write settles", async () => {
		const gate = deferred<void>();
		const handler = makeHandler(() => gate.promise);
		let responded = false;
		const responsePromise = call(handler).then((res) => {
			responded = true;
			return res;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(responded).toBe(false);
		gate.resolve();
		expect((await responsePromise).status).toBe(200);
	});
});
