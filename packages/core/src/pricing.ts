import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TIME_CONSTANTS } from "./constants";
import { getCostTrackingEpoch, isCostTrackingEnabled } from "./cost-tracking";
import { getModelFamily } from "./model-mappings";
import {
	CLAUDE_MODEL_IDS,
	LATEST_FABLE_MODEL,
	LATEST_HAIKU_MODEL,
	LATEST_OPUS_MODEL,
	LATEST_SONNET_MODEL,
	MODEL_DISPLAY_NAMES,
} from "./models";

export interface TokenBreakdown {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadInputTokens?: number;
	cacheCreationInputTokens?: number;
	/** Subset of `cacheCreationInputTokens` written with a 1h TTL. */
	cacheCreation1hInputTokens?: number;
}

/**
 * The 1h-TTL cache writes of an Anthropic-shaped `usage` object
 * (`cache_creation.ephemeral_1h_input_tokens`), or undefined when the upstream
 * reports no TTL breakdown.
 */
export function readCacheCreation1hInputTokens(
	usage: unknown,
): number | undefined {
	const tokens = (
		usage as {
			cache_creation?: { ephemeral_1h_input_tokens?: unknown } | null;
		} | null
	)?.cache_creation?.ephemeral_1h_input_tokens;
	return typeof tokens === "number" ? tokens : undefined;
}

interface ModelCost {
	input: number;
	output: number;
	cache_read?: number;
	cache_write?: number;
}

interface ModelDef {
	id: string;
	name: string;
	cost?: ModelCost;
	/**
	 * models.dev also publishes each model's modalities. Only read by
	 * listCatalogueModels (to drop models that provably cannot emit text);
	 * pricing itself ignores it. Optional because the bundled fallback
	 * entries do not carry it.
	 */
	modalities?: { input?: string[]; output?: string[] };
}

interface ApiResponse {
	[provider: string]: {
		models?: {
			[modelId: string]: ModelDef;
		};
	};
}

// Bundled fallback pricing for Anthropic models (dollars per 1M tokens)
const BUNDLED_PRICING: ApiResponse = {
	anthropic: {
		models: {
			[CLAUDE_MODEL_IDS.HAIKU_4_5]: {
				id: CLAUDE_MODEL_IDS.HAIKU_4_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.HAIKU_4_5],
				cost: {
					input: 1,
					output: 5,
					cache_read: 0.1,
					cache_write: 1.25,
				},
			},
			[CLAUDE_MODEL_IDS.SONNET_4]: {
				id: CLAUDE_MODEL_IDS.SONNET_4,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.SONNET_4],
				cost: {
					input: 3,
					output: 15,
					cache_read: 0.3,
					cache_write: 3.75,
				},
			},
			[CLAUDE_MODEL_IDS.SONNET_4_5]: {
				id: CLAUDE_MODEL_IDS.SONNET_4_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.SONNET_4_5],
				cost: {
					input: 3,
					output: 15,
					cache_read: 0.3,
					cache_write: 3.75,
				},
			},
			[CLAUDE_MODEL_IDS.SONNET_4_6]: {
				id: CLAUDE_MODEL_IDS.SONNET_4_6,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.SONNET_4_6],
				cost: {
					input: 3,
					output: 15,
					cache_read: 0.3,
					cache_write: 3.75,
				},
			},
			[CLAUDE_MODEL_IDS.SONNET_5]: {
				id: CLAUDE_MODEL_IDS.SONNET_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.SONNET_5],
				cost: {
					input: 3,
					output: 15,
					cache_read: 0.3,
					cache_write: 3.75,
				},
			},
			[CLAUDE_MODEL_IDS.SONNET_5_6]: {
				id: CLAUDE_MODEL_IDS.SONNET_5_6,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.SONNET_5_6],
				cost: {
					input: 2,
					output: 10,
					cache_read: 0.1,
					cache_write: 2.5,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4]: {
				id: CLAUDE_MODEL_IDS.OPUS_4,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4],
				cost: {
					input: 15,
					output: 75,
					cache_read: 1.5,
					cache_write: 18.75,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4_1]: {
				id: CLAUDE_MODEL_IDS.OPUS_4_1,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4_1],
				cost: {
					input: 15,
					output: 75,
					cache_read: 1.5,
					cache_write: 18.75,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4_5]: {
				id: CLAUDE_MODEL_IDS.OPUS_4_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4_5],
				cost: {
					input: 5,
					output: 25,
					cache_read: 0.5,
					cache_write: 6.25,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4_6]: {
				id: CLAUDE_MODEL_IDS.OPUS_4_6,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4_6],
				cost: {
					input: 5,
					output: 25,
					cache_read: 0.5,
					cache_write: 6.25,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4_7]: {
				id: CLAUDE_MODEL_IDS.OPUS_4_7,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4_7],
				cost: {
					input: 5,
					output: 25,
					cache_read: 0.5,
					cache_write: 6.25,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_4_8]: {
				id: CLAUDE_MODEL_IDS.OPUS_4_8,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_4_8],
				cost: {
					input: 5,
					output: 25,
					cache_read: 0.5,
					cache_write: 6.25,
				},
			},
			[CLAUDE_MODEL_IDS.OPUS_5_6]: {
				id: CLAUDE_MODEL_IDS.OPUS_5_6,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.OPUS_5_6],
				cost: {
					input: 4,
					output: 20,
					cache_read: 0.2,
					cache_write: 5,
				},
			},
			[CLAUDE_MODEL_IDS.FABLE_5]: {
				id: CLAUDE_MODEL_IDS.FABLE_5,
				name: MODEL_DISPLAY_NAMES[CLAUDE_MODEL_IDS.FABLE_5],
				cost: {
					input: 10,
					output: 50,
					cache_read: 1,
					cache_write: 12.5,
				},
			},
			// NOTE: literal IDs rather than CLAUDE_MODEL_IDS, which also feeds the
			// model pickers. Mythos has limited availability, so it is priced here
			// (models.dev omits it) without being offered for selection.
			"claude-mythos-5": {
				id: "claude-mythos-5",
				name: "Claude Mythos 5",
				cost: {
					input: 10,
					output: 50,
					cache_read: 1,
					cache_write: 12.5,
				},
			},
			"claude-mythos-5-1": {
				id: "claude-mythos-5-1",
				name: "Claude Mythos 5.1",
				cost: {
					input: 10,
					output: 50,
					cache_read: 0.25,
					cache_write: 12.5,
				},
			},
			"claude-mythos-5-2": {
				id: "claude-mythos-5-2",
				name: "Claude Mythos 5.2",
				cost: {
					input: 8,
					output: 40,
					cache_read: 0.2,
					cache_write: 10,
				},
			},
		},
	},
};

