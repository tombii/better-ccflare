import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	Config,
	filterEnabledProviderModelDefaultOverrides,
	type RuntimeConfig,
} from "@better-ccflare/config";
import {
	CACHE,
	DEFAULT_STRATEGY,
	effectiveThreshold,
	evaluateUsagePause,
	getVersion,
	HTTP_STATUS,
	initializeNanoGPTPricingIfAccountsExist,
	installOutboundProxy,
	intervalManager,
	NETWORK,
	readUsageUtilization,
	registerCleanup,
	registerDisposable,
	setCostTrackingEnabled,
	setCredentialMaskingEnabled,
	setForceAccountModel,
	setPricingLogger,
	setUseExtraUsage,
	shutdown,
	TIME_CONSTANTS,
	USAGE_THRESHOLD_PAUSE_REASON,
} from "@better-ccflare/core";
import { container, SERVICE_KEYS } from "@better-ccflare/core-di";
import type { DatabaseOperations } from "@better-ccflare/database";
import {
	AsyncDbWriter,
	DatabaseFactory,
	initPayloadEncryption,
} from "@better-ccflare/database";
import {
	AlertService,
	APIRouter,
	isDebugAccessAllowed,
} from "@better-ccflare/http-api";
import {
	LeastUsedStrategy,
	SessionAffinityStrategy,
	SessionDrainSoonestStrategy,
	SessionStrategy,
} from "@better-ccflare/load-balancer";
import { Logger, setConsoleLogging } from "@better-ccflare/logger";
import { setReasoningEffortOverrides } from "@better-ccflare/openai-formats";
import { handleResponsesRequest } from "@better-ccflare/openai-responses-adapter";
import {
	CODEX_DEFAULT_ENDPOINT,
	CODEX_PING_MODEL,
	extractChatgptAccountId,
	extractWeeklyResetTime,
	fetchCodexUsageData,
	fetchCodexUsageOnDemand,
	getProvider,
	getRankingUtilizationForProvider,
	isCodexSubscriptionEndpoint,
	normalizeUsageSnapshotForHistory,
	setProviderModelDefaultOverrides,
	type UsageData,
	usageCache,
} from "@better-ccflare/providers";
import {
	canUseInferenceProfileDynamic,
	parseBedrockConfig,
	translateModelName,
} from "@better-ccflare/providers/bedrock";
import {
	AutoRefreshScheduler,
	CacheKeepaliveScheduler,
	drainUsageCollector,
	earliestCodexResetMs,
	forceCloseCircuit,
	getCodexModels,
	getModelCatalog,
	getOpenAICompatibleModels,
	getUsageCollectorHealth,
	getValidAccessToken,
	handleProxy,
	initModelCatalogRefresh,
	initProxy,
	lowestTierCodexModel,
	type ProxyContext,
	recordCodexUsageSnapshot,
	refreshModelCatalog,
	registerAutoRefreshTrackingClearer,
	registerCodexUsageRefresher,
	registerPollingRestarter,
	registerRefreshClearer,
	startGlobalTokenHealthChecks,
	startIntegrityScheduler,
	startWalTruncateJob,
	stopGlobalTokenHealthChecks,
	unregisterAutoRefreshTrackingClearer,
	unregisterCodexUsageRefresher,
	unregisterPollingRestarter,
	unregisterRefreshClearer,
} from "@better-ccflare/proxy";
import { validatePathOrThrow } from "@better-ccflare/security";
import {
	type Account,
	type LoadBalancingStrategy,
	type RetentionStatus,
	StrategyName,
	type StrategyStore,
	toApiKeyRestrictions,
} from "@better-ccflare/types";
import { serve } from "bun";
import { createCodexUsageRefresher } from "./codex-usage-refresher";
import { createVacuumScheduler, runVacuumBootstrap } from "./vacuum-scheduler";

/**
 * Build a load-balancing strategy from its enum name. Add new strategies here
 * as additional cases. Falls back to SessionStrategy on unknown values.
 */
function buildStrategy(
	name: StrategyName,
	sessionDurationMs: number,
): LoadBalancingStrategy {
	switch (name) {
		case StrategyName.LeastUsed:
			return new LeastUsedStrategy();
		case StrategyName.SessionAffinity:
			return new SessionAffinityStrategy(sessionDurationMs);
		case StrategyName.SessionDrainSoonest:
			return new SessionDrainSoonestStrategy(sessionDurationMs);
		case StrategyName.SessionDrainSoonestStrict:
			return new SessionDrainSoonestStrategy(sessionDurationMs, "strict");
		default:
			return new SessionStrategy(sessionDurationMs);
	}
}

// Import embedded dashboard assets (will be bundled in compiled binary)
let embeddedDashboard: Record<
	string,
	{ content: string; contentType: string }
> | null = null;
let dashboardManifest: Record<string, string> | null = null;

// Try to load embedded dashboard (will exist in production build)
try {
	const embedded = await import("@better-ccflare/dashboard-web/dist/embedded");
	embeddedDashboard = embedded.embeddedDashboard;
	dashboardManifest = embedded.dashboardManifest;
} catch {
	// Fallback: try loading from file system (development)
	try {
		const manifestModule = await import(
			"@better-ccflare/dashboard-web/dist/manifest.json"
		);
		dashboardManifest = manifestModule.default as Record<string, string>;
	} catch {
		console.warn("⚠️  Dashboard assets not found - dashboard will be disabled");
	}
}

// Memory monitoring thresholds
const MEMORY_MONITOR_INTERVAL_MS = 60 * 1000;
const MEMORY_GROWTH_WARN_BYTES = 512 * 1024 * 1024;
const MEMORY_GROWTH_ERROR_BYTES = 1024 * 1024 * 1024;

/**
 * Whether this provider is polled through `startUsagePollingWithRefresh` —
 * the OAuth-refresh-backed path that syncs a rotated `access_token`/
 * `refresh_token` pair from the database before every poll. Only anthropic,
 * codex and xai have OAuth session tokens to refresh in the first place.
 *
 * This is now a STRICT SUBSET of `supportsUsagePauseThreshold`'s providers,
 * not the same set: zai, nanogpt and minimax also support pause thresholds,
 * but they are API-key providers polled through their own dedicated
 * bootstrap blocks further down this file (`usageCache.startPolling` calls
 * with an `apiKeyProvider`, no refresh-token machinery involved) and reach
 * `applyUsagePauseThresholds` via their own `onSnapshot` wiring instead of
 * this path. Do not delegate this function to `supportsUsagePauseThreshold`
 * again — doing so would leak API-key-only accounts into
 * `refreshBackedUsageAccounts` below, which expects `access_token`/
 * `refresh_token` and would log spurious "no token, skipping" warnings (or
 * double-register polling for accounts already handled by the dedicated
 * nanogpt/zai/minimax blocks).
 */
export function supportsRefreshBackedUsagePolling(
	provider: string | null | undefined,
): boolean {
	return provider === "anthropic" || provider === "codex" || provider === "xai";
}

/**
 * Whether `startUsagePollingWithRefresh` should poll this account. Codex is
 * polled only against OpenAI's own ChatGPT backend: the usage endpoint is a
 * chatgpt.com path, so an account pointed at a custom OpenAI-compatible
 * endpoint has nothing to poll and is skipped instead of failing every 90 s.
 */
export function supportsUsagePollingForAccount(account: {
	provider: string | null | undefined;
	custom_endpoint?: string | null;
}): boolean {
	if (!supportsRefreshBackedUsagePolling(account.provider)) return false;
	if (account.provider !== "codex") return true;
	return (
		!account.custom_endpoint ||
		isCodexSubscriptionEndpoint(account.custom_endpoint)
	);
}

/**
 * Build the `onSnapshot` callback `usageCache.startPolling` fires after every
 * successful poll. Anthropic rows are written as-is. Codex goes through
 * `recordCodexUsageSnapshot` (drops windows without a real reset, shares the
 * 90 s throttle with the traffic path in response-processor).
 *
 * Polled windows are deliberately NOT written to `accounts.rate_limit_reset`.
 * `AutoRefreshScheduler` only picks up accounts whose `rate_limit_reset <= now`
 * and `codexWindowHasReset` / `peek-availability` likewise need the ELAPSED
 * value to survive until they act on it — a 90 s poller would overwrite it with
 * the next future reset within seconds of every rollover and neither would ever
 * fire. Only real traffic (`response-processor.ts`) and the manual refresh
 * button write that column, exactly as they do on main.
 */
export function createUsageSnapshotRecorder(
	account: Pick<Account, "id" | "name" | "provider">,
	dbOps: DatabaseOperations,
	logger: Logger,
): (accountId: string, data: UsageData) => Promise<void> {
	return async (accountId, data) => {
		if (account.provider === "codex") {
			const usage = data as unknown as Record<string, unknown>;
			try {
				await recordCodexUsageSnapshot(
					dbOps,
					accountId,
					account.name,
					usage,
					Date.now(),
				);
			} catch (err) {
				logger.warn(
					`Failed to record Codex usage snapshot for account ${accountId}: ${err}`,
				);
			}
			await applyUsagePauseThresholds(accountId, usage, dbOps, logger);
			return;
		}
		try {
			const historyPayload = normalizeUsageSnapshotForHistory(
				account.provider,
				data,
			);
			if (Object.keys(historyPayload).length > 0) {
				await dbOps.recordUsageSnapshot(accountId, historyPayload, Date.now());
			}
		} catch (err) {
			logger.warn(
				`Failed to record usage snapshot for account ${accountId}: ${err}`,
			);
		}
		await applyUsagePauseThresholds(accountId, data, dbOps, logger);
	};
}

/**
 * Pause or resume an account according to its usage-window thresholds.
 *
 * Runs on every usage snapshot, for whichever provider produced it — the
 * thresholds are a property of the account, not of Anthropic. Reads the
 * account back from the database rather than trusting the cached row the
 * poller was started with, so a threshold edited in the dashboard takes effect
 * on the next poll instead of at the next restart.
 *
 * Never throws: a failure here must not cost the caller its usage snapshot.
 */
export async function applyUsagePauseThresholds(
	accountId: string,
	data: unknown,
	dbOps: DatabaseOperations,
	logger: Logger,
): Promise<void> {
	try {
		const account = await dbOps.getAccount(accountId);
		if (!account) return;

		const thresholds = {
			fiveHour: {
				enabled: account.usage_pause_five_hour_enabled,
				percent: account.usage_pause_five_hour_threshold ?? null,
			},
			weekly: {
				enabled: account.usage_pause_weekly_enabled,
				percent: account.usage_pause_weekly_threshold ?? null,
			},
		};
		// Nothing in force and nothing of ours to lift — the common case, and not
		// worth a read of the payload.
		if (
			effectiveThreshold(thresholds.fiveHour) === null &&
			effectiveThreshold(thresholds.weekly) === null &&
			!account.paused
		) {
			return;
		}

		const decision = evaluateUsagePause({
			thresholds,
			utilization: readUsageUtilization(data, account.provider),
			paused: account.paused,
			pauseReason: account.pause_reason ?? null,
		});

		// Both writes are guarded on the state this decision was made from: a
		// manual or overage pause can land between the read above and the write
		// below, and it must win rather than have its reason overwritten (pause)
		// or cleared outright (resume).
		if (decision.action === "pause") {
			const window = decision.window === "five_hour" ? "5-hour" : "weekly";
			logger.info(
				`Pausing account '${account.name}' (${accountId}): ${window} usage at ${decision.utilization}% reached the configured ${decision.threshold}% threshold`,
			);
			await dbOps.pauseAccountForUsageThreshold(
				accountId,
				USAGE_THRESHOLD_PAUSE_REASON,
			);
		} else if (decision.action === "resume") {
			logger.info(
				`Resuming account '${account.name}' (${accountId}): usage is back below its pause threshold`,
			);
			await dbOps.resumeAccountFromUsageThreshold(
				accountId,
				USAGE_THRESHOLD_PAUSE_REASON,
			);
		}
	} catch (err) {
		logger.warn(
			`Failed to apply usage pause thresholds for account ${accountId}: ${err}`,
		);
	}
}

/**
 * Minimal interface satisfied by the `usageCache` singleton in
 * `@better-ccflare/providers`. Declared locally so the bootstrap helper
 * can be unit-tested with a mock without dragging the full UsageCache
 * class (which is not exported) into the public type surface.
 *
 * Mirrors the real `startPolling`'s trailing optional callback params
 * (`onWindowReset`/`onCapacityRestored`/`onStaleWeeklyReset`/`onSnapshot`)
 * as a faithful subset so this interface doesn't need widening again the
 * next time a bootstrap helper needs one of them.
 */
