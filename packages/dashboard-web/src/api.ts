import {
	HttpClient,
	HttpError,
	type RequestOptions,
} from "@better-ccflare/http-common";
import type {
	AccountResponse,
	Agent,
	AgentUpdatePayload,
	AgentWorkspace,
	AnalyticsResponse,
	AnomalyInsightsResponse,
	ApiKeyUsageResponse,
	CacheInsightsResponse,
	Combo,
	ComboFamilyAssignment,
	ComboFlowResponse,
	ComboSlot,
	ComboWithSlotsWithCooldown,
	ContextInsightsResponse,
	LogEvent,
	ModelCatalogRefreshResponse,
	ModelCatalogResponse,
	RequestPayload,
	RequestResponse,
	RequestTransformer,
	StatsWithAccounts,
	UsageHistoryResponse,
} from "@better-ccflare/types";
import { API_LIMITS, API_TIMEOUT } from "./constants";
import type { RangeSelection } from "./lib/time-range";

// Re-export types with dashboard-specific aliases for backward compatibility
export type Account = AccountResponse & {
	/** @deprecated Fallbacks are now merged into modelMappings as arrays */
	modelFallbacks?: { [key: string]: string } | null;
};
export type Stats = StatsWithAccounts;
export type LogEntry = LogEvent;
export type RequestSummary = RequestResponse;

// Re-export types directly
export type {
	Agent,
	AgentWorkspace,
	ComboFlowCombo,
	ComboFlowFamily,
	ComboFlowPairing,
	ComboFlowRecentRequest,
	ComboFlowResponse,
	ComboFlowSlot,
	ComboFlowStats,
	RequestPayload,
	RequestResponse,
	RequestTransformer,
} from "@better-ccflare/types";

// Agent response interface
export interface AgentsResponse {
	agents: Agent[];
	globalAgents: Agent[];
	workspaceAgents: Agent[];
	pluginAgents: Agent[];
	workspaces: AgentWorkspace[];
}

export interface StorageInfoResponse {
	db_bytes: number;
	wal_bytes: number;
	integrity_status: "ok" | "corrupt" | "unchecked" | "running";
	integrity_running_kind: "quick" | "full" | null;
	last_integrity_check_at: string | null;
	last_integrity_error: string | null;
	last_quick_check_at: string | null;
	last_quick_result: "ok" | "corrupt" | null;
	last_full_check_at: string | null;
	last_full_result: "ok" | "corrupt" | null;
	last_quick_skip_reason: string | null;
	last_full_skip_reason: string | null;
	orphan_pages: number | null;
	last_retention_sweep_at: string | null;
	null_account_rows_24h: number;
}

/** One account in a routing observation's order. */
export interface RoutingObservationAccount {
	id: string;
	name: string;
}

/**
 * The proxy's last-observed account order for one model family -- display-only
 * telemetry recorded from the real request path (see
 * packages/proxy/src/handlers/routing-observations.ts), never a simulation.
 */
export interface RoutingObservation {
	family: string;
	order: RoutingObservationAccount[];
	model: string;
	observedAtMs: number;
}

/** Response from `GET /api/routing/observations`. */
export interface RoutingObservationsResponse {
	observations: Record<string, RoutingObservation>;
}

/**
 * Response from `POST /api/storage/integrity/check`.
 *
 * `quick` runs synchronously, so the response carries the verdict inline.
 * `full` is fire-and-forget — server returns 202 with `queued: true` and
 * the result lands in `/api/storage` once the worker completes. The
 * dashboard's storage poll picks it up on its next tick.
 */
export type IntegrityCheckResponse =
	| { kind: "quick"; result: "ok" | "corrupt"; error: string | null }
	| { kind: "full"; queued: true };

// Token health response interfaces
export interface TokenHealthResponse {
	accountId: string;
	accountName: string;
	provider: string;
	hasRefreshToken: boolean;
	status: "healthy" | "warning" | "critical" | "expired" | "no-refresh-token";
	message: string;
	daysUntilExpiration?: number;
	requiresReauth: boolean;
}

export interface TokenHealthGlobalResponse {
	success: boolean;
	data: {
		accounts: TokenHealthResponse[];
	};
}

export interface TokenHealthAccountResponse {
	success: boolean;
	data: TokenHealthResponse;
}

export interface ReauthNeededResponse {
	success: boolean;
	data: {
		accounts: TokenHealthResponse[];
	};
}

function rangeParams({ range, from, to }: RangeSelection) {
	const params = new URLSearchParams({ range });
	if (range === "custom" && from && to) {
		params.set("from", from);
		params.set("to", to);
	}
	return params;
}

class API extends HttpClient {
	private static readonly API_KEY_STORAGE_KEY = "better-ccflare-api-key";

	private logger = {
		info: (message: string, ...args: unknown[]) => {
			console.log(`[API] ${message}`, ...args);
		},
		warn: (message: string, ...args: unknown[]) => {
			console.warn(`[API] ${message}`, ...args);
		},
		error: (message: string, ...args: unknown[]) => {
			console.error(`[API] ${message}`, ...args);
		},
		debug: (message: string, ...args: unknown[]) => {
			console.debug(`[API] ${message}`, ...args);
		},
	};

