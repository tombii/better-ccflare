import type { RangeSelection } from "./time-range";

type QueryRange = RangeSelection | RangeSelection["range"];

function timeRangeKey(selection?: QueryRange) {
	if (typeof selection !== "object") return { timeRange: selection };
	const { range, ...bounds } = selection;
	return { timeRange: range, ...bounds };
}

export const queryKeys = {
	all: ["better-ccflare"] as const,
	accounts: () => [...queryKeys.all, "accounts"] as const,
	agents: () => [...queryKeys.all, "agents"] as const,
	stats: (errorsSinceHours?: number) =>
		errorsSinceHours !== undefined
			? ([...queryKeys.all, "stats", { errorsSinceHours }] as const)
			: ([...queryKeys.all, "stats"] as const),
	analytics: (
		timeRange?: QueryRange,
		filters?: unknown,
		viewMode?: string,
		modelBreakdown?: boolean,
	) =>
		[
			...queryKeys.all,
			"analytics",
			{ ...timeRangeKey(timeRange), filters, viewMode, modelBreakdown },
		] as const,
	insightsCache: (timeRange?: QueryRange, threshold?: number) =>
		[
			...queryKeys.all,
			"insights",
			"cache",
			{ ...timeRangeKey(timeRange), threshold },
		] as const,
	insightsContext: (range?: QueryRange) =>
		[...queryKeys.all, "insights", "context", timeRangeKey(range)] as const,
	insightsAnomalies: (range?: QueryRange) =>
		[...queryKeys.all, "insights", "anomalies", timeRangeKey(range)] as const,
	insightsAlerts: () => [...queryKeys.all, "insights", "alerts"] as const,
	requests: (limit?: number, from?: number, to?: number) =>
		[...queryKeys.all, "requests", { limit, from, to }] as const,
	logs: () => [...queryKeys.all, "logs"] as const,
	logHistory: () => [...queryKeys.all, "logs", "history"] as const,
	defaultAgentModel: () =>
		[...queryKeys.all, "config", "defaultAgentModel"] as const,
	combos: () => [...queryKeys.all, "combos"] as const,
	comboFlow: () => [...queryKeys.all, "combos", "flow"] as const,
	families: () => [...queryKeys.all, "families"] as const,
	apiKeys: () => [...queryKeys.all, "api-keys"] as const,
	storage: () => [...queryKeys.all, "storage"] as const,
	routingObservations: () =>
		[...queryKeys.all, "routing", "observations"] as const,
	usageHistory: (account?: string, selection?: RangeSelection) =>
		[...queryKeys.all, "usage-history", { account, ...selection }] as const,
	// Deliberately NOT under apiKeys(): invalidating the key LIST after an
	// edit must not also throw away every window of usage already fetched.
	apiKeyUsage: (keyId?: string, range?: string, from?: string, to?: string) =>
		[...queryKeys.all, "api-key-usage", { keyId, range, from, to }] as const,
	models: () => [...queryKeys.all, "models"] as const,
	// Deliberately kept under the 'models' key: invalidating models() also
	// invalidates the per-provider lists.
	// The account is part of the key: two accounts of the same provider can be
	// on different plans and get different lists.
	providerModels: (provider?: string | null, accountId?: string | null) =>
		[
			...queryKeys.all,
			"models",
			"provider",
			provider ?? "",
			accountId ?? "",
		] as const,
	// Single record for the default-model map per provider+family (today the
	// last word in the chain, hardcoded). No parameter: the screen reads
	// and writes everything at once.
	providerModelDefaults: () =>
		[...queryKeys.all, "config", "provider-model-defaults"] as const,
	// One key per on/off config setting, named by its endpoint path so two
	// settings can never share a cache entry.
	configFlag: (path: string) =>
		[...queryKeys.all, "config", "flag", path] as const,
	// Web search: the configured providers, the catalog of provider kinds, and
	// the master settings. One key each — these are small when-change lists.
	searchProviders: () => [...queryKeys.all, "search-providers"] as const,
	searchProviderCatalog: () =>
		[...queryKeys.all, "search-providers", "meta"] as const,
	webSearchSettings: () =>
		[...queryKeys.all, "web-search", "settings"] as const,
	// Web tool call traces: the newest-first list (per filter set) and the
	// 24h summary strip. Both are history, not settings, so they refresh.
	webToolCalls: (filters?: { status?: string }) =>
		[...queryKeys.all, "web-tool-calls", { ...filters }] as const,
	webToolCallSummary: (hours?: number) =>
		[...queryKeys.all, "web-tool-calls", "summary", { hours }] as const,
} as const;