// Pricing for Zhipu AI models (GLM models)
BUNDLED_PRICING.zai = {
	models: {
		"glm-4.5": {
			id: "glm-4.5",
			name: "GLM-4.5",
			cost: {
				input: 0.6,
				output: 2.2,
				cache_read: 0.11,
				cache_write: 0,
			},
		},
		"glm-4.5-air": {
			id: "glm-4.5-air",
			name: "GLM-4.5-Air",
			cost: {
				input: 0.2,
				output: 1.1,
				cache_read: 0.03,
				cache_write: 0,
			},
		},
		"glm-4.6": {
			id: "glm-4.6",
			name: "GLM-4.6",
			cost: {
				input: 0.6,
				output: 2.2,
				cache_read: 0.11,
				cache_write: 0,
			},
		},
		"glm-4.6-air": {
			id: "glm-4.6-air",
			name: "GLM-4.6-Air",
			cost: {
				input: 0.2,
				output: 1.1,
				cache_read: 0.03,
				cache_write: 0,
			},
		},
	},
};

// Pricing for Minimax models (dollars per 1M tokens)
BUNDLED_PRICING.minimax = {
	models: {
		"MiniMax-M2": {
			id: "MiniMax-M2",
			name: "MiniMax-M2",
			cost: {
				input: 0.3,
				output: 1.2,
				// Cache pricing not available for Minimax models
			},
		},
	},
};

// Pricing for Meta's Muse Spark (Meta Model API) models (dollars per 1M tokens)
BUNDLED_PRICING.meta = {
	models: {
		"muse-spark-1.1": {
			id: "muse-spark-1.1",
			name: "Muse Spark 1.1",
			cost: {
				input: 1.25,
				output: 4.25,
				cache_read: 0.15,
				cache_write: 0,
			},
		},
		"muse-spark-1.2": {
			id: "muse-spark-1.2",
			name: "Muse Spark 1.2",
			cost: {
				input: 1.25,
				output: 4.25,
				cache_read: 0.15,
				cache_write: 0,
			},
		},
		"muse-spark-1.2-contributor": {
			id: "muse-spark-1.2-contributor",
			name: "Muse Spark 1.2 (Contributor)",
			cost: {
				input: 0.1,
				output: 0.2,
				cache_read: 0.002,
				cache_write: 0,
			},
		},
	},
};

