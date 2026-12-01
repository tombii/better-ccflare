import { describe, expect, it, mock } from "bun:test";
import type {
	Account,
	ComboWithSlots,
	RequestMeta,
} from "@better-ccflare/types";
import {
	getProviderExclusionDenial,
	selectAccountsForRequest,
} from "../account-selector";
import { getApiKeyRestrictionDenial } from "../api-key-restrictions";
import type { ProxyContext } from "../proxy-types";

// The responses adapter marks Codex CLI traffic to exclude `anthropic-oauth`
// (Anthropic bans Codex usage). The forced-account header returns before the
// pooled exclusion filter, so it has to answer the same question itself.

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "acc-1",
		name: "account",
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

function makeRequestMeta(headers: Record<string, string> = {}): RequestMeta {
	return {
		id: "req-1",
		method: "POST",
		path: "/v1/messages",
		timestamp: Date.now(),
		headers: new Headers(headers),
	};
}

function makeCtx(opts: { accounts: Account[]; combo?: ComboWithSlots | null }) {
	const getActiveComboForFamily = mock(async () => opts.combo ?? null);
	const ctx = {
		strategy: {
			select: mock((_all: Account[], _meta: RequestMeta) => opts.accounts),
		},
		dbOps: {
			getAllAccounts: mock(async () => opts.accounts),
			getActiveComboForFamily,
		},
		refreshInFlight: new Map(),
		asyncWriter: { enqueue: mock(() => {}) },
		config: {
			getForceAccountModel: () => false,
			getCombosEnabled: () => true,
		},
	} as unknown as ProxyContext;
	return { ctx };
}

const anthropicOauth = makeAccount({ id: "acc-1" });

function pinnedMeta(extra: Record<string, string> = {}): RequestMeta {
	return makeRequestMeta({
		"x-better-ccflare-account-id": "acc-1",
		...extra,
	});
}

const EXCLUDE_ANTHROPIC_OAUTH = {
	"x-better-ccflare-exclude-providers": "anthropic-oauth",
};

describe("selectAccountsForRequest — excluded provider, forced-account header", () => {
	it("refuses a pinned account whose provider this request excludes", async () => {
		const { ctx } = makeCtx({ accounts: [anthropicOauth] });
		const meta = pinnedMeta(EXCLUDE_ANTHROPIC_OAUTH);

		const result = await selectAccountsForRequest(meta, ctx);

		expect(result).toEqual([]);
		expect(getProviderExclusionDenial(meta)).toEqual({
			accountName: "account",
			accountId: "acc-1",
			provider: "anthropic",
		});
	});

	it("still pins an account when no provider is excluded", async () => {
		const { ctx } = makeCtx({ accounts: [anthropicOauth] });

		const result = await selectAccountsForRequest(pinnedMeta(), ctx);

		expect(result.map((a) => a.id)).toEqual(["acc-1"]);
	});

	it("keeps pinned Anthropic API-key accounts, which anthropic-oauth does not target", async () => {
		const consoleAccount = makeAccount({
			id: "acc-1",
			api_key: "sk",
			refresh_token: null,
		});
		const { ctx } = makeCtx({ accounts: [consoleAccount] });

		const result = await selectAccountsForRequest(
			pinnedMeta(EXCLUDE_ANTHROPIC_OAUTH),
			ctx,
		);

		expect(result.map((a) => a.id)).toEqual(["acc-1"]);
	});

	it("keeps a pinned account of another provider", async () => {
		const openaiAccount = makeAccount({ id: "acc-1", provider: "openai" });
		const { ctx } = makeCtx({ accounts: [openaiAccount] });

		const result = await selectAccountsForRequest(
			pinnedMeta(EXCLUDE_ANTHROPIC_OAUTH),
			ctx,
		);

		expect(result.map((a) => a.id)).toEqual(["acc-1"]);
	});

	it("answers a restricted key's pin with the restriction denial, not the exclusion", async () => {
		const { ctx } = makeCtx({ accounts: [anthropicOauth] });
		const meta = pinnedMeta(EXCLUDE_ANTHROPIC_OAUTH);

		const result = await selectAccountsForRequest(meta, ctx, undefined, {
			restrictions: {
				allowedAccounts: ["some-other-account"],
				allowedModels: null,
				allowedProviders: null,
			},
		});

		expect(result).toEqual([]);
		expect(getApiKeyRestrictionDenial(meta)).toEqual({
			scope: "forced account",
			removed: 1,
		});
		expect(getProviderExclusionDenial(meta)).toBeNull();
	});
});
