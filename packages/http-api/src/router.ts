import { validateNumber } from "@better-ccflare/core";
import { BadRequest, Unauthorized } from "@better-ccflare/errors";
import {
	getPeakHoursState,
	getTokenHarborPeakState,
} from "@better-ccflare/proxy";
import {
	createAccountAddHandler,
	createAccountAutoFallbackHandler,
	createAccountAutoPauseOnOverageHandler,
	createAccountAutoRefreshHandler,
	createAccountBillingTypeHandler,
	createAccountCustomEndpointUpdateHandler,
	createAccountForceResetRateLimitHandler,
	createAccountModelFallbacksUpdateHandler,
	createAccountModelMappingsUpdateHandler,
	createAccountNightWindowHandler,
	createAccountPauseHandler,
	createAccountPeakHoursPauseHandler,
	createAccountPlanPriceHandler,
	createAccountPriorityUpdateHandler,
	createAccountRefreshUsageHandler,
	createAccountReloadHandler,
	createAccountRemoveHandler,
	createAccountRenameHandler,
	createAccountRequestTransformerUpdateHandler,
	createAccountResumeHandler,
	createAccountsListHandler,
	createAccountUsagePauseThresholdsHandler,
	createAlibabaCodingPlanAccountAddHandler,
	createAnthropicCompatibleAccountAddHandler,
	createAwsProfilesListHandler,
	createBedrockAccountAddHandler,
	createDeepseekAccountAddHandler,
	createKiloAccountAddHandler,
	createMetaAccountAddHandler,
	createMinimaxAccountAddHandler,
	createNanoGPTAccountAddHandler,
	createOllamaAccountAddHandler,
	createOllamaCloudAccountAddHandler,
	createOpenAIAccountAddHandler,
	createOpenRouterAccountAddHandler,
	createVertexAIAccountAddHandler,
	createZaiAccountAddHandler,
} from "./handlers/accounts";
import {
	createAgentPreferenceDeleteHandler,
	createAgentPreferenceUpdateHandler,
	createAgentsListHandler,
	createBulkAgentPreferenceUpdateHandler,
	createWorkspacesListHandler,
} from "./handlers/agents";
import { createAgentUpdateHandler } from "./handlers/agents-update";
import {
	createAlertAcknowledgeHandler,
	createAlertsAcknowledgeAllHandler,
	createAlertsConfigGetHandler,
	createAlertsConfigSetHandler,
	createAlertsHistoryHandler,
	createAlertsStreamHandler,
} from "./handlers/alerts";
import { createAnalyticsHandler } from "./handlers/analytics";
import { createApiKeyUsageHandler } from "./handlers/api-key-usage";
import {
	createApiKeyDeleteHandler,
	createApiKeyDisableHandler,
	createApiKeyEnableHandler,
	createApiKeyGetHandler,
	createApiKeyLimitsGetHandler,
	createApiKeyLimitsPutHandler,
	createApiKeyReloadSpendHandler,
	createApiKeyResetSpendHandler,
	createApiKeyRoutingUpdateHandler,
	createApiKeysGenerateHandler,
	createApiKeysListHandler,
	createApiKeysStatsHandler,
	createApiKeyUpdateRestrictionsHandler,
	createApiKeyUpdateRoleHandler,
	createApiKeyUpdateSpendLimitHandler,
} from "./handlers/api-keys";
import {
	createComboCreateHandler,
	createComboDeleteHandler,
	createComboGetHandler,
	createCombosListHandler,
	createComboUpdateHandler,
	createFamiliesListHandler,
	createFamilyAssignHandler,
	createSlotAddHandler,
	createSlotRemoveHandler,
	createSlotReorderHandler,
	createSlotUpdateHandler,
} from "./handlers/combos";
import { createComboFlowHandler } from "./handlers/combos-flow";
import { createConfigHandlers } from "./handlers/config";
import {
	createHeapSnapshotHandler,
	createHeapStatsHandler,
	createRssHandler,
} from "./handlers/debug";
import { createHealthHandler } from "./handlers/health";
import {
	createAnomalyInsightsHandler,
	createCacheInsightsHandler,
	createContextInsightsHandler,
} from "./handlers/insights";
import { createLogsStreamHandler } from "./handlers/logs";
import { createLogsHistoryHandler } from "./handlers/logs-history";
import { createCleanupHandler } from "./handlers/maintenance";
import { modelPricesHandler } from "./handlers/model-prices";
import {
	createModelsHandler,
	createModelsPreviewHandler,
	createModelsRefreshHandler,
} from "./handlers/models";
import {
	createAnthropicReauthCallbackHandler,
	createAnthropicReauthInitHandler,
	createCodeBuddyDeviceFlowInitHandler,
	createCodeBuddyDeviceFlowStatusHandler,
	createCodeBuddyReauthHandler,
	createCodexDeviceFlowInitHandler,
	createCodexDeviceFlowStatusHandler,
	createCodexReauthHandler,
	createOAuthCallbackHandler,
	createOAuthInitHandler,
	createQwenDeviceFlowInitHandler,
	createQwenDeviceFlowStatusHandler,
	createQwenReauthHandler,
} from "./handlers/oauth";
import {
	createRequestPayloadHandler,
	createRequestsDetailHandler,
	createRequestsSummaryHandler,
} from "./handlers/requests";
import { createRequestsStreamHandler } from "./handlers/requests-stream";
import {
	createRoutingObservationsHandler,
	getRoutingObservations,
} from "./handlers/routing-observations";
import { createSearchProviderHandlers } from "./handlers/search-providers";
import { createSessionAccountHandler } from "./handlers/sessions";
import { createStatsHandler, createStatsResetHandler } from "./handlers/stats";
import {
	createIntegrityCheckHandler,
	createStorageHandler,
} from "./handlers/storage";
import { createSystemInfoHandler } from "./handlers/system";
import {
	createAccountTokenHealthHandler,
	createReauthNeededHandler,
	createTokenHealthHandler,
} from "./handlers/token-health";
import { createUsageHistoryHandler } from "./handlers/usage-history";
import { createVersionCheckHandler } from "./handlers/version";
import { createWebToolCallHandlers } from "./handlers/web-tool-calls";
import { AuthService } from "./services/auth-service";
import { createSearchProviderStore } from "./services/search-providers";
import type { APIContext } from "./types";
import { errorResponse, jsonResponse } from "./utils/http-error";