// Pricing for DeepSeek models (dollars per 1M tokens)
// DeepSeek moved to peak/off-peak pricing on 2026-08-16 (off-peak rates used
// here as a conservative flat-rate approximation; peak rates are roughly 2x).
// This pricing engine has no time-varying rate support yet.
BUNDLED_PRICING.deepseek = {
	models: {
		"deepseek-v4-pro": {
			id: "deepseek-v4-pro",
			name: "DeepSeek V4 Pro",
			cost: {
				input: 0.66,
				output: 1.98,
			},
		},
		"deepseek-v4-flash": {
			id: "deepseek-v4-flash",
			name: "DeepSeek V4 Flash",
			cost: {
				input: 0.22,
				output: 0.66,
			},
		},
	},
};

interface Logger {
	warn(message: string, ...args: unknown[]): void;
	debug(message: string, ...args: unknown[]): void;
}

// Interface for NanoGPT API response
interface NanoGPTModelPricing {
	prompt: number; // input cost per million tokens
	completion: number; // output cost per million tokens
	currency: string; // USD
	unit: string; // per_million_tokens
}

interface NanoGPTModel {
	id: string;
	name: string;
	pricing: NanoGPTModelPricing;
}

interface NanoGPTApiResponse {
	object: string;
	data: NanoGPTModel[];
}

const MODELS_DEV_FETCH_TIMEOUT_MS = 10_000;

// Cache constants for NanoGPT pricing
export const NANOGPT_CACHE_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours in milliseconds

// In-memory cache for nanogpt pricing
let nanogptPricingCache: ApiResponse | null = null;
let nanogptPricingLastFetch = 0;
// Promise to prevent multiple concurrent fetches
let nanogptPricingFetchPromise: Promise<ApiResponse | null> | null = null;

class PriceCatalogue {
	private static instance: PriceCatalogue;
	private priceData: ApiResponse | null = null;
	private lastFetch = 0;
	private remoteFetchPromise: Promise<ApiResponse | null> | null = null;
	private warnedModels = new Set<string>();
	private warnedRatesUnknownModels = new Set<string>();
	private logger: Logger | null = null;

	private constructor() {}

	setLogger(logger: Logger): void {
		this.logger = logger;
	}

	static get(): PriceCatalogue {
		if (!PriceCatalogue.instance) {
			PriceCatalogue.instance = new PriceCatalogue();
		}
		return PriceCatalogue.instance;
	}

	private getCacheDir(): string {
		return join(tmpdir(), "better-ccflare");
	}

	private getCachePath(): string {
		return join(this.getCacheDir(), "models.dev.json");
	}

	private getCacheDurationMs(): number {
		const hours = Number(process.env.CF_PRICING_REFRESH_HOURS) || 24;
		return hours * TIME_CONSTANTS.HOUR;
	}

	private async ensureCacheDir(): Promise<void> {
		try {
			await fs.mkdir(this.getCacheDir(), { recursive: true });
		} catch (error) {
			this.logger?.warn("Failed to create cache directory: %s", error);
		}
	}

	/**
	 * Merge remote pricing data with bundled pricing data to ensure all models are included
	 */
	private mergePricingData(
		remote: ApiResponse,
		bundled: ApiResponse,
	): ApiResponse {
		const merged: ApiResponse = {};

		// List of preferred providers in priority order
		const preferredProviders = ["zai", "anthropic"];

		// First, add preferred providers from remote data
		for (const providerName of preferredProviders) {
			if (remote[providerName]) {
				merged[providerName] = remote[providerName];
			}
		}

		// Then add remaining providers from remote data, filtering out problematic ones
		for (const [providerName, providerData] of Object.entries(remote)) {
			if (
				!merged[providerName] &&
				!this.shouldFilterProvider(providerName, providerData)
			) {
				merged[providerName] = providerData;
			}
		}

		// For each provider in bundled pricing, ensure it exists in merged data
		for (const [providerName, providerData] of Object.entries(bundled)) {
			if (!merged[providerName]) {
				this.logger?.warn(
					"Provider %s not found in remote pricing, using bundled data",
					providerName,
				);
				merged[providerName] = providerData;
			} else if (providerData.models) {
				// Merge models from bundled into remote data
				if (!merged[providerName].models) {
					merged[providerName].models = {};
				}

				// Add any missing models from bundled data
				let addedModels = 0;
				for (const [modelId, modelData] of Object.entries(
					providerData.models,
				)) {
					if (!merged[providerName].models?.[modelId]) {
						merged[providerName].models[modelId] = modelData;
						addedModels++;
					}
				}

				if (addedModels > 0) {
					this.logger?.debug(
						"Added %d missing models for provider %s from bundled pricing",
						addedModels,
						providerName,
					);
				}
			}
		}

		return merged;
	}