export interface UsageCacheRegistrar {
	startPolling(
		accountId: string,
		tokenProvider: () => Promise<string>,
		provider: string,
		intervalMs: number,
		customEndpoint?: string | null,
		onWindowReset?: (accountId: string) => void,
		onCapacityRestored?: (accountId: string) => void,
		onStaleWeeklyReset?: (accountId: string, observedAt: number) => void,
		onSnapshot?: (accountId: string, data: UsageData) => void,
	): void;
}

/**
 * Register usage polling for a single Minimax account. The Minimax fetcher
 * hits the Token Plan `remains` endpoint with a Bearer API key; no OAuth
 * refresh is required. Mirrors the surrounding nanogpt/zai/kilo pattern:
 * pay-as-you-go, API-key authentication, no window reset callback
 * (Minimax has `requiresSessionTracking: false` in provider-config.ts).
 *
 * Returns true if polling was registered, false if the account is not
 * a Minimax account or has no API key. Extracted from the bootstrap
 * loop so the registration contract is unit-testable.
 *
 * When `logger` is provided AND the account is a Minimax account missing a
 * non-empty API key, emits a `WARN` naming the account. Matches the
 * sibling nanogpt/zai/kilo blocks (Greptile #350 P2): "X account <name> has
 * no API key, skipping usage polling". The account name is the only
 * identifier in the message — never the key value or any part of it.
 *
 * `dbOps` is required (unlike `logger`, which stays optional for back-compat)
 * because it is needed to build the `onSnapshot` callback via
 * {@link createUsageSnapshotRecorder}, which records every successful poll
 * and feeds `applyUsagePauseThresholds` — the same wiring the anthropic/
 * codex/xai path uses. When `logger` is omitted, a fallback `Logger` is
 * constructed for the recorder so the callback always has a real logger,
 * even though the "no API key" warn above stays silent in that case (that
 * warn intentionally no-ops when `logger` is absent — see the back-compat
 * test).
 */
export function registerMinimaxUsagePolling(
	account: Account,
	usageCache: UsageCacheRegistrar,
	intervalMs: number,
	dbOps: DatabaseOperations,
	logger?: Logger,
): boolean {
	if (account.provider !== "minimax") return false;
	if (!account.api_key) {
		logger?.warn(
			`Minimax account ${account.name ?? account.id} has no API key, skipping usage polling`,
		);
		return false;
	}
	const apiKeyProvider = async () => account.api_key || "";
	usageCache.startPolling(
		account.id,
		apiKeyProvider,
		account.provider,
		intervalMs,
		undefined,
		undefined,
		undefined,
		undefined,
		createUsageSnapshotRecorder(
			account,
			dbOps,
			logger ?? new Logger("MinimaxUsagePolling"),
		),
	);
	return true;
}

/**
 * Run the Minimax usage-polling bootstrap over a list of accounts. This is the
 * shape of the wiring block `startServer()` runs for every Minimax account at
 * startup — filter for provider === "minimax", then delegate each one to
 * {@link registerMinimaxUsagePolling} which decides whether polling should
 * actually start.
 *
 * Returns the account IDs that were registered (i.e. had a usable API key).
 * Returning the registered IDs rather than a bare count lets callers log the
 * affected accounts and gives tests a stable handle to assert against.
 *
 * `logger` is forwarded to {@link registerMinimaxUsagePolling} so per-account
 * "no API key" warnings surface from the unit-testable helper, keeping
 * behavior consistent with the sibling nanogpt/zai/kilo bootstrap blocks.
 * `dbOps` is forwarded too, so every registered account's `onSnapshot`
 * callback can record its usage snapshot and evaluate pause thresholds
 * exactly like the anthropic/codex/xai path does.
 *
 * Extracted from the inline bootstrap block so a regression test can exercise
 * the exact wiring path (filter → forEach → registerMinimaxUsagePolling) with
 * a mixed-provider account list. If the inline block in `startServer()` is
 * removed but this helper still exists and is unit-tested in isolation, the
 * startup-time wiring has no test coverage — that is the gap this function
 * exists to close. Keep the bootstrap block in `startServer()` calling this.
 */
export function bootstrapMinimaxUsagePolling(
	accounts: readonly Account[],
	usageCache: UsageCacheRegistrar,
	intervalMs: number,
	dbOps: DatabaseOperations,
	logger?: Logger,
): string[] {
	const minimaxAccounts = accounts.filter((a) => a.provider === "minimax");
	const registered: string[] = [];
	for (const account of minimaxAccounts) {
		if (
			registerMinimaxUsagePolling(
				account,
				usageCache,
				intervalMs,
				dbOps,
				logger,
			)
		) {
			registered.push(account.id);
		}
	}
	return registered;
}

/**
 * Providers whose usage is polled with a static API key rather than an
 * OAuth/refresh token.
 *
 * Every entry here authenticates with `api_key` alone — there is no
 * `access_token`/`refresh_token` to rotate — which is exactly why
 * {@link supportsRefreshBackedUsagePolling} excludes them and why the
 * refresh-backed restarter path below cannot serve them. Keep this list in
 * sync with the `supportsUsageTracking: true` entries in
 * `provider-config.ts` that are not refresh-backed (anthropic/codex/xai).
 */
const API_KEY_USAGE_POLLING_PROVIDERS = [
	"kilo",
	"openrouter",
	"nanogpt",
	"tokenharbor",
	"zai",
	"minimax",
	"opencode-go",
] as const;

/**
 * Human-readable provider labels for usage-polling log lines. Mirrors the
 * wording of the per-provider bootstrap blocks in `startServer()`.
 */
const API_KEY_USAGE_POLLING_LABELS: Record<string, string> = {
	kilo: "Kilo Gateway",
	openrouter: "OpenRouter",
	nanogpt: "NanoGPT",
	tokenharbor: "TokenHarbor",
	zai: "Zai",
	minimax: "Minimax",
	"opencode-go": "OpenCode Go",
};

/**
 * Whether an account's usage is polled with a static API key.
 *
 * Deliberately separate from {@link supportsUsagePollingForAccount}: that
 * function gates the refresh-backed bootstrap filter, and widening it would
 * pull API-key-only accounts into `refreshBackedUsageAccounts`, which expects
 * `access_token`/`refresh_token` and would log spurious "no token, skipping"
 * warnings for them.
 */
export function isApiKeyUsagePollingProvider(
	provider: string | null | undefined,
): boolean {
	return (
		typeof provider === "string" &&
		(API_KEY_USAGE_POLLING_PROVIDERS as readonly string[]).includes(provider)
	);
}

/**
 * Register usage polling for a single API-key provider account.
 *
 * Extracted so the boot bootstrap in `startServer()` and the runtime
 * `registerPollingRestarter` callback share ONE wiring per provider. They used
 * to be independent: the bootstrap blocks covered accounts present at boot,
 * while the restarter only handled refresh-backed providers, so an account
 * added at runtime was never polled until the process restarted. OpenRouter
 * had no bootstrap block at all and therefore no path to polling whatsoever —
 * its credit balance never appeared on the dashboard.
 *
 * Per-provider wiring mirrors the original bootstrap blocks exactly:
 * - Kilo / OpenRouter are credit-balance providers with no window to reset and
 *   no snapshot history, so they get no callbacks.
 * - NanoGPT passes its custom endpoint (its usage API is endpoint-relative)
 *   and records snapshots.
 * - Zai resets the account session on window rollover and records snapshots.
 * - Minimax delegates to {@link registerMinimaxUsagePolling}, which owns the
 *   same API-key contract and is unit-tested directly.
 * - OpenCode Go records snapshots but has no window-reset callback (no session
 *   stickiness).
 *
 * Returns true if polling was registered, false if the provider is not
 * API-key pollable or the account has no API key.
 */
export function startApiKeyUsagePolling(
	account: Account,
	usageCache: UsageCacheRegistrar,
	intervalMs: number,
	dbOps: DatabaseOperations,
	logger?: Logger,
): boolean {
	if (!isApiKeyUsagePollingProvider(account.provider)) return false;

	if (!account.api_key) {
		const label =
			API_KEY_USAGE_POLLING_LABELS[account.provider] ?? account.provider;
		logger?.warn(
			`${label} account ${account.name ?? account.id} has no API key, skipping usage polling`,
		);
		return false;
	}

	// Minimax owns an extracted, directly-tested helper; delegate rather than
	// duplicating its wiring here.
	if (account.provider === "minimax") {
		return registerMinimaxUsagePolling(
			account,
			usageCache,
			intervalMs,
			dbOps,
			logger,
		);
	}

	// Read the key lazily so a rotated key is picked up on the next poll
	// without restarting the poller, matching the bootstrap blocks.
	const apiKeyProvider = async () => account.api_key || "";
	const snapshotRecorder = createUsageSnapshotRecorder(
		account,
		dbOps,
		logger ?? new Logger("ApiKeyUsagePolling"),
	);

	switch (account.provider) {
		case "kilo":
		case "openrouter":
			// Credit-balance providers: the balance is read from the provider's
			// own account/key endpoint, so there is no window reset to react to
			// and no window snapshot to record.
			usageCache.startPolling(
				account.id,
				apiKeyProvider,
				account.provider,
				intervalMs,
			);
			return true;

		case "nanogpt":
		case "tokenharbor":
			// Both usage APIs are endpoint-relative and snapshot their windows;
			// neither has a window reset that should clear the account session.
			usageCache.startPolling(
				account.id,
				apiKeyProvider,
				account.provider,
				intervalMs,
				account.custom_endpoint,
				undefined,
				undefined,
				undefined,
				snapshotRecorder,
			);
			return true;

		case "opencode-go":
			// Go has no session stickiness, so no window-reset callback; its
			// 5h/weekly/monthly windows are still snapshotted for usage history
			// and pause thresholds.
			usageCache.startPolling(
				account.id,
				apiKeyProvider,
				account.provider,
				intervalMs,
				undefined,
				undefined,
				undefined,
				undefined,
				snapshotRecorder,
			);
			return true;

		case "zai":
			usageCache.startPolling(
				account.id,
				apiKeyProvider,
				account.provider,
				intervalMs,
				undefined, // customEndpoint
				(accountId) => {
					dbOps
						.resetAccountSession(accountId, Date.now())
						.catch((err) =>
							logger?.warn(
								`Failed to reset session for Zai account ${accountId} on window reset: ${err}`,
							),
						);
				},
				undefined,
				undefined,
				snapshotRecorder,
			);
			return true;

		default:
			return false;
	}
}

/**
 * Dependencies for {@link createUsagePollingRestarter}.
 *
 * Everything the callback needs is injected rather than closed over. The
 * callback used to be defined inline inside `startServer()`, which meant the
 * production wiring — the only place an account added at runtime is actually
 * handed to a poller — could not be exercised without booting a whole server.
 * That is how PR #487 shipped with OpenRouter never polled while every
 * helper-level test stayed green: the helpers were tested, the wiring that
 * called them was not.
 *
 * `startRefreshBackedPolling` and `intervalMs` are injected (instead of the
 * callback reaching for module-level `startUsagePollingWithRefresh` and
 * `config.getUsagePollIntervalMs()`) so the factory is pure with respect to
 * config and a test can drive it with mocks.
 */
export interface UsagePollingRestarterDeps {
	serverId: string;
	dbOps: DatabaseOperations;
	usageCache: UsageCacheRegistrar & { stopPolling(accountId: string): void };
	/** Starts refresh-backed polling; `startUsagePollingWithRefresh` at runtime. */
	startRefreshBackedPolling: (account: Account, intervalMs: number) => void;
	intervalMs: number;
	log: Logger;
}

/**
 * Build the `registerPollingRestarter` callback for one server.
 *
 * This is the callback every runtime account-add path reaches through
 * `registerPollingRestarter`, so it must never throw: the caller is a
 * best-effort hook that must not fail the HTTP response. Returns `true` when
 * polling was actually registered, `false` otherwise (unknown account,
 * unsupported provider, or missing credentials).
 */
