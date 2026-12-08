import {
	type Config,
	filterEnabledProviderModelDefaultOverrides,
	PROVIDER_MODEL_DEFAULTS_ENV_VAR,
	REASONING_EFFORTS_ENV_VAR,
} from "@better-ccflare/config";
import {
	DEFAULT_AGENT_MODEL,
	KNOWN_PATTERNS,
	NETWORK,
	STRATEGIES,
	type StrategyName,
	setForceAccountModel as setForceAccountModelFlag,
	setUseExtraUsage as setUseExtraUsageFlag,
	TIME_CONSTANTS,
	validateNumber,
	validateString,
} from "@better-ccflare/core";
import {
	BadRequest,
	Conflict,
	errorResponse,
	jsonResponse,
} from "@better-ccflare/http-common";
import {
	REASONING_EFFORT_VALUES,
	setReasoningEffortOverrides,
} from "@better-ccflare/openai-formats";
import {
	getProviderModelDefaultFactories,
	getProviderModelDefaultOverrides,
	setProviderModelDefaultOverrides,
} from "@better-ccflare/providers";
import { clearVisionCapability } from "@better-ccflare/proxy";
import type { APIContext } from "@better-ccflare/types";
import {
	allowedModelErrorMessage,
	isAllowedModel,
} from "../services/model-validation";
import type { ConfigResponse, RetentionSetRequest } from "../types";

/**
 * Create config handlers
 */