	/**
	 * Merge nanogpt pricing data into the main pricing data
	 */
	private mergeNanoGPTPricing(
		data: ApiResponse | null,
		nanogptPricing: ApiResponse | null,
	): ApiResponse {
		if (!nanogptPricing?.nanogpt?.models) {
			// Return a deep copy to avoid potential mutation of original data
			if (!data) {
				// If data is null, return the bundled pricing as fallback
				return structuredClone
					? structuredClone(BUNDLED_PRICING)
					: JSON.parse(JSON.stringify(BUNDLED_PRICING));
			}
			return structuredClone
				? structuredClone(data)
				: JSON.parse(JSON.stringify(data));
		}

		return {
			...data,
			nanogpt: {
				...data?.nanogpt,
				models: {
					...data?.nanogpt?.models,
					...nanogptPricing.nanogpt.models,
				},
			},
		};
	}

	/**
	 * Determine if a provider should be filtered out (e.g., zero-cost duplicates)
	 */
	private shouldFilterProvider(
		providerName: string,
		providerData: { models?: Record<string, unknown> },
	): boolean {
		// Filter out providers with names that suggest they're coding plans or special variants
		const problematicPatterns = [
			/-coding-plan$/,
			/-special$/,
			/-demo$/,
			/-free$/,
			/-trial$/,
		];

		if (problematicPatterns.some((pattern) => pattern.test(providerName))) {
			this.logger?.debug(
				"Filtering out provider %s due to problematic name pattern",
				providerName,
			);
			return true;
		}

		// Filter out providers that have models with all zero costs
		if (providerData.models) {
			const modelEntries = Object.entries(providerData.models);
			if (modelEntries.length > 0) {
				const allZeroCost = modelEntries.every(([, model]) => {
					if (!model || typeof model !== "object" || !("cost" in model))
						return true;
					const cost = (model as { cost?: unknown }).cost;
					if (!cost || typeof cost !== "object") return true;
					const {
						input = 0,
						output = 0,
						cache_read = 0,
						cache_write = 0,
					} = cost as Record<string, unknown>;
					return (
						input === 0 && output === 0 && cache_read === 0 && cache_write === 0
					);
				});

				if (allZeroCost) {
					this.logger?.debug(
						"Filtering out provider %s because all models have zero cost",
						providerName,
					);
					return true;
				}
			}
		}

		return false;
	}

	private async loadFromCache(): Promise<ApiResponse | null> {
		try {
			const cachePath = this.getCachePath();
			const stats = await fs.stat(cachePath);
			const age = Date.now() - stats.mtime.getTime();

			if (age < this.getCacheDurationMs()) {
				const content = await fs.readFile(cachePath, "utf-8");
				return JSON.parse(content);
			}
		} catch {
			// Cache miss or error - that's ok
		}
		return null;
	}

	private async saveToCache(data: ApiResponse): Promise<void> {
		try {
			await this.ensureCacheDir();
			const cachePath = this.getCachePath();
			await fs.writeFile(cachePath, JSON.stringify(data, null, 2));
		} catch (error) {
			this.logger?.warn("Failed to save pricing cache: %s", error);
		}
	}

	private async fetchRemote(): Promise<ApiResponse | null> {
		if (process.env.CF_PRICING_OFFLINE === "1") {
			return null;
		}

		if (this.remoteFetchPromise) return this.remoteFetchPromise;

		const fetchPromise = this.fetchRemoteOnce();
		this.remoteFetchPromise = fetchPromise;
		try {
			return await fetchPromise;
		} finally {
			if (this.remoteFetchPromise === fetchPromise) {
				this.remoteFetchPromise = null;
			}
		}
	}