	/**
	 * Redact credential-bearing fields from a request body before it is logged.
	 * The debug log goes to console.debug, which people paste into bug reports,
	 * so no account key, token or OAuth code may reach it. Works recursively so
	 * nested objects (e.g. `{ modelMappings, auth: { apiKey } }`) are covered.
	 */
	private static redactForLog(value: unknown): unknown {
		const SENSITIVE_KEYS = new Set([
			"apikey",
			"api_key",
			"token",
			"accesstoken",
			"access_token",
			"refreshtoken",
			"refresh_token",
			"secret",
			"password",
			"code",
			"authorization",
		]);
		if (Array.isArray(value)) {
			return value.map((item) => API.redactForLog(item));
		}
		if (value && typeof value === "object") {
			return Object.fromEntries(
				Object.entries(value as Record<string, unknown>).map(([key, v]) => [
					key,
					SENSITIVE_KEYS.has(key.toLowerCase())
						? "[REDACTED]"
						: API.redactForLog(v),
				]),
			);
		}
		return value;
	}

	constructor() {
		super({
			baseUrl: "",
			defaultHeaders: {
				"Content-Type": "application/json",
			},
			timeout: API_TIMEOUT,
			retries: 1,
		});
	}

	/**
	 * Store API key in localStorage (persists until manually cleared)
	 */
	setApiKey(apiKey: string): void {
		localStorage.setItem(API.API_KEY_STORAGE_KEY, apiKey);
	}

	/**
	 * Retrieve API key from localStorage
	 */
	getApiKey(): string | null {
		return localStorage.getItem(API.API_KEY_STORAGE_KEY);
	}

	/**
	 * Clear stored API key
	 */
	clearApiKey(): void {
		localStorage.removeItem(API.API_KEY_STORAGE_KEY);
	}

	/**
	 * Check if API key is stored
	 */
	hasApiKey(): boolean {
		return !!this.getApiKey();
	}

	/**
	 * Override request method to inject API key into headers and handle 401 errors
	 */
	override async request<T = unknown>(
		url: string,
		options: RequestOptions = {},
	): Promise<T> {
		const apiKey = this.getApiKey();

		if (apiKey) {
			this.logger.debug("Including API key in request to:", url);
			// Merge API key into headers
			const headers = {
				...((options.headers as Record<string, string>) || {}),
				"x-api-key": apiKey,
			};
			options = { ...options, headers };
		} else {
			this.logger.debug("No API key found for request to:", url);
		}

		try {
			return await super.request<T>(url, options);
		} catch (error) {
			// If we get a 401, dispatch a custom event to trigger auth dialog
			if (error instanceof HttpError && error.status === 401) {
				this.logger.warn("401 Unauthorized - dispatching auth required event");
				window.dispatchEvent(new CustomEvent("auth-required"));
			}
			throw error;
		}
	}