export function createConfigHandlers(
	config: Config,
	runtime?: { port: number; tlsEnabled: boolean },
	modelCatalog?: APIContext["modelCatalog"],
) {
	return {
		getCostTracking: (): Response =>
			jsonResponse({
				enabled: config.getCostTrackingEnabled(),
				source: config.getCostTrackingEnabledSource(),
			}),
		reloadCostTracking: (): Response => {
			config.reloadCostTrackingEnabled();
			return new Response(null, { status: 204 });
		},

		setCostTracking: async (req: Request): Promise<Response> => {
			let body: unknown;
			try {
				body = await req.json();
			} catch {
				return errorResponse(BadRequest("Body must be JSON"));
			}
			const enabled = (body as { enabled?: unknown } | null)?.enabled;
			if (typeof enabled !== "boolean")
				return errorResponse(BadRequest("enabled must be a boolean"));
			config.setCostTrackingEnabled(enabled);
			return jsonResponse({
				success: true,
				enabled,
				source: config.getCostTrackingEnabledSource(),
				effective: config.getCostTrackingEnabled(),
			});
		},

		getCredentialMasking: (): Response =>
			jsonResponse({
				enabled: config.getCredentialMaskingEnabled(),
				source: config.getCredentialMaskingEnabledSource(),
			}),

		setCredentialMasking: async (req: Request): Promise<Response> => {
			let body: unknown;
			try {
				body = await req.json();
			} catch {
				return errorResponse(BadRequest("Body must be JSON"));
			}
			const enabled = (body as { enabled?: unknown } | null)?.enabled;
			if (typeof enabled !== "boolean")
				return errorResponse(BadRequest("enabled must be a boolean"));
			config.setCredentialMaskingEnabled(enabled);
			return jsonResponse({
				success: true,
				enabled,
				source: config.getCredentialMaskingEnabledSource(),
				effective: config.getCredentialMaskingEnabled(),
			});
		},
		/**
		 * Get all configuration settings
		 */
		getConfig: (): Response => {
			const settings = config.getAllSettings();
			const response: ConfigResponse = {
				lb_strategy: (settings.lb_strategy as string) || "round_robin",
				// Use actual running port from runtime, fall back to config
				port:
					runtime?.port || (settings.port as number) || NETWORK.DEFAULT_PORT,
				// getAllSettings() spreads the raw config file, whose keys are
				// snake_case — read the same key the server builds the strategy
				// from (server.ts: config.get("session_duration_ms", ...)), so
				// the reported value matches what is actually running.
				// The 5-hour default mirrors TIME_CONSTANTS.SESSION_DURATION_DEFAULT
				// used there; non-Anthropic providers don't use fixed-duration
				// sessions but still need a value.
				// `??` rather than `||`: a configured 0 is a real value the
				// strategy uses (Config.get returns it when the key is
				// present), so it must be reported as-is.
				sessionDurationMs:
					(settings.session_duration_ms as number) ??
					TIME_CONSTANTS.ANTHROPIC_SESSION_DURATION_DEFAULT,
				default_agent_model:
					(settings.default_agent_model as string) || DEFAULT_AGENT_MODEL,
				// Include actual TLS status
				tls_enabled: runtime?.tlsEnabled || false,
				system_prompt_cache_ttl_1h: config.getSystemPromptCacheTtl1h(),
				usage_throttling_five_hour_enabled:
					config.getUsageThrottlingFiveHourEnabled(),
				usage_throttling_weekly_enabled:
					config.getUsageThrottlingWeeklyEnabled(),
			};
			return jsonResponse(response);
		},

		/**
		 * Get current strategy
		 */
		getStrategy: (): Response => {
			const strategy = config.getStrategy();
			// strategySource mirrors the model-capacity-routing source field so
			// the dashboard can lock the strategy control the same way when
			// LB_STRATEGY overrides the config file. Additive field: existing
			// consumers of `strategy` are unaffected.
			return jsonResponse({
				strategy,
				strategySource: config.getStrategySource(),
			});
		},

		/**
		 * Update strategy
		 */
		setStrategy: async (req: Request): Promise<Response> => {
			const body = await req.json();

			// Validate strategy input
			const strategyValidation = validateString(body.strategy, "strategy", {
				required: true,
				allowedValues: STRATEGIES,
			});

			if (!strategyValidation) {
				return errorResponse(BadRequest("Strategy is required"));
			}

			const strategy = strategyValidation as StrategyName;
			config.setStrategy(strategy);

			return jsonResponse({ success: true, strategy });
		},

		/**
		 * Get available strategies
		 */
		getStrategies: (): Response => {
			return jsonResponse(STRATEGIES);
		},

		/**
		 * Get default agent model
		 */
		getDefaultAgentModel: (): Response => {
			const model = config.getDefaultAgentModel();
			return jsonResponse({ model });
		},

		/**
		 * Set default agent model
		 */
		setDefaultAgentModel: async (req: Request): Promise<Response> => {
			const body = await req.json();

			// Validate model input
			const modelValidation = validateString(body.model, "model", {
				required: true,
			});

			if (!modelValidation) {
				return errorResponse(BadRequest("Model is required"));
			}

			// Validate model is in allowed list (parity with agent preference
			// validation in agents.ts).
			if (!(await isAllowedModel(modelValidation, modelCatalog))) {
				return errorResponse(
					BadRequest(`Invalid model. ${allowedModelErrorMessage()}`),
				);
			}

			config.setDefaultAgentModel(modelValidation);

			return jsonResponse({ success: true, model: modelValidation });
		},

		/**
		 * Get current data retention in days
		 */
		getRetention: (): Response => {
			return jsonResponse({
				payloadDays: config.getDataRetentionDays(),
				requestDays: config.getRequestRetentionDays(),
				storePayloads: config.getStorePayloads(),
			});
		},

		/**
		 * Set data retention in days
		 */
		setRetention: async (req: Request): Promise<Response> => {
			const body = (await req.json()) as RetentionSetRequest;
			let updated = false;
			if (body.payloadDays !== undefined) {
				const payloadDays = validateNumber(body.payloadDays, "payloadDays", {
					min: 1,
					max: 365,
					integer: true,
				});
				if (typeof payloadDays !== "number") {
					return errorResponse(BadRequest("Invalid 'payloadDays'"));
				}
				config.setDataRetentionDays(payloadDays);
				updated = true;
			}
			if (body.requestDays !== undefined) {
				const requestDays = validateNumber(body.requestDays, "requestDays", {
					min: 1,
					max: 3650,
					integer: true,
				});
				if (typeof requestDays !== "number") {
					return errorResponse(BadRequest("Invalid 'requestDays'"));
				}
				config.setRequestRetentionDays(requestDays);
				updated = true;
			}
			if (body.storePayloads !== undefined) {
				if (typeof body.storePayloads !== "boolean") {
					return errorResponse(
						BadRequest("Invalid 'storePayloads': must be boolean"),
					);
				}
				config.setStorePayloads(body.storePayloads);
				updated = true;
			}
			if (!updated) {
				return errorResponse(BadRequest("No retention fields provided"));
			}
			return new Response(null, { status: 204 });
		},

		getCacheKeepaliveTtl: (): Response => {
			return jsonResponse({ ttlMinutes: config.getCacheKeepaliveTtlMinutes() });
		},

		setCacheKeepaliveTtl: async (req: Request): Promise<Response> => {
			const body = await req.json();
			const ttlMinutes = validateNumber(body.ttlMinutes, "ttlMinutes", {
				min: 0,
				max: 60,
				integer: true,
			});
			if (typeof ttlMinutes !== "number") {
				return errorResponse(BadRequest("Invalid 'ttlMinutes': must be 0-60"));
			}
			config.setCacheKeepaliveTtlMinutes(ttlMinutes);
			return new Response(null, { status: 204 });
		},

		getCacheTtl: (): Response => {
			return jsonResponse({
				system_prompt_cache_ttl_1h: config.getSystemPromptCacheTtl1h(),
			});
		},

		setCacheTtl: async (req: Request): Promise<Response> => {
			const body = await req.json();
			if (typeof body.enabled !== "boolean") {
				return errorResponse(BadRequest("Invalid 'enabled': must be boolean"));
			}
			config.setSystemPromptCacheTtl1h(body.enabled);
			return new Response(null, { status: 204 });
		},

		getUsageThrottling: (): Response => {
			return jsonResponse({
				fiveHourEnabled: config.getUsageThrottlingFiveHourEnabled(),
				weeklyEnabled: config.getUsageThrottlingWeeklyEnabled(),
			});
		},

		setUsageThrottling: async (req: Request): Promise<Response> => {
			const body = await req.json();
			if (
				typeof body.fiveHourEnabled !== "boolean" ||
				typeof body.weeklyEnabled !== "boolean"
			) {
				return errorResponse(
					BadRequest(
						"Invalid usage throttling payload: expected boolean 'fiveHourEnabled' and 'weeklyEnabled'",
					),
				);
			}
			config.setUsageThrottlingFiveHourEnabled(body.fiveHourEnabled);
			config.setUsageThrottlingWeeklyEnabled(body.weeklyEnabled);
			return new Response(null, { status: 204 });
		},

		getProviderModelDefaults: (): Response => {
			const enabledProviders = new Set(
				config.getEnabledProviderModelDefaultProviders(),
			);
			const factories = getProviderModelDefaultFactories();
			const overrides = config.getProviderModelDefaultOverrides();
			// Enumerated from the configurable surface, not from what has been
			// discovered. A provider whose defaults come from a live listing has no
			// compiled map, and driving the screen off that map hid its fields
			// entirely — leaving the override reachable by API but not by anyone
			// using the dashboard, which is the only place it is documented.
			//
			// `factory` may therefore be null: nothing has been read yet. That is a
			// state worth showing, not a reason to hide the row.
			return jsonResponse({
				providers: [...enabledProviders].map((provider) => ({
					provider,
					fields: KNOWN_PATTERNS.map((family) => {
						const factory = factories[provider]?.[family] ?? null;
						return {
							family,
							factory,
							override: overrides[provider]?.[family] ?? null,
							effective:
								getProviderModelDefaultOverrides()[provider]?.[family] ??
								factory,
						};
					}),
				})),
			});
		},

		setProviderModelDefaults: async (req: Request): Promise<Response> => {
			let body: unknown;
			try {
				body = await req.json();
			} catch {
				return errorResponse(BadRequest("Body must be JSON"));
			}
			const entries = (body as { overrides?: unknown } | null)?.overrides;
			if (!Array.isArray(entries)) {
				return errorResponse(
					BadRequest(
						"Invalid provider model defaults payload: expected 'overrides' array",
					),
				);
			}
			const factories = getProviderModelDefaultFactories();
			const enabledProviders = new Set(
				config.getEnabledProviderModelDefaultProviders(),
			);
			// What may be configured is not a function of what has been
			// discovered. A provider whose defaults come from a live listing has
			// no compiled map, so validating against one would reject the manual
			// override exactly when it is needed: before the first successful
			// listing, or after one stops answering.
			const knownFamilies = new Set<string>(KNOWN_PATTERNS);
			const next = config.getProviderModelDefaultOverrides();
			// Whether this payload alters any effective override. Entries that
			// merely restate the current value (or clear an already-absent one) do
			// not: nothing goes upstream differently, so nothing learned about the
			// upstream has gone stale.
			let changed = false;
			for (const entry of entries) {
				const value = entry as {
					provider?: unknown;
					family?: unknown;
					model?: unknown;
				} | null;
				const provider =
					typeof value?.provider === "string" ? value.provider.trim() : "";
				const family =
					typeof value?.family === "string" ? value.family.trim() : "";
				if (!provider)
					return errorResponse(BadRequest("Unknown provider: (empty)"));
				if (!enabledProviders.has(provider))
					return errorResponse(
						BadRequest(
							`Provider "${provider}" is not editable; set ${PROVIDER_MODEL_DEFAULTS_ENV_VAR} to enable it`,
						),
					);
				// A family this provider already maps is obviously valid; one it does
				// not is still valid if ccflare knows the family at all, because the
				// map may simply not have been read yet.
				if (!factories[provider]?.[family] && !knownFamilies.has(family))
					return errorResponse(
						BadRequest(
							`Unknown family '${family || "(empty)"}' for provider '${provider}'`,
						),
					);
				if (typeof value?.model !== "string")
					return errorResponse(BadRequest("model must be a string"));
				const model = value.model.trim();
				if (model) {
					if (next[provider]?.[family] !== model) changed = true;
					next[provider] = { ...next[provider], [family]: model };
				} else if (next[provider]) {
					if (family in next[provider]) changed = true;
					delete next[provider][family];
					if (Object.keys(next[provider]).length === 0) delete next[provider];
				}
			}
			config.setProviderModelDefaultOverrides(next);
			setProviderModelDefaultOverrides(
				filterEnabledProviderModelDefaultOverrides(enabledProviders, next),
			);
			// The vision capability cache is keyed on the model the request ASKED
			// for (or the combo slot's pin), while the model that actually goes
			// upstream can come from a provider family default. Changing that
			// default changes the truth behind a key that stays the same: a pair
			// marked blind because the old default refused image input would keep
			// its route skipped without ever asking the new model, for up to the
			// full TTL. Same invalidation as a model-mappings or model-fallbacks
			// change, which also alters what answers an unchanged key.
			//
			// Global rather than account-scoped: a provider default is not scoped
			// to one account, and the affected pairs span every account of that
			// provider. Rejected payloads return above without reaching this
			// point, and a payload that changes nothing leaves the cache alone —
			// the rule the model-mappings handler follows.
			if (changed) clearVisionCapability();
			return jsonResponse({
				providers: Object.entries(factories)
					.filter(([provider]) => enabledProviders.has(provider))
					.map(([provider, families]) => ({
						provider,
						fields: Object.entries(families).map(([family, factory]) => ({
							family,
							factory,
							override: next[provider]?.[family] ?? null,
							effective:
								getProviderModelDefaultOverrides()[provider]?.[family] ??
								factory,
						})),
					})),
			});
		},

		getReasoningEfforts: (): Response => {
			// Reuse the same blank-aware precedence test Config applies: a
			// whitespace-only env var is treated as unset, not as an override.
			const envVarSet = Boolean(process.env[REASONING_EFFORTS_ENV_VAR]?.trim());
			const overrides = config.getReasoningEffortOverrides();
			const source = envVarSet
				? "env"
				: Object.keys(overrides).length > 0
					? "file"
					: "default";
			return jsonResponse({
				success: true,
				data: { overrides, source, envVarSet },
			});
		},

		setReasoningEfforts: async (req: Request): Promise<Response> => {
			let body: unknown;
			try {
				body = await req.json();
			} catch {
				return errorResponse(BadRequest("Request body must be a JSON object"));
			}
			if (!body || typeof body !== "object" || Array.isArray(body)) {
				return errorResponse(BadRequest("Request body must be a JSON object"));
			}
			const raw = (body as { overrides?: unknown }).overrides;
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
				return errorResponse(
					BadRequest(
						"Invalid reasoning efforts payload: expected an 'overrides' object mapping model -> array of levels",
					),
				);
			}
			const allowed = REASONING_EFFORT_VALUES.join(", ");
			const sanitized: Record<string, string[]> = {};
			for (const [model, levels] of Object.entries(raw)) {
				if (!Array.isArray(levels)) {
					return errorResponse(
						BadRequest(
							`Invalid entry for model "${model}": expected an array of levels (${allowed})`,
						),
					);
				}
				for (const level of levels) {
					if (
						typeof level !== "string" ||
						!(REASONING_EFFORT_VALUES as readonly string[]).includes(level)
					) {
						return errorResponse(
							BadRequest(
								`Invalid reasoning effort ${JSON.stringify(level)} for model "${model}": allowed values are ${allowed}`,
							),
						);
					}
				}
				sanitized[model] = [...levels];
			}
			// The env var outranks the config file everywhere the map is read, so
			// writing the file here would report success while changing nothing.
			if (process.env[REASONING_EFFORTS_ENV_VAR]?.trim()) {
				return errorResponse(
					Conflict(
						`${REASONING_EFFORTS_ENV_VAR} is set and outranks the config file, so this edit would have no effect. Update or unset the env var instead.`,
					),
				);
			}
			config.setReasoningEffortOverrides(sanitized);
			// Mirror setProviderModelDefaults: the server's `change` listener also
			// pushes this, but tests and other embedders never register it, so write
			// the live registry directly too.
			setReasoningEffortOverrides(sanitized);
			return jsonResponse({
				success: true,
				data: {
					overrides: config.getReasoningEffortOverrides(),
					source: "file",
					envVarSet: false,
				},
			});
		},

		getModelCapacityRouting: (): Response => {
			return jsonResponse({
				mode: config.getModelScopedCapacityRouting(),
				source: config.getModelScopedCapacityRoutingSource(),
			});
		},

		setModelCapacityRouting: async (req: Request): Promise<Response> => {
			const body = await req.json();
			if (body.mode !== "off" && body.mode !== "exhausted") {
				return errorResponse(
					BadRequest(
						"Invalid model capacity routing payload: expected 'mode' to be 'off' or 'exhausted'",
					),
				);
			}
			config.setModelScopedCapacityRouting(body.mode);
			// Report the post-set EFFECTIVE mode/source: a MODEL_SCOPED_CAPACITY_ROUTING
			// env var still overrides the file we just wrote, so `effective` may differ
			// from the requested `mode`. The dashboard uses this to warn that the write
			// was ineffective while env-locked.
			return jsonResponse({
				success: true,
				mode: body.mode,
				source: config.getModelScopedCapacityRoutingSource(),
				effective: config.getModelScopedCapacityRouting(),
			});
		},

		getCombosEnabled: (): Response => {
			return jsonResponse({
				enabled: config.getCombosEnabled(),
				source: config.getCombosEnabledSource(),
			});
		},

		setCombosEnabled: async (req: Request): Promise<Response> => {
			const body = await req.json();
			if (typeof body.enabled !== "boolean") {
				return errorResponse(
					BadRequest(
						"Invalid combos payload: expected 'enabled' to be a boolean",
					),
				);
			}
			config.setCombosEnabled(body.enabled);
			// Same shape as setModelCapacityRouting: report the post-set EFFECTIVE
			// value, so the dashboard shows what the server confirmed rather than
			// what it asked for.
			return jsonResponse({
				success: true,
				enabled: body.enabled,
				source: config.getCombosEnabledSource(),
				effective: config.getCombosEnabled(),
			});
		},

		getComboSessionFallback: (): Response => {
			return jsonResponse({
				enabled: config.getComboSessionFallback(),
				source: config.getComboSessionFallbackSource(),
			});
		},

		getForceAccountModel: (): Response => {
			return jsonResponse({
				enabled: config.getForceAccountModel(),
				source: config.getForceAccountModelSource(),
			});
		},

		setForceAccountModel: async (req: Request): Promise<Response> => {
			const body = await req.json();
			if (typeof body.enabled !== "boolean") {
				return errorResponse(
					BadRequest(
						"Invalid force account model payload: expected 'enabled' to be a boolean",
					),
				);
			}
			config.setForceAccountModel(body.enabled);
			// Push the effective value into the core mirror the model-rewriting
			// code reads (core and providers cannot depend on config), so the
			// switch takes effect without a restart. The effective value, not the
			// requested one: the mirror must never claim more than the config does.
			setForceAccountModelFlag(config.getForceAccountModel());
			return jsonResponse({
				success: true,
				enabled: body.enabled,
				source: config.getForceAccountModelSource(),
				effective: config.getForceAccountModel(),
			});
		},

		getUseExtraUsage: (): Response => {
			return jsonResponse({
				enabled: config.getUseExtraUsage(),
				source: config.getUseExtraUsageSource(),
			});
		},

		setUseExtraUsage: async (req: Request): Promise<Response> => {
			const body = await req.json();
			if (typeof body.enabled !== "boolean") {
				return errorResponse(
					BadRequest(
						"Invalid use extra usage payload: expected 'enabled' to be a boolean",
					),
				);
			}
			config.setUseExtraUsage(body.enabled);
			// Push the effective value into the core mirror the usage snapshot
			// reads (providers cannot depend on config), so the switch takes
			// effect without a restart.
			setUseExtraUsageFlag(config.getUseExtraUsage());
			return jsonResponse({
				success: true,
				enabled: body.enabled,
				source: config.getUseExtraUsageSource(),
				effective: config.getUseExtraUsage(),
			});
		},

		getWebSearchSettings: (): Response => {
			return jsonResponse({
				success: true,
				data: {
					enabled: config.getWebSearchEnabled(),
					maxResultChars: config.getWebSearchMaxResultChars(),
					bypassHeader: config.getWebSearchBypassHeader(),
				},
			});
		},

		setWebSearchSettings: async (req: Request): Promise<Response> => {
			let body: unknown;
			try {
				body = await req.json();
			} catch {
				return errorResponse(BadRequest("Request body must be a JSON object"));
			}
			if (!body || typeof body !== "object" || Array.isArray(body)) {
				return errorResponse(BadRequest("Request body must be a JSON object"));
			}
			const patch = body as Record<string, unknown>;

			const hasEnabled = patch.enabled !== undefined;
			const hasMaxChars = patch.maxResultChars !== undefined;
			const hasBypass = patch.bypassHeader !== undefined;
			if (!hasEnabled && !hasMaxChars && !hasBypass) {
				return errorResponse(
					BadRequest(
						"Provide at least one of: enabled, maxResultChars, bypassHeader",
					),
				);
			}
			if (hasEnabled && typeof patch.enabled !== "boolean") {
				return errorResponse(BadRequest("enabled must be a boolean"));
			}
			if (hasBypass && typeof patch.bypassHeader !== "boolean") {
				return errorResponse(BadRequest("bypassHeader must be a boolean"));
			}
			if (
				hasMaxChars &&
				(typeof patch.maxResultChars !== "number" ||
					!Number.isInteger(patch.maxResultChars) ||
					patch.maxResultChars < 1)
			) {
				return errorResponse(
					BadRequest("maxResultChars must be a positive integer"),
				);
			}

			if (hasEnabled) config.setWebSearchEnabled(patch.enabled as boolean);
			if (hasMaxChars)
				config.setWebSearchMaxResultChars(patch.maxResultChars as number);
			if (hasBypass)
				config.setWebSearchBypassHeader(patch.bypassHeader as boolean);

			return jsonResponse({
				success: true,
				data: {
					enabled: config.getWebSearchEnabled(),
					maxResultChars: config.getWebSearchMaxResultChars(),
					bypassHeader: config.getWebSearchBypassHeader(),
				},
			});
		},

		setComboSessionFallback: async (req: Request): Promise<Response> => {
			const body = await req.json();
			if (typeof body.enabled !== "boolean") {
				return errorResponse(
					BadRequest(
						"Invalid combo session fallback payload: expected 'enabled' to be a boolean",
					),
				);
			}
			config.setComboSessionFallback(body.enabled);
			return jsonResponse({
				success: true,
				enabled: body.enabled,
				source: config.getComboSessionFallbackSource(),
				effective: config.getComboSessionFallback(),
			});
		},
	};
}