	private async fetchRemoteOnce(): Promise<ApiResponse | null> {
		const controller = new AbortController();
		const timeoutId = setTimeout(
			() => controller.abort(),
			MODELS_DEV_FETCH_TIMEOUT_MS,
		);

		try {
			const response = await fetch("https://models.dev/api.json", {
				signal: controller.signal,
			});
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}
			const data = await response.json();
			await this.saveToCache(data);
			return data;
		} catch (error) {
			this.logger?.warn("Failed to fetch pricing data: %s", error);
			return null;
		} finally {
			clearTimeout(timeoutId);
		}
	}

	async getPricing(): Promise<ApiResponse> {
		// Return cached data if available
		if (
			this.priceData &&
			Date.now() - this.lastFetch < this.getCacheDurationMs()
		) {
			const nanogptPricing = await getCachedNanoGPTPricing(this.logger || null);
			return this.mergeNanoGPTPricing(this.priceData, nanogptPricing);
		}

		// Always attempt to fetch fresh pricing first (once per process start)
		let data = await this.fetchRemote();

		// If remote fetch failed (offline or error), fall back to disk cache
		if (!data) {
			data = await this.loadFromCache();
		}

		// If we have remote data, merge it with bundled pricing to ensure we have all models
		if (data) {
			data = this.mergePricingData(data, BUNDLED_PRICING);
		} else {
			// Fall back to bundled pricing - create a deep copy to avoid mutation
			data = structuredClone
				? structuredClone(BUNDLED_PRICING)
				: JSON.parse(JSON.stringify(BUNDLED_PRICING));
		}

		// Merge nanogpt pricing once
		const nanogptPricing = await getCachedNanoGPTPricing(this.logger || null);
		const finalData = this.mergeNanoGPTPricing(data, nanogptPricing);

		this.priceData = finalData;
		this.lastFetch = Date.now();
		return finalData;
	}

	/** Local model references for validation; never refreshes either catalogue. */
	async getLocalModelIds(): Promise<string[]> {
		const catalogues = [
			BUNDLED_PRICING,
			this.priceData,
			await this.loadFromCache(),
			nanogptPricingCache,
		];
		return [
			...new Set(
				catalogues.flatMap((catalogue) =>
					Object.values(catalogue ?? {}).flatMap((section) =>
						Object.keys(section.models ?? {}),
					),
				),
			),
		];
	}

	warnOnce(modelId: string, error?: Error | string): void {
		if (!this.warnedModels.has(modelId)) {
			this.warnedModels.add(modelId);
			if (error) {
				this.logger?.warn(
					"Price for model %s not found - cost set to 0 (reason: %s)",
					modelId,
					error instanceof Error ? error.message : error,
				);
			} else {
				this.logger?.warn(
					"Price for model %s not found - cost set to 0",
					modelId,
				);
			}
		}
	}

	/**
	 * Warn once that a model has no usable rates. Unlike warnOnce, the message
	 * reflects that cache savings are reported as unknown rather than 0.
	 */
	private warnRatesUnknownOnce(modelId: string): void {
		if (this.warnedRatesUnknownModels.has(modelId)) return;
		this.warnedRatesUnknownModels.add(modelId);
		this.logger?.warn(
			"Price for model %s not found - cache savings reported as unknown",
			modelId,
		);
	}

	/**
	 * Get the per-model pricing rates in dollars per 1M tokens.
	 * @returns Rates for the model, or null if the model is unknown
	 */
	async getModelRates(modelId: string): Promise<ModelRates | null> {
		const model = await findModel(modelId);
		const cost = model?.cost;
		if (
			!cost ||
			(cost.input !== undefined &&
				(typeof cost.input !== "number" || !Number.isFinite(cost.input))) ||
			(cost.output !== undefined &&
				(typeof cost.output !== "number" || !Number.isFinite(cost.output)))
		) {
			// Missing or malformed catalogue data (remote catalogues are not
			// validated) - treat as unknown pricing rather than emitting NaN.
			this.warnRatesUnknownOnce(modelId);
			return null;
		}

		return {
			input: cost.input ?? 0,
			output: cost.output ?? 0,
			cacheRead:
				typeof cost.cache_read === "number" && Number.isFinite(cost.cache_read)
					? cost.cache_read
					: null,
			cacheWrite:
				typeof cost.cache_write === "number" &&
				Number.isFinite(cost.cache_write)
					? cost.cache_write
					: null,
		};
	}
}

/**
 * Fetch pricing data from NanoGPT API
 */