/**
 * API Router that handles all API endpoints
 */
export class APIRouter {
	private context: APIContext;
	private handlers: Map<
		string,
		(req: Request, url: URL) => Response | Promise<Response>
	>;
	/** One AuthService per process: the proxy fallback in server.ts reuses this
	 * instance, so a request that falls through is authenticated (and its API
	 * key usage stamped) once (#578). */
	readonly authService: AuthService;
	private qwenStatusHandler: (sessionId: string) => Response;
	private codexStatusHandler: (sessionId: string) => Response;
	private codebuddyStatusHandler: (sessionId: string) => Response;
	// Assigned in registerHandlers(), which the constructor always runs first.
	private searchProviderHandlers!: ReturnType<
		typeof createSearchProviderHandlers
	>;
	private webToolCallHandlers!: ReturnType<typeof createWebToolCallHandlers>;

	constructor(context: APIContext) {
		this.context = context;
		this.handlers = new Map();
		this.authService = new AuthService(
			context.dbOps,
			context.internalProbeSecret,
			context.localControlSecret,
		);
		this.qwenStatusHandler = createQwenDeviceFlowStatusHandler();
		this.codexStatusHandler = createCodexDeviceFlowStatusHandler();
		this.codebuddyStatusHandler = createCodeBuddyDeviceFlowStatusHandler();
		this.registerHandlers();
	}

