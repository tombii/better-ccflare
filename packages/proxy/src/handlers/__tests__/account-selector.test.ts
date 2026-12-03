import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { usageCache } from "@better-ccflare/providers";
import type {
	Account,
	ComboWithSlots,
	RequestMeta,
} from "@better-ccflare/types";
import {
	getComboSlotInfo,
	getOrderedAccounts,
	resolveEffectiveModel,
	selectAccountsForRequest,
	setComboSlotInfo,
} from "../account-selector";
import {
	INTERNAL_PROBE_SECRET_HEADER,
	type ProxyContext,
} from "../proxy-types";

// ── Fixtures ──────────────────────────────────────────────────────────────────

afterEach(() => {
	delete process.env.CCFLARE_DISABLE_COMBO_SESSION_FALLBACK;
});

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "acc-1",
		name: "test-account",
		provider: "anthropic",
		api_key: null,
		refresh_token: "rt",
		access_token: "at",
		expires_at: Date.now() + 3_600_000,
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: Date.now(),
		rate_limited_until: null,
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
		custom_endpoint: null,
		model_mappings: null,
		cross_region_mode: null,
		model_fallbacks: null,
		...overrides,
	};
}

function makeRequestMeta(overrides: Partial<RequestMeta> = {}): RequestMeta {
	return {
		id: "req-1",
		method: "POST",
		path: "/v1/messages",
		timestamp: Date.now(),
		headers: new Headers(),
		...overrides,
	};
}

function makeCombo(slots: ComboWithSlots["slots"]): ComboWithSlots {
	return {
		id: "combo-1",
		name: "Test Combo",
		description: null,
		enabled: true,
		created_at: Date.now(),
		updated_at: Date.now(),
		slots,
	};
}

function makeCtx(
	opts: { accounts?: Account[]; activeCombo?: ComboWithSlots | null } = {},
): ProxyContext {
	const accounts = opts.accounts ?? [makeAccount()];
	return {
		strategy: {
			select: mock((_all: Account[], _meta: RequestMeta) => accounts),
		},
		dbOps: {
			getAllAccounts: mock(async () => accounts),
			getActiveComboForFamily: mock(async () => opts.activeCombo ?? null),
		},
		refreshInFlight: new Map(),
		asyncWriter: { enqueue: mock(() => {}) },
	} as unknown as ProxyContext;
}

function verifiedProbeHeaders(accountId: string): Headers {
	return new Headers({
		"x-better-ccflare-account-id": accountId,
		"x-better-ccflare-bypass-session": "true",
		"x-better-ccflare-auto-refresh": "true",
		[INTERNAL_PROBE_SECRET_HEADER]: "probe-secret",
	});
}

// ── setComboSlotInfo / getComboSlotInfo ───────────────────────────────────────

describe("setComboSlotInfo / getComboSlotInfo", () => {
	it("stores and retrieves combo slot info on a RequestMeta", () => {
		const meta = makeRequestMeta();
		const info = {
			comboName: "My Combo",
			slots: [{ accountId: "acc-1", modelOverride: "gpt-4" }],
		};
		setComboSlotInfo(meta, info);
		expect(getComboSlotInfo(meta)).toEqual(info);
	});

	it("returns null for a meta that was never set", () => {
		const meta = makeRequestMeta();
		expect(getComboSlotInfo(meta)).toBeNull();
	});

	it("is isolated per RequestMeta object (WeakMap semantics)", () => {
		const meta1 = makeRequestMeta();
		const meta2 = makeRequestMeta();
		setComboSlotInfo(meta1, {
			comboName: "Combo A",
			slots: [{ accountId: "a", modelOverride: "m" }],
		});
		expect(getComboSlotInfo(meta2)).toBeNull();
	});
});

// ── selectAccountsForRequest — forced account via header ──────────────────────