export async function fetchNanoGPTPricingData(
	logger: Logger | null = null,
): Promise<ApiResponse | null> {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s timeout

	try {
		const response = await fetch(
			"https://nano-gpt.com/api/v1/models?detailed=true",
			{ signal: controller.signal },
		);

		if (!response.ok) {
			throw new Error(`HTTP ${response.status}: ${response.statusText}`);
		}
		const data: NanoGPTApiResponse = await response.json();

		// Convert NanoGPT pricing format to our internal format
		const nanogptModels: Record<string, ModelDef> = {};

		for (const model of data.data) {
			nanogptModels[model.id] = {
				id: model.id,
				name: model.name,
				cost: {
					input: model.pricing.prompt, // prompt cost per million tokens
					output: model.pricing.completion, // completion cost per million tokens
					// Note: cache_read and cache_write are not provided by NanoGPT API
				},
			};
		}

		const nanogptPricing: ApiResponse = {
			nanogpt: {
				models: nanogptModels,
			},
		};

		logger?.debug(
			"Successfully fetched and converted NanoGPT pricing data for %d models",
			Object.keys(nanogptPricing.nanogpt?.models || {}).length,
		);
		return nanogptPricing;
	} catch (error) {
		// Check if the error was due to timeout
		if ((error as Error).name === "AbortError") {
			logger?.warn("NanoGPT pricing fetch timed out after 10 seconds");
		} else {
			logger?.warn("Failed to fetch NanoGPT pricing data", error);
		}
		return null;
	} finally {
		clearTimeout(timeoutId);
	}
}

/**
 * Get cached nanogpt pricing data with automatic refresh if needed
 */
export async function getCachedNanoGPTPricing(
	logger: Logger | null = null,
): Promise<ApiResponse | null> {
	const cacheDurationMs = NANOGPT_CACHE_DURATION_MS; // 24 hours in milliseconds

	// Check if we have cached data and it's still fresh
	if (
		nanogptPricingCache &&
		Date.now() - nanogptPricingLastFetch < cacheDurationMs
	) {
		logger?.debug("Using cached NanoGPT pricing data");
		return nanogptPricingCache;
	}

	// If there's already a fetch in progress, return the same promise
	if (nanogptPricingFetchPromise) {
		logger?.debug("Waiting for ongoing NanoGPT pricing fetch to complete");
		return nanogptPricingFetchPromise;
	}

	// Create a wrapped promise that clears itself atomically
	const fetchPromise = (async () => {
		try {
			const freshData = await fetchNanoGPTPricingData(logger);
			if (freshData) {
				nanogptPricingCache = freshData;
				nanogptPricingLastFetch = Date.now();
				logger?.debug("Successfully updated NanoGPT pricing cache");
			} else if (nanogptPricingCache) {
				// If fetch failed but we have cached data, use the old cached data
				logger?.warn(
					"Failed to fetch fresh NanoGPT pricing data, using stale cache",
				);
			} else {
				logger?.warn(
					"Failed to fetch fresh NanoGPT pricing data and no cache available",
				);
			}
			return nanogptPricingCache;
		} finally {
			// Clear the fetch promise atomically to prevent race conditions
			nanogptPricingFetchPromise = null;
		}
	})();

	nanogptPricingFetchPromise = fetchPromise;
	return fetchPromise;
}

// Variable to store the refresh interval timer
let nanogptRefreshInterval: NodeJS.Timeout | null = null;

/**
 * Initialize nanogpt pricing refresh mechanism
 * This should be called when the application starts, but only if there are nanogpt accounts
 */
export async function initializeNanoGPTPricingRefresh(
	logger: Logger | null = null,
): Promise<void> {
	if (nanogptRefreshInterval) {
		// Already initialized
		return;
	}

	logger?.debug("Initializing NanoGPT pricing refresh mechanism");

	// Fetch initial pricing data
	await getCachedNanoGPTPricing(logger);

	// Schedule the refresh to happen just before cache expires to avoid stale data windows
	// We'll use a timeout that recalculates the delay each time based on the actual cache last fetch time
	const scheduleNextRefresh = () => {
		// Calculate how long until the cache expires
		const timeUntilExpiration =
			nanogptPricingLastFetch + NANOGPT_CACHE_DURATION_MS - Date.now();

		const delay = timeUntilExpiration > 0 ? timeUntilExpiration : 60 * 1000; // Retry in 1 minute if expired to avoid busy-looping

		nanogptRefreshInterval = setTimeout(async () => {
			logger?.debug("Running scheduled NanoGPT pricing refresh");
			await getCachedNanoGPTPricing(logger);
			// Schedule the next refresh after this one completes
			scheduleNextRefresh();
		}, delay);
	};

	// Schedule the first refresh
	scheduleNextRefresh();

	logger?.debug(
		"NanoGPT pricing refresh scheduled to align with cache expiration",
	);
}