export function createUsagePollingRestarter(
	deps: UsagePollingRestarterDeps,
): (accountId: string) => Promise<boolean> {
	const {
		serverId,
		dbOps,
		usageCache,
		startRefreshBackedPolling,
		intervalMs,
		log,
	} = deps;
	return async (accountId: string) => {
		const account = await dbOps.getAccount(accountId);
		if (!account) {
			log.warn(
				`Cannot restart usage polling: account ${accountId} not found on ${serverId}`,
			);
			return false;
		}
		// API-key providers (Kilo, OpenRouter, NanoGPT, Zai, Minimax) authenticate
		// with `api_key` alone, so they must be handled before the
		// refresh-backed branch below: `supportsUsagePollingForAccount` excludes
		// them by design, and even if it did not, the token check and the
		// refresh-backed token provider both expect an access/refresh token.
		if (isApiKeyUsagePollingProvider(account.provider)) {
			usageCache.stopPolling(accountId);
			const started = startApiKeyUsagePolling(
				account,
				usageCache,
				intervalMs,
				dbOps,
				log,
			);
			if (started) {
				log.info(
					`Restarting usage polling for account ${account.name} on ${serverId}`,
				);
			} else {
				// Debug, not warn: startApiKeyUsagePolling already warned about the
				// missing API key, and the caller is a best-effort account-creation
				// hook that must not fail the HTTP response.
				log.debug(
					`Cannot restart usage polling: account ${account.name} has no API key`,
				);
			}
			return started;
		}
		if (!supportsUsagePollingForAccount(account)) {
			// Debug, not warn: every account creation now asks to start polling,
			// so this fires routinely for the many API-key providers that have
			// no usage endpoint. That is the expected answer, not a problem.
			log.debug(
				`Cannot restart usage polling: account ${account.name} does not support usage polling (provider or custom endpoint)`,
			);
			return false;
		}
		if (!account.access_token && !account.refresh_token) {
			log.warn(
				`Cannot restart usage polling: account ${account.name} has no tokens`,
			);
			return false;
		}
		log.info(
			`Restarting usage polling for account ${account.name} on ${serverId}`,
		);
		usageCache.stopPolling(accountId);
		startRefreshBackedPolling(account, intervalMs);
		return true;
	};
}

// Helper function to resolve dashboard assets with fallback
function resolveDashboardAsset(assetPath: string): string | null {
	try {
		// Try resolving as a package first
		return Bun.resolveSync(
			`@better-ccflare/dashboard-web/dist${assetPath}`,
			dirname(import.meta.path),
		);
	} catch {
		// Fallback to relative path within the repo (development / mono-repo usage)
		try {
			return Bun.resolveSync(
				`../../../packages/dashboard-web/dist${assetPath}`,
				dirname(import.meta.path),
			);
		} catch {
			return null;
		}
	}
}

// Helper function to serve dashboard files with proper headers
function serveDashboardFile(
	assetPath: string,
	contentType?: string,
	cacheControl?: string,
): Response {
	// Security headers for dashboard files
	const securityHeaders: Record<string, string> = {
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
		"X-XSS-Protection": "1; mode=block",
		"Referrer-Policy": "strict-origin-when-cross-origin",
	};

	// Add Content Security Policy for HTML files
	const isHtml = assetPath.endsWith(".html") || contentType === "text/html";
	if (isHtml) {
		// Strict CSP for React apps: only bundled scripts and styles from same origin
		securityHeaders["Content-Security-Policy"] = [
			"default-src 'self'",
			"script-src 'self'", // Only bundled scripts from same origin (no inline)
			"style-src 'self' 'unsafe-inline'", // CSS-in-JS and Tailwind require inline styles
			"img-src 'self' data:",
			"font-src 'self' data:",
			"connect-src 'self'", // API calls to same origin only
			"frame-ancestors 'none'",
			"base-uri 'self'",
			"form-action 'self'",
		].join("; ");
	}

	// First, try to serve from embedded assets (production)
	if (embeddedDashboard?.[assetPath]) {
		const asset = embeddedDashboard[assetPath];
		const buffer = Buffer.from(asset.content, "base64");
		return new Response(buffer, {
			headers: {
				"Content-Type": contentType || asset.contentType,
				"Cache-Control": cacheControl || CACHE.CACHE_CONTROL_NO_CACHE,
				...securityHeaders,
			},
		});
	}

	// Fallback: try file system (development)
	const fullPath = resolveDashboardAsset(assetPath);
	if (!fullPath) {
		return new Response("Not Found", { status: HTTP_STATUS.NOT_FOUND });
	}

	// Auto-detect content type if not provided
	if (!contentType) {
		if (assetPath.endsWith(".js")) contentType = "application/javascript";
		else if (assetPath.endsWith(".css")) contentType = "text/css";
		else if (assetPath.endsWith(".html")) contentType = "text/html";
		else if (assetPath.endsWith(".json")) contentType = "application/json";
		else if (assetPath.endsWith(".svg")) contentType = "image/svg+xml";
		else contentType = "text/plain";
	}

	return new Response(Bun.file(fullPath), {
		headers: {
			"Content-Type": contentType,
			"Cache-Control": cacheControl || CACHE.CACHE_CONTROL_NO_CACHE,
			...securityHeaders,
		},
	});
}

// Module-level server instance
let serverInstance: ReturnType<typeof serve> | null = null;
let registeredServerId: string | null = null;
let stopRetentionJob: (() => void) | null = null;
let stopOAuthCleanupJob: (() => void) | null = null;
let stopRateLimitCleanupJob: (() => void) | null = null;
let stopDataCleanupJob: (() => void) | null = null;
let stopVacuumCatchUpJob: (() => void) | null = null;
let stopWalCheckpointJob: (() => void) | null = null;
let stopWalTruncateJob: (() => void) | null = null;
let stopIntegritySchedulerJob: (() => void) | null = null;
let stopModelCatalogRefreshJob: (() => void) | null = null;
let autoRefreshScheduler: AutoRefreshScheduler | null = null;
let cacheKeepaliveScheduler: CacheKeepaliveScheduler | null = null;
let memoryMonitorInterval: Timer | null = null;
// Track usage polling retry timeouts for cleanup
const usagePollingRetryTimeouts = new Map<string, NodeJS.Timeout>();

// SSL/TLS configuration
let tlsEnabled = false;

/**
 * Adopt, once, what the combo environment variables used to decide.
 *
 * The switches for combo routing and its session fallback now live in the
 * dashboard and are read from the config file only — an environment variable
 * that could override them would force the UI to draw a control that accepts a
 * click and does nothing. So the old variables are read here, at boot, written
 * into the file, and never consulted again.
 *
 * The same pass covers an install that has combos but never set the variable:
 * it was routing through them, and an upgrade must not stop that in silence.
 *
 * Failure is not fatal: the settings stay at their defaults and the operator
 * can set them in the dashboard, which is the whole point of moving them there.
 */