	async getStats(opts?: {
		errorsSinceHours?: number;
	}): Promise<StatsWithAccounts> {
		const startTime = Date.now();
		const hours = opts?.errorsSinceHours;
		const url =
			typeof hours === "number" && Number.isFinite(hours) && hours > 0
				? `/api/stats?errorsSinceHours=${hours}`
				: "/api/stats";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<StatsWithAccounts>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getAccounts(): Promise<Account[]> {
		const startTime = Date.now();
		const url = "/api/accounts";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<Account[]>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async initAddAccount(data: {
		name: string;
		mode:
			| "claude-oauth"
			| "console"
			| "zai"
			| "minimax"
			| "deepseek"
			| "sailresearch"
			| "opencode-go"
			| "anthropic-compatible"
			| "openai-compatible"
			| "nanogpt"
			| "vertex-ai"
			| "bedrock"
			| "kilo"
			| "openrouter"
			| "alibaba-coding-plan"
			| "codex"
			| "codebuddy"
			| "qwen"
			| "ollama";
		apiKey?: string;
		priority: number;
		customEndpoint?: string;
	}): Promise<{ authUrl: string; sessionId: string }> {
		const startTime = Date.now();
		const url = "/api/oauth/init";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ authUrl: string; sessionId: string }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async completeAddAccount(data: {
		sessionId: string;
		code: string;
	}): Promise<{ message: string; mode: string }> {
		const startTime = Date.now();
		const url = "/api/oauth/callback";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{
				message: string;
				mode: string;
			}>(url, data);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addZaiAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		customEndpoint?: string;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/zai";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addOpenAIAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		customEndpoint: string;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/openai-compatible";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async previewOpenAICompatibleModels(data: {
		apiKey: string;
		endpoint: string;
	}): Promise<{
		provider: string;
		models: Array<{ id: string; displayName: string; source: string }>;
		fetchedAt: number;
		source: string;
	}> {
		const startTime = Date.now();
		const url = "/api/models/preview";

		// Endpoint only: the request also carries `apiKey`.
		this.logger.debug(`→ POST ${url}`, { endpoint: data.endpoint });

		try {
			const response = await this.post<{
				provider: string;
				models: Array<{ id: string; displayName: string; source: string }>;
				fetchedAt: number;
				source: string;
			}>(url, data);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addNanoGPTAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		customEndpoint?: string;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/nanogpt";
		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});
		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addAlibabaCodingPlanAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/alibaba-coding-plan";
		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});
		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addKiloAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/kilo";
		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});
		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addOpenRouterAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/openrouter";
		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});
		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addMinimaxAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/minimax";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addDeepseekAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/deepseek";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	/**
	 * Sail Research has no dedicated POST /api/accounts/sailresearch route; the
	 * generic POST /api/accounts handler accepts any known provider (and the
	 * `mode` alias), stores the key in api_key and leaves the endpoint at the
	 * provider's fixed default.
	 */
	async addSailResearchAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
	}): Promise<{ message: string; success: boolean; accountId: string }> {
		const startTime = Date.now();
		const url = "/api/accounts";

		// Never log the key: this goes to console.debug, which people paste
		// into bug reports.
		this.logger.debug(`→ POST ${url}`, {
			name: data.name,
			priority: data.priority,
		});

		try {
			const response = await this.post<{
				message: string;
				success: boolean;
				accountId: string;
			}>(url, { ...data, mode: "sailresearch" });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	/**
	 * OpenCode Go has no dedicated POST /api/accounts/opencode-go route; the
	 * generic POST /api/accounts handler accepts the `opencode-go` mode alias,
	 * stores the key in api_key and leaves the endpoint at the provider's
	 * fixed default (https://opencode.ai/inference/go/anthropic).
	 */
	async addOpencodeGoAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
	}): Promise<{ message: string; success: boolean; accountId: string }> {
		const startTime = Date.now();
		const url = "/api/accounts";

		// Never log the key: this goes to console.debug, which people paste
		// into bug reports.
		this.logger.debug(`→ POST ${url}`, {
			name: data.name,
			priority: data.priority,
		});

		try {
			const response = await this.post<{
				message: string;
				success: boolean;
				accountId: string;
			}>(url, { ...data, mode: "opencode-go" });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	/**
	 * TokenHarbor has no dedicated creation route; the generic POST
	 * /api/accounts handler accepts the `tokenharbor` mode alias and defaults
	 * the endpoint to https://tokenharbor.ai when none is given.
	 */
	async addTokenHarborAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		customEndpoint?: string;
	}): Promise<{ message: string; success: boolean; accountId: string }> {
		const startTime = Date.now();
		const url = "/api/accounts";

		// Never log the key: this goes to console.debug, which people paste
		// into bug reports.
		this.logger.debug(`→ POST ${url}`, {
			name: data.name,
			priority: data.priority,
		});

		try {
			const response = await this.post<{
				message: string;
				success: boolean;
				accountId: string;
			}>(url, { ...data, mode: "tokenharbor" });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addVertexAIAccount(data: {
		name: string;
		projectId: string;
		region: string;
		priority: number;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/vertex-ai";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async getAwsProfiles(): Promise<
		Array<{ name: string; region: string | null }>
	> {
		const startTime = Date.now();
		const url = "/api/aws/profiles";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response =
				await this.get<Array<{ name: string; region: string | null }>>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async addBedrockAccount(data: {
		name: string;
		profile: string;
		region: string;
		priority: number;
		cross_region_mode?: "geographic" | "global" | "regional";
		customModel?: string;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/bedrock";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addAnthropicCompatibleAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		customEndpoint?: string;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/anthropic-compatible";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addMetaAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		customEndpoint?: string;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/meta";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addOllamaAccount(data: {
		name: string;
		priority: number;
		customEndpoint?: string;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/ollama";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addOllamaCloudAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		modelMappings?: { [key: string]: string };
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/ollama-cloud";

		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async removeAccount(
		id: string,
		_name: string,
		confirm: string,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${id}`;

		this.logger.debug(`→ DELETE ${url}`, { confirm });

		try {
			await this.delete(url, {
				body: JSON.stringify({ confirm }),
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← DELETE ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ DELETE ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async resetStats(): Promise<void> {
		const startTime = Date.now();
		const url = "/api/stats/reset";

		this.logger.debug(`→ POST ${url}`);

		try {
			await this.post(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getLogHistory(): Promise<LogEntry[]> {
		const startTime = Date.now();
		const url = "/api/logs/history";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<LogEntry[]>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	// SSE streaming requires special handling, keep as-is
	async streamLogs(onLog: (log: LogEntry) => void): Promise<EventSource> {
		// The native EventSource API cannot set custom headers, so instead of
		// passing the durable API key via query string (which risks leaking
		// it via browser history, Referer headers, or access logs), a
		// short-lived single-use token is minted first via a normally
		// authenticated POST request, then passed in the EventSource URL
		// (#216, #379).
		const apiKey = this.getApiKey();
		let url = "/api/logs/stream";
		if (apiKey) {
			const { token } = await this.post<{ token: string }>(
				"/api/logs/stream/token",
			);
			url = `/api/logs/stream?stream_token=${encodeURIComponent(token)}`;
		}
		const eventSource = new EventSource(url);
		eventSource.addEventListener("message", (event) => {
			try {
				const data = JSON.parse(event.data);
				// Skip non-log messages (like the initial "connected" message)
				if (data.ts && data.level && data.msg) {
					onLog(data as LogEntry);
				}
			} catch (e) {
				console.error("Error parsing log event:", e);
			}
		});
		return eventSource;
	}

	async getRequestsDetail(
		limit: number = API_LIMITS.requestsDetail,
	): Promise<RequestPayload[]> {
		const startTime = Date.now();
		const url = `/api/requests/detail?limit=${limit}`;

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<RequestPayload[]>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getRequestPayload(id: string): Promise<RequestPayload> {
		const startTime = Date.now();
		const url = `/api/requests/payload/${encodeURIComponent(id)}`;

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<Omit<RequestPayload, "id">>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return { id, ...response };
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getRequestsSummary(
		limit: number = API_LIMITS.requestsSummary,
		from?: number,
		to?: number,
	): Promise<RequestSummary[]> {
		const startTime = Date.now();
		const params = new URLSearchParams({ limit: String(limit) });
		if (from !== undefined) params.set("from", String(from));
		if (to !== undefined) params.set("to", String(to));
		const url = `/api/requests?${params.toString()}`;

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<RequestSummary[]>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getAnalytics(
		range: RangeSelection = { range: "24h" },
		filters?: {
			accounts?: string[];
			models?: string[];
			apiKeys?: string[];
			status?: "all" | "success" | "error";
		},
		mode: "normal" | "cumulative" = "normal",
		modelBreakdown?: boolean,
	): Promise<AnalyticsResponse> {
		const params = rangeParams(range);

		if (filters?.accounts?.length) {
			params.append("accounts", filters.accounts.join(","));
		}
		if (filters?.models?.length) {
			params.append("models", filters.models.join(","));
		}
		if (filters?.apiKeys?.length) {
			params.append("apiKeys", filters.apiKeys.join(","));
		}
		if (filters?.status && filters.status !== "all") {
			params.append("status", filters.status);
		}
		if (mode === "cumulative") {
			params.append("mode", "cumulative");
		}
		if (modelBreakdown) {
			params.append("modelBreakdown", "true");
		}

		const queryString = params.toString();
		const url = `/api/analytics?${queryString}`;

		this.logger.info(`Fetching analytics data: ${url}`, {
			range,
			filters,
			mode,
			modelBreakdown,
			timestamp: new Date().toISOString(),
		});

		const startTime = Date.now();

		try {
			const response = await this.get<AnalyticsResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.info(`Analytics data fetched successfully (${duration}ms)`, {
				dataPoints: Array.isArray(response)
					? response.length
					: "single response",
				url,
				timestamp: new Date().toISOString(),
			});
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(
				`Failed to fetch analytics data: ${error instanceof Error ? error.message : String(error)} (${duration}ms)`,
				{
					url,
					range,
					filters,
					mode,
					modelBreakdown,
					errorDetails: error,
					timestamp: new Date().toISOString(),
				},
			);

			// Log additional context for 401 errors
			if (error instanceof HttpError && error.status === 401) {
				this.logger.error(`Authentication failed for analytics request`, {
					url,
					error: error.message,
					status: error.status,
					timestamp: new Date().toISOString(),
				});
			}

			throw error;
		}
	}

	async getCacheInsights(
		range: RangeSelection = { range: "24h" },
		threshold?: number,
	): Promise<CacheInsightsResponse> {
		const params = rangeParams(range);

		if (threshold !== undefined) {
			params.append("threshold", String(threshold));
		}

		return this.get<CacheInsightsResponse>(
			`/api/insights/cache?${params.toString()}`,
		);
	}

	async getAnomalyInsights(
		range: RangeSelection = { range: "24h" },
		options?: {
			zScoreThreshold?: number;
			maxEventsPerDetector?: number;
		},
	): Promise<AnomalyInsightsResponse> {
		const params = rangeParams(range);
		if (options?.zScoreThreshold !== undefined) {
			params.append("zScoreThreshold", String(options.zScoreThreshold));
		}
		if (options?.maxEventsPerDetector !== undefined) {
			params.append(
				"maxEventsPerDetector",
				String(options.maxEventsPerDetector),
			);
		}
		return this.get<AnomalyInsightsResponse>(
			`/api/insights/anomalies?${params.toString()}`,
		);
	}

	async getUsageHistory(
		account: string,
		range: RangeSelection = { range: "24h" },
	): Promise<UsageHistoryResponse> {
		const params = rangeParams(range);
		params.set("account", account);
		return this.get<UsageHistoryResponse>(
			`/api/usage-history?${params.toString()}`,
		);
	}

	/**
	 * Per-key usage for the monitoring page. `keyIdOrName` is sent as the id;
	 * the endpoint accepts either, but the id is what the dropdown holds and
	 * what the requests table is indexed on.
	 */
	async getApiKeyUsage(
		keyIdOrName: string,
		range = "24h",
		from?: string,
		to?: string,
	): Promise<ApiKeyUsageResponse> {
		const params = new URLSearchParams({ range });
		if (from) params.set("from", from);
		if (to) params.set("to", to);
		return this.get<ApiKeyUsageResponse>(
			`/api/api-keys/${encodeURIComponent(keyIdOrName)}/usage?${params.toString()}`,
		);
	}

	async getContextInsights(
		range: RangeSelection = { range: "24h" },
	): Promise<ContextInsightsResponse> {
		const params = rangeParams(range);

		return this.get<ContextInsightsResponse>(
			`/api/insights/context?${params.toString()}`,
		);
	}

	// Batch analytics requests for improved performance
	async getBatchAnalytics(
		requests: Array<{
			range?: RangeSelection["range"];
			from?: string;
			to?: string;
			filters?: {
				accounts?: string[];
				models?: string[];
				status?: "all" | "success" | "error";
			};
			mode?: "normal" | "cumulative";
			modelBreakdown?: boolean;
		}>,
	): Promise<AnalyticsResponse[]> {
		const startTime = Date.now();
		const url = "/api/analytics/batch";

		this.logger.debug(`→ POST ${url}`, { requestCount: requests.length });

		try {
			const response = await this.post<AnalyticsResponse[]>(url, { requests });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`, {
				responseCount: response.length,
			});
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async pauseAccount(accountId: string): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/pause`;

		this.logger.debug(`→ POST ${url}`);

		try {
			await this.post(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async resumeAccount(accountId: string): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/resume`;

		this.logger.debug(`→ POST ${url}`);

		try {
			await this.post(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async forceResetRateLimit(accountId: string): Promise<{
		success: boolean;
		message: string;
		usagePollTriggered: boolean;
	}> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/force-reset-rate-limit`;

		this.logger.debug(`→ POST ${url}`);

		try {
			const response = await this.post<{
				success: boolean;
				message: string;
				usagePollTriggered: boolean;
			}>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async refreshUsage(accountId: string): Promise<{
		success: boolean;
		message: string;
		pollingRestarted: boolean;
	}> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/refresh-usage`;

		this.logger.debug(`→ POST ${url}`);

		try {
			const response = await this.post<{
				success: boolean;
				message: string;
				pollingRestarted: boolean;
			}>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async renameAccount(
		accountId: string,
		newName: string,
	): Promise<{ newName: string }> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/rename`;

		this.logger.debug(`→ POST ${url}`, { newName });

		try {
			const response = await this.post<{
				success: boolean;
				message: string;
				newName: string;
			}>(url, { name: newName });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return { newName: response.newName };
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountPriority(
		accountId: string,
		priority: number,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/priority`;

		this.logger.debug(`→ POST ${url}`, { priority });

		try {
			await this.post(url, { priority });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountAutoFallback(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/auto-fallback`;

		this.logger.debug(`→ POST ${url}`, { enabled });

		try {
			await this.post(url, {
				enabled: enabled ? 1 : 0,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountAutoRefresh(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/auto-refresh`;

		this.logger.debug(`→ POST ${url}`, { enabled });

		try {
			await this.post(url, {
				enabled: enabled ? 1 : 0,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountBillingType(
		accountId: string,
		billingType: "plan" | "api" | "auto",
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/billing-type`;

		this.logger.debug(`→ POST ${url}`, { billingType });

		try {
			await this.post(url, { billingType });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	/**
	 * Write the account's usage-window pause settings: the chosen percentage and
	 * whether that window is in force. Both windows are always sent together.
	 */
	async updateAccountUsagePauseThresholds(
		accountId: string,
		fiveHour: { enabled: boolean; percent: number | null },
		weekly: { enabled: boolean; percent: number | null },
	): Promise<void> {
		const url = `/api/accounts/${accountId}/usage-pause-thresholds`;
		this.logger.debug(`→ POST ${url}`, { fiveHour, weekly });
		try {
			await this.post(url, { fiveHour, weekly });
			this.logger.debug(`← POST ${url} - 200`);
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, {
				error: error instanceof Error ? error.message : String(error),
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountPlanPrice(
		accountId: string,
		planMonthlyUsd: number | null,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/plan-price`;

		this.logger.debug(`→ POST ${url}`, { planMonthlyUsd });

		try {
			await this.post(url, { planMonthlyUsd });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountAutoPauseOnOverage(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/auto-pause-on-overage`;

		this.logger.debug(`→ POST ${url}`, { enabled });

		try {
			await this.post(url, {
				enabled: enabled ? 1 : 0,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountCustomEndpoint(
		accountId: string,
		customEndpoint: string | null,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/custom-endpoint`;

		this.logger.debug(`→ POST ${url}`, { customEndpoint });

		try {
			await this.post(url, {
				customEndpoint,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountModelMappings(
		accountId: string,
		modelMappings: { [key: string]: string | string[] },
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/model-mappings`;

		this.logger.debug(`→ POST ${url}`, { modelMappings });

		try {
			await this.post(url, {
				modelMappings,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountRequestTransformer(
		accountId: string,
		requestTransformer: RequestTransformer | null,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/request-transformer`;

		this.logger.debug(`→ POST ${url}`, { requestTransformer });

		try {
			await this.post(url, { requestTransformer });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountModelFallbacks(
		accountId: string,
		modelFallbacks: { [key: string]: string },
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/model-fallbacks`;

		this.logger.debug(`→ POST ${url}`, { modelFallbacks });

		try {
			await this.post(url, {
				modelFallbacks,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async getStrategy(): Promise<{
		strategy: string;
		strategySource: "env" | "file" | "default";
	}> {
		const startTime = Date.now();
		const url = "/api/config/strategy";

		this.logger.debug(`→ GET ${url}`);

		try {
			const data = await this.get<{
				strategy: string;
				strategySource: "env" | "file" | "default";
			}>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return data;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async listStrategies(): Promise<string[]> {
		const startTime = Date.now();
		const url = "/api/strategies";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<string[]>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async setStrategy(strategy: string): Promise<void> {
		const startTime = Date.now();
		const url = "/api/config/strategy";

		this.logger.debug(`→ POST ${url}`, { strategy });

		try {
			await this.post(url, { strategy });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async getAgents(): Promise<AgentsResponse> {
		const startTime = Date.now();
		const url = "/api/agents";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<AgentsResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async updateAgentPreference(agentId: string, model: string): Promise<void> {
		const startTime = Date.now();
		const url = `/api/agents/${agentId}/preference`;

		this.logger.debug(`→ POST ${url}`, { agentId, model });

		try {
			await this.post(url, { model });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	/**
	 * Removes an agent's explicit model preference so it reverts to its
	 * frontmatter model or inherit — the POST endpoint requires a concrete
	 * model and cannot express "no override".
	 */
	async clearAgentPreference(agentId: string): Promise<void> {
		const startTime = Date.now();
		const url = `/api/agents/${agentId}/preference`;

		this.logger.debug(`→ DELETE ${url}`, { agentId });

		try {
			await this.delete(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← DELETE ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ DELETE ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAgent(
		agentId: string,
		payload: AgentUpdatePayload,
	): Promise<Agent> {
		const startTime = Date.now();
		const url = `/api/agents/${agentId}`;

		this.logger.debug(`→ PATCH ${url}`, {
			agentId,
			payload: API.redactForLog(payload),
		});

		try {
			const response = await this.patch<{ success: boolean; agent: Agent }>(
				url,
				payload,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← PATCH ${url} - 200 (${duration}ms)`);
			return response.agent;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ PATCH ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async getDefaultAgentModel(): Promise<string> {
		const startTime = Date.now();
		const url = "/api/config/model";

		this.logger.debug(`→ GET ${url}`);

		try {
			const data = await this.get<{ model: string }>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return data.model;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async setDefaultAgentModel(model: string): Promise<void> {
		const startTime = Date.now();
		const url = "/api/config/model";

		this.logger.debug(`→ POST ${url}`, { model });

		try {
			await this.post(url, { model });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async getModels(): Promise<ModelCatalogResponse> {
		const startTime = Date.now();
		const url = "/api/models";

		this.logger.debug(`→ GET ${url}`);

		try {
			const data = await this.get<ModelCatalogResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return data;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async refreshModels(): Promise<ModelCatalogRefreshResponse> {
		const startTime = Date.now();
		const url = "/api/models/refresh";

		this.logger.debug(`→ POST ${url}`);

		try {
			const data = await this.post<ModelCatalogRefreshResponse>(url, {});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return data;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async setBulkAgentPreferences(
		model: string,
	): Promise<{ updatedCount: number }> {
		const startTime = Date.now();
		const url = "/api/agents/bulk-preference";

		this.logger.debug(`→ POST ${url}`, { model });

		try {
			const response = await this.post<{
				success: boolean;
				updatedCount: number;
				model: string;
			}>(url, { model });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return { updatedCount: response.updatedCount };
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	// Retention settings
	async getRetention(): Promise<{
		payloadDays: number;
		requestDays: number;
		storePayloads: boolean;
	}> {
		const startTime = Date.now();
		const url = "/api/config/retention";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<{
				payloadDays: number;
				requestDays: number;
				storePayloads: boolean;
			}>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async setRetention(partial: {
		payloadDays?: number;
		requestDays?: number;
		storePayloads?: boolean;
	}): Promise<void> {
		const startTime = Date.now();
		const url = "/api/config/retention";

		this.logger.debug(`→ POST ${url}`, {
			partial: API.redactForLog(partial),
		});

		try {
			await this.post(url, partial);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getCacheKeepaliveTtl(): Promise<{ ttlMinutes: number }> {
		const startTime = Date.now();
		const url = "/api/config/keepalive";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<{ ttlMinutes: number }>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async setCacheKeepaliveTtl(body: { ttlMinutes: number }): Promise<void> {
		const startTime = Date.now();
		const url = "/api/config/keepalive";

		this.logger.debug(`→ POST ${url}`, {
			body: API.redactForLog(body),
		});

		try {
			await this.post(url, body);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getSystemCacheTtl(): Promise<{ system_prompt_cache_ttl_1h: boolean }> {
		const startTime = Date.now();
		const url = "/api/config/cache-ttl";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<{ system_prompt_cache_ttl_1h: boolean }>(
				url,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async setSystemCacheTtl(enabled: boolean): Promise<void> {
		const startTime = Date.now();
		const url = "/api/config/cache-ttl";

		this.logger.debug(`→ POST ${url}`, { enabled });

		try {
			await this.post(url, { enabled });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getUsageThrottling(): Promise<{
		fiveHourEnabled: boolean;
		weeklyEnabled: boolean;
	}> {
		const startTime = Date.now();
		const url = "/api/config/usage-throttling";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<{
				fiveHourEnabled: boolean;
				weeklyEnabled: boolean;
			}>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async setUsageThrottling(settings: {
		fiveHourEnabled: boolean;
		weeklyEnabled: boolean;
	}): Promise<void> {
		const startTime = Date.now();
		const url = "/api/config/usage-throttling";

		this.logger.debug(`→ POST ${url}`, API.redactForLog(settings));

		try {
			await this.post(url, settings);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getModelCapacityRouting(): Promise<{
		mode: "off" | "exhausted";
		source: "env" | "file" | "default";
	}> {
		const startTime = Date.now();
		const url = "/api/config/model-capacity-routing";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<{
				mode: "off" | "exhausted";
				source: "env" | "file" | "default";
			}>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async setModelCapacityRouting(mode: "off" | "exhausted"): Promise<void> {
		const startTime = Date.now();
		const url = "/api/config/model-capacity-routing";

		this.logger.debug(`→ POST ${url}`, { mode });

		try {
			await this.post(url, { mode });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async cleanupNow(): Promise<{
		removedRequests: number;
		removedPayloads: number;
		payloadCutoffIso: string | null;
		requestCutoffIso: string;
		dbSizeBytes: number;
		tableRowCounts: Array<{
			name: string;
			rowCount: number;
			dataBytes?: number;
		}>;
	}> {
		const startTime = Date.now();
		const url = "/api/maintenance/cleanup";

		this.logger.debug(`→ POST ${url}`);

		try {
			const response = await this.post<{
				removedRequests: number;
				removedPayloads: number;
				payloadCutoffIso: string | null;
				requestCutoffIso: string;
				dbSizeBytes: number;
				tableRowCounts: Array<{
					name: string;
					rowCount: number;
					dataBytes?: number;
				}>;
			}>(url, undefined, { timeout: 10 * 60 * 1000 });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	// Helper method for token health API calls to reduce code duplication
	private async tokenHealthRequest<T>(
		url: string,
		_description: string,
	): Promise<T> {
		const startTime = Date.now();

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<T>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getTokenHealth(): Promise<TokenHealthGlobalResponse> {
		const url = "/api/token-health";
		return this.tokenHealthRequest<TokenHealthGlobalResponse>(
			url,
			"token health",
		);
	}

	async getReauthNeeded(): Promise<ReauthNeededResponse> {
		const url = "/api/token-health/reauth-needed";
		return this.tokenHealthRequest<ReauthNeededResponse>(url, "reauth needed");
	}

	async getAccountTokenHealth(
		accountName: string,
	): Promise<TokenHealthAccountResponse> {
		const url = `/api/token-health/account/${accountName}`;
		return this.tokenHealthRequest<TokenHealthAccountResponse>(
			url,
			"account token health",
		);
	}

	async updateApiKeyRole(
		keyId: string,
		role: "admin" | "api-only",
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/api-keys/${encodeURIComponent(keyId)}/role`;

		this.logger.debug(`→ PATCH ${url}`, { role });

		try {
			await this.patch(url, { role });
			const duration = Date.now() - startTime;
			this.logger.debug(`← PATCH ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ PATCH ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async getCombos(): Promise<{ combos: (Combo & { slot_count: number })[] }> {
		const res = await this.get<{
			success: boolean;
			data: (Combo & { slot_count: number })[];
		}>("/api/combos");
		return { combos: res.data };
	}

	async deleteCombo(id: string): Promise<void> {
		await this.delete(`/api/combos/${id}`);
	}

	async updateCombo(
		id: string,
		params: { name?: string; description?: string; enabled?: boolean },
	): Promise<{ combo: Combo }> {
		const res = await this.put<{ success: boolean; data: Combo }>(
			`/api/combos/${id}`,
			params,
		);
		return { combo: res.data };
	}

	async createCombo(params: {
		name: string;
		description?: string;
		enabled?: boolean;
	}): Promise<{ combo: Combo }> {
		const res = await this.post<{ success: boolean; data: Combo }>(
			"/api/combos",
			params,
		);
		return { combo: res.data };
	}

	async getFamilies(): Promise<{ families: ComboFamilyAssignment[] }> {
		const res = await this.get<{
			success: boolean;
			data: ComboFamilyAssignment[];
		}>("/api/families");
		return { families: res.data.map((f) => ({ ...f, enabled: !!f.enabled })) };
	}

	async assignFamily(params: {
		family: string;
		comboId: string | null;
		enabled: boolean;
	}): Promise<void> {
		await this.put(`/api/families/${params.family}`, {
			combo_id: params.comboId,
			enabled: params.enabled,
		});
	}

	/**
	 * GET /api/combos/flow — family → combo → slot flow view with 24h stats.
	 * The endpoint path is matched before `/api/combos/:id` on the server.
	 */
	async getComboFlow(): Promise<ComboFlowResponse> {
		const res = await this.get<{ success: boolean; data: ComboFlowResponse }>(
			"/api/combos/flow",
		);
		return res.data;
	}

	async getCombo(id: string): Promise<{ combo: ComboWithSlotsWithCooldown }> {
		const res = await this.get<{
			success: boolean;
			data: ComboWithSlotsWithCooldown;
		}>(`/api/combos/${id}`);
		return { combo: res.data };
	}

	async addComboSlot(
		comboId: string,
		params: { account_id: string; model: string; enabled?: boolean },
	): Promise<{ slot: ComboSlot }> {
		const res = await this.post<{ success: boolean; data: ComboSlot }>(
			`/api/combos/${comboId}/slots`,
			params,
		);
		return { slot: res.data };
	}

	async updateComboSlot(
		comboId: string,
		slotId: string,
		params: { model?: string; enabled?: boolean },
	): Promise<{ slot: ComboSlot }> {
		const res = await this.put<{ success: boolean; data: ComboSlot }>(
			`/api/combos/${comboId}/slots/${slotId}`,
			params,
		);
		return { slot: res.data };
	}

	async removeComboSlot(comboId: string, slotId: string): Promise<void> {
		await this.delete(`/api/combos/${comboId}/slots/${slotId}`);
	}

	async reorderComboSlots(comboId: string, slotIds: string[]): Promise<void> {
		await this.put(`/api/combos/${comboId}/slots/reorder`, { slotIds });
	}

	async initCodexDeviceFlow(data: { name: string; priority: number }): Promise<{
		sessionId: string;
		verificationUrl: string;
		userCode: string;
	}> {
		const url = "/api/oauth/codex/init";
		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});
		try {
			const response = await this.post<{
				sessionId: string;
				verificationUrl: string;
				userCode: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async getCodexAuthStatus(
		sessionId: string,
	): Promise<{ status: "pending" | "complete" | "error"; error?: string }> {
		const url = `/api/oauth/codex/status/${sessionId}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<{
				status: "pending" | "complete" | "error";
				error?: string;
			}>(url);
			this.logger.debug(`← GET ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ GET ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initCodeBuddyAuth(data: { name: string; priority: number }): Promise<{
		sessionId: string;
		authUrl: string;
	}> {
		const url = "/api/oauth/codebuddy/init";
		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});
		try {
			const response = await this.post<{
				sessionId: string;
				authUrl: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async getCodeBuddyAuthStatus(
		sessionId: string,
	): Promise<{ status: "pending" | "complete" | "error"; error?: string }> {
		const url = `/api/oauth/codebuddy/status/${sessionId}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<{
				status: "pending" | "complete" | "error";
				error?: string;
			}>(url);
			this.logger.debug(`← GET ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ GET ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initCodeBuddyReauth(data: { accountId: string }): Promise<{
		sessionId: string;
		authUrl: string;
	}> {
		const url = "/api/oauth/codebuddy/reauth";
		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});
		try {
			const response = await this.post<{
				sessionId: string;
				authUrl: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initQwenDeviceFlow(data: {
		name: string;
		priority: number;
	}): Promise<{ sessionId: string; authUrl: string; userCode: string }> {
		const url = "/api/oauth/qwen/init";
		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});
		try {
			const response = await this.post<{
				sessionId: string;
				authUrl: string;
				userCode: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initQwenReauth(data: {
		accountId: string;
	}): Promise<{ sessionId: string; authUrl: string; userCode: string }> {
		const url = "/api/oauth/qwen/reauth";
		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});
		try {
			const response = await this.post<{
				sessionId: string;
				authUrl: string;
				userCode: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initCodexReauth(data: { accountId: string }): Promise<{
		sessionId: string;
		verificationUrl: string;
		userCode: string;
	}> {
		const url = "/api/oauth/codex/reauth";
		this.logger.debug(`→ POST ${url}`, {
			data: API.redactForLog(data),
		});
		try {
			const response = await this.post<{
				sessionId: string;
				verificationUrl: string;
				userCode: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initAnthropicReauth(
		accountId: string,
	): Promise<{ authUrl: string; sessionId: string }> {
		const url = "/api/oauth/anthropic/reauth/init";
		this.logger.debug(`→ POST ${url}`, { accountId });
		try {
			const response = await this.post<{ authUrl: string; sessionId: string }>(
				url,
				{ accountId },
			);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async completeAnthropicReauth(
		sessionId: string,
		code: string,
	): Promise<{ success: boolean; message: string }> {
		const url = "/api/oauth/anthropic/reauth/callback";
		this.logger.debug(`→ POST ${url}`, { sessionId });
		try {
			const response = await this.post<{ success: boolean; message: string }>(
				url,
				{ sessionId, code },
			);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async updateAccountPeakHoursPause(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.post(`/api/accounts/${accountId}/peak-hours-pause`, {
			enabled: enabled ? 1 : 0,
		});
	}

	async updateAccountNightWindow(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		// The handler validates a strict boolean, unlike the other account
		// toggles, so send `enabled` as-is rather than 1/0.
		await this.post(`/api/accounts/${accountId}/night-window`, { enabled });
	}

	async getQwenAuthStatus(
		sessionId: string,
	): Promise<{ status: "pending" | "complete" | "error"; error?: string }> {
		const url = `/api/oauth/qwen/status/${sessionId}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<{
				status: "pending" | "complete" | "error";
				error?: string;
			}>(url);
			this.logger.debug(`← GET ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ GET ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async getStorageInfo(): Promise<StorageInfoResponse> {
		const startTime = Date.now();
		const url = "/api/storage";
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<StorageInfoResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async getRoutingObservations(): Promise<RoutingObservationsResponse> {
		const startTime = Date.now();
		const url = "/api/routing/observations";
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<RoutingObservationsResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async triggerIntegrityCheck(
		kind: "quick" | "full",
	): Promise<IntegrityCheckResponse> {
		const startTime = Date.now();
		const url = "/api/storage/integrity/check";
		this.logger.debug(`→ POST ${url}`, { kind });
		try {
			const response = await this.post<IntegrityCheckResponse>(url, { kind });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async getAlerts(limit = 100): Promise<{
		alerts: import("@better-ccflare/types").AlertEvent[];
		unacknowledgedCount: number;
	}> {
		const res = await this.get<{
			alerts: import("@better-ccflare/types").AlertEvent[];
			unacknowledgedCount: number;
		}>(`/api/insights/alerts?limit=${Math.min(Math.max(1, limit), 500)}`);
		return res;
	}

	async acknowledgeAlert(id: string): Promise<void> {
		await this.post(`/api/insights/alerts/${encodeURIComponent(id)}`);
	}

	async acknowledgeAllAlerts(): Promise<void> {
		await this.post("/api/insights/alerts/acknowledge-all");
	}
}

export const api = new API();

export { API };