/**
 * Stop the nanogpt pricing refresh mechanism
 */
export function stopNanoGPTPricingRefresh(): void {
	if (nanogptRefreshInterval) {
		// Clear the setTimeout that's used for refresh scheduling
		clearTimeout(nanogptRefreshInterval);
		nanogptRefreshInterval = null;
	}
}

/**
 * Reset the internal cache state for testing purposes
 * This function is intended for test cleanup only
 */
export function resetNanoGPTPricingCacheForTest(): void {
	nanogptPricingCache = null;
	nanogptPricingLastFetch = 0;
	nanogptPricingFetchPromise = null;
	stopNanoGPTPricingRefresh();

	// Reset the PriceCatalogue instance by clearing the singleton instance
	// This is done by accessing the private static property through the class
	// biome-ignore lint/suspicious/noExplicitAny: test-only reset of a private static singleton field
	(PriceCatalogue as any).instance = undefined;
}

/**
 * Check if there are nanogpt accounts and initialize pricing refresh if needed
 * This function should be called with access to the AccountRepository
 */
export async function initializeNanoGPTPricingIfAccountsExist(
	accountRepository: {
		hasAccountsForProvider: (provider: string) => boolean | Promise<boolean>;
	},
	logger: Logger | null = null,
): Promise<void> {
	const hasNanoGPTAccounts =
		await accountRepository.hasAccountsForProvider("nanogpt");

	if (hasNanoGPTAccounts) {
		logger?.debug("NanoGPT accounts detected, initializing pricing refresh");
		await initializeNanoGPTPricingRefresh(logger);
	} else {
		logger?.debug(
			"No NanoGPT accounts detected, skipping pricing refresh initialization",
		);
	}
}

/**
 * Set the logger for pricing warnings
 */
export function setPricingLogger(logger: Logger): void {
	PriceCatalogue.get().setLogger(logger);
}

export interface CatalogueModelEntry {
	id: string;
	name: string;
}

/** Bundled, loaded and fresh disk-cached model IDs, without upstream calls. */
export async function listLocalCatalogueModelIds(): Promise<string[]> {
	return PriceCatalogue.get().getLocalModelIds();
}

/**
 * List the models the shared models.dev catalogue knows for one provider
 * section (e.g. "openai", "anthropic").
 *
 * Deliberately built on PriceCatalogue.getPricing() rather than a second
 * fetcher: pricing already downloads, merges and caches this exact document
 * (in memory + on disk, honouring CF_PRICING_OFFLINE and
 * CF_PRICING_REFRESH_HOURS), so listing models costs no extra network call.
 *
 * Models that provably cannot emit text (embeddings, image generation) are
 * dropped — this list exists to be offered as a chat model. Entries with no
 * declared modalities are kept: the catalogue is not validated, and absence
 * of data is not evidence of absence.
 *
 * Never throws, and never distinguishes "section is empty" from "catalogue
 * unavailable" — both return []. Callers must treat an empty list as
 * inconclusive, not as proof that the provider has no models.
 */
export async function listCatalogueModels(
	providerSection: string,
): Promise<CatalogueModelEntry[]> {
	try {
		const pricing = await PriceCatalogue.get().getPricing();
		const models = pricing[providerSection]?.models;
		if (!models) return [];
		const entries: CatalogueModelEntry[] = [];
		for (const [key, def] of Object.entries(models)) {
			const output = def?.modalities?.output;
			if (Array.isArray(output) && !output.includes("text")) continue;
			const id = def?.id || key;
			if (!id) continue;
			entries.push({ id, name: def?.name || id });
		}
		return entries;
	} catch {
		return [];
	}
}

/**
 * Find a model definition in the pricing catalogue across all providers
 */
async function findModel(modelId: string): Promise<ModelDef | null> {
	const pricing = await PriceCatalogue.get().getPricing();

	// Search all providers for the model
	for (const provider of Object.values(pricing)) {
		if (provider.models?.[modelId]) {
			return provider.models[modelId];
		}
	}

	// Reservations and recorded usage must resolve unknown family aliases through
	// the same catalogue entry. Models outside a known family remain unpriced.
	const family = getModelFamily(modelId);
	const fallbackId = family
		? {
				fable: LATEST_FABLE_MODEL,
				opus: LATEST_OPUS_MODEL,
				sonnet: LATEST_SONNET_MODEL,
				haiku: LATEST_HAIKU_MODEL,
			}[family]
		: null;
	if (fallbackId) {
		for (const provider of Object.values(pricing)) {
			if (provider.models?.[fallbackId]) return provider.models[fallbackId];
		}
	}
	return null;
}