async function adoptLegacyRoutingSettings(
	config: Config,
	dbOps: DatabaseOperations,
) {
	const log = new Logger("Startup");
	try {
		const combos = await dbOps.listCombos();
		for (const note of config.adoptLegacyRoutingSettings(combos.length > 0)) {
			log.info(note);
		}
	} catch (err) {
		log.warn(
			`Could not adopt the legacy combo settings: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

// Startup maintenance (one-shot): cleanup only (compaction available via API endpoint)
async function runStartupMaintenance(dbOps: DatabaseOperations) {
	const log = new Logger("StartupMaintenance");
	// Runs the "data-retention-cleanup" interval's own callback via
	// intervalManager.runNow() instead of duplicating its retention logic
	// here. Two independent code paths writing retentionState could race — a
	// startup run that outlives the first hourly tick would overwrite that
	// tick's newer result — because only the periodic registration's
	// isRunning flag guarded against overlap. runNow() shares that exact flag
	// (registered with maxConcurrent: 1), so at most one retention run is
	// ever in flight regardless of whether startup or the interval triggered
	// it, closing the race entirely (Greptile, PR #390). The interval must
	// already be registered before this runs — see the call site.
	const ran = await intervalManager.runNow("data-retention-cleanup");
	if (!ran) {
		log.warn(
			"Skipped startup retention cleanup - periodic run already in progress",
		);
	}
	try {
		// Clean up expired OAuth sessions
		const removedSessions = await dbOps.cleanupExpiredOAuthSessions();
		if (removedSessions > 0) {
			log.info(
				`Startup cleanup removed ${removedSessions} expired OAuth sessions`,
			);
		}
	} catch (err) {
		log.error(`OAuth session cleanup error: ${err}`);
	}
	try {
		// Clear expired rate_limited_until values. Each cleared row is fed to
		// the circuit breaker via recordSuccess — the active-clear path from
		// the circuit-breaker integration design §3. Without this, the breaker
		// would keep an account failed-fast AFTER the upstream recovered
		// (Risk 2, HIGH).
		const now = Date.now();
		const clearedRows = await dbOps.clearExpiredRateLimits(now);
		for (const row of clearedRows) {
			forceCloseCircuit({ provider: row.provider, accountId: row.id }, now);
		}
		if (clearedRows.length > 0) {
			log.info(
				`Cleared ${clearedRows.length} expired rate_limited_until entries`,
			);
		} else {
			log.info("No expired rate_limited_until entries found to clear");
		}
	} catch (err) {
		log.error(`Rate limit cleanup error: ${err}`);
	}
	try {
		// Prune old agent workspaces (not seen in 7 days)
		const { agentRegistry } = await import("@better-ccflare/agents");
		await agentRegistry.pruneOldWorkspaces();
		log.info("Pruned old agent workspaces");
	} catch (err) {
		log.error(`Agent workspace pruning error: ${err}`);
	}
	// Return a no-op stopper for compatibility
	return () => {};
}

/**
 * Pre-warm Bedrock model and inference profile caches for faster first request
 */
async function prewarmBedrockCache(account: Account, region: string) {
	const logger = new Logger("BedrockCachePrewarm");

	try {
		// Pre-warm model cache
		await translateModelName("claude-opus-4-6", account);

		// Pre-warm inference profile cache
		await canUseInferenceProfileDynamic(
			"claude-opus-4-6",
			"geographic",
			account,
		);

		logger.info(`Successfully pre-warmed Bedrock caches for region ${region}`);
	} catch (error) {
		logger.error(
			`Failed to pre-warm Bedrock caches for region ${region}: ${(error as Error).message}`,
		);
	}
}

/** What {@link createRefreshBackedTokenProvider} needs from the server. */
export interface RefreshBackedTokenProviderDeps {
	getAccount(accountId: string): Promise<Account | null>;
	getValidAccessToken(account: Account): Promise<string>;
}

/**
 * Token provider for usage polling: re-read the account's tokens from the DB
 * on every call (OpenAI and Anthropic rotate refresh tokens, and re-auth
 * replaces them), then let the token manager refresh if needed. It never
 * touches the persisted pause state — the token manager does not care
 * whether the account is paused, and the old resume/pause toggle rewrote an
 * automatic pause_reason (overage, rate_limit_window) to "manual", which
 * blocked auto-resume, and briefly exposed a paused account to traffic.
 */
export function createRefreshBackedTokenProvider(
	account: Account,
	deps: RefreshBackedTokenProviderDeps,
): () => Promise<string> {
	return async () => {
		const current = await deps.getAccount(account.id);
		if (current) {
			account.access_token = current.access_token;
			account.refresh_token = current.refresh_token;
			account.expires_at = current.expires_at;
		}
		return deps.getValidAccessToken(account);
	};
}

/**
 * Start usage polling for an account with automatic token refresh.
 * Polling runs regardless of the account's paused state and leaves that state
 * untouched — see {@link createRefreshBackedTokenProvider}.
 */
function startUsagePollingWithRefresh(
	account: Account,
	proxyContext: ProxyContext,
	startupDelayMs: number = 0,
	intervalMs: number = 90000,
) {
	const logger = new Logger("UsagePolling");
	const MAX_RETRY_ATTEMPTS = 10;
	let retryCount = 0;

	// Initial polling with token refresh
	const pollWithRefresh = async () => {
		try {
			// Fresh token on every poll, read back from the DB first so a
			// rotated or re-authenticated token is never missed.
			const tokenProvider = createRefreshBackedTokenProvider(account, {
				getAccount: (accountId) => proxyContext.dbOps.getAccount(accountId),
				getValidAccessToken: (acc) => getValidAccessToken(acc, proxyContext),
			});

			// Start usage polling with the token provider
			usageCache.startPolling(
				account.id,
				tokenProvider,
				account.provider,
				intervalMs,
				undefined, // customEndpoint
				(accountId) => {
					// Usage window has rolled over — reset session tracking so the
					// dashboard reflects the new window without waiting for the next request.
					proxyContext.dbOps
						.resetAccountSession(accountId, Date.now())
						.catch((err) =>
							logger.warn(
								`Failed to reset session for account ${accountId} on window reset: ${err}`,
							),
						);
				},
				(accountId) => {
					// Usage API shows available capacity (<100%). If rate_limited_until is
					// set in the future (seat-reassignment case), clear it now rather than
					// waiting for the natural expiry timer — the polling loop has confirmed
					// the seat is available again.
					proxyContext.dbOps
						.getAccount(accountId)
						.then((acc) => {
							if (
								acc?.rate_limited_until &&
								Number(acc.rate_limited_until) > Date.now()
							) {
								return proxyContext.dbOps
									.forceResetAccountRateLimit(accountId)
									.then(() => {
										logger.info(
											`Cleared stale rate_limited_until for account ${acc.name} (${accountId}): usage polling shows available capacity (seat reassignment or early reset)`,
										);
									});
							}
						})
						.catch((err) =>
							logger.warn(
								`Failed to check/clear rate_limited_until for account ${accountId} on capacity restore: ${err}`,
							),
						);
				},
				(accountId, observedAt) => {
					// Usage API shows a fresh weekly window (0% utilization, resets_at
					// unknown) but rate_limit_reset is still a stale future timestamp from
					// an earlier 429 — this blocks AutoRefreshScheduler's probe gate and
					// pins the account last in strict drain-soonest ranking forever (#443).
					// Clear it so the account gets probed on the next scheduler tick.
					//
					// clearStaleRateLimitReset guards on two things:
					//   1. value match — rate_limit_reset still equals the value we just
					//      read, so a write that lands between our read and this write
					//      simply misses the WHERE clause instead of being clobbered.
					//   2. write-time ≤ observation-time — rate_limit_reset_at (stamped
					//      whenever rate_limit_reset is written) must be no newer than
					//      observedAt, the instant the poller saw this contradiction. This
					//      closes a second race Greptile flagged in round 2: a *genuine*
					//      429 can land after observedAt but before getAccount() below
					//      resolves, so its value alone would satisfy guard #1 even though
					//      it's a brand new legitimate rate limit, not the stale one we
					//      observed. The write-time check rejects that case regardless of
					//      read/write ordering.
					proxyContext.dbOps
						.getAccount(accountId)
						.then((acc) => {
							const staleReset = Number(acc?.rate_limit_reset);
							if (acc?.rate_limit_reset && staleReset > Date.now()) {
								return proxyContext.dbOps
									.clearStaleRateLimitReset(accountId, staleReset, observedAt)
									.then((cleared) => {
										if (cleared) {
											logger.info(
												`Cleared stale rate_limit_reset for account ${acc.name} (${accountId}): usage polling shows fresh weekly window (out-of-band reset)`,
											);
										}
									});
							}
						})
						.catch((err) =>
							logger.warn(
								`Failed to check/clear rate_limit_reset for account ${accountId} on weekly reset detection: ${err}`,
							),
						);
				},
				createUsageSnapshotRecorder(account, proxyContext.dbOps, logger),
			);

			// Reset retry count on success
			retryCount = 0;
			// Clear any tracked timeout since we succeeded
			const existingTimeout = usagePollingRetryTimeouts.get(account.id);
			if (existingTimeout) {
				clearTimeout(existingTimeout);
				usagePollingRetryTimeouts.delete(account.id);
			}
		} catch (error) {
			logger.error(
				`Error starting usage polling for account ${account.name}:`,
				{
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
					accountId: account.id,
					provider: account.provider,
					timestamp: new Date().toISOString(),
					hasAccessToken: !!account.access_token,
					hasRefreshToken: !!account.refresh_token,
					expiresAt: account.expires_at
						? new Date(account.expires_at).toISOString()
						: null,
				},
			);

			// Log additional context for common error types
			if (error instanceof Error) {
				if (
					error.message.includes("401") ||
					error.message.includes("Unauthorized")
				) {
					logger.error(
						`Authentication failed for account ${account.name} - check API credentials`,
						{
							accountId: account.id,
							error: error.message,
						},
					);
				} else if (
					error.message.includes("network") ||
					error.message.includes("fetch")
				) {
					logger.error(
						`Network error for account ${account.name} - check connectivity`,
						{
							accountId: account.id,
							error: error.message,
						},
					);
				} else if (error.message.includes("rate limit")) {
					logger.error(
						`Rate limited for account ${account.name} - backing off`,
						{
							accountId: account.id,
							error: error.message,
						},
					);
				}
			}

			// Clear any existing retry timeout before scheduling a new one
			const existingTimeout = usagePollingRetryTimeouts.get(account.id);
			if (existingTimeout) {
				clearTimeout(existingTimeout);
				usagePollingRetryTimeouts.delete(account.id);
			}

			// Check if we've exceeded max retry attempts
			retryCount++;
			if (retryCount >= MAX_RETRY_ATTEMPTS) {
				logger.error(
					`Max retry attempts (${MAX_RETRY_ATTEMPTS}) reached for account ${account.name}. Please check the account configuration and try restarting the server after resolving issues.`,
				);
				return;
			}

			// Retry with exponential backoff (5 min, 10 min, 20 min, ...)
			const baseDelayMs = 5 * 60 * 1000; // 5 minutes
			const delayMs = Math.min(
				baseDelayMs * 2 ** (retryCount - 1),
				60 * 60 * 1000, // Cap at 1 hour
			);
			logger.info(
				`Scheduling retry ${retryCount}/${MAX_RETRY_ATTEMPTS} for account ${account.name} in ${Math.round(delayMs / 1000 / 60)} minutes`,
			);

			const timeoutId = setTimeout(() => {
				logger.info(
					`Retrying usage polling for account ${account.name} (attempt ${retryCount}/${MAX_RETRY_ATTEMPTS})`,
				);
				usagePollingRetryTimeouts.delete(account.id);
				pollWithRefresh();
			}, delayMs);

			// Track the timeout for cleanup
			usagePollingRetryTimeouts.set(account.id, timeoutId);
		}
	};

	// Start the polling (with optional startup delay to stagger multiple accounts)
	if (startupDelayMs > 0) {
		setTimeout(() => pollWithRefresh(), startupDelayMs);
	} else {
		pollWithRefresh();
	}
}

// shouldRunVacuumCatchUp(), VACUUM_CATCHUP_FREELIST_RATIO_THRESHOLD, and
// VACUUM_CATCHUP_MAX_PAGES_PER_TICK moved to ./vacuum-scheduler.ts
// (internal-5) — see that module's doc comment for why.

// Export for programmatic use
let serverLifecycleOwned = false;

export default async function startServer(options?: {
	port?: number;
	withDashboard?: boolean;
	sslKeyPath?: string;
	sslCertPath?: string;
}) {
	// From here on, this process owns a server lifecycle: the module-scope
	// signal handlers below act, and the CLI's own handlers stand down.
	serverLifecycleOwned = true;
	// Headless serve mode has no TUI to protect: route WARN/ERROR (and any
	// enabled level) to the console so journald/terminal actually see them.
	setConsoleLogging(true);
	// Return existing server if already running
	if (serverInstance) {
		const existingPort = serverInstance.port;
		if (typeof existingPort !== "number") {
			throw new Error("Server instance has no valid port");
		}
		return {
			port: existingPort,
			stop: () => {
				if (serverInstance) {
					serverInstance.stop();
					serverInstance = null;
				}
			},
		};
	}

	const {
		port = NETWORK.DEFAULT_PORT,
		withDashboard = true,
		sslKeyPath,
		sslCertPath,
	} = options || {};

	// Enable TLS if both certificate paths are provided
	tlsEnabled = !!(sslKeyPath && sslCertPath);

	// Validate SSL certificate files if TLS is enabled
	let validatedSslKeyPath: string | undefined;
	let validatedSslCertPath: string | undefined;

	if (tlsEnabled && sslKeyPath && sslCertPath) {
		// Validate paths for security (prevent path traversal)
		try {
			validatedSslKeyPath = validatePathOrThrow(sslKeyPath, {
				description: "SSL key file",
			});
			validatedSslCertPath = validatePathOrThrow(sslCertPath, {
				description: "SSL certificate file",
			});
		} catch (error) {
			// Don't expose path details in error messages - log to server only
			console.error("SSL file path validation failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			throw new Error(
				"SSL file path validation failed. Check server logs for details.",
			);
		}

		if (!existsSync(validatedSslKeyPath)) {
			// Don't expose paths in error messages
			console.error("SSL key file not found", {
				path: validatedSslKeyPath,
			});
			throw new Error("SSL key file not found. Check server logs for details.");
		}
		if (!existsSync(validatedSslCertPath)) {
			// Don't expose paths in error messages
			console.error("SSL certificate file not found", {
				path: validatedSslCertPath,
			});
			throw new Error(
				"SSL certificate file not found. Check server logs for details.",
			);
		}
	}

	// Initialize DI container
	container.registerInstance(SERVICE_KEYS.Config, new Config());

	// Initialize payload encryption (no-op if PAYLOAD_ENCRYPTION_KEY is unset).
	// This must run before any database operations that read/write payloads.
	await initPayloadEncryption();

	// Initialize components
	const config = container.resolve<Config>(SERVICE_KEYS.Config);
	setProviderModelDefaultOverrides(
		filterEnabledProviderModelDefaultOverrides(
			config.getEnabledProviderModelDefaultProviders(),
			config.getProviderModelDefaultOverrides(),
		),
	);
	// The code that renames models lives in core and providers, neither of
	// which may depend on config; mirror the setting there before anything can
	// route. The config POST handler mirrors it again after a write.
	setForceAccountModel(config.getForceAccountModel());
	// Reasoning-effort clamping lives in openai-formats, which must not depend
	// on config: inject the operator capability map (CCFLARE_REASONING_EFFORTS
	// env > reasoning_efforts config field) here and on every change below.
	setReasoningEffortOverrides(config.getReasoningEffortOverrides());
	setCostTrackingEnabled(config.getCostTrackingEnabled());
	setCredentialMaskingEnabled(config.getCredentialMaskingEnabled());
	// Same constraint for "use extra usage": the usage snapshot that gates
	// admission is built in providers. Seed it from the environment first (a
	// one-time adoption into the config file), then mirror the result.
	const extraUsageNote = config.adoptUseExtraUsageFromEnv();
	if (extraUsageNote) new Logger("Startup").info(extraUsageNote);
	setUseExtraUsage(config.getUseExtraUsage());
	installOutboundProxy(() => config.getOutboundProxy());
	// The usage poller detects Codex window rollovers with the same predicate
	// as the traffic path, so it must ride the same window. Config cannot be
	// imported from @better-ccflare/providers, so hand the reader over once,
	// before any polling starts. Read lazily so a live config change applies.
	usageCache.setCodexRolloverPolicy({
		pinFiveHour: () => config.getCodexFiveHourWindowEnabled(),
	});
	const outboundProxyUrl = config.getOutboundProxy();
	if (outboundProxyUrl) {
		const { protocol, host } = new URL(outboundProxyUrl);
		new Logger("OutboundProxy").info(
			`Outbound proxy enabled: ${protocol}//${host}`,
		);
	}
	const runtime = config.getRuntime();
	// Override port if provided
	if (port !== runtime.port) {
		runtime.port = port;
	}

	// Process-local secret gating internal-probe markers (auto-refresh /
	// cache-keepalive self-loop requests) — see proxy-types.ts isInternalProbe
	// and AuthService#isInternalProbeRequest. Intentionally re-minted every
	// process start (not persisted): these self-loops originate from the same
	// process that mints the secret, so nothing outside this process ever
	// needs to know it across restarts.
	const internalProbeSecret = crypto.randomUUID();
	// Persisted secret shared with the CLI (via the same on-disk config file)
	// so `bun run cli --reauthenticate` / `--force-reset-rate-limit` can
	// notify this locally-running server of DB-side changes even when
	// API-key auth is enabled (issue #216). See AuthService#isLocalControlRequest.
	const localControlSecret = config.getLocalControlSecret();

	DatabaseFactory.initialize(undefined, runtime);
	const dbOps = await DatabaseFactory.getInstanceAsync();

	// Before anything can route: adopt the combo behaviour this install was
	// already running, so upgrading is never a silent routing change.
	await adoptLegacyRoutingSettings(config, dbOps);

	// One-time migration: promote pre-existing DBs from auto_vacuum=NONE to
	// INCREMENTAL. Fresh DBs created since ensureSchema() started issuing
	// `PRAGMA auto_vacuum = INCREMENTAL` are already in mode 2 and this is a
	// fast no-op. Existing DBs upgraded into this build run a full VACUUM
	// here — minutes on a multi-GB file. Done BEFORE the HTTP listener binds
	// so the proxy never sees a stalled writer slot. Gated on the operator
	// switch (internal-7) — see runVacuumBootstrap()'s doc comment for why:
	// without the gate, a still-mode-0 file would run this blocking VACUUM
	// even when the operator just disabled reclaim for a maintenance window.
	if (dbOps.isSQLite) {
		const startupLog = new Logger("Startup");
		runVacuumBootstrap(dbOps, config.getAutoVacuumEnabled(), startupLog);
	}

	// Start periodic integrity scheduler. The startup `PRAGMA integrity_check`
	// is intentionally gone — on multi-GB databases it blocked startup for
	// tens of seconds. The scheduler runs `quick_check` every few hours and
	// a full `integrity_check` + `foreign_key_check` daily (in a worker), and
	// surfaces results via /api/storage and the dashboard.
	stopIntegritySchedulerJob = startIntegrityScheduler(dbOps);

	const db = dbOps.getAdapter();
	const log = new Logger("Server");
	container.registerInstance(SERVICE_KEYS.Database, dbOps);

	// Initialize async DB writer
	const asyncWriter = new AsyncDbWriter();
	container.registerInstance(SERVICE_KEYS.AsyncWriter, asyncWriter);
	registerDisposable(asyncWriter);

	// Initialize pricing logger
	const pricingLogger = new Logger("Pricing");
	setPricingLogger(pricingLogger);

	const alertService = new AlertService(db, config, () =>
		dbOps.getAllAccounts(),
	);
	alertService.start();
	registerDisposable({ dispose: () => alertService.stop() });

	// Strategy is constructed below after RuntimeConfig is built. The router
	// accepts a getter so it can read the live (post-hot-reload) instance.
	let currentStrategy: LoadBalancingStrategy | null = null;

	// The model catalog needs a ProxyContext (account credentials, provider)
	// that is only constructed later in this function. The router is built
	// eagerly, so route through a mutable reference assigned once the
	// ProxyContext exists — mirrors the getStrategy() lazy-getter pattern above.
	let modelCatalogProxyContext: ProxyContext | null = null;

	// Minimal retention-job telemetry (#384): the periodic data-retention
	// cleanup below silently swallowed failures into a log line with no way
	// to tell "retention healthy" from "retention dead for weeks" apart from
	// tailing logs. Declared here (mirrors the currentStrategy /
	// modelCatalogProxyContext mutable-ref pattern above) so the router,
	// constructed eagerly below, can read it via a getter; the cleanup
	// callback mutates it in place once defined further down.
	const retentionState: RetentionStatus = {
		lastSuccessAt: null,
		lastError: null,
		lastErrorAt: null,
	};
	const getRetentionStatus = (): RetentionStatus => ({ ...retentionState });

	// The shared in-flight guard, the hourly tick, and the catch-up tick's
	// dispatch policy live in ./vacuum-scheduler.ts (internal-5) — see that
	// module's doc comment for why (testability: none of this was reachable
	// from a test while it lived in closures here).
	const vacuumScheduler = createVacuumScheduler({
		dbOps,
		config,
		asyncWriter,
		log,
	});

	// Registered here (before runStartupMaintenance() below) so intervalManager
	// has "data-retention-cleanup" on record and runNow() can find it — startup
	// maintenance triggers the very same callback via runNow() instead of
	// duplicating this logic, so both the boot-time run and the hourly tick
	// share one isRunning guard (maxConcurrent: 1) and can never race on
	// retentionState (Greptile, PR #390).
	const dataRetentionCleanup = async () => {
		const startTime = Date.now();
		try {
			const payloadDays = config.getDataRetentionDays();
			const requestDays = config.getRequestRetentionDays();
			const { removedRequests, removedPayloads, removedWebToolCalls } =
				await dbOps.cleanupOldRequests(
					payloadDays * TIME_CONSTANTS.DAY,
					requestDays * TIME_CONSTANTS.DAY,
					// Search traces are metadata (what ran, who served it), so they
					// follow the request window rather than the payload one.
					requestDays * TIME_CONSTANTS.DAY,
				);
			if (
				removedRequests > 0 ||
				removedPayloads > 0 ||
				removedWebToolCalls > 0
			) {
				log.info(
					`Periodic cleanup: removed ${removedRequests} requests, ${removedPayloads} payloads, ${removedWebToolCalls} web tool calls in ${Date.now() - startTime}ms`,
				);
				// Reclaim freed pages adaptively. incrementalVacuumAdaptive()
				// scales reclaim with the current freelist: in steady state it
				// returns a small chunk (or no-ops on an empty freelist), but
				// after a retention *drop* — which dumps a large surplus of free
				// pages onto the freelist — it drains that surplus over a handful
				// of hourly ticks instead of weeks. Each underlying worker call is
				// bounded (~64 MiB) and the per-tick total is capped (~1 GiB), with
				// yields between chunks, so the single writer slot is never held
				// long and concurrent main-thread writes (rate-limit updates, OAuth
				// refresh, post-processor inserts) aren't starved. Off-thread via
				// the incremental-vacuum worker. Fire-and-forget (via the vacuum
				// scheduler's shared guard) so the cleanup callback isn't blocked
				// on it.
				vacuumScheduler.runHourlyTick();
			}
			const usageHistoryDays = config.getUsageHistoryRetentionDays();
			const removedSnapshots = await dbOps.pruneUsageSnapshots(
				Date.now() - usageHistoryDays * TIME_CONSTANTS.DAY,
			);
			if (removedSnapshots > 0) {
				log.info(`Pruned ${removedSnapshots} old usage snapshots`);
			}
			retentionState.lastSuccessAt = Date.now();
			retentionState.lastError = null;
			retentionState.lastErrorAt = null;
		} catch (err) {
			log.error(`Periodic data retention cleanup error: ${err}`);
			retentionState.lastError =
				err instanceof Error ? err.message : String(err);
			retentionState.lastErrorAt = Date.now();
		}
	};

	// Periodic data retention cleanup every 1 hour (reduced from 6 hours for more aggressive cleanup).
	// Registered with immediate: false (default) — runStartupMaintenance()
	// below fires the first run via intervalManager.runNow() instead, so we
	// don't double-run at boot.
	const unregisterDataCleanup = registerCleanup({
		id: "data-retention-cleanup",
		callback: dataRetentionCleanup,
		minutes: 60, // every 1 hour
		// A batched cleanup can run long on a large backlog (#384) — long enough
		// to still be in flight when the next hourly tick fires, or when
		// runStartupMaintenance's runNow() call races a tick. Without this,
		// IntervalManager would allow overlapping runs, and the two completing
		// out of order could overwrite retentionState with a stale result (e.g.
		// an older failure clobbering a newer success in /health).
		maxConcurrent: 1,
		description: "Periodic data retention cleanup and incremental vacuum",
	});
	stopDataCleanupJob = unregisterDataCleanup;

	// Catch-up incremental vacuum: the hourly retention-driven tick above caps
	// reclaim at ~1 GiB, which cannot keep pace with a sustained delete rate
	// above that — on one production instance retention was removing
	// ~2.2 GiB/h of payload rows, so the freelist grew without bound purely
	// because the hourly path never got another turn soon enough. This runs
	// every 5 minutes; the dispatch policy (including its internal-2 busy-skip
	// telemetry) lives in vacuumScheduler.runCatchUpTick — see
	// ./vacuum-scheduler.ts.
	const unregisterVacuumCatchUp = registerCleanup({
		id: "vacuum-catchup",
		callback: vacuumScheduler.runCatchUpTick,
		minutes: 5,
		// Mirrors data-retention-cleanup's guard: incrementalVacuumAdaptive()
		// already bounds a single call, but a catch-up tick firing while the
		// previous one (or the hourly one) is still draining chunks would
		// double the writer-slot pressure this exists to avoid.
		maxConcurrent: 1,
		description: "Catch-up incremental vacuum when the freelist ratio is high",
	});
	stopVacuumCatchUpJob = unregisterVacuumCatchUp;

	const apiRouter = new APIRouter({
		db,
		config,
		dbOps,
		alertService,
		modelCatalog: {
			get: () => getModelCatalog(),
			codexModels: async (accountId: string) => {
				if (!modelCatalogProxyContext) return null;
				return getCodexModels(accountId, modelCatalogProxyContext);
			},
			openaiCompatibleModels: async (accountId: string) => {
				if (!modelCatalogProxyContext) return null;
				return getOpenAICompatibleModels(accountId, modelCatalogProxyContext);
			},
			refresh: async () => {
				if (!modelCatalogProxyContext) {
					return {
						success: false,
						error: "Model catalog is not initialized yet",
					};
				}
				const result = await refreshModelCatalog(modelCatalogProxyContext, {
					trigger: "manual",
				});
				return { success: result.success, error: result.error };
			},
		},
		runtime: {
			port,
			tlsEnabled,
		},
		getAsyncWriterHealth: () => asyncWriter.getHealth(),
		getUsageWorkerHealth: () => getUsageCollectorHealth(),
		getIntegrityStatus: () => dbOps.getIntegrityStatus(),
		getRetentionStatus,
		getVacuumStatus: () => dbOps.getVacuumStatus(),
		getStrategy: () => currentStrategy,
		internalProbeSecret,
		localControlSecret,
	});

	// Proxy authentication reuses the router's AuthService — one instance per
	// process, so a request that falls through to the proxy is authenticated
	// and usage-stamped once (#578).
	const authService = apiRouter.authService;

	// Run startup maintenance once (cleanup only) - fire and forget
	runStartupMaintenance(dbOps).catch((err) => {
		log.error("Startup maintenance failed:", err);
	});
	stopRetentionJob = () => {}; // No-op stopper

	// Set up periodic OAuth session cleanup (every hour)
	const unregisterOAuthCleanup = registerCleanup({
		id: "oauth-session-cleanup",
		callback: async () => {
			try {
				const removedSessions = await dbOps.cleanupExpiredOAuthSessions();
				if (removedSessions > 0) {
					log.debug(`Cleaned up ${removedSessions} expired OAuth sessions`);
				}
			} catch (err) {
				log.error(`OAuth session cleanup error: ${err}`);
			}
		},
		minutes: 60,
		description: "OAuth session cleanup",
	});

	stopOAuthCleanupJob = unregisterOAuthCleanup;

	// Set up periodic rate limit cleanup (every hour)
	const unregisterRateLimitCleanup = registerCleanup({
		id: "rate-limit-cleanup",
		callback: async () => {
			try {
				const now = Date.now();
				const clearedRows = await dbOps.clearExpiredRateLimits(now);
				for (const row of clearedRows) {
					forceCloseCircuit({ provider: row.provider, accountId: row.id }, now);
				}
				if (clearedRows.length > 0) {
					log.debug(
						`Cleared ${clearedRows.length} expired rate_limited_until entries`,
					);
				}
			} catch (err) {
				log.error(`Rate limit cleanup error: ${err}`);
			}
		},
		minutes: 60,
		description: "Rate limit cleanup",
	});

	stopRateLimitCleanupJob = unregisterRateLimitCleanup;

	// Set up periodic WAL checkpoint every 5 minutes to prevent unbounded WAL growth
	const unregisterWalCheckpoint = registerCleanup({
		id: "wal-checkpoint",
		callback: () => {
			try {
				dbOps.optimize(); // runs PRAGMA optimize + PRAGMA wal_checkpoint(PASSIVE)
			} catch (err) {
				log.error(`WAL checkpoint error: ${err}`);
			}
		},
		minutes: 5,
		description: "WAL checkpoint to prevent unbounded WAL file growth",
	});
	stopWalCheckpointJob = unregisterWalCheckpoint;

	// PASSIVE checkpoints never shrink the -wal file. Periodically run a
	// non-blocking wal_checkpoint(TRUNCATE) as well (default every 10 min,
	// CCFLARE_WAL_TRUNCATE_INTERVAL_MINUTES=0 disables). SQLite only.
	stopWalTruncateJob = startWalTruncateJob(dbOps);

	// Initialize load balancing strategy (will be created after runtime config)

	// Get the provider
	const provider = getProvider("anthropic");
	if (!provider) {
		throw new Error("Anthropic provider not available");
	}

	// Create runtime config
	const runtimeConfig: RuntimeConfig = {
		clientId: config.get(
			"client_id",
			"9d1c250a-e61b-44d9-88ed-5944d1962f5e",
		) as string,
		retry: {
			attempts: config.get("retry_attempts", 3) as number,
			delayMs: config.get("retry_delay_ms", 1000) as number,
			backoff: config.get("retry_backoff", 2) as number,
		},
		sessionDurationMs: config.get(
			"session_duration_ms",
			TIME_CONSTANTS.SESSION_DURATION_DEFAULT,
		) as number,
		port,
	};

	// Now create the strategy with runtime config
	const strategy = buildStrategy(
		config.getStrategy(),
		runtimeConfig.sessionDurationMs,
	);
	log.info(`Load-balancing strategy: ${config.getStrategy()}`);

	const strategyStore: StrategyStore = Object.assign(dbOps, {
		getAccountUtilization(accountId: string, provider: string): number | null {
			const data = usageCache.get(accountId);
			if (!data) return null;
			// Ranking, not gating: this feeds SessionStrategy's water-filling sort
			// across same-priority accounts, where a spent extra_usage pool is a
			// legitimate reason to prefer another account.
			return getRankingUtilizationForProvider(data, provider);
		},
		getAccountWeeklyReset(accountId: string, provider: string): number | null {
			const data = usageCache.get(accountId);
			if (!data) return null;
			const resetAt = extractWeeklyResetTime(data, provider);
			if (resetAt == null || resetAt <= Date.now()) return null;
			return resetAt;
		},
	});

	strategy.initialize?.(strategyStore);
	currentStrategy = strategy;

	await initProxy(() => config.getStorePayloads());

	// Proxy context
	const proxyContext: ProxyContext = {
		strategy,
		dbOps,
		runtime: runtimeConfig,
		config,
		provider,
		refreshInFlight: new Map(),
		asyncWriter,
		internalProbeSecret,
	};
	modelCatalogProxyContext = proxyContext;

	// Register this server's refresh clearing capability
	const serverId = `server-${runtime.port}`;
	// Track at module scope so handleGracefulShutdown can unregister cleanly.
	registeredServerId = serverId;
	registerRefreshClearer(serverId, (accountId: string) => {
		// Clear refresh cache for this account in this server's context
		proxyContext.refreshInFlight.delete(accountId);
		log.info(`Cleared refresh cache for account ${accountId} on ${serverId}`);
	});

	// Register this server's usage polling restart capability. The callback body
	// lives in createUsagePollingRestarter so the real runtime wiring — not just
	// the helpers it calls — is exercised by tests.
	registerPollingRestarter(
		serverId,
		createUsagePollingRestarter({
			serverId,
			dbOps,
			usageCache,
			log,
			intervalMs: config.getUsagePollIntervalMs(),
			startRefreshBackedPolling: (account, intervalMs) =>
				startUsagePollingWithRefresh(account, proxyContext, 0, intervalMs),
		}),
	);

	// Register this server's Codex usage refresher (the dashboard refresh
	// button). It reads the free ChatGPT usage endpoint first and falls back
	// to the quota-spending /responses probe only when that endpoint yields
	// nothing (custom endpoint, 403). See apps/server/src/codex-usage-refresher.ts.
	registerCodexUsageRefresher(
		serverId,
		createCodexUsageRefresher({
			getAccount: (accountId) => dbOps.getAccount(accountId),
			getAccessToken: (account) => getValidAccessToken(account, proxyContext),
			fetchFromUsageEndpoint: async (accessToken) => {
				const result = await fetchCodexUsageData(accessToken, {
					chatgptAccountId: extractChatgptAccountId(accessToken),
				});
				return { data: result.data, status: result.status };
			},
			usageEndpointAvailable: isCodexSubscriptionEndpoint,
			defaultEndpoint: CODEX_DEFAULT_ENDPOINT,
			resolvePingModel: async (accountId) => {
				// Ping with a model this account can actually address, and with the
				// cheapest one of those. A hardcoded name goes stale silently and
				// fatally: the subscription endpoint rejects an unknown model before
				// it accounts for quota, so the 400 carries no `x-codex-*` headers
				// and the refresh fails with nothing to show. The account's own
				// listing already answers the "which models exist" half for the
				// family mapping — reuse it, and take the tail rather than the head,
				// because the reply is discarded as soon as the headers arrive and
				// the headers describe the subscription, not the model.
				// `CODEX_PING_MODEL` is only reached when that listing has never
				// been readable.
				try {
					return (
						lowestTierCodexModel(
							await getCodexModels(accountId, proxyContext),
						) ?? CODEX_PING_MODEL
					);
				} catch (error) {
					log.debug(
						`Codex usage refresh: could not resolve the model list for ${accountId}, pinging ${CODEX_PING_MODEL}: ${error}`,
					);
					return CODEX_PING_MODEL;
				}
			},
			fetchFromProbe: fetchCodexUsageOnDemand,
			probeResetTime: (response) =>
				getProvider("codex")?.parseRateLimit(response).resetTime ?? null,
			cacheSet: (accountId, data) => usageCache.set(accountId, data),
			getCachedUsage: (accountId) =>
				(usageCache.get(accountId) as UsageData | null) ?? null,
			resetSession: (accountId) =>
				dbOps.resetAccountSession(accountId, Date.now()),
			pinFiveHour: () => config.getCodexFiveHourWindowEnabled(),
			recordSnapshot: (accountId, accountName, usage, now, force) =>
				recordCodexUsageSnapshot(
					dbOps,
					accountId,
					accountName,
					usage,
					now,
					force,
				),
			updateRateLimitReset: async (accountId, resetMs) => {
				await db.run("UPDATE accounts SET rate_limit_reset = ? WHERE id = ?", [
					resetMs,
					accountId,
				]);
			},
			earliestResetMs: earliestCodexResetMs,
			log,
		}),
	);

	// Initialize auto-refresh scheduler (now that proxyContext is available)
	autoRefreshScheduler = new AutoRefreshScheduler(db, proxyContext);
	autoRefreshScheduler.start();
	registerAutoRefreshTrackingClearer(serverId, (accountId: string) => {
		autoRefreshScheduler?.clearAccountTracking(accountId);
	});

	// Initialize cache keepalive scheduler
	cacheKeepaliveScheduler = new CacheKeepaliveScheduler(proxyContext, config);
	cacheKeepaliveScheduler.start();

	// Initialize token health monitoring service
	startGlobalTokenHealthChecks(() => dbOps.getAllAccounts());

	// Hot reload strategy configuration
	config.on("change", ({ key }: { key: string }) => {
		if (key === "lb_strategy") {
			const newStrategyName = config.getStrategy();
			log.info(`Strategy configuration changed to: ${newStrategyName}`);
			const strategy = buildStrategy(
				newStrategyName,
				runtimeConfig.sessionDurationMs,
			);
			strategy.initialize?.(strategyStore);
			proxyContext.strategy = strategy;
			currentStrategy = strategy;
		}
		if (key === "reasoning_efforts") {
			setReasoningEffortOverrides(config.getReasoningEffortOverrides());
			log.info("Reasoning effort overrides reloaded");
		}
		// store_payloads changes are picked up automatically via the getStorePayloads getter
	});

	// Main server
	// Build server configuration with optional TLS and hostname binding
	const hostname = process.env.BETTER_CCFLARE_HOST || "0.0.0.0"; // Allow binding configuration
	try {
		const serverConfig = {
			port: runtime.port,
			hostname,
			idleTimeout: NETWORK.IDLE_TIMEOUT_MAX, // Max allowed by Bun
			...(tlsEnabled && validatedSslKeyPath && validatedSslCertPath
				? {
						tls: {
							key: readFileSync(validatedSslKeyPath),
							cert: readFileSync(validatedSslCertPath),
						},
					}
				: {}),
			async fetch(req: Request) {
				const url = new URL(req.url);

				// Debug endpoints expose heap snapshots (which contain secrets), so
				// restrict them to the socket peer being localhost. Checked here,
				// before auth/SPA handling, so every /api/debug path is covered.
				// Client-supplied forwarding headers are deliberately ignored.
				if (
					url.pathname === "/api/debug" ||
					url.pathname.startsWith("/api/debug/")
				) {
					const address = serverInstance?.requestIP(req)?.address ?? null;
					if (
						!isDebugAccessAllowed(
							address,
							process.env.CCFLARE_DEBUG_ALLOW_LAN === "1",
						)
					) {
						return new Response(
							JSON.stringify({
								type: "error",
								error: {
									type: "permission_error",
									message: "Debug endpoints are only available from localhost",
								},
							}),
							{
								status: 403,
								headers: { "Content-Type": "application/json" },
							},
						);
					}
				}

				// Serve the dashboard SPA + static assets BEFORE the
				// authentication-gated API router. The dashboard shell is public
				// content and the initial browser navigation cannot carry an API
				// key, so it must be reachable without auth. Auth-exempting these
				// paths inside the SHARED authenticateRequest() (used by both the
				// router and the proxy fallback below) instead reopened an
				// unauthenticated proxy-access bypass whenever the dashboard was
				// disabled or its assets were unavailable, since GET /foo would
				// fall through to the proxy and upstream providers accept
				// arbitrary paths. Serving here — gated on the dashboard actually
				// being available — means only genuine dashboard content skips
				// auth; every other path (API and proxy) is still authenticated
				// below.
				if (withDashboard && dashboardManifest) {
					// Serve dashboard static assets (hashed bundles, fonts, …)
					if (dashboardManifest[url.pathname]) {
						return serveDashboardFile(
							url.pathname,
							undefined,
							CACHE.CACHE_CONTROL_STATIC,
						);
					}

					// Client-side routing: serve index.html for SPA navigations.
					// Limited to GET/HEAD and to non-API, non-proxy, non-/health
					// paths so it never shadows an API route, the health endpoint,
					// or a proxy request (which must stay authenticated). Prefixes
					// mirror AuthService's own /v1, /messages classification
					// (auth-service.ts) exactly — no trailing slash required on
					// either — so this SPA-serving check and the auth-layer
					// classification never drift apart.
					// "/api" itself or "/api/…" only: the dashboard's own pages
					// /api-keys and /api-key-usage also start with "/api", and a
					// reload or bookmark of them fell through to the proxy (503
					// pool_exhausted, or a forwarded upstream request).
					const isApiOrProxyPath =
						url.pathname === "/api" ||
						url.pathname.startsWith("/api/") ||
						url.pathname.startsWith("/v1") ||
						url.pathname.startsWith("/messages") ||
						url.pathname === "/health";
					if (
						(req.method === "GET" || req.method === "HEAD") &&
						!isApiOrProxyPath
					) {
						return serveDashboardFile("/index.html", "text/html");
					}
				}

				// API routes (authenticated inside the router)
				const apiResponse = await apiRouter.handleRequest(url, req);
				if (apiResponse) {
					return apiResponse;
				}

				// All other paths go to proxy
				// Authenticate the proxy request with error handling to prevent bypass
				try {
					const authResult = await authService.authenticateRequest(
						req,
						url.pathname,
						req.method,
					);
					if (!authResult.isAuthenticated) {
						return new Response(
							JSON.stringify({
								type: "error",
								error: {
									type: "authentication_error",
									message: authResult.error || "Authentication failed",
								},
							}),
							{
								status: 401,
								headers: { "Content-Type": "application/json" },
							},
						);
					}

					// Authorization check - verify API key has permission for this endpoint
					if (authResult.apiKey) {
						const authzResult = await authService.authorizeEndpoint(
							authResult.apiKey,
							url.pathname,
							req.method,
						);

						if (!authzResult.authorized) {
							return new Response(
								JSON.stringify({
									type: "error",
									error: {
										type: "authorization_error",
										message: authzResult.reason || "Access denied",
									},
								}),
								{
									status: 403,
									headers: { "Content-Type": "application/json" },
								},
							);
						}
					}

					// Per-API-key restrictions travel down as an explicit argument
					// rather than being re-read inside the proxy: the full key
					// record is already in hand here, so enforcement costs no
					// extra DB read on the hot path. `toApiKeyRestrictions`
					// returns null for a key with all three columns NULL, and
					// there is no key at all in zero-keys mode (auth disabled) —
					// both of which make every downstream check a no-op.
					const apiKeyRestrictions = authResult.apiKey
						? toApiKeyRestrictions(authResult.apiKey)
						: null;

					// The proxy caches child budget rows and receives the key's current
					// window mode and routing overrides from this authenticated record.

					try {
						// Codex CLI first tries WebSocket transport for /v1/responses.
						// We only support HTTP — reject the upgrade cleanly so Codex
						// falls back to HTTPS without hitting the proxy with an empty body.
						if (
							req.headers.get("upgrade")?.toLowerCase() === "websocket" &&
							(url.pathname === "/v1/responses" ||
								url.pathname === "/v1/responses/compact")
						) {
							return new Response(
								JSON.stringify({
									type: "error",
									error: {
										type: "not_supported_error",
										message:
											"WebSocket transport is not supported. Codex will retry over HTTPS automatically.",
									},
								}),
								{
									status: 503,
									headers: { "Content-Type": "application/json" },
								},
							);
						}

						if (
							req.method === "POST" &&
							(url.pathname === "/v1/responses" ||
								url.pathname === "/v1/responses/compact")
						) {
							return await handleResponsesRequest(
								req,
								url,
								handleProxy as Parameters<typeof handleResponsesRequest>[2],
								proxyContext,
								authResult.apiKeyId,
								authResult.apiKeyName,
								apiKeyRestrictions,
								null,
								{
									limitWindowMode:
										authResult.apiKey?.limitWindowMode ?? "calendar",
									familyComboOverrides:
										authResult.apiKey?.familyComboOverrides ?? null,
								},
							);
						}
						return trackStreamForShutdown(
							await handleProxy(
								req,
								url,
								proxyContext,
								authResult.apiKeyId,
								authResult.apiKeyName,
								{
									restrictions: apiKeyRestrictions,
									limitWindowMode:
										authResult.apiKey?.limitWindowMode ?? "calendar",
									familyComboOverrides:
										authResult.apiKey?.familyComboOverrides ?? null,
								},
							),
						);
					} catch (proxyError) {
						const statusCode =
							typeof proxyError === "object" &&
							proxyError !== null &&
							"statusCode" in proxyError &&
							typeof (proxyError as { statusCode: unknown }).statusCode ===
								"number"
								? (proxyError as { statusCode: number }).statusCode
								: HTTP_STATUS.INTERNAL_SERVER_ERROR;

						log.error("Proxy request failed:", proxyError);

						const isServiceUnavailable =
							statusCode === HTTP_STATUS.SERVICE_UNAVAILABLE;

						return new Response(
							JSON.stringify({
								type: "error",
								error: {
									// "service_unavailable_error" is listed in
									// LOCAL_REFUSAL_ERROR_TYPES — the auto-refresh scheduler
									// recognises this shape as a local refusal, so keep the two
									// in sync.
									type: isServiceUnavailable
										? "service_unavailable_error"
										: "proxy_error",
									message: isServiceUnavailable
										? "Service temporarily unavailable. Please try again later."
										: "Proxy request failed",
								},
							}),
							{
								status: statusCode,
								headers: { "Content-Type": "application/json" },
							},
						);
					}
				} catch (authError) {
					// Log authentication errors for security monitoring
					log.error("Authentication service error:", authError);
					return new Response(
						JSON.stringify({
							type: "error",
							error: {
								type: "authentication_error",
								message: "Authentication service error",
							},
						}),
						{
							status: 401,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
			},
		};

		serverInstance = serve(serverConfig);
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "EADDRINUSE"
		) {
			console.error(
				`❌ Port ${runtime.port} is already in use. Please use a different port.`,
			);
			console.error(
				`   You can specify a different port with: --port <number>`,
			);
			void shutdown(); // Don't await to avoid async issues in catch
			process.exit(1);
		}
		throw error;
	}

	// Memory monitoring - log RSS every 60s with warnings at growth thresholds
	const baselineRss = process.memoryUsage.rss();
	const memLog = new Logger("MemoryMonitor");
	memoryMonitorInterval = setInterval(() => {
		const mem = process.memoryUsage();
		const rssMb = Math.round(mem.rss / 1024 / 1024);
		const heapMb = Math.round(mem.heapUsed / 1024 / 1024);
		const growthBytes = mem.rss - baselineRss;
		const growthMb = Math.round(growthBytes / 1024 / 1024);

		if (growthBytes > MEMORY_GROWTH_ERROR_BYTES) {
			memLog.error(
				`RSS: ${rssMb}MB, Heap: ${heapMb}MB, Growth: +${growthMb}MB (>1GB growth - potential leak)`,
			);
		} else if (growthBytes > MEMORY_GROWTH_WARN_BYTES) {
			memLog.warn(
				`RSS: ${rssMb}MB, Heap: ${heapMb}MB, Growth: +${growthMb}MB (>512MB growth)`,
			);
		} else {
			memLog.debug(
				`RSS: ${rssMb}MB, Heap: ${heapMb}MB, Growth: +${growthMb}MB`,
			);
		}
	}, MEMORY_MONITOR_INTERVAL_MS);
	memoryMonitorInterval.unref();

	// Log server startup (async)
	getVersion().then((version) => {
		if (!serverInstance) return;
		const protocol = tlsEnabled ? "https" : "http";
		const displayHost = hostname === "0.0.0.0" ? "localhost" : hostname;
		const dashboardStatus =
			withDashboard && dashboardManifest
				? `${protocol}://${displayHost}:${serverInstance.port}`
				: withDashboard && !dashboardManifest
					? "unavailable (assets not found)"
					: "disabled";
		console.log(`
🎯 better-ccflare Server v${version}
🌐 Port: ${serverInstance.port}
🌍 Host: ${hostname}
${tlsEnabled ? "🔒 TLS: enabled" : ""}
📊 Dashboard: ${dashboardStatus}
🔗 API Base: ${protocol}://${displayHost}:${serverInstance.port}/api

Available endpoints:
- POST   ${protocol}://localhost:${serverInstance.port}/v1/*            → Proxy to Claude API
- GET    ${protocol}://localhost:${serverInstance.port}/api/accounts    → List accounts
- POST   ${protocol}://localhost:${serverInstance.port}/api/accounts    → Add account
- DELETE ${protocol}://localhost:${serverInstance.port}/api/accounts/:id → Remove account
- GET    ${protocol}://localhost:${serverInstance.port}/api/stats       → View statistics
- POST   ${protocol}://localhost:${serverInstance.port}/api/stats/reset → Reset statistics
- GET    ${protocol}://localhost:${serverInstance.port}/api/config      → View configuration
- PATCH  ${protocol}://localhost:${serverInstance.port}/api/config      → Update configuration

⚡ Ready to proxy requests...
`);
	});

	// Log configuration
	console.log(
		`⚙️  Current strategy: ${config.getStrategy()} (default: ${DEFAULT_STRATEGY})`,
	);

	// Log initial account status
	const accounts = await dbOps.getAllAccounts();
	const activeAccounts = accounts.filter(
		(a) => !a.paused && (!a.expires_at || a.expires_at > Date.now()),
	);
	log.info(
		`Loaded ${accounts.length} accounts (${activeAccounts.length} active)`,
	);
	if (activeAccounts.length === 0) {
		log.warn(
			"No active accounts available - requests will be forwarded without authentication",
		);
	}

	// Start usage polling for refresh-backed providers (regardless of paused status).
	// Anthropic polls Claude quota windows; xAI polls Grok Build credits via
	// grok.com gRPC-web and may need to refresh an expired imported Grok CLI token
	// before the first usage fetch.
	const refreshBackedUsageAccounts = accounts.filter((a) =>
		supportsUsagePollingForAccount(a),
	);
	if (refreshBackedUsageAccounts.length > 0) {
		log.info(
			`Found ${refreshBackedUsageAccounts.length} refresh-backed usage account(s), starting usage polling...`,
		);
		for (const [index, account] of refreshBackedUsageAccounts.entries()) {
			log.debug(`Processing usage account: ${account.name}`, {
				accountId: account.id,
				provider: account.provider,
				hasAccessToken: !!account.access_token,
				hasRefreshToken: !!account.refresh_token,
				paused: account.paused,
				expiresAt: account.expires_at
					? new Date(account.expires_at).toISOString()
					: null,
			});

			if (account.access_token || account.refresh_token) {
				// Start usage polling with token refresh capability.
				// Usage data fetching should work independently of account paused status.
				// Stagger startup by 5s per account to avoid simultaneous rate-limit bursts.
				const startupDelayMs = index * 5000;
				startUsagePollingWithRefresh(
					account,
					proxyContext,
					startupDelayMs,
					config.getUsagePollIntervalMs(),
				);
				log.info(
					`Started usage polling for ${account.provider} account ${account.name}${startupDelayMs > 0 ? ` (delayed ${startupDelayMs / 1000}s)` : ""}`,
				);
			} else {
				log.warn(
					`Account ${account.name} has no access token or refresh token, skipping usage polling`,
				);
			}
		}
	} else {
		log.info(
			`No refresh-backed usage accounts found, usage polling will not start`,
		);
	}

	// Start usage polling for API-key providers (Kilo Gateway, OpenRouter,
	// NanoGPT, Zai) through the shared helper, which owns each provider's
	// wiring and is the same entry point the runtime polling restarter uses.
	// Sharing it means an account added at runtime is registered exactly like
	// one present at boot; previously OpenRouter had no bootstrap block at all,
	// so its credit balance never appeared on the dashboard.
	//
	// Minimax is deliberately excluded here: it keeps its dedicated, directly
	// tested bootstrap block below at boot, and the shared helper covers it on
	// the runtime restarter path, so the provider is never registered twice.
	const apiKeyPollingProviders = API_KEY_USAGE_POLLING_PROVIDERS.filter(
		(provider) => provider !== "minimax",
	);
	for (const provider of apiKeyPollingProviders) {
		const label = API_KEY_USAGE_POLLING_LABELS[provider] ?? provider;
		const providerAccounts = accounts.filter((a) => a.provider === provider);
		if (providerAccounts.length === 0) {
			log.info(`No ${label} accounts found, usage polling will not start`);
			continue;
		}
		log.info(
			`Found ${providerAccounts.length} ${label} accounts, starting usage polling...`,
		);
		for (const account of providerAccounts) {
			// The helper emits the per-account "no API key" warning itself, so a
			// failed registration needs no extra log line here.
			if (
				startApiKeyUsagePolling(
					account,
					usageCache,
					config.getUsagePollIntervalMs(),
					dbOps,
					log,
				)
			) {
				log.info(`Started usage polling for ${label} account ${account.name}`);
			}
		}
	}

	// Start usage polling for Minimax accounts (Token Plan `remains` endpoint)
	const minimaxAccounts = accounts.filter((a) => a.provider === "minimax");
	const registeredMinimaxAccountIds = bootstrapMinimaxUsagePolling(
		accounts,
		usageCache,
		config.getUsagePollIntervalMs(),
		dbOps,
		log,
	);
	if (minimaxAccounts.length === 0) {
		log.info(`No Minimax accounts found, usage polling will not start`);
	} else if (registeredMinimaxAccountIds.length > 0) {
		log.info(
			`Found ${minimaxAccounts.length} Minimax accounts, starting usage polling...`,
		);
		for (const accountId of registeredMinimaxAccountIds) {
			const account = accounts.find((a) => a.id === accountId);
			log.info(
				`Started usage polling for Minimax account ${account?.name ?? accountId}`,
			);
		}
	} else {
		// All Minimax accounts exist but lack API keys. Per-account WARN logs
		// already fired inside registerMinimaxUsagePolling; this summary
		// makes the diagnosis unambiguous: the reason polling did not start
		// is missing credentials, not a missing account. Matches the
		// nanogpt/zai/kilo phrasing style (Greptile #350 P2).
		log.info(
			`Found ${minimaxAccounts.length} Minimax account(s) but all lack API keys, usage polling will not start`,
		);
	}

	// Pre-warm Bedrock model and inference profile caches
	const bedrockAccounts = accounts.filter((a) => a.provider === "bedrock");
	if (bedrockAccounts.length > 0) {
		log.info(
			`Found ${bedrockAccounts.length} Bedrock accounts, pre-warming caches...`,
		);

		// Group accounts by region to avoid duplicate cache loads
		const regionMap = new Map<string, Account[]>();
		for (const account of bedrockAccounts) {
			const config = parseBedrockConfig(account.custom_endpoint);
			if (config) {
				const accounts = regionMap.get(config.region) || [];
				accounts.push(account);
				regionMap.set(config.region, accounts);
			}
		}

		// Pre-warm caches per region (don't block startup)
		for (const [region, regionAccounts] of regionMap) {
			prewarmBedrockCache(regionAccounts[0], region).catch((err) => {
				log.warn(
					`Failed to pre-warm Bedrock cache for region ${region}: ${err.message}`,
				);
			});
		}
	} else {
		log.info(`No Bedrock accounts found, cache pre-warming will not start`);
	}

	// Initialize NanoGPT pricing refresh if there are NanoGPT accounts (non-blocking)
	void initializeNanoGPTPricingIfAccountsExist(dbOps, pricingLogger);

	// Initialize the live Anthropic model catalog refresh scheduler (weekly by
	// default, configurable via BETTER_CCFLARE_MODELS_REFRESH_HOURS; a
	// "tick-and-check" scheduler that fires an initial check after a random
	// 30-120s delay, then re-checks every 15 minutes whether a refresh is due,
	// rather than a single long-lived interval timer).
	stopModelCatalogRefreshJob = initModelCatalogRefresh(proxyContext);

	const serverPort = serverInstance.port;
	if (typeof serverPort !== "number") {
		throw new Error("Server instance has no valid port");
	}

	return {
		port: serverPort,
		stop: () => {
			if (serverInstance) {
				serverInstance.stop();
				serverInstance = null;
			}
		},
	};
}

/**
 * How long shutdown waits for in-flight requests to complete before
 * force-closing them. Agent SSE streams can run for minutes, and a
 * mid-stream close is unrecoverable for the client (tokens were already
 * streamed), so this defaults generously. Supervisors must keep their stop
 * timeout (systemd TimeoutStopSec, wrapper SIGKILL delays) above this value
 * plus the watchdog margin or the drain gets SIGKILLed out from under us.
 */
// ── In-flight stream registry for shutdown ─────────────────────────────────
// Bun 1.x cannot escalate a graceful stop(): once stop() has removed the
// listener, a later stop(true) no longer terminates active connections
// (verified empirically on Bun 1.3.5). To force-close still-streaming
// responses at the drain deadline, every proxied response is wrapped in a
// pass-through whose controller can be errored explicitly.
//
// Each tracked stream also exposes a settlement promise. Force-close must
// await those settlements before usage-collector drain / DB disposal, or
// close/error finalizers that record the last usage events can still be
// racing the shutdown path.
type TrackedInflightStream = {
	abort: () => void;
	settled: Promise<void>;
};

const inflightStreams = new Set<TrackedInflightStream>();

export function trackStreamForShutdown(response: Response): Response {
	const body = response.body;
	if (!body) return response;
	const reader = body.getReader();
	let tracked: TrackedInflightStream | null = null;
	let settle!: () => void;
	const settled = new Promise<void>((resolve) => {
		settle = resolve;
	});
	const finish = () => {
		if (!tracked) return;
		inflightStreams.delete(tracked);
		tracked = null;
		settle();
	};
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const abort = () => {
				try {
					controller.error(new Error("server shutdown: drain deadline"));
				} catch {
					// already closed or errored
				}
				// Settlement waits for source cancellation so shutdown can
				// observe the terminal path even when no pull is scheduled.
				void reader.cancel().finally(() => finish());
			};
			tracked = { abort, settled };
			inflightStreams.add(tracked);
		},
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					finish();
					controller.close();
				} else {
					controller.enqueue(value);
				}
			} catch (error) {
				finish();
				try {
					controller.error(error);
				} catch {
					// already errored by abort
				}
			}
		},
		cancel(reason) {
			return reader
				.cancel(reason)
				.catch(() => {})
				.finally(() => finish());
		},
	});
	return new Response(stream, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

/**
 * Error every tracked in-flight stream and return both the abort count and a
 * promise that settles once every aborted stream has finished its terminal
 * close/error path.
 */
export function abortInflightStreams(): {
	aborted: number;
	settled: Promise<void>;
} {
	const streams = [...inflightStreams];
	inflightStreams.clear();
	for (const stream of streams) stream.abort();
	return {
		aborted: streams.length,
		settled: Promise.allSettled(streams.map((stream) => stream.settled)).then(
			() => undefined,
		),
	};
}

export const SHUTDOWN_DRAIN_MS_ENV = "CCFLARE_SHUTDOWN_DRAIN_MS";
const DEFAULT_SHUTDOWN_DRAIN_MS = 60_000;
/**
 * Upper clamp for the drain budget: keeps the watchdog setTimeout well
 * inside its 32-bit millisecond range (an overflowed delay fires
 * immediately, which would cut off the very streams being drained) and
 * keeps shutdown inside any sane service-manager stop timeout.
 */
export const MAX_SHUTDOWN_DRAIN_MS = 15 * 60 * 1000;
/** Budget for post-drain cleanup (DB writer, disposables) before force exit. */
const SHUTDOWN_WATCHDOG_MARGIN_MS = 15_000;

export function readShutdownDrainMs(): number {
	const raw = process.env[SHUTDOWN_DRAIN_MS_ENV];
	if (raw === undefined || raw === "") return DEFAULT_SHUTDOWN_DRAIN_MS;
	// Strict digits only: parseInt accepts numeric prefixes like "1abc" as 1,
	// which would silently shrink the drain budget to a millisecond.
	if (!/^\d+$/.test(raw)) return DEFAULT_SHUTDOWN_DRAIN_MS;
	// Number (not parseInt) so digit strings beyond MAX_SAFE_INTEGER still
	// compare correctly and clamp to the maximum instead of falling back to
	// the shorter default the operator did not ask for.
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) {
		return DEFAULT_SHUTDOWN_DRAIN_MS;
	}
	return Math.min(parsed, MAX_SHUTDOWN_DRAIN_MS);
}