	private registerHandlers(): void {
		const {
			config,
			dbOps,
			getAsyncWriterHealth,
			getUsageWorkerHealth,
			getIntegrityStatus,
			getRetentionStatus,
			getVacuumStatus,
			getStrategy,
		} = this.context;

		// Create handlers
		const healthHandler = createHealthHandler(
			dbOps,
			config,
			getAsyncWriterHealth,
			getUsageWorkerHealth,
			getIntegrityStatus,
			undefined,
			getRetentionStatus,
			getVacuumStatus,
		);
		const statsHandler = createStatsHandler(dbOps);
		// cleanupOldRequests() calls made in THIS process (scheduled retention,
		// maintenance endpoint) invalidate the cached /api/stats payloads. The CLI
		// (`--clear-history`) runs in a separate process and does not reach this
		// listener; /api/stats may then serve stale data for up to its TTL (10s).
		// The router is built once per process, so the unsubscribe is not held.
		dbOps.onRequestsDeleted(() => statsHandler.clearCache());
		const statsResetHandler = createStatsResetHandler(dbOps, () =>
			statsHandler.clearCache(),
		);
		const storageHandler = createStorageHandler(dbOps);
		const integrityCheckHandler = createIntegrityCheckHandler(dbOps);
		const accountsHandler = createAccountsListHandler(
			dbOps,
			config,
			getStrategy,
		);
		const accountAddHandler = createAccountAddHandler(dbOps, config);
		const zaiAccountAddHandler = createZaiAccountAddHandler(dbOps);
		const minimaxAccountAddHandler = createMinimaxAccountAddHandler(dbOps);
		const deepseekAccountAddHandler = createDeepseekAccountAddHandler(dbOps);
		const vertexAIAccountAddHandler = createVertexAIAccountAddHandler(dbOps);
		const bedrockAccountAddHandler = createBedrockAccountAddHandler(dbOps);
		const awsProfilesListHandler = createAwsProfilesListHandler();
		const alibabaCodingPlanAccountAddHandler =
			createAlibabaCodingPlanAccountAddHandler(dbOps);
		const kiloAccountAddHandler = createKiloAccountAddHandler(dbOps);
		const openrouterAccountAddHandler =
			createOpenRouterAccountAddHandler(dbOps);
		const nanogptAccountAddHandler = createNanoGPTAccountAddHandler(dbOps);
		const anthropicCompatibleAccountAddHandler =
			createAnthropicCompatibleAccountAddHandler(dbOps);
		const ollamaAccountAddHandler = createOllamaAccountAddHandler(dbOps);
		const openaiAccountAddHandler = createOpenAIAccountAddHandler(dbOps);
		const _accountRemoveHandler = createAccountRemoveHandler(dbOps);
		const requestsSummaryHandler = createRequestsSummaryHandler(
			dbOps.getAdapter(),
			// Provider-wide windows (zai/deepseek/anthropic) first; TokenHarbor
			// has no provider-level window, so its state is resolved per account
			// and per model from that account's cached listing. A request whose
			// account has no listing stays null, exactly as before.
			(provider, ts, accountId, model) =>
				getPeakHoursState(provider, ts) ??
				(accountId
					? getTokenHarborPeakState(accountId, model, ts, false)
					: null),
		);
		const requestsDetailHandler = createRequestsDetailHandler(dbOps);
		const configHandlers = createConfigHandlers(
			config,
			this.context.runtime,
			this.context.modelCatalog,
		);
		const logsStreamHandler = createLogsStreamHandler();
		const logsHistoryHandler = createLogsHistoryHandler();
		const analyticsHandler = createAnalyticsHandler(this.context);
		const usageHistoryHandler = createUsageHistoryHandler(this.context);
		const cacheInsightsHandler = createCacheInsightsHandler(this.context);
		const anomalyInsightsHandler = createAnomalyInsightsHandler(this.context);
		const contextInsightsHandler = createContextInsightsHandler(this.context);
		const alertsHistoryHandler = createAlertsHistoryHandler(this.context);
		const alertsConfigGetHandler = createAlertsConfigGetHandler(this.context);
		const alertsConfigSetHandler = createAlertsConfigSetHandler(this.context);
		const alertsAckAllHandler = createAlertsAcknowledgeAllHandler(this.context);
		const alertsStreamHandler = createAlertsStreamHandler();
		const oauthInitHandler = createOAuthInitHandler(dbOps);
		const oauthCallbackHandler = createOAuthCallbackHandler(dbOps);
		const qwenDeviceFlowInitHandler = createQwenDeviceFlowInitHandler(dbOps);
		const qwenReauthHandler = createQwenReauthHandler(dbOps);
		const codexDeviceFlowInitHandler = createCodexDeviceFlowInitHandler(dbOps);
		const codexReauthHandler = createCodexReauthHandler(dbOps);
		const codebuddyDeviceFlowInitHandler =
			createCodeBuddyDeviceFlowInitHandler(dbOps);
		const codebuddyReauthHandler = createCodeBuddyReauthHandler(dbOps);
		const anthropicReauthInitHandler = createAnthropicReauthInitHandler(
			dbOps,
			config,
		);
		const anthropicReauthCallbackHandler = createAnthropicReauthCallbackHandler(
			dbOps,
			config,
		);
		const agentsHandler = createAgentsListHandler(dbOps);
		const workspacesHandler = createWorkspacesListHandler();
		const requestsStreamHandler = createRequestsStreamHandler();
		const cleanupHandler = createCleanupHandler(dbOps, config);
		const systemInfoHandler = createSystemInfoHandler();
		const versionCheckHandler = createVersionCheckHandler();

		// Debug/profiling handlers
		const heapStatsHandler = createHeapStatsHandler();
		const heapSnapshotHandler = createHeapSnapshotHandler();
		const rssHandler = createRssHandler();

		// API Key handlers
		const apiKeysListHandler = createApiKeysListHandler(dbOps);
		const apiKeysGenerateHandler = createApiKeysGenerateHandler(dbOps);
		const apiKeysStatsHandler = createApiKeysStatsHandler(dbOps);

		// Web-search provider handlers (store adapted from dbOps)
		// Read via the instance below, so no route depends on a constructor
		// local biome would strip the field out from under.
		this.searchProviderHandlers = createSearchProviderHandlers(
			createSearchProviderStore(dbOps),
		);

		// Web tool call traces (read-only; rows are written by the proxy)
		this.webToolCallHandlers = createWebToolCallHandlers(dbOps);

		// Register routes
		this.handlers.set("GET:/health", (_req, url) => healthHandler(url));
		this.handlers.set("GET:/api/stats", (_req, url) => statsHandler(url));
		this.handlers.set("POST:/api/stats/reset", () => statsResetHandler());
		this.handlers.set("GET:/api/storage", (_req, _url) => storageHandler());
		this.handlers.set("POST:/api/storage/integrity/check", (req) =>
			integrityCheckHandler(req),
		);
		this.handlers.set("GET:/api/accounts", () => accountsHandler());
		this.handlers.set("POST:/api/accounts", (req) => accountAddHandler(req));
		this.handlers.set("POST:/api/accounts/zai", (req) =>
			zaiAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/minimax", (req) =>
			minimaxAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/deepseek", (req) =>
			deepseekAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/vertex-ai", (req) =>
			vertexAIAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/bedrock", (req) =>
			bedrockAccountAddHandler(req),
		);
		this.handlers.set("GET:/api/aws/profiles", () => awsProfilesListHandler());
		this.handlers.set("POST:/api/accounts/alibaba-coding-plan", (req) =>
			alibabaCodingPlanAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/kilo", (req) =>
			kiloAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/openrouter", (req) =>
			openrouterAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/nanogpt", (req) =>
			nanogptAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/anthropic-compatible", (req) =>
			anthropicCompatibleAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/ollama", (req) =>
			ollamaAccountAddHandler(req),
		);
		const ollamaCloudAccountAddHandler =
			createOllamaCloudAccountAddHandler(dbOps);
		this.handlers.set("POST:/api/accounts/ollama-cloud", (req) =>
			ollamaCloudAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/openai-compatible", (req) =>
			openaiAccountAddHandler(req),
		);
		const metaAccountAddHandler = createMetaAccountAddHandler(dbOps);
		this.handlers.set("POST:/api/accounts/meta", (req) =>
			metaAccountAddHandler(req),
		);

		// Token health handlers
		const tokenHealthHandler = createTokenHealthHandler(dbOps);
		const reauthNeededHandler = createReauthNeededHandler(dbOps);

		this.handlers.set("GET:/api/token-health", tokenHealthHandler);
		this.handlers.set(
			"GET:/api/token-health/reauth-needed",
			reauthNeededHandler,
		);

		// Last-observed routing order per model family (display-only telemetry
		// from the proxy's own account selection -- see routing-observations.ts).
		const routingObservationsHandler = createRoutingObservationsHandler();
		this.handlers.set("GET:/api/routing/observations", () =>
			routingObservationsHandler(),
		);

		this.handlers.set("POST:/api/oauth/init", (req) => oauthInitHandler(req));
		this.handlers.set("POST:/api/oauth/callback", (req) =>
			oauthCallbackHandler(req),
		);
		this.handlers.set("POST:/api/oauth/qwen/init", (req) =>
			qwenDeviceFlowInitHandler(req),
		);
		this.handlers.set("POST:/api/oauth/qwen/reauth", (req) =>
			qwenReauthHandler(req),
		);
		this.handlers.set("POST:/api/oauth/anthropic/reauth/init", (req) =>
			anthropicReauthInitHandler(req),
		);
		this.handlers.set("POST:/api/oauth/anthropic/reauth/callback", (req) =>
			anthropicReauthCallbackHandler(req),
		);
		this.handlers.set("POST:/api/oauth/codex/init", (req) =>
			codexDeviceFlowInitHandler(req),
		);
		this.handlers.set("POST:/api/oauth/codex/reauth", (req) =>
			codexReauthHandler(req),
		);
		this.handlers.set("POST:/api/oauth/codebuddy/init", (req) =>
			codebuddyDeviceFlowInitHandler(req),
		);
		this.handlers.set("POST:/api/oauth/codebuddy/reauth", (req) =>
			codebuddyReauthHandler(req),
		);
		this.handlers.set("GET:/api/requests", (_req, url) => {
			const limitParam = url.searchParams.get("limit");
			const limit =
				validateNumber(limitParam || "50", "limit", {
					min: 1,
					max: 1000,
					integer: true,
				}) || 50;
			// Date bounds and offset are soft-validated: an unparseable value is
			// ignored rather than 400ing the list (the dashboard sends raw input).
			const epochMs = (raw: string | null): number | undefined => {
				const n = Number(raw ?? "");
				return raw !== null && raw !== "" && Number.isInteger(n)
					? n
					: undefined;
			};
			const offset = Number(url.searchParams.get("offset") ?? "0");
			return requestsSummaryHandler(
				limit,
				epochMs(url.searchParams.get("from")),
				epochMs(url.searchParams.get("to")),
				Number.isInteger(offset) && offset > 0 ? offset : 0,
			);
		});
		this.handlers.set("GET:/api/requests/detail", (_req, url) => {
			const limitParam = url.searchParams.get("limit");
			const limit =
				validateNumber(limitParam || "100", "limit", {
					min: 1,
					max: 1000,
					integer: true,
				}) || 100;
			return requestsDetailHandler(limit);
		});
		this.handlers.set("GET:/api/requests/stream", (req) =>
			requestsStreamHandler(req),
		);
		this.handlers.set("GET:/api/config", () => configHandlers.getConfig());
		this.handlers.set("GET:/api/config/strategy", () =>
			configHandlers.getStrategy(),
		);
		this.handlers.set("POST:/api/config/strategy", (req) =>
			configHandlers.setStrategy(req),
		);
		this.handlers.set("GET:/api/strategies", () =>
			configHandlers.getStrategies(),
		);
		this.handlers.set("GET:/api/config/model", () =>
			configHandlers.getDefaultAgentModel(),
		);
		this.handlers.set("POST:/api/config/model", (req) =>
			configHandlers.setDefaultAgentModel(req),
		);
		this.handlers.set("GET:/api/config/retention", () =>
			configHandlers.getRetention(),
		);
		this.handlers.set("POST:/api/config/retention", (req) =>
			configHandlers.setRetention(req),
		);
		this.handlers.set("GET:/api/config/keepalive", () =>
			configHandlers.getCacheKeepaliveTtl(),
		);
		this.handlers.set("POST:/api/config/keepalive", (req) =>
			configHandlers.setCacheKeepaliveTtl(req),
		);
		this.handlers.set("GET:/api/config/cache-ttl", () =>
			configHandlers.getCacheTtl(),
		);
		this.handlers.set("POST:/api/config/cache-ttl", (req) =>
			configHandlers.setCacheTtl(req),
		);
		this.handlers.set("GET:/api/config/usage-throttling", () =>
			configHandlers.getUsageThrottling(),
		);
		this.handlers.set("POST:/api/config/usage-throttling", (req) =>
			configHandlers.setUsageThrottling(req),
		);
		this.handlers.set("GET:/api/config/provider-model-defaults", () =>
			configHandlers.getProviderModelDefaults(),
		);
		this.handlers.set("POST:/api/config/provider-model-defaults", (req) =>
			configHandlers.setProviderModelDefaults(req),
		);
		this.handlers.set("GET:/api/config/reasoning-efforts", () =>
			configHandlers.getReasoningEfforts(),
		);
		this.handlers.set("POST:/api/config/reasoning-efforts", (req) =>
			configHandlers.setReasoningEfforts(req),
		);
		this.handlers.set("GET:/api/config/model-capacity-routing", () =>
			configHandlers.getModelCapacityRouting(),
		);
		this.handlers.set("POST:/api/config/model-capacity-routing", (req) =>
			configHandlers.setModelCapacityRouting(req),
		);
		this.handlers.set("GET:/api/config/combos-enabled", () =>
			configHandlers.getCombosEnabled(),
		);
		this.handlers.set("POST:/api/config/combos-enabled", (req) =>
			configHandlers.setCombosEnabled(req),
		);
		this.handlers.set("GET:/api/config/combo-session-fallback", () =>
			configHandlers.getComboSessionFallback(),
		);
		this.handlers.set("POST:/api/config/combo-session-fallback", (req) =>
			configHandlers.setComboSessionFallback(req),
		);
		this.handlers.set("GET:/api/config/force-account-model", () =>
			configHandlers.getForceAccountModel(),
		);
		this.handlers.set("POST:/api/config/force-account-model", (req) =>
			configHandlers.setForceAccountModel(req),
		);
		this.handlers.set("GET:/api/config/use-extra-usage", () =>
			configHandlers.getUseExtraUsage(),
		);
		this.handlers.set("POST:/api/config/use-extra-usage", (req) =>
			configHandlers.setUseExtraUsage(req),
		);
		this.handlers.set("GET:/api/config/cost-tracking", () =>
			configHandlers.getCostTracking(),
		);
		this.handlers.set("POST:/api/config/cost-tracking", (req) =>
			configHandlers.setCostTracking(req),
		);
		this.handlers.set("PUT:/api/config/cost-tracking", (req) =>
			configHandlers.setCostTracking(req),
		);
		this.handlers.set("POST:/api/config/cost-tracking/reload", () =>
			configHandlers.reloadCostTracking(),
		);
		this.handlers.set("GET:/api/config/credential-masking", () =>
			configHandlers.getCredentialMasking(),
		);
		this.handlers.set("POST:/api/config/credential-masking", (req) =>
			configHandlers.setCredentialMasking(req),
		);
		this.handlers.set("POST:/api/maintenance/cleanup", () => cleanupHandler());
		this.handlers.set("GET:/api/system/info", () => systemInfoHandler());
		this.handlers.set("GET:/api/version/check", () => versionCheckHandler());
		this.handlers.set("GET:/api/logs/stream", (req) => logsStreamHandler(req));
		this.handlers.set("GET:/api/logs/history", () => logsHistoryHandler());
		this.handlers.set("GET:/api/analytics", (_req, url) => {
			return analyticsHandler(url.searchParams);
		});
		this.handlers.set("GET:/api/usage-history", (_req, url) =>
			usageHistoryHandler(url.searchParams),
		);
		this.handlers.set("GET:/api/insights/cache", (_req, url) =>
			cacheInsightsHandler(url.searchParams),
		);
		this.handlers.set("GET:/api/insights/anomalies", (_req, url) =>
			anomalyInsightsHandler(url.searchParams),
		);
		this.handlers.set("GET:/api/insights/context", (_req, url) =>
			contextInsightsHandler(url.searchParams),
		);
		// Alert routes
		this.handlers.set("GET:/api/insights/alerts", (_req, url) =>
			alertsHistoryHandler(url.searchParams),
		);
		this.handlers.set("POST:/api/insights/alerts", (req) =>
			alertsConfigSetHandler(req),
		);
		this.handlers.set("GET:/api/insights/alerts/config", () =>
			alertsConfigGetHandler(),
		);
		this.handlers.set("POST:/api/insights/alerts/acknowledge-all", () =>
			alertsAckAllHandler(),
		);
		this.handlers.set("GET:/api/insights/alerts/stream", (req) =>
			alertsStreamHandler(req),
		);
		this.handlers.set("GET:/api/agents", () => agentsHandler());
		this.handlers.set("POST:/api/agents/bulk-preference", (req) => {
			const bulkHandler = createBulkAgentPreferenceUpdateHandler(
				this.context.dbOps,
				this.context.modelCatalog,
			);
			return bulkHandler(req);
		});
		this.handlers.set("GET:/api/workspaces", () => workspacesHandler());

		// Debug/profiling routes
		this.handlers.set("GET:/api/debug/heap", () => heapStatsHandler());
		this.handlers.set("GET:/api/debug/snapshot", () => heapSnapshotHandler());
		this.handlers.set("GET:/api/debug/rss", () => rssHandler());

		// API Key routes
		this.handlers.set("GET:/api/api-keys", () => apiKeysListHandler());
		this.handlers.set("POST:/api/api-keys", (req) =>
			apiKeysGenerateHandler(req),
		);
		this.handlers.set("GET:/api/api-keys/stats", () => apiKeysStatsHandler());

		// Combo routes
		this.handlers.set("GET:/api/combos", () =>
			createCombosListHandler(dbOps)(),
		);
		this.handlers.set("POST:/api/combos", (req) =>
			createComboCreateHandler(dbOps)(req),
		);

		// Family assignment routes
		this.handlers.set("GET:/api/families", () =>
			createFamiliesListHandler(dbOps)(),
		);

		// Model catalog routes
		this.handlers.set("GET:/api/model-prices", () => modelPricesHandler());
		const modelsHandler = createModelsHandler(this.context);
		const modelsRefreshHandler = createModelsRefreshHandler(this.context);
		const modelsPreviewHandler = createModelsPreviewHandler();
		this.handlers.set("GET:/api/models", (_req, url) => modelsHandler(url));
		this.handlers.set("POST:/api/models/refresh", () => modelsRefreshHandler());
		this.handlers.set("POST:/api/models/preview", (req) =>
			modelsPreviewHandler(req),
		);

		// Web-search settings routes (flags live in the config handlers)
		this.handlers.set("GET:/api/web-search/settings", () =>
			configHandlers.getWebSearchSettings(),
		);
		this.handlers.set("PATCH:/api/web-search/settings", (req) =>
			configHandlers.setWebSearchSettings(req),
		);

		// Search provider routes. /meta is a static route registered before
		// the dynamic /:id block later in handleRequest so it is never treated as an id.
		this.handlers.set("GET:/api/search-providers", () =>
			this.searchProviderHandlers.list(),
		);
		this.handlers.set("POST:/api/search-providers", (req) =>
			this.searchProviderHandlers.create(req),
		);
		this.handlers.set("GET:/api/search-providers/meta", () =>
			this.searchProviderHandlers.meta(),
		);

		// Web tool call traces. Both are static paths, so no dynamic route can
		// shadow them.
		this.handlers.set("GET:/api/web-tool-calls", (_req, url) =>
			this.webToolCallHandlers.list(url.searchParams),
		);
		this.handlers.set("GET:/api/web-tool-calls/summary", (_req, url) =>
			this.webToolCallHandlers.summary(url.searchParams),
		);
	}