/**
 * Get the cost rate for a specific model and token type
 * @returns Cost in dollars per token (NOT per million)
 * Missing token-kind rates contribute zero; unknown models remain unpriced.
 */
async function getCostRate(
	modelId: string,
	kind: "input" | "output" | "cache_read" | "cache_write",
): Promise<number> {
	const model = await findModel(modelId);
	if (!model) {
		throw new Error(`Model ${modelId} not found in pricing catalogue`);
	}
	if (!model.cost) {
		throw new Error(`Model ${modelId} has no cost information`);
	}

	const costPerMillion = model.cost[kind];

	if (costPerMillion === undefined) return 0;

	// Convert from per-million to per-token
	return costPerMillion / 1_000_000;
}

export interface ModelRates {
	input: number; // $ per 1M tokens
	output: number; // $ per 1M tokens
	cacheRead: number | null;
	cacheWrite: number | null;
}

/** Public, read-only view of the exact catalogue used by estimateCostUSD. */
export interface ModelPriceEntry {
	id: string;
	name: string;
	provider: string;
	family: string;
	rates: ModelRates | null;
}

export async function listModelPrices(): Promise<ModelPriceEntry[]> {
	const pricing = await PriceCatalogue.get().getPricing();
	const seen = new Set<string>();
	const entries: ModelPriceEntry[] = [];
	for (const [provider, section] of Object.entries(pricing)) {
		for (const [id, model] of Object.entries(section.models ?? {})) {
			// findModel uses the first provider containing this exact catalogue key.
			// Preserve that precedence, including when its price is unknown.
			if (seen.has(id)) continue;
			seen.add(id);
			const cost = model?.cost;
			const valid = (value: unknown): value is number =>
				typeof value === "number" && Number.isFinite(value);
			entries.push({
				id,
				name: model?.name || id,
				provider,
				family: getModelFamily(id) ?? "other",
				rates:
					cost &&
					(cost.input === undefined || valid(cost.input)) &&
					(cost.output === undefined || valid(cost.output))
						? {
								input: cost.input ?? 0,
								output: cost.output ?? 0,
								cacheRead: valid(cost.cache_read) ? cost.cache_read : null,
								cacheWrite: valid(cost.cache_write) ? cost.cache_write : null,
							}
						: null,
			});
		}
	}
	return entries.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Get the per-model pricing rates in dollars per 1M tokens
 * @returns Rates for the model, or null if the model is unknown
 */
export async function getModelRates(
	modelId: string,
): Promise<ModelRates | null> {
	return PriceCatalogue.get().getModelRates(modelId);
}

/**
 * Estimate the total cost in USD for a request based on token counts
 * @returns Cost in dollars (NOT per million)
 */
export async function estimateCostUSD(
	modelId: string,
	tokens: TokenBreakdown,
): Promise<number> {
	if (!isCostTrackingEnabled()) return 0;
	const trackingEpoch = getCostTrackingEpoch();
	const catalogue = PriceCatalogue.get();

	try {
		let totalCost = 0;

		if (tokens.inputTokens) {
			const rate = await getCostRate(modelId, "input");
			totalCost += tokens.inputTokens * rate;
		}

		if (tokens.outputTokens) {
			const rate = await getCostRate(modelId, "output");
			totalCost += tokens.outputTokens * rate;
		}

		if (tokens.cacheReadInputTokens) {
			const rate = await getCostRate(modelId, "cache_read");
			totalCost += tokens.cacheReadInputTokens * rate;
		}

		if (tokens.cacheCreationInputTokens) {
			const oneHourTokens = tokens.cacheCreation1hInputTokens ?? 0;
			const writeRate = await getCostRate(modelId, "cache_write");
			// NOTE: Anthropic bills 1h cache writes at 2x the base input price; the
			// catalogue's cache_write is the 5m rate.
			// https://platform.claude.com/docs/en/about-claude/pricing
			const oneHourRate = 2 * (await getCostRate(modelId, "input"));
			totalCost +=
				(tokens.cacheCreationInputTokens - oneHourTokens) * writeRate +
				oneHourTokens * oneHourRate;
		}

		return isCostTrackingEnabled() && trackingEpoch === getCostTrackingEpoch()
			? totalCost
			: 0;
	} catch (error) {
		catalogue.warnOnce(modelId, error instanceof Error ? error : String(error));
		return 0;
	}
}