describe("selectAccountsForRequest — x-better-ccflare-account-id header", () => {
	it("returns exactly the forced account when the header matches", async () => {
		const acc1 = makeAccount({ id: "acc-1", name: "first" });
		const acc2 = makeAccount({ id: "acc-2", name: "second" });
		const ctx = makeCtx({ accounts: [acc1, acc2] });
		const meta = makeRequestMeta({
			headers: new Headers({ "x-better-ccflare-account-id": "acc-2" }),
		});

		const result = await selectAccountsForRequest(meta, ctx);
		expect(result).toHaveLength(1);
		expect(result[0]?.id).toBe("acc-2");
	});

	it("falls through to normal selection when forced account id is not found", async () => {
		const acc = makeAccount({ id: "acc-1" });
		const ctx = makeCtx({ accounts: [acc] });
		const meta = makeRequestMeta({
			headers: new Headers({ "x-better-ccflare-account-id": "nonexistent" }),
		});

		const result = await selectAccountsForRequest(meta, ctx);
		// Falls back to strategy.select result
		expect(result).toHaveLength(1);
		expect(result[0]?.id).toBe("acc-1");
	});

	it("falls through to normal selection when forced account is paused", async () => {
		const pausedAcc = makeAccount({
			id: "acc-paused",
			name: "paused",
			paused: true,
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		// Strategy mock returns only the active account (simulates SessionStrategy filtering)
		const ctx: ProxyContext = {
			strategy: { select: mock(() => [activeAcc]) },
			dbOps: {
				getAllAccounts: mock(async () => [pausedAcc, activeAcc]),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
		} as unknown as ProxyContext;
		const meta = makeRequestMeta({
			headers: new Headers({ "x-better-ccflare-account-id": "acc-paused" }),
		});

		const result = await selectAccountsForRequest(meta, ctx);
		// Paused forced account is skipped; falls back to strategy.select which returns activeAcc
		expect(result).toHaveLength(1);
		expect(result[0]?.id).toBe("acc-active");
	});

	it("falls through to normal selection when forced account is rate-limited", async () => {
		const rateLimitedAcc = makeAccount({
			id: "acc-rl",
			name: "rate-limited",
			rate_limited_until: Date.now() + 3_600_000,
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		// Strategy mock returns only the active account (simulates SessionStrategy filtering)
		const ctx: ProxyContext = {
			strategy: { select: mock(() => [activeAcc]) },
			dbOps: {
				getAllAccounts: mock(async () => [rateLimitedAcc, activeAcc]),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
		} as unknown as ProxyContext;
		const meta = makeRequestMeta({
			headers: new Headers({ "x-better-ccflare-account-id": "acc-rl" }),
		});

		const result = await selectAccountsForRequest(meta, ctx);
		// Rate-limited forced account is skipped; falls back to strategy.select which returns activeAcc
		expect(result).toHaveLength(1);
		expect(result[0]?.id).toBe("acc-active");
	});

	// ── internal auto-refresh probes ──────────────────────────────────────────
	//
	// A probe names the one account it wants to learn about. Serving it from a
	// different account manufactures a success for an account that was never
	// touched — which is how an exhausted account gets auto-resumed and its
	// bench cleared while it is still exhausted.

	const PROBE_SECRET = "probe-secret";

	function probeHeaders(accountId: string): Headers {
		return new Headers({
			"x-better-ccflare-account-id": accountId,
			"x-better-ccflare-bypass-session": "true",
			"x-better-ccflare-auto-refresh": "true",
			[INTERNAL_PROBE_SECRET_HEADER]: PROBE_SECRET,
		});
	}

	function makeProbeCtx(
		allAccounts: Account[],
		selectable: Account[],
		opts: { withSecret?: boolean } = {},
	): ProxyContext {
		return {
			strategy: { select: mock(() => selectable) },
			dbOps: {
				getAllAccounts: mock(async () => allAccounts),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
			internalProbeSecret: opts.withSecret === false ? undefined : PROBE_SECRET,
		} as unknown as ProxyContext;
	}

	it("lets a verified auto-refresh probe reach a failure_threshold-paused account", async () => {
		const pausedAcc = makeAccount({
			id: "acc-ft",
			name: "failure-threshold",
			paused: true,
			pause_reason: "failure_threshold",
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx = makeProbeCtx([pausedAcc, activeAcc], [activeAcc]);
		const meta = makeRequestMeta({ headers: probeHeaders("acc-ft") });

		const result = await selectAccountsForRequest(meta, ctx);
		expect(result.map((a) => a.id)).toEqual(["acc-ft"]);
	});

	it("refuses a probe for a failure_threshold-paused account that needs reauth", async () => {
		const pausedAcc = makeAccount({
			id: "acc-ft-reauth",
			name: "failure-threshold-reauth",
			paused: true,
			pause_reason: "failure_threshold",
			requires_reauth: true,
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx = makeProbeCtx([pausedAcc, activeAcc], [activeAcc]);
		const meta = makeRequestMeta({ headers: probeHeaders("acc-ft-reauth") });

		const result = await selectAccountsForRequest(meta, ctx);
		expect(result).toEqual([]);
	});

	it("refuses a probe for a manually paused account instead of routing it elsewhere", async () => {
		const pausedAcc = makeAccount({
			id: "acc-manual",
			name: "manually-paused",
			paused: true,
			pause_reason: "manual",
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx = makeProbeCtx([pausedAcc, activeAcc], [activeAcc]);
		const meta = makeRequestMeta({ headers: probeHeaders("acc-manual") });

		const result = await selectAccountsForRequest(meta, ctx);
		expect(result).toEqual([]);
	});

	it("ignores probe headers when the proxy has no probe secret configured", async () => {
		// The gate is the secret, not the markers: with ctx.internalProbeSecret
		// unset, isInternalProbe returns false for every request and a paused
		// account named by the header falls through to normal selection, exactly
		// as it does for client traffic.
		const pausedAcc = makeAccount({
			id: "acc-manual",
			name: "manually-paused",
			paused: true,
			pause_reason: "manual",
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx = makeProbeCtx([pausedAcc, activeAcc], [activeAcc], {
			withSecret: false,
		});
		const meta = makeRequestMeta({ headers: probeHeaders("acc-manual") });

		const result = await selectAccountsForRequest(meta, ctx);
		expect(result.map((a) => a.id)).toEqual(["acc-active"]);
	});

	it("refuses a probe whose forced account id matches no account", async () => {
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx = makeProbeCtx([activeAcc], [activeAcc]);
		const meta = makeRequestMeta({ headers: probeHeaders("acc-gone") });

		const result = await selectAccountsForRequest(meta, ctx);
		expect(result).toEqual([]);
	});

	// A DB hiccup on the forced-account lookup alone: the second read (normal
	// selection) succeeds, so the fall-through really can hand the probe to
	// another account — which is the case being closed here.
	function makeFlakyLookupCtx(healthy: Account[]): ProxyContext {
		let calls = 0;
		return {
			strategy: { select: mock(() => healthy) },
			dbOps: {
				getAllAccounts: mock(async () => {
					calls += 1;
					if (calls === 1) throw new Error("database is locked");
					return healthy;
				}),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
			internalProbeSecret: PROBE_SECRET,
		} as unknown as ProxyContext;
	}

	it("refuses a probe when the forced-account lookup itself fails", async () => {
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx = makeFlakyLookupCtx([activeAcc]);
		const meta = makeRequestMeta({ headers: probeHeaders("acc-ft") });

		const consoleError = spyOn(console, "error").mockImplementation(() => {});
		try {
			const result = await selectAccountsForRequest(meta, ctx);
			expect(result).toEqual([]);
		} finally {
			consoleError.mockRestore();
		}
	});

	it("still falls back to normal selection on a lookup failure for ordinary traffic", async () => {
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx = makeFlakyLookupCtx([activeAcc]);
		const meta = makeRequestMeta({
			headers: new Headers({ "x-better-ccflare-account-id": "acc-ft" }),
		});

		const consoleError = spyOn(console, "error").mockImplementation(() => {});
		try {
			const result = await selectAccountsForRequest(meta, ctx);
			expect(result.map((a) => a.id)).toEqual(["acc-active"]);
			// The operator-facing repair banner still prints for ordinary traffic.
			expect(consoleError).toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
		}
	});

	it("keeps the fall-through for ordinary traffic naming a manually paused account", async () => {
		const pausedAcc = makeAccount({
			id: "acc-manual",
			name: "manually-paused",
			paused: true,
			pause_reason: "manual",
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx = makeProbeCtx([pausedAcc, activeAcc], [activeAcc]);
		// No probe secret header: an ordinary client cannot claim to be a probe.
		const meta = makeRequestMeta({
			headers: new Headers({
				"x-better-ccflare-account-id": "acc-manual",
				"x-better-ccflare-bypass-session": "true",
				"x-better-ccflare-auto-refresh": "true",
			}),
		});

		const result = await selectAccountsForRequest(meta, ctx);
		expect(result.map((a) => a.id)).toEqual(["acc-active"]);
	});
});

// ── selectAccountsForRequest — combo routing ──────────────────────────────────

describe("selectAccountsForRequest — combo routing", () => {
	it("returns combo-ordered accounts when an active combo exists for the model family", async () => {
		const acc1 = makeAccount({ id: "acc-1" });
		const acc2 = makeAccount({ id: "acc-2" });
		const combo = makeCombo([
			{
				id: "slot-1",
				combo_id: "combo-1",
				account_id: "acc-1",
				model: "claude-sonnet-4-5",
				priority: 0,
				enabled: true,
			},
			{
				id: "slot-2",
				combo_id: "combo-1",
				account_id: "acc-2",
				model: "claude-sonnet-4-5",
				priority: 1,
				enabled: true,
			},
		]);

		const ctx = makeCtx({ accounts: [acc1, acc2], activeCombo: combo });
		const meta = makeRequestMeta();

		const result = await selectAccountsForRequest(
			meta,
			ctx,
			"claude-sonnet-4-5",
		);
		// Both accounts should be returned in slot priority order
		expect(result.map((a) => a.id)).toEqual(["acc-1", "acc-2"]);
	});

	it("stores combo slot info on the RequestMeta when combo routing is active", async () => {
		const acc = makeAccount({ id: "acc-1" });
		const combo = makeCombo([
			{
				id: "slot-1",
				combo_id: "combo-1",
				account_id: "acc-1",
				model: "claude-opus-4-5",
				priority: 0,
				enabled: true,
			},
		]);

		const ctx = makeCtx({ accounts: [acc], activeCombo: combo });
		const meta = makeRequestMeta();

		await selectAccountsForRequest(meta, ctx, "claude-opus-4-5");

		const slotInfo = getComboSlotInfo(meta);
		expect(slotInfo).not.toBeNull();
		expect(slotInfo?.comboName).toBe("Test Combo");
		expect(slotInfo?.slots[0]?.accountId).toBe("acc-1");
		expect(slotInfo?.slots[0]?.modelOverride).toBe("claude-opus-4-5");
	});

	// An empty slot model means passthrough: the client's requested model is
	// sent upstream untouched. The slot still routes to its account - only the
	// override is absent. Downstream (proxy-operations.ts) guards with
	// `if (modelOverride && ...)`, so an empty string already means "do not
	// overwrite the model"; this test pins that the selector propagates it
	// verbatim instead of substituting the request model.
	it("propagates an empty slot model as an empty modelOverride (passthrough slot)", async () => {
		const acc = makeAccount({ id: "acc-passthrough" });
		const combo = makeCombo([
			{
				id: "slot-1",
				combo_id: "combo-1",
				account_id: "acc-passthrough",
				model: "", // passthrough - no model override
				priority: 0,
				enabled: true,
			},
		]);

		const ctx = makeCtx({ accounts: [acc], activeCombo: combo });
		const meta = makeRequestMeta();

		const result = await selectAccountsForRequest(
			meta,
			ctx,
			"claude-sonnet-4-5",
		);

		expect(result.map((a) => a.id)).toEqual(["acc-passthrough"]);
		const slotInfo = getComboSlotInfo(meta);
		expect(slotInfo?.comboName).toBe("Test Combo");
		expect(slotInfo?.slots).toEqual([
			{ accountId: "acc-passthrough", modelOverride: "" },
		]);
		expect(meta.comboName).toBe("Test Combo");
	});

	it("sets meta.comboName when combo routing is active", async () => {
		const acc = makeAccount({ id: "acc-1" });
		const combo = makeCombo([
			{
				id: "slot-1",
				combo_id: "combo-1",
				account_id: "acc-1",
				model: "claude-haiku-4-5",
				priority: 0,
				enabled: true,
			},
		]);

		const ctx = makeCtx({ accounts: [acc], activeCombo: combo });
		const meta = makeRequestMeta();

		await selectAccountsForRequest(meta, ctx, "claude-haiku-4-5");
		expect(meta.comboName).toBe("Test Combo");
	});

	it("skips disabled slots", async () => {
		const acc1 = makeAccount({ id: "acc-1" });
		const acc2 = makeAccount({ id: "acc-2" });
		const combo = makeCombo([
			{
				id: "slot-1",
				combo_id: "combo-1",
				account_id: "acc-1",
				model: "claude-sonnet-4-5",
				priority: 0,
				enabled: false, // disabled
			},
			{
				id: "slot-2",
				combo_id: "combo-1",
				account_id: "acc-2",
				model: "claude-sonnet-4-5",
				priority: 1,
				enabled: true,
			},
		]);

		const ctx = makeCtx({ accounts: [acc1, acc2], activeCombo: combo });
		const meta = makeRequestMeta();

		const result = await selectAccountsForRequest(
			meta,
			ctx,
			"claude-sonnet-4-5",
		);
		expect(result.map((a) => a.id)).toEqual(["acc-2"]);
	});

	it("falls back to SessionStrategy when all combo slots are rate-limited", async () => {
		const rateLimitedAcc = makeAccount({
			id: "acc-1",
			rate_limited_until: Date.now() + 3_600_000, // rate limited for 1h
		});
		const fallbackAcc = makeAccount({ id: "acc-fallback" });

		const combo = makeCombo([
			{
				id: "slot-1",
				combo_id: "combo-1",
				account_id: "acc-1",
				model: "claude-sonnet-4-5",
				priority: 0,
				enabled: true,
			},
		]);

		const ctx = {
			strategy: {
				select: mock(() => [fallbackAcc]),
			},
			dbOps: {
				getAllAccounts: mock(async () => [rateLimitedAcc, fallbackAcc]),
				getActiveComboForFamily: mock(async () => combo),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
		} as unknown as ProxyContext;

		const meta = makeRequestMeta();
		const result = await selectAccountsForRequest(
			meta,
			ctx,
			"claude-sonnet-4-5",
		);

		// Should fall back to strategy result (fallbackAcc)
		expect(result[0]?.id).toBe("acc-fallback");
	});

	it("does not fall back to SessionStrategy when all combo slots are unavailable and combo fallback is disabled", async () => {
		// Set through the config, not the environment: the variable is adopted
		// into the config once at boot and no longer decides at request time.
		const rateLimitedAcc = makeAccount({
			id: "acc-1",
			rate_limited_until: Date.now() + 3_600_000,
		});
		const fallbackAcc = makeAccount({ id: "acc-fallback" });

		const combo = makeCombo([
			{
				id: "slot-1",
				combo_id: "combo-1",
				account_id: "acc-1",
				model: "claude-sonnet-4-5",
				priority: 0,
				enabled: true,
			},
		]);

		const select = mock(() => [fallbackAcc]);
		const ctx = {
			strategy: { select },
			dbOps: {
				getAllAccounts: mock(async () => [rateLimitedAcc, fallbackAcc]),
				getActiveComboForFamily: mock(async () => combo),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			config: { getComboSessionFallback: () => false },
		} as unknown as ProxyContext;

		const meta = makeRequestMeta();
		const result = await selectAccountsForRequest(
			meta,
			ctx,
			"claude-sonnet-4-5",
		);

		expect(result).toEqual([]);
		expect(meta.comboName).toBe("Test Combo");
		expect(getComboSlotInfo(meta)).toEqual({
			comboName: "Test Combo",
			slots: [],
			// The stable definition is still recorded so a 429 can prove a
			// sibling-model slot exists even when none is routable this request.
			definitionSlots: [
				{ accountId: "acc-1", modelOverride: "claude-sonnet-4-5" },
			],
		});
		expect(select).not.toHaveBeenCalled();
	});

	it("falls back to SessionStrategy when no combo is active for the model family", async () => {
		const acc = makeAccount({ id: "acc-normal" });
		const ctx = makeCtx({ accounts: [acc], activeCombo: null });
		const meta = makeRequestMeta();

		const result = await selectAccountsForRequest(
			meta,
			ctx,
			"claude-sonnet-4-5",
		);
		// No combo — strategy.select is used
		expect(result[0]?.id).toBe("acc-normal");
	});

	it("falls back to normal routing when no model is provided", async () => {
		const acc = makeAccount({ id: "acc-normal" });
		const ctx = makeCtx({ accounts: [acc] });
		const meta = makeRequestMeta();

		const result = await selectAccountsForRequest(meta, ctx);
		expect(result[0]?.id).toBe("acc-normal");
	});

	it("skips combo lookup for unknown model families", async () => {
		const acc = makeAccount({ id: "acc-normal" });
		const ctx = makeCtx({ accounts: [acc] });
		const meta = makeRequestMeta();

		// A model that doesn't map to a known family
		const result = await selectAccountsForRequest(
			meta,
			ctx,
			"gpt-4-turbo-unknown",
		);
		// getActiveComboForFamily should not be called for unknown families.
		// dbOps is a plain mock object (not a real DatabaseOperations instance),
		// so the mock-specific assertion methods require escaping the type here.
		// biome-ignore lint/suspicious/noExplicitAny: accessing bun:test mock assertion API on a test double
		const ctxAny = ctx as any;
		expect(ctxAny.dbOps.getActiveComboForFamily).not.toHaveBeenCalled();
		expect(result[0]?.id).toBe("acc-normal");
	});

	it("skips combo slots that reference unknown accounts", async () => {
		const acc = makeAccount({ id: "acc-1" });
		const combo = makeCombo([
			{
				id: "slot-ghost",
				combo_id: "combo-1",
				account_id: "acc-ghost", // does not exist in accounts list
				model: "claude-sonnet-4-5",
				priority: 0,
				enabled: true,
			},
			{
				id: "slot-real",
				combo_id: "combo-1",
				account_id: "acc-1",
				model: "claude-sonnet-4-5",
				priority: 1,
				enabled: true,
			},
		]);

		const ctx = makeCtx({ accounts: [acc], activeCombo: combo });
		const meta = makeRequestMeta();

		const result = await selectAccountsForRequest(
			meta,
			ctx,
			"claude-sonnet-4-5",
		);
		// Ghost slot is skipped; only acc-1 is returned
		expect(result.map((a) => a.id)).toEqual(["acc-1"]);
	});
});

// ── selectAccountsForRequest — auto-refresh bypass for overage-paused accounts ─

describe("selectAccountsForRequest — auto-refresh bypass (overage-paused accounts)", () => {
	/**
	 * The auto-refresh scheduler intentionally refreshes accounts that are paused
	 * due to auto_pause_on_overage. It force-routes with the process-local probe
	 * secret, which the selector must honor so the scheduler can hit the real
	 * endpoint and trigger auto-resume. The bare bypass header must not.
	 */
	it("allows overage-paused account for a verified auto-refresh probe", async () => {
		const overagePausedAcc = makeAccount({
			id: "acc-overage",
			name: "overage-paused",
			paused: true,
			auto_pause_on_overage_enabled: true,
			pause_reason: "overage",
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx: ProxyContext = {
			strategy: { select: mock(() => [activeAcc]) },
			dbOps: {
				getAllAccounts: mock(async () => [overagePausedAcc, activeAcc]),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
			internalProbeSecret: "probe-secret",
		} as unknown as ProxyContext;
		const meta = makeRequestMeta({
			headers: verifiedProbeHeaders("acc-overage"),
		});

		const result = await selectAccountsForRequest(meta, ctx);
		// Overage-paused account must be returned directly — the verified probe overrides the guard
		expect(result).toHaveLength(1);
		expect(result[0]?.id).toBe("acc-overage");
	});

	it("refuses a forged bypass-session header for an overage-paused account", async () => {
		// The bypass markers alone must not unlock a paused account: only the
		// process-local probe secret the scheduler holds does.
		const overagePausedAcc = makeAccount({
			id: "acc-overage",
			name: "overage-paused",
			paused: true,
			auto_pause_on_overage_enabled: true,
			pause_reason: "overage",
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx: ProxyContext = {
			strategy: { select: mock(() => [activeAcc]) },
			dbOps: {
				getAllAccounts: mock(async () => [overagePausedAcc, activeAcc]),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
			internalProbeSecret: "probe-secret",
		} as unknown as ProxyContext;
		const meta = makeRequestMeta({
			headers: new Headers({
				"x-better-ccflare-account-id": "acc-overage",
				"x-better-ccflare-bypass-session": "true",
				"x-better-ccflare-auto-refresh": "true",
				// no x-better-ccflare-internal-probe-secret
			}),
		});

		const result = await selectAccountsForRequest(meta, ctx);
		expect(result.map((a) => a.id)).toEqual(["acc-active"]);
	});

	it("still blocks overage-paused account without the bypass-session header", async () => {
		const overagePausedAcc = makeAccount({
			id: "acc-overage",
			name: "overage-paused",
			paused: true,
			auto_pause_on_overage_enabled: true,
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx: ProxyContext = {
			strategy: { select: mock(() => [activeAcc]) },
			dbOps: {
				getAllAccounts: mock(async () => [overagePausedAcc, activeAcc]),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
		} as unknown as ProxyContext;
		const meta = makeRequestMeta({
			headers: new Headers({
				"x-better-ccflare-account-id": "acc-overage",
				// No bypass-session header — normal user traffic should still be blocked
			}),
		});

		const result = await selectAccountsForRequest(meta, ctx);
		// Without bypass header the account is unavailable; falls back to strategy
		expect(result).toHaveLength(1);
		expect(result[0]?.id).toBe("acc-active");
	});

	it("blocks manually-paused overage-enabled account even with bypass-session header", async () => {
		// A manual pause must win even when auto_pause_on_overage_enabled is set:
		// the auto-resume guard would never un-pause it, so admitting it on a
		// bypass-session force-route just produces an endless probe loop. Mirrors
		// the scheduler eligibility query and the sendDummyMessage resume guard.
		const manualPausedAcc = makeAccount({
			id: "acc-manual",
			name: "manual-paused",
			paused: true,
			auto_pause_on_overage_enabled: true,
			pause_reason: "manual",
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx: ProxyContext = {
			strategy: { select: mock(() => [activeAcc]) },
			dbOps: {
				getAllAccounts: mock(async () => [manualPausedAcc, activeAcc]),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
		} as unknown as ProxyContext;
		const meta = makeRequestMeta({
			headers: new Headers({
				"x-better-ccflare-account-id": "acc-manual",
				"x-better-ccflare-bypass-session": "true",
			}),
		});

		const result = await selectAccountsForRequest(meta, ctx);
		// Manual pause is not overage → not allowed through; falls back to strategy
		expect(result).toHaveLength(1);
		expect(result[0]?.id).toBe("acc-active");
	});

	it("allows rate-limited (non-paused) account for a verified auto-refresh probe", async () => {
		// The scheduler probes rate-limited accounts to detect when the window has reset.
		// Without this fix the account selector falls through to SessionStrategy and routes
		// to a *different* account, corrupting the intended account's rate_limit_reset row.
		const rateLimitedAcc = makeAccount({
			id: "acc-rl",
			name: "rate-limited",
			paused: false,
			rate_limited_until: Date.now() + 3_600_000,
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx: ProxyContext = {
			strategy: { select: mock(() => [activeAcc]) },
			dbOps: {
				getAllAccounts: mock(async () => [rateLimitedAcc, activeAcc]),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
			internalProbeSecret: "probe-secret",
		} as unknown as ProxyContext;
		const meta = makeRequestMeta({ headers: verifiedProbeHeaders("acc-rl") });

		const result = await selectAccountsForRequest(meta, ctx);
		// Rate-limited account must be returned directly — the verified probe overrides the guard
		expect(result).toHaveLength(1);
		expect(result[0]?.id).toBe("acc-rl");
	});

	it("blocks failure-paused account even with bypass-session header", async () => {
		// A failure-paused account: paused=true, auto_pause_on_overage_enabled=false
		const failurePausedAcc = makeAccount({
			id: "acc-broken",
			name: "failure-paused",
			paused: true,
			auto_pause_on_overage_enabled: false,
		});
		const activeAcc = makeAccount({ id: "acc-active", name: "active" });
		const ctx: ProxyContext = {
			strategy: { select: mock(() => [activeAcc]) },
			dbOps: {
				getAllAccounts: mock(async () => [failurePausedAcc, activeAcc]),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
		} as unknown as ProxyContext;
		const meta = makeRequestMeta({
			headers: new Headers({
				"x-better-ccflare-account-id": "acc-broken",
				"x-better-ccflare-bypass-session": "true",
			}),
		});

		const result = await selectAccountsForRequest(meta, ctx);
		// Failure-paused accounts must NOT be bypassed — the endpoint is broken
		expect(result).toHaveLength(1);
		expect(result[0]?.id).toBe("acc-active");
	});
});

// ── getOrderedAccounts — usage-cap bypass requires a verified probe ──────────

describe("getOrderedAccounts — usage-cap bypass requires a verified probe", () => {
	const CAPPED_ID = "acc-usage-capped";
	const ROUTABLE_ID = "acc-routable";
	const PROBE_SECRET = "probe-secret";

	afterEach(() => {
		usageCache.delete(CAPPED_ID);
		usageCache.delete(ROUTABLE_ID);
	});

	function makeOrderedCtx(): ProxyContext {
		const capped = makeAccount({ id: CAPPED_ID, name: "usage-capped" });
		const routable = makeAccount({ id: ROUTABLE_ID, name: "routable" });
		return {
			strategy: { select: mock((accounts: Account[]) => accounts) },
			dbOps: {
				getAllAccounts: mock(async () => [capped, routable]),
				getActiveComboForFamily: mock(async () => null),
			},
			refreshInFlight: new Map(),
			asyncWriter: { enqueue: mock(() => {}) },
			usageWorker: { postMessage: mock(() => {}) },
			internalProbeSecret: PROBE_SECRET,
		} as unknown as ProxyContext;
	}

	function capUsage(): void {
		usageCache.set(CAPPED_ID, {
			five_hour: { utilization: 0, resets_at: null },
			seven_day: {
				utilization: 100,
				resets_at: new Date(Date.now() + 3_600_000).toISOString(),
			},
		});
	}

	it("does not restore a usage-capped account for a forged bypass-session header", async () => {
		capUsage();
		const meta = makeRequestMeta({
			headers: new Headers({
				"x-better-ccflare-bypass-session": "true",
				"x-better-ccflare-auto-refresh": "true",
				// no x-better-ccflare-internal-probe-secret
			}),
		});

		const { ordered } = await getOrderedAccounts(meta, makeOrderedCtx());
		expect(ordered.map((a) => a.id)).toEqual([ROUTABLE_ID]);
	});

	it("restores a usage-capped account for a verified internal probe", async () => {
		capUsage();
		const meta = makeRequestMeta({ headers: verifiedProbeHeaders(CAPPED_ID) });

		const { ordered } = await getOrderedAccounts(meta, makeOrderedCtx());
		expect(ordered.map((a) => a.id)).toEqual([CAPPED_ID, ROUTABLE_ID]);
	});

	it("passes bypassSession=true only for a verified internal probe", async () => {
		const select = mock(
			(_accounts: Account[], _meta: RequestMeta, _bypass?: boolean) =>
				[] as Account[],
		);
		const ctx = {
			...makeOrderedCtx(),
			strategy: { select },
		} as unknown as ProxyContext;

		await getOrderedAccounts(
			makeRequestMeta({ headers: verifiedProbeHeaders(CAPPED_ID) }),
			ctx,
		);
		expect(select.mock.calls[0]?.[2]).toBe(true);

		select.mockClear();
		await getOrderedAccounts(
			makeRequestMeta({
				headers: new Headers({ "x-better-ccflare-bypass-session": "true" }),
			}),
			ctx,
		);
		expect(select.mock.calls[0]?.[2]).toBe(false);
	});
});

// ── selectAccountsForRequest — paused account handling ───────────────────────

describe("selectAccountsForRequest — paused accounts in combo", () => {
	it("excludes paused accounts from combo slot results", async () => {
		const pausedAcc = makeAccount({ id: "acc-paused", paused: true });
		const activeAcc = makeAccount({ id: "acc-active" });

		const combo = makeCombo([
			{
				id: "slot-1",
				combo_id: "combo-1",
				account_id: "acc-paused",
				model: "claude-sonnet-4-5",
				priority: 0,
				enabled: true,
			},
			{
				id: "slot-2",
				combo_id: "combo-1",
				account_id: "acc-active",
				model: "claude-sonnet-4-5",
				priority: 1,
				enabled: true,
			},
		]);

		const ctx = makeCtx({
			accounts: [pausedAcc, activeAcc],
			activeCombo: combo,
		});
		const meta = makeRequestMeta();

		const result = await selectAccountsForRequest(
			meta,
			ctx,
			"claude-sonnet-4-5",
		);
		expect(result.map((a) => a.id)).toEqual(["acc-active"]);
	});
});

// ── resolveEffectiveModel ──────────────────────────────────────────────────────

describe("resolveEffectiveModel", () => {
	it("returns the applied model when the interceptor rewrote the request", () => {
		expect(resolveEffectiveModel("claude-opus-4-5", "claude-sonnet-4-5")).toBe(
			"claude-opus-4-5",
		);
	});

	it("falls back to the original request model when nothing was applied", () => {
		expect(resolveEffectiveModel(null, "claude-sonnet-4-5")).toBe(
			"claude-sonnet-4-5",
		);
		expect(resolveEffectiveModel(undefined, "claude-sonnet-4-5")).toBe(
			"claude-sonnet-4-5",
		);
	});

	it("returns null when neither an applied nor an original model is available", () => {
		expect(resolveEffectiveModel(null, null)).toBeNull();
		expect(resolveEffectiveModel(undefined, undefined)).toBeNull();
	});
});

// ── selectAccountsForRequest — routes on the post-rewrite (effective) model ────

describe("selectAccountsForRequest — routes on effective model, not the client's original model", () => {
	it("combo routing matches the applied model's family, not the original request's family", async () => {
		// Client requested a sonnet model, but the agent interceptor rewrote it
		// to an opus model (e.g. via an agent preference). Routing must pick
		// the combo for the *opus* family, mirroring what proxy.ts does by
		// calling selectAccountsForRequest with resolveEffectiveModel's result
		// instead of the raw client-requested model.
		const opusAcc = makeAccount({ id: "acc-opus" });
		const opusCombo = makeCombo([
			{
				id: "slot-1",
				combo_id: "combo-opus",
				account_id: "acc-opus",
				model: "claude-opus-4-5",
				priority: 0,
				enabled: true,
			},
		]);

		const ctx = makeCtx({ accounts: [opusAcc], activeCombo: opusCombo });
		const meta = makeRequestMeta();

		const originalModel = "claude-sonnet-4-5";
		const appliedModel = "claude-opus-4-5"; // simulates interceptor rewrite
		const effectiveModel = resolveEffectiveModel(appliedModel, originalModel);
		expect(effectiveModel).toBe("claude-opus-4-5");

		const result = await selectAccountsForRequest(
			meta,
			ctx,
			effectiveModel ?? undefined,
		);

		expect(result.map((a) => a.id)).toEqual(["acc-opus"]);
		const slotInfo = getComboSlotInfo(meta);
		expect(slotInfo?.comboName).toBe("Test Combo");
		expect(slotInfo?.slots[0]?.modelOverride).toBe("claude-opus-4-5");
	});
});