	/**
	 * Wrap a handler with error handling
	 */
	private wrapHandler(
		handler: (req: Request, url: URL) => Response | Promise<Response>,
	): (req: Request, url: URL) => Promise<Response> {
		return async (req: Request, url: URL) => {
			try {
				return await handler(req, url);
			} catch (error) {
				return errorResponse(error);
			}
		};
	}

	/**
	 * Handle an incoming request
	 */
	async handleRequest(url: URL, req: Request): Promise<Response | null> {
		const path = url.pathname;
		const method = req.method;
		const key = `${method}:${path}`;

		// Authenticate the request
		const authResult = await this.authService.authenticateRequest(
			req,
			path,
			method,
		);
		if (!authResult.isAuthenticated) {
			return errorResponse(
				Unauthorized(authResult.error || "Authentication failed"),
			);
		}

		const keyActionParts = path.split("/");
		const isSpendResetAction =
			method === "POST" &&
			keyActionParts.length === 5 &&
			keyActionParts[1] === "api" &&
			keyActionParts[2] === "api-keys" &&
			(keyActionParts[4] === "reset-spend" ||
				keyActionParts[4] === "reload-spend");
		if (
			isSpendResetAction &&
			authResult.apiKeyId &&
			authResult.role !== "admin"
		)
			return errorResponse(
				Unauthorized(
					`Only admins can ${keyActionParts[4] === "reload-spend" ? "reload" : "reset"} API key spend`,
				),
			);

		// Authorize the request based on API key role
		if (authResult.apiKey) {
			const authzResult = await this.authService.authorizeEndpoint(
				authResult.apiKey,
				path,
				method,
			);
			if (!authzResult.authorized) {
				return errorResponse(
					Unauthorized(authzResult.reason || "Authorization failed"),
				);
			}
		}

		// Logs-stream token minting (#379): needs the authenticated caller's
		// identity (apiKeyId/role) to bind into the minted token, which the
		// static handlers map (keyed only by method+path) has no way to pass
		// through — so it's handled here, after the normal auth/authz checks
		// above already ran for this path like any other /api/* endpoint.
		if (path === "/api/logs/stream/token" && method === "POST") {
			return await this.wrapHandler(() => {
				const token = this.authService.mintLogsStreamToken(
					authResult.apiKeyId,
					authResult.role,
				);
				return jsonResponse({ token });
			})(req, url);
		}

		if (path === "/api/auth/session" && method === "GET") {
			return jsonResponse({
				canManage: !authResult.apiKeyId || authResult.role === "admin",
				apiKeyId: authResult.apiKeyId ?? null,
			});
		}

		// Check for exact match
		const handler = this.handlers.get(key);
		if (handler) {
			return await this.wrapHandler(handler)(req, url);
		}

		// Check for dynamic request payload endpoint
		if (path.startsWith("/api/requests/payload/") && method === "GET") {
			const parts = path.split("/");
			const requestId = parts[4];
			if (requestId) {
				const payloadHandler = createRequestPayloadHandler(this.context.dbOps);
				return await this.wrapHandler(() => payloadHandler(requestId))(
					req,
					url,
				);
			}
		}

		// Check for dynamic account endpoints
		if (path.startsWith("/api/accounts/")) {
			const parts = path.split("/");
			const accountId = parts[3];

			// Account pause
			if (path.endsWith("/pause") && method === "POST") {
				const pauseHandler = createAccountPauseHandler(this.context.dbOps);
				return await this.wrapHandler((req) => pauseHandler(req, accountId))(
					req,
					url,
				);
			}

			// Account resume
			if (path.endsWith("/resume") && method === "POST") {
				const resumeHandler = createAccountResumeHandler(this.context.dbOps);
				return await this.wrapHandler((req) => resumeHandler(req, accountId))(
					req,
					url,
				);
			}

			// Account reload
			if (path.endsWith("/reload") && method === "POST") {
				const reloadHandler = createAccountReloadHandler(this.context.dbOps);
				return await this.wrapHandler((req) => reloadHandler(req, accountId))(
					req,
					url,
				);
			}

			// Account refresh usage - force restart usage polling and token refresh
			if (path.endsWith("/refresh-usage") && method === "POST") {
				const refreshUsageHandler = createAccountRefreshUsageHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					refreshUsageHandler(req, accountId),
				)(req, url);
			}

			// Account force-reset rate limit
			if (path.endsWith("/force-reset-rate-limit") && method === "POST") {
				const forceResetRateLimitHandler =
					createAccountForceResetRateLimitHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					forceResetRateLimitHandler(req, accountId),
				)(req, url);
			}