// Deduplicates concurrent shutdown invocations (e.g. SIGINT arriving while
// SIGTERM is still awaiting serverInstance.stop()). Without this, the second
// invocation races on the same Bun server, worker, and DB writer.
let isShuttingDown = false;

// Graceful shutdown handler
async function handleGracefulShutdown(signal: string) {
	if (isShuttingDown) {
		console.log(`Ignoring ${signal} — shutdown already in progress`);
		return;
	}
	isShuttingDown = true;

	console.log(`\n👋 Received ${signal}, shutting down gracefully...`);

	// Hard upper bound on shutdown duration: the drain budget plus a margin
	// for the remaining cleanup. unref'd so it doesn't itself prevent a clean
	// exit if everything else finishes first. Exits with 0 because the
	// watchdog only fires on an expected SIGTERM that ran long, not on a
	// failure — code 1 would make systemd Restart=on-failure auto-restart
	// the unit instead of treating it as a normal stop.
	const drainMs = readShutdownDrainMs();
	const watchdogMs = drainMs + SHUTDOWN_WATCHDOG_MARGIN_MS;
	const watchdog = setTimeout(() => {
		console.error(
			`⚠️ Shutdown watchdog (${watchdogMs}ms) expired, forcing exit`,
		);
		process.exit(0);
	}, watchdogMs);
	watchdog.unref();

	try {
		// Stop scheduler triggers first so they don't add load while draining.
		// These calls only stop the recurring trigger; any in-flight task they
		// already kicked off continues until it finishes naturally.
		if (stopRetentionJob) {
			stopRetentionJob();
			stopRetentionJob = null;
		}
		if (stopOAuthCleanupJob) {
			stopOAuthCleanupJob();
			stopOAuthCleanupJob = null;
		}
		if (stopRateLimitCleanupJob) {
			stopRateLimitCleanupJob();
			stopRateLimitCleanupJob = null;
		}
		if (stopDataCleanupJob) {
			stopDataCleanupJob();
			stopDataCleanupJob = null;
		}
		if (stopVacuumCatchUpJob) {
			stopVacuumCatchUpJob();
			stopVacuumCatchUpJob = null;
		}
		if (stopWalCheckpointJob) {
			stopWalCheckpointJob();
			stopWalCheckpointJob = null;
		}
		if (stopWalTruncateJob) {
			stopWalTruncateJob();
			stopWalTruncateJob = null;
		}
		if (stopIntegritySchedulerJob) {
			stopIntegritySchedulerJob();
			stopIntegritySchedulerJob = null;
		}
		if (stopModelCatalogRefreshJob) {
			stopModelCatalogRefreshJob();
			stopModelCatalogRefreshJob = null;
		}
		if (autoRefreshScheduler) {
			autoRefreshScheduler.stop();
			autoRefreshScheduler = null;
		}
		if (cacheKeepaliveScheduler) {
			cacheKeepaliveScheduler.stop();
			cacheKeepaliveScheduler = null;
		}

		// Stop memory monitoring
		if (memoryMonitorInterval) {
			clearInterval(memoryMonitorInterval);
			memoryMonitorInterval = null;
		}

		// Stop token health monitoring
		stopGlobalTokenHealthChecks();

		// Unregister this server's Codex usage refresher, polling restarter,
		// and refresh clearer so the module-level registries don't keep stale
		// callbacks after restart. Mirrors the cleanup pattern used by the
		// schedulers above.
		if (registeredServerId) {
			unregisterCodexUsageRefresher(registeredServerId);
			unregisterPollingRestarter(registeredServerId);
			unregisterRefreshClearer(registeredServerId);
			unregisterAutoRefreshTrackingClearer(registeredServerId);
			registeredServerId = null;
		}

		// Clear all pending usage polling retry timeouts
		if (usagePollingRetryTimeouts.size > 0) {
			console.log(
				`Clearing ${usagePollingRetryTimeouts.size} pending usage polling retry timeout(s)...`,
			);
			for (const [
				_accountId,
				timeoutId,
			] of usagePollingRetryTimeouts.entries()) {
				clearTimeout(timeoutId);
			}
			usagePollingRetryTimeouts.clear();
		}

		// Drain in-flight requests before tearing down shared resources.
		// stop() without arguments stops accepting new connections while
		// letting active ones (including agent SSE streams) run to
		// completion; wait for pendingRequests to reach zero within the
		// drain budget, then force-close whatever remains.
		if (serverInstance) {
			serverInstance.stop();
			const deadline = Date.now() + drainMs;
			const initialPending = serverInstance.pendingRequests;
			if (initialPending > 0) {
				console.log(
					`Draining ${initialPending} in-flight request(s) (budget ${drainMs}ms)...`,
				);
			}
			while (serverInstance.pendingRequests > 0 && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
			const remaining = serverInstance.pendingRequests;
			if (remaining > 0) {
				console.error(
					`Drain budget exhausted; force-closing ${remaining} in-flight request(s)`,
				);
				// stop(true) cannot escalate an earlier graceful stop() on Bun 1.x
				// (verified on 1.3.5), so error the tracked response streams
				// directly; the call stays as belt-and-braces for Bun versions
				// where escalation works.
				serverInstance.stop(true);
				const { aborted, settled } = abortInflightStreams();
				if (aborted > 0) {
					console.error(`Errored ${aborted} tracked response stream(s)`);
				}
				// Force-cancelled streams still have close/error handlers that
				// record final usage. Await tracked stream settlements, then
				// wait for Bun's pending request counter to clear so those
				// finalizers can register before usage-collector drain and DB
				// disposal. Bounded by the remaining drain budget so a source
				// stream whose cancel() handler hangs can't silently consume
				// the watchdog margin reserved for DB/usage cleanup.
				await Promise.race([
					settled,
					new Promise<void>((resolve) =>
						setTimeout(resolve, Math.max(0, deadline - Date.now())),
					),
				]);
				while (serverInstance.pendingRequests > 0 && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
			}
		}

		usageCache.clear(); // Stop all usage polling
		await drainUsageCollector();
		await shutdown();
		console.log("✅ Shutdown complete");
		process.exit(0);
	} catch (error) {
		console.error("❌ Error during shutdown:", error);
		process.exit(1);
	}
}

// Register signal handlers
// Only act once this process actually owns a server lifecycle: for
// short-lived CLI commands (which import this module without starting a
// server) the CLI's own handlers own shutdown, and a second concurrent
// shutdown path could exit while the first is still disposing resources.
process.on("SIGINT", () => {
	if (!serverLifecycleOwned) return;
	handleGracefulShutdown("SIGINT");
});
process.on("SIGTERM", () => {
	if (!serverLifecycleOwned) return;
	handleGracefulShutdown("SIGTERM");
});

// Export helper to get the current protocol
export function getProtocol(): string {
	return tlsEnabled ? "https" : "http";
}

// Run server if this is the main entry point
if (import.meta.main) {
	// Parse command line arguments
	const args = process.argv.slice(2);
	let port: number | undefined;
	let sslKeyPath: string | undefined;
	let sslCertPath: string | undefined;

	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--port" && args[i + 1]) {
			port = Number.parseInt(args[i + 1], 10);
			i++; // Skip next arg
		} else if (args[i] === "--ssl-key" && args[i + 1]) {
			sslKeyPath = args[i + 1];
			i++; // Skip next arg
		} else if (args[i] === "--ssl-cert" && args[i + 1]) {
			sslCertPath = args[i + 1];
			i++; // Skip next arg
		}
	}

	// Use environment variables if no command line arguments
	if (!port && process.env.PORT) {
		port = Number.parseInt(process.env.PORT, 10);
	}
	if (!sslKeyPath && process.env.SSL_KEY_PATH) {
		sslKeyPath = process.env.SSL_KEY_PATH;
	}
	if (!sslCertPath && process.env.SSL_CERT_PATH) {
		sslCertPath = process.env.SSL_CERT_PATH;
	}

	// Set env vars if CLI flags were used (ensures consistency across modules)
	if (sslKeyPath) {
		process.env.SSL_KEY_PATH = sslKeyPath;
	}
	if (sslCertPath) {
		process.env.SSL_CERT_PATH = sslCertPath;
	}

	// Start the server asynchronously
	void startServer({ port, sslKeyPath, sslCertPath });
}