			// Account rename
			if (path.endsWith("/rename") && method === "POST") {
				const renameHandler = createAccountRenameHandler(this.context.dbOps);
				return await this.wrapHandler((req) => renameHandler(req, accountId))(
					req,
					url,
				);
			}

			// Account priority update
			if (path.endsWith("/priority") && method === "POST") {
				const priorityHandler = createAccountPriorityUpdateHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) => priorityHandler(req, accountId))(
					req,
					url,
				);
			}
			// Account auto-fallback toggle
			if (path.endsWith("/auto-fallback") && method === "POST") {
				const autoFallbackHandler = createAccountAutoFallbackHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					autoFallbackHandler(req, accountId),
				)(req, url);
			}

			// Account auto-pause-on-overage toggle
			if (path.endsWith("/auto-pause-on-overage") && method === "POST") {
				const autoPauseOnOverageHandler =
					createAccountAutoPauseOnOverageHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					autoPauseOnOverageHandler(req, accountId),
				)(req, url);
			}

			// Account usage-window pause thresholds
			if (path.endsWith("/usage-pause-thresholds") && method === "POST") {
				const usagePauseThresholdsHandler =
					createAccountUsagePauseThresholdsHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					usagePauseThresholdsHandler(req, accountId),
				)(req, url);
			}

			// Account peak-hours-pause toggle (Zai, DeepSeek and TokenHarbor)
			if (path.endsWith("/peak-hours-pause") && method === "POST") {
				const peakHoursPauseHandler = createAccountPeakHoursPauseHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					peakHoursPauseHandler(req, accountId),
				)(req, url);
			}

			// Account night-window toggle (provider-agnostic)
			if (path.endsWith("/night-window") && method === "POST") {
				const nightWindowHandler = createAccountNightWindowHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					nightWindowHandler(req, accountId),
				)(req, url);
			}

			// Account billing type
			if (path.endsWith("/billing-type") && method === "POST") {
				const billingTypeHandler = createAccountBillingTypeHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					billingTypeHandler(req, accountId),
				)(req, url);
			}

			// Account monthly plan price
			if (path.endsWith("/plan-price") && method === "POST") {
				const planPriceHandler = createAccountPlanPriceHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					planPriceHandler(req, accountId),
				)(req, url);
			}

			// Account auto-refresh toggle
			if (path.endsWith("/auto-refresh") && method === "POST") {
				const autoRefreshHandler = createAccountAutoRefreshHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					autoRefreshHandler(req, accountId),
				)(req, url);
			}

			// Account custom endpoint update
			if (path.endsWith("/custom-endpoint") && method === "POST") {
				const customEndpointHandler = createAccountCustomEndpointUpdateHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					customEndpointHandler(req, accountId),
				)(req, url);
			}

			// Account model mappings update
			if (path.endsWith("/model-mappings") && method === "POST") {
				const modelMappingsHandler = createAccountModelMappingsUpdateHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					modelMappingsHandler(req, accountId),
				)(req, url);
			}

			// Account request transformer update
			if (path.endsWith("/request-transformer") && method === "POST") {
				const requestTransformerHandler =
					createAccountRequestTransformerUpdateHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					requestTransformerHandler(req, accountId),
				)(req, url);
			}

			// Account model fallbacks update
			if (path.endsWith("/model-fallbacks") && method === "POST") {
				const modelFallbacksHandler = createAccountModelFallbacksUpdateHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					modelFallbacksHandler(req, accountId),
				)(req, url);
			}

			// Account removal
			if (parts.length === 4 && method === "DELETE") {
				const removeHandler = createAccountRemoveHandler(this.context.dbOps);
				return await this.wrapHandler((req) => removeHandler(req, accountId))(
					req,
					url,
				);
			}
		}

		// Check for dynamic agent endpoints
		if (path.startsWith("/api/agents/")) {
			const parts = path.split("/");
			const agentId = parts[3];

			// Agent preference update
			if (path.endsWith("/preference") && method === "POST") {
				const preferenceHandler = createAgentPreferenceUpdateHandler(
					this.context.dbOps,
					this.context.modelCatalog,
				);
				return await this.wrapHandler((req) => preferenceHandler(req, agentId))(
					req,
					url,
				);
			}

			// Agent preference removal (revert to frontmatter/inherit default)
			if (path.endsWith("/preference") && method === "DELETE") {
				const preferenceDeleteHandler = createAgentPreferenceDeleteHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					preferenceDeleteHandler(req, agentId),
				)(req, url);
			}

			// Agent update (PATCH /api/agents/:id)
			if (parts.length === 4 && method === "PATCH") {
				const updateHandler = createAgentUpdateHandler(
					this.context.dbOps,
					this.context.modelCatalog,
				);
				return await this.wrapHandler((req) => updateHandler(req, agentId))(
					req,
					url,
				);
			}
		}

		// Check for dynamic API key endpoints
		if (path.startsWith("/api/api-keys/")) {
			const parts = path.split("/");
			const keyIdOrName = decodeURIComponent(parts[3]); // Decode URL-encoded IDs/names
			if (parts.length === 5 && method === "POST" && parts[4] === "reset-spend")
				return await createApiKeyResetSpendHandler(this.context.dbOps)(
					keyIdOrName,
					authResult.apiKeyName
						? `API key ${authResult.apiKeyName} (${authResult.apiKeyId})`
						: "dashboard session",
				);
			if (
				parts.length === 5 &&
				method === "POST" &&
				parts[4] === "reload-spend"
			)
				return await createApiKeyReloadSpendHandler(this.context.dbOps)(
					keyIdOrName,
				);
			if (parts.length === 4 && method === "GET") {
				return await createApiKeyGetHandler(this.context.dbOps)(keyIdOrName);
			}

			// The handler verifies ownership after resolving either an id or name.
			if (path.endsWith("/usage") && method === "GET") {
				const usageHandler = createApiKeyUsageHandler(this.context);
				return await this.wrapHandler((_req, reqUrl) =>
					usageHandler(keyIdOrName, reqUrl.searchParams, authResult),
				)(req, url);
			}

			if (
				(parts.length === 5 &&
					parts[4] === "limits" &&
					(method === "GET" || method === "PUT")) ||
				(parts.length === 5 && parts[4] === "routing" && method === "PATCH")
			) {
				if (authResult.apiKeyId && authResult.role !== "admin") {
					return errorResponse(
						Unauthorized(
							"Only admin keys can manage API key limits and routing",
						),
					);
				}
				if (parts[4] === "routing")
					return await createApiKeyRoutingUpdateHandler(this.context.dbOps)(
						req,
						keyIdOrName,
					);
				if (method === "PUT")
					return await createApiKeyLimitsPutHandler(this.context.dbOps)(
						req,
						keyIdOrName,
					);
				return await createApiKeyLimitsGetHandler(this.context.dbOps)(
					keyIdOrName,
				);
			}

			// API key role update - Only admin keys can update roles
			if (path.endsWith("/role") && method === "PATCH") {
				// Check if the authenticated key is an admin key
				if (authResult.role !== "admin") {
					return errorResponse(
						Unauthorized(
							"Only admin keys can update API key roles. Your key has api-only access.",
						),
					);
				}
				const updateRoleHandler = createApiKeyUpdateRoleHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					updateRoleHandler(req, keyIdOrName, authResult.apiKeyId),
				)(req, url);
			}

			// API key restrictions update - Only admin keys can change which
			// accounts, models and providers another key may use. Same gate,
			// same 401-not-403 house style, as the role update above.
			if (path.endsWith("/restrictions") && method === "PATCH") {
				if (authResult.role !== "admin") {
					return errorResponse(
						Unauthorized(
							"Only admin keys can update API key restrictions. Your key has api-only access.",
						),
					);
				}
				const updateRestrictionsHandler = createApiKeyUpdateRestrictionsHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					updateRestrictionsHandler(req, keyIdOrName),
				)(req, url);
			}

			// API key spend limit update - Only admin keys can set or clear
			// another key's budget. Same gate, same 401-not-403 house style, as
			// the role and restrictions routes above.
			if (path.endsWith("/limit") && method === "PATCH") {
				if (authResult.role !== "admin") {
					return errorResponse(
						Unauthorized(
							"Only admin keys can update API key spend limits. Your key has api-only access.",
						),
					);
				}
				const updateSpendLimitHandler = createApiKeyUpdateSpendLimitHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					updateSpendLimitHandler(req, keyIdOrName),
				)(req, url);
			}

			// API key disable
			if (path.endsWith("/disable") && method === "POST") {
				const disableHandler = createApiKeyDisableHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					disableHandler(req, keyIdOrName),
				)(req, url);
			}

			// API key enable
			if (path.endsWith("/enable") && method === "POST") {
				const enableHandler = createApiKeyEnableHandler(this.context.dbOps);
				return await this.wrapHandler((req) => enableHandler(req, keyIdOrName))(
					req,
					url,
				);
			}

			// API key delete
			if (parts.length === 4 && method === "DELETE") {
				const deleteHandler = createApiKeyDeleteHandler(this.context.dbOps);
				return await this.wrapHandler((req) => deleteHandler(req, keyIdOrName))(
					req,
					url,
				);
			}
		}

		// GET /api/combos/flow — must precede the /api/combos/:id handler below,
		// which would otherwise read "flow" as a combo id.
		if (path === "/api/combos/flow" && method === "GET") {
			const flowHandler = createComboFlowHandler(
				this.context.dbOps,
				getRoutingObservations,
				{
					getRoutingFlags: () => ({
						combosEnabled: this.context.config.getCombosEnabled(),
						forceAccountModel: this.context.config.getForceAccountModel(),
					}),
				},
			);
			return await this.wrapHandler(() => flowHandler())(req, url);
		}

		// Check for dynamic combo endpoints
		if (path.startsWith("/api/combos/")) {
			const parts = path.split("/");
			const comboId = decodeURIComponent(parts[3]);

			// Combo slot sub-resource routes
			if (parts[4] === "slots" && parts[5] === "reorder" && method === "PUT") {
				const handler = createSlotReorderHandler(this.context.dbOps);
				return await this.wrapHandler((req) => handler(req, comboId))(req, url);
			}

			if (parts[4] === "slots" && parts.length === 5 && method === "POST") {
				const handler = createSlotAddHandler(this.context.dbOps);
				return await this.wrapHandler((req) => handler(req, comboId))(req, url);
			}

			if (parts[4] === "slots" && parts.length === 6) {
				const slotId = decodeURIComponent(parts[5]);

				if (method === "PUT") {
					const handler = createSlotUpdateHandler(this.context.dbOps);
					return await this.wrapHandler((req) => handler(req, comboId, slotId))(
						req,
						url,
					);
				}

				if (method === "DELETE") {
					const handler = createSlotRemoveHandler(this.context.dbOps);
					return await this.wrapHandler(() => handler(comboId, slotId))(
						req,
						url,
					);
				}
			}

			// GET /api/combos/:id
			if (parts.length === 4 && method === "GET") {
				const handler = createComboGetHandler(this.context.dbOps);
				return await this.wrapHandler(() => handler(comboId))(req, url);
			}

			// PUT /api/combos/:id
			if (parts.length === 4 && method === "PUT") {
				const handler = createComboUpdateHandler(this.context.dbOps);
				return await this.wrapHandler((req) => handler(req, comboId))(req, url);
			}

			// DELETE /api/combos/:id
			if (parts.length === 4 && method === "DELETE") {
				const handler = createComboDeleteHandler(this.context.dbOps);
				return await this.wrapHandler(() => handler(comboId))(req, url);
			}
		}

		// Alert acknowledge by ID (guard against the static acknowledge-all path)
		if (
			path.startsWith("/api/insights/alerts/") &&
			method === "POST" &&
			!path.endsWith("/acknowledge-all")
		) {
			const alertId = decodeURIComponent(path.split("/")[4] ?? "");
			if (alertId) {
				const alertAckHandler = createAlertAcknowledgeHandler(this.context);
				return await this.wrapHandler(() => alertAckHandler(alertId))(req, url);
			}
		}

		// PATCH /api/search-providers/free-tier — { enabled } bulk toggle. Must
		// precede the :id routes below, which would read "free-tier" as an id.
		if (path === "/api/search-providers/free-tier" && method === "PATCH") {
			return await this.wrapHandler((req) =>
				this.searchProviderHandlers.setFreeTier(req),
			)(req, url);
		}

		// Check for dynamic search provider endpoints (/api/search-providers/:id)
		if (path.startsWith("/api/search-providers/")) {
			const parts = path.split("/");
			const searchProviderId = decodeURIComponent(parts[3] ?? "");

			// POST /api/search-providers/:id/test
			if (parts.length === 5 && parts[4] === "test" && method === "POST") {
				return await this.wrapHandler(() =>
					this.searchProviderHandlers.test(searchProviderId),
				)(req, url);
			}

			// POST /api/search-providers/:id/reorder
			if (parts.length === 5 && parts[4] === "reorder" && method === "POST") {
				return await this.wrapHandler((req) =>
					this.searchProviderHandlers.reorder(req, searchProviderId),
				)(req, url);
			}

			// GET/PATCH/DELETE /api/search-providers/:id
			if (parts.length === 4) {
				if (method === "GET") {
					return await this.wrapHandler(() =>
						this.searchProviderHandlers.get(searchProviderId),
					)(req, url);
				}
				if (method === "PATCH") {
					return await this.wrapHandler((req) =>
						this.searchProviderHandlers.update(req, searchProviderId),
					)(req, url);
				}
				if (method === "DELETE") {
					return await this.wrapHandler(() =>
						this.searchProviderHandlers.remove(searchProviderId),
					)(req, url);
				}
			}
		}

		// Check for dynamic family endpoints
		if (path.startsWith("/api/families/") && method === "PUT") {
			const parts = path.split("/");
			const family = decodeURIComponent(parts[3]);

			if (parts.length === 4) {
				const handler = createFamilyAssignHandler(this.context.dbOps);
				return await this.wrapHandler((req) => handler(req, family))(req, url);
			}
		}

		// Check for Qwen device flow status endpoint
		if (path.startsWith("/api/oauth/qwen/status/") && method === "GET") {
			const parts = path.split("/");
			const sessionId = parts[5];
			if (sessionId) {
				return await this.wrapHandler(() => this.qwenStatusHandler(sessionId))(
					req,
					url,
				);
			}
		}

		// Check for CodeBuddy auth status endpoint
		if (path.startsWith("/api/oauth/codebuddy/status/") && method === "GET") {
			const parts = path.split("/");
			const sessionId = parts[5];
			if (sessionId) {
				return await this.wrapHandler(() =>
					this.codebuddyStatusHandler(sessionId),
				)(req, url);
			}
		}

		// Check for Codex device flow status endpoint
		if (path.startsWith("/api/oauth/codex/status/") && method === "GET") {
			const parts = path.split("/");
			const sessionId = parts[5];
			if (sessionId) {
				return await this.wrapHandler(() => this.codexStatusHandler(sessionId))(
					req,
					url,
				);
			}
		}

		// Session→account lookup for the local status-line badge (#318).
		// GET /api/sessions/:sessionId/account — always dispatch to the handler
		// (even on an empty session segment) so it returns a well-formed
		// 400/unknown rather than falling through to the generic 404.
		if (
			path.startsWith("/api/sessions/") &&
			path.endsWith("/account") &&
			method === "GET"
		) {
			const parts = path.split("/");
			if (parts.length === 5) {
				// Guard decode: this route is auth-exempt, so a malformed
				// percent-encoding (e.g. `/api/sessions/%/account`) must return a
				// clean 400 rather than throw a URIError outside wrapHandler's catch.
				let sessionId: string;
				try {
					sessionId = decodeURIComponent(parts[3]);
				} catch {
					return errorResponse(BadRequest("Invalid session id encoding"));
				}
				const accountsListHandler = createAccountsListHandler(
					this.context.dbOps,
					this.context.config,
					this.context.getStrategy,
				);
				const sessionAccountHandler = createSessionAccountHandler(
					this.context.db,
					accountsListHandler,
				);
				return await this.wrapHandler(() => sessionAccountHandler(sessionId))(
					req,
					url,
				);
			}
		}

		// Check for token health account endpoint
		if (path.startsWith("/api/token-health/account/") && method === "GET") {
			const parts = path.split("/");
			const accountName = decodeURIComponent(parts[4]);
			if (accountName) {
				const accountTokenHealthHandler = createAccountTokenHealthHandler(
					this.context.dbOps,
					accountName,
				);
				return await this.wrapHandler(() => accountTokenHealthHandler())(
					req,
					url,
				);
			}
		}

		// No matching route
		return null;
	}
}
