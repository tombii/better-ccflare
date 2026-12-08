import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	DEFAULT_AGENT_MODEL,
	DEFAULT_STRATEGY,
	isValidStrategy,
	NETWORK,
	parseNightWindow,
	type StrategyName,
	setCostTrackingEnabled as setCostTrackingFlag,
	setCredentialMaskingEnabled as setCredentialMaskingFlag,
	TIME_CONSTANTS,
	ValidationError,
	validateEndpointUrl,
	validateNumber,
	validateString,
} from "@better-ccflare/core";
import { Logger } from "@better-ccflare/logger";
import { validatePathOrThrow } from "@better-ccflare/security";
import { resolveConfigPath } from "./paths";

const log = new Logger("Config");

function parseEnabledEnvFlag(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	return value === "true" || value === "1";
}

/**
 * "off": never skip an account on account-scoped (weekly_scoped) exhaustion.
 * "exhausted": skip an account for a request's model family when its
 * weekly_scoped cap for that family is at/above 100% with a future reset
 * (see model-capacity.ts). Defaults to "off" — the filter must be
 * explicitly opted into.
 */
export type ModelScopedCapacityRoutingMode = "off" | "exhausted";

function isValidModelScopedCapacityRoutingMode(
	value: unknown,
): value is ModelScopedCapacityRoutingMode {
	return value === "off" || value === "exhausted";
}

/**
 * A night-window spec is empty (feature off) or a "HH:MM-HH:MM" pair the
 * shared core parser accepts in UTC. Delegating to parseNightWindow keeps
 * the config layer and the request-time consumer on one grammar.
 */
function isValidNightWindow(value: unknown): value is string {
	if (typeof value !== "string") return false;
	if (value === "") return true;
	return parseNightWindow(value, "UTC") !== null;
}

/**
 * A zone is empty (UTC) or an IANA name Intl accepts. A trivial window is
 * parsed with the candidate zone purely to reuse the parser's zone check.
 */
function isValidNightTz(value: unknown): value is string {
	if (typeof value !== "string") return false;
	if (value === "") return true;
	return parseNightWindow("00:00-00:01", value) !== null;
}

export interface RuntimeConfig {
	clientId: string;
	retry: { attempts: number; delayMs: number; backoff: number };
	sessionDurationMs: number;
	port: number;
	database?: {
		walMode?: boolean;
		busyTimeoutMs?: number;
		cacheSize?: number;
		synchronous?: "OFF" | "NORMAL" | "FULL";
		mmapSize?: number;
		pageSize?: number;
		/**
		 * `PRAGMA journal_size_limit` in bytes: the size the SQLite -wal file
		 * is trimmed back to whenever the WAL is reset. `0` means "no limit"
		 * (SQLite's default). Defaults to `CCFLARE_WAL_SIZE_LIMIT_BYTES` /
		 * 64 MiB.
		 */
		journalSizeLimitBytes?: number;
		retry?: {
			attempts?: number;
			delayMs?: number;
			backoff?: number;
			maxDelayMs?: number;
		};
	};
}

export type ProviderModelDefaultOverrides = Record<
	string,
	Record<string, string>
>;

/**
 * Env var that expands which providers accept editable model-default
 * overrides (via the config file, the API, and the dashboard tab).
 * Absent or empty => only "codex" is editable. This gates only the
 * override SURFACE (listing, accepting POSTs, showing a dashboard
 * tab) — the built-in factory maps for every provider (xai, qwen,
 * ...) keep translating models exactly as before; nothing here
 * touches model resolution itself.
 */
/**
 * Reasoning-effort capability overrides: a JSON object mapping a model name
 * to the effort levels it accepts, e.g.
 * `{"grok-4.7-build-fast":["low","medium","high","xhigh"]}`. The env var
 * wins over the `reasoning_efforts` config-file field. Level names are
 * validated where they are applied (@better-ccflare/openai-formats).
 */
export const REASONING_EFFORTS_ENV_VAR = "CCFLARE_REASONING_EFFORTS";

export type ReasoningEffortOverrides = Record<string, string[]>;

/**
 * Keep only entries whose value is a non-empty array of strings (non-string
 * items are dropped). Returns null when `raw` is not a plain object.
 */
function sanitizeReasoningEffortOverrides(
	raw: unknown,
): ReasoningEffortOverrides | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const overrides: ReasoningEffortOverrides = {};
	for (const [model, levels] of Object.entries(raw)) {
		if (!Array.isArray(levels)) continue;
		const values = levels.filter(
			(level): level is string => typeof level === "string",
		);
		if (values.length > 0) overrides[model] = values;
	}
	return overrides;
}

export const PROVIDER_MODEL_DEFAULTS_ENV_VAR =
	"CCFLARE_MODEL_DEFAULTS_PROVIDERS";

const DEFAULT_PROVIDER_MODEL_DEFAULTS_PROVIDERS: readonly string[] = ["codex"];

/**
 * Drops overrides for providers outside `enabledProviders` without
 * mutating the input. Callers pass in the full, persisted overrides
 * map and push the filtered result into the in-memory registry (see
 * setProviderModelDefaultOverrides in @better-ccflare/providers) at
 * boot and after a successful POST. The persisted file always keeps
 * the full map — a disabled provider's stored override is never
 * erased, just excluded here, so it re-applies automatically once
 * CCFLARE_MODEL_DEFAULTS_PROVIDERS re-enables that provider.
 */
export function filterEnabledProviderModelDefaultOverrides(
	enabledProviders: Iterable<string>,
	overrides: ProviderModelDefaultOverrides,
): ProviderModelDefaultOverrides {
	const enabled = new Set(enabledProviders);
	const filtered: ProviderModelDefaultOverrides = {};
	for (const [provider, families] of Object.entries(overrides)) {
		if (enabled.has(provider)) filtered[provider] = families;
	}
	return filtered;
}

export interface ConfigData {
	lb_strategy?: StrategyName;
	client_id?: string;
	retry_attempts?: number;
	retry_delay_ms?: number;
	retry_backoff?: number;
	session_duration_ms?: number;
	port?: number;
	default_agent_model?: string;
	data_retention_days?: number;
	request_retention_days?: number;
	usage_history_retention_days?: number;
	store_payloads?: boolean;
	auto_vacuum_enabled?: boolean;
	usage_poll_interval_ms?: number;
	cache_keepalive_ttl_minutes?: number;
	system_prompt_cache_ttl_1h?: boolean;
	usage_throttling_five_hour_enabled?: boolean;
	usage_throttling_weekly_enabled?: boolean;
	codex_five_hour_window_enabled?: boolean;
	model_scoped_capacity_routing?: ModelScopedCapacityRoutingMode;
	// sailresearch night window: "HH:MM-HH:MM" in `night_tz` (empty = off),
	// and an IANA zone name (empty = UTC). See getNightWindow()/getNightTz().
	night_window?: string;
	night_tz?: string;
	combos_enabled?: boolean;
	combo_session_fallback?: boolean;
	force_account_model?: boolean;
	use_extra_usage?: boolean;
	cost_tracking_enabled?: boolean;
	credential_masking_enabled?: boolean;
	web_search_enabled?: boolean;
	web_search_max_result_chars?: number;
	web_search_bypass_header?: boolean;
	provider_model_default_overrides?: ProviderModelDefaultOverrides;
	// Operator capability map for reasoning effort clamping: model -> levels.
	// See getReasoningEffortOverrides().
	reasoning_efforts?: ReasoningEffortOverrides;
	agent_frontmatter_model_fallback?: boolean;
	model_catalog_oauth_refresh_enabled?: boolean;
	health_detail_enabled?: boolean;
	alert_daily_spend_usd?: number;
	alert_tokens_per_hour?: number;
	alert_request_tokens?: number;
	alert_anomaly_enabled?: boolean;
	alert_anomaly_interval_minutes?: number;
	alert_anomaly_baseline_window_minutes?: number;
	alert_anomaly_loop_min_requests?: number;
	alert_cooldown_minutes?: number;
	alert_webhook_url?: string;
	outbound_proxy?: string;
	// Local-control secret: shared between the CLI and the server process it
	// controls, used to authorize a small set of idempotent CLI->server
	// notify calls (token reload, force-reset-rate-limit) when API-key auth
	// is enabled. See AuthService#isLocalControlRequest. Generated once on
	// first access and persisted — unlike ProxyContext.internalProbeSecret,
	// which is intentionally re-minted every server process start.
	local_control_secret?: string;
	// Database configuration
	db_wal_mode?: boolean;
	db_busy_timeout_ms?: number;
	db_cache_size?: number;
	db_synchronous?: "OFF" | "NORMAL" | "FULL";
	db_mmap_size?: number;
	db_page_size?: number;
	db_journal_size_limit_bytes?: number;
	db_retry_attempts?: number;
	db_retry_delay_ms?: number;
	db_retry_backoff?: number;
	db_retry_max_delay_ms?: number;
	[key: string]:
		| string
		| number
		| boolean
		| ProviderModelDefaultOverrides
		| ReasoningEffortOverrides
		| undefined;
}

/**
 * Validates database configuration parameters
 */
function validateDatabaseConfig(
	config: Partial<RuntimeConfig["database"]>,
): void {
	if (!config) return;

	// Validate synchronous mode
	if (config.synchronous !== undefined) {
		validateString(config.synchronous, "db_synchronous", {
			allowedValues: ["OFF", "NORMAL", "FULL"],
		});
	}

	// Validate numeric parameters with reasonable bounds
	if (config.busyTimeoutMs !== undefined) {
		validateNumber(config.busyTimeoutMs, "db_busy_timeout_ms", {
			min: 0,
			max: 300000, // 5 minutes max
			integer: true,
		});
	}

	if (config.cacheSize !== undefined) {
		validateNumber(config.cacheSize, "db_cache_size", {
			min: -2000000, // -2GB max negative (KB)
			max: 1000000, // 1M pages max positive
			integer: true,
		});
	}

	if (config.mmapSize !== undefined) {
		validateNumber(config.mmapSize, "db_mmap_size", {
			min: 0,
			max: 1073741824, // 1GB max
			integer: true,
		});
	}

	if (config.journalSizeLimitBytes !== undefined) {
		// 0 means "no limit" (SQLite's default); anything above 0 caps the
		// size the -wal file is trimmed back to when the WAL is reset.
		validateNumber(
			config.journalSizeLimitBytes,
			"db_journal_size_limit_bytes",
			{
				min: 0,
				max: 1099511627776, // 1TB max
				integer: true,
			},
		);
	}

	// Validate retry configuration consistency
	if (config.retry) {
		const retry = config.retry;

		if (retry.attempts !== undefined) {
			validateNumber(retry.attempts, "db_retry_attempts", {
				min: 1,
				max: 10,
				integer: true,
			});
		}

		if (retry.delayMs !== undefined) {
			validateNumber(retry.delayMs, "db_retry_delay_ms", {
				min: 1,
				max: 60000, // 1 minute max
				integer: true,
			});
		}

		if (retry.backoff !== undefined) {
			validateNumber(retry.backoff, "db_retry_backoff", {
				min: 1,
				max: 10,
			});
		}

		if (retry.maxDelayMs !== undefined) {
			validateNumber(retry.maxDelayMs, "db_retry_max_delay_ms", {
				min: 1,
				max: 300000, // 5 minutes max
				integer: true,
			});
		}

		// Ensure maxDelayMs is greater than delayMs if both are specified
		if (retry.delayMs !== undefined && retry.maxDelayMs !== undefined) {
			if (retry.maxDelayMs < retry.delayMs) {
				throw new ValidationError(
					"db_retry_max_delay_ms must be greater than or equal to db_retry_delay_ms",
					"db_retry_max_delay_ms",
				);
			}
		}
	}
}

export class Config extends EventEmitter {
	private configPath: string;
	private data: ConfigData = {};
	// Set when an unreadable config could not be preserved: writing would
	// overwrite the only copy, so refuse until the operator fixes it.
	private writesDisabled = false;
	private writesDisabledLogged = false;

	constructor(configPath?: string) {
		super();
		const rawPath = configPath ?? resolveConfigPath();
		// Validate config path for security
		this.configPath = validatePathOrThrow(rawPath, {
			description: "config file",
		});
		this.loadConfig();
	}

	private loadConfig(): void {
		if (existsSync(this.configPath)) {
			// The config holds local_control_secret and provider credentials.
			// Tighten pre-existing files; chmod is a no-op on some platforms.
			try {
				chmodSync(this.configPath, 0o600);
			} catch (error) {
				log.debug(`Could not restrict config file permissions: ${error}`);
			}

			let content: string | null = null;
			try {
				content = readFileSync(this.configPath, "utf8");
				this.data = JSON.parse(content) as ConfigData;
			} catch (error) {
				// Preserve the unreadable file: the next save() serialises the whole
				// in-memory object, so booting on {} would erase every real setting.
				if (!this.preserveCorruptConfigFile(content)) {
					this.writesDisabled = true;
				}
				log.error(`Failed to parse config file: ${error}`);
				this.data = {};
			}
		} else {
			// Create config directory if it doesn't exist
			const dir = dirname(this.configPath);
			mkdirSync(dir, { recursive: true, mode: 0o700 });

			// Initialize with default config
			this.data = {
				lb_strategy: DEFAULT_STRATEGY,
			};
			this.saveConfig();
		}
	}

	/**
	 * Rename an unreadable config file aside so the next write cannot erase it.
	 * Returns false when that failed, in which case the caller must refuse to
	 * write. `content` is the unreadable file's text, or null if it could not
	 * even be read.
	 */
	protected preserveCorruptConfigFile(content: string | null): boolean {
		const corruptPath = `${this.configPath}.corrupt-${Date.now()}`;
		try {
			renameSync(this.configPath, corruptPath);
			log.error(
				`Failed to parse config file; preserved it as ${corruptPath}${
					content === null ? " (file was unreadable)" : ""
				}`,
			);
			return true;
		} catch (renameError) {
			log.error(
				`Failed to parse config file and could not preserve it: ${renameError}`,
			);
			return false;
		}
	}

	private saveConfig(): void {
		if (this.writesDisabled) {
			if (!this.writesDisabledLogged) {
				log.error(
					`Refusing to write config file: an unreadable config at ${this.configPath} could not be preserved, and writing would overwrite it. Fix or remove the file, then restart.`,
				);
				this.writesDisabledLogged = true;
			}
			return;
		}
		try {
			const content = JSON.stringify(this.data, null, 2);
			// Create mode only; the config holds local_control_secret, and
			// loadConfig chmods pre-existing files.
			writeFileSync(this.configPath, content, {
				encoding: "utf8",
				mode: 0o600,
			});
		} catch (error) {
			log.error(`Failed to save config file: ${error}`);
		}
	}

	get(
		key: string,
		defaultValue?: string | number | boolean,
	): string | number | boolean | undefined {
		if (key in this.data) {
			const value = this.data[key];
			// Settings with an object value (e.g.
			// provider_model_default_overrides) have their own typed getter.
			// This generic accessor serves scalars only — returning the object
			// here would misrepresent the declared type.
			return typeof value === "object" ? undefined : value;
		}

		if (defaultValue !== undefined) {
			this.set(key, defaultValue);
			return defaultValue;
		}

		return undefined;
	}

	set(key: string, value: string | number | boolean): void {
		const oldValue = this.data[key];
		this.data[key] = value;
		this.saveConfig();

		// Emit change event
		this.emit("change", { key, oldValue, newValue: value });
	}

	getStrategy(): StrategyName {
		return this.resolveStrategy().value;
	}

	/**
	 * Report where the effective load-balancing strategy comes from, mirroring
	 * the precedence in getStrategy(): a valid LB_STRATEGY env value wins
	 * ("env"), else a valid config-file field ("file"), else the built-in
	 * default ("default"). The dashboard uses "env" to lock the strategy
	 * control, because a POST that writes the file field is ineffective while
	 * the env var overrides it.
	 */
	getStrategySource(): "env" | "file" | "default" {
		return this.resolveStrategy().source;
	}

	setStrategy(strategy: StrategyName): void {
		if (!isValidStrategy(strategy)) {
			throw new Error(`Invalid strategy: ${strategy}`);
		}
		this.set("lb_strategy", strategy);
	}

	getDefaultAgentModel(): string {
		// First check environment variable
		const envModel = process.env.DEFAULT_AGENT_MODEL;
		if (envModel) {
			return envModel;
		}

		// Then check config file
		const configModel = this.data.default_agent_model;
		if (configModel) {
			return configModel;
		}

		// Default to the centralized default agent model
		return DEFAULT_AGENT_MODEL;
	}

	setDefaultAgentModel(model: string): void {
		this.set("default_agent_model", model);
	}

	getOutboundProxy(): string | undefined {
		const candidate =
			process.env.BETTER_CCFLARE_OUTBOUND_PROXY ?? this.data.outbound_proxy;
		if (!candidate) {
			return undefined;
		}
		try {
			return validateEndpointUrl(candidate, "outbound_proxy");
		} catch (error) {
			log.warn("Invalid outbound proxy URL. Ignoring.", error);
			return undefined;
		}
	}

	private clamp(n: number, min: number, max: number): number {
		return Math.max(min, Math.min(max, n));
	}

	getDataRetentionDays(): number {
		const fromEnv = process.env.DATA_RETENTION_DAYS;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 1, 365);
		}
		const fromFile = this.data.data_retention_days;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 365);
		// Default payload retention reduced to 1 day to bound request_payloads
		// growth: each request stores up to ~4 MiB of conversation history, so
		// high-volume proxies otherwise reach tens of GB. Override via the
		// DATA_RETENTION_DAYS env var or the data_retention_days config key.
		return 1;
	}

	setDataRetentionDays(days: number): void {
		const clamped = this.clamp(days, 1, 365);
		this.set("data_retention_days", clamped);
	}

	getRequestRetentionDays(): number {
		const fromEnv = process.env.REQUEST_RETENTION_DAYS;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 1, 3650);
		}
		const fromFile = this.data.request_retention_days;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 3650);
		return 90; // default metadata retention (90 days for analytics and troubleshooting)
	}

	setRequestRetentionDays(days: number): void {
		const clamped = this.clamp(days, 1, 3650);
		this.set("request_retention_days", clamped);
	}

	getUsageHistoryRetentionDays(): number {
		const fromEnv = process.env.USAGE_HISTORY_RETENTION_DAYS;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 1, 3650);
		}
		const fromFile = this.data.usage_history_retention_days;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 3650);
		return 90; // default: keep 90 days of usage-window history
	}

	setUsageHistoryRetentionDays(days: number): void {
		const clamped = this.clamp(days, 1, 3650);
		this.set("usage_history_retention_days", clamped);
	}

	getStorePayloads(): boolean {
		const fromEnv = process.env.STORE_PAYLOADS;
		if (fromEnv) {
			return fromEnv !== "false" && fromEnv !== "0";
		}
		const fromFile = this.data.store_payloads;
		if (typeof fromFile === "boolean") return fromFile;
		return true; // default: store payloads
	}

	setStorePayloads(value: boolean): void {
		this.set("store_payloads", value);
	}

	/**
	 * Whether the unattended incremental-vacuum backstop
	 * (`incrementalVacuumAdaptive`, driven by the hourly retention tick and the
	 * 5-minute catch-up tick) is allowed to run at all. Defaults to true so
	 * behaviour is unchanged for existing installs.
	 *
	 * Escape hatch for the scenario an earlier production incident needed a
	 * marker-file hotfix for: an operator running an external backup, a
	 * manual `--compact`, or another maintenance window wants zero automatic
	 * writer-slot contention from reclaim, without touching retention or
	 * payload cleanup (which keep running — this only gates the reclaim
	 * step). Also gates the one-time auto_vacuum-mode migration VACUUM that
	 * runs at startup on an upgraded install (`runVacuumBootstrap()` in
	 * apps/server/src/vacuum-scheduler.ts), for the same reason.
	 *
	 * **Takes effect immediately for the two periodic reclaim ticks, but not
	 * for the one-time startup migration.** `apps/server/src/vacuum-scheduler.ts`'s
	 * `runHourlyTick()` and `runCatchUpTick()` both call this getter live on
	 * every tick (they read `this.data` fresh via `get()`/`set()`'s shared
	 * in-memory snapshot, not a cached value), so an in-process call to
	 * `setAutoVacuumEnabled()` — or any `set("auto_vacuum_enabled", …)` call —
	 * is picked up on the very next tick, no restart needed. The one
	 * exception is `runVacuumBootstrap()`'s one-time auto_vacuum-mode
	 * migration: it reads this value once, at server startup before the HTTP
	 * listener binds, and never again — a switch flipped after boot cannot
	 * make a deferred migration run without a restart (see that function's
	 * doc comment). Separately, an *external* edit — hand-editing the config
	 * file on disk, or changing the env var from outside this process — has
	 * no effect on an already-running process, but the two halves of that
	 * claim hold for different reasons. The on-disk file really is read only
	 * once, in the constructor's `loadConfig()` call, and nothing here
	 * re-reads it afterward, so only an in-process caller of
	 * `set()`/`setAutoVacuumEnabled()` can change what `this.data` holds. The
	 * env var is different: this getter reads `process.env.BETTER_CCFLARE_AUTO_VACUUM`
	 * fresh on every single call (see the `fromEnv` check just below) — an
	 * *in-process* mutation of `process.env` would in principle take effect
	 * on the very next call, no `set()` involved — but no code path in this
	 * codebase ever writes to `process.env` after startup, and an external
	 * process or shell cannot push a changed environment variable into a
	 * process that is already running (the OS only hands a process its
	 * environment once, at exec time). So in practice an externally-edited
	 * env var behaves exactly like the file: fixed until restart. Set it (and
	 * restart) *before* the maintenance window starts if you're relying on an
	 * external edit rather than a live in-process call — today there is no
	 * API route or CLI flag that makes such a call, so a restart is in
	 * practice the only way to change this switch's effect from outside the
	 * process.
	 *
	 * Same env-parsing shape as `getStorePayloads()` (opt-out, default-on):
	 * only the literal values `"false"` and `"0"` disable it — any other set
	 * value (including `"off"`, `"no"`, `"disabled"`) is treated as enabled,
	 * matching that sibling storage toggle's parsing exactly (and its same
	 * gap: those common spellings are silently accepted as "on").
	 */
	getAutoVacuumEnabled(): boolean {
		const fromEnv = process.env.BETTER_CCFLARE_AUTO_VACUUM;
		if (fromEnv) {
			return fromEnv !== "false" && fromEnv !== "0";
		}
		const fromFile = this.data.auto_vacuum_enabled;
		if (typeof fromFile === "boolean") return fromFile;
		return true; // default: automatic reclaim enabled
	}

	/**
	 * Persists the switch to the config file AND updates the in-memory value
	 * immediately — `set()` mutates `this.data` synchronously before the
	 * write-to-disk, so the very next `getAutoVacuumEnabled()` call in this
	 * same process already reflects it (proven by
	 * `auto-vacuum-enabled.test.ts`'s "setAutoVacuumEnabled persists the
	 * value read back by the getter" case). Because the two periodic reclaim
	 * ticks read that getter live on every tick, calling this takes effect on
	 * their very next run, no restart needed; only the one-time startup
	 * migration (`runVacuumBootstrap()`) is unaffected by a call made after
	 * boot, since it only ever reads the value once (see
	 * `getAutoVacuumEnabled()`'s doc comment). No production caller exists
	 * yet (no API route or CLI flag writes this field); kept as
	 * forward-looking config-surface API, the same shape as e.g.
	 * `setUsagePollIntervalMs()` below, which has no caller at all,
	 * production or test.
	 */
	setAutoVacuumEnabled(value: boolean): void {
		this.set("auto_vacuum_enabled", value);
	}

	getUsagePollIntervalMs(): number {
		const fromEnv = process.env.USAGE_POLL_INTERVAL_MS;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 10000, 3600000);
		}
		const fromFile = this.data.usage_poll_interval_ms;
		if (typeof fromFile === "number")
			return this.clamp(fromFile, 10000, 3600000);
		return 90000; // default: 90 seconds
	}

	setUsagePollIntervalMs(ms: number): void {
		const clamped = this.clamp(ms, 10000, 3600000);
		this.set("usage_poll_interval_ms", clamped);
	}

	getCacheKeepaliveTtlMinutes(): number {
		const fromEnv = process.env.CACHE_KEEPALIVE_TTL_MINUTES;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 0, 60);
		}
		const fromFile = this.data.cache_keepalive_ttl_minutes;
		if (typeof fromFile === "number") return this.clamp(fromFile, 0, 60);
		return 0; // default: disabled
	}

	setCacheKeepaliveTtlMinutes(minutes: number): void {
		const clamped = this.clamp(minutes, 0, 60);
		this.set("cache_keepalive_ttl_minutes", clamped);
	}

	/**
	 * Returns the persisted local-control secret, generating and persisting
	 * one on first access. Both the server (via AuthService) and the CLI
	 * (via this same Config, backed by the same on-disk config file) resolve
	 * to the identical value, so the CLI can authorize its own notify calls
	 * to its own locally-running server without ever handling a real API
	 * key (issue #216).
	 */
	getLocalControlSecret(): string {
		const existing = this.data.local_control_secret;
		if (typeof existing === "string" && existing.length > 0) {
			return existing;
		}

		// Re-check the on-disk file before generating a new secret: another
		// process (e.g. a CLI invocation racing the server's first-ever boot)
		// may have already generated and persisted one after this instance's
		// `this.data` was loaded into memory. Adopting that value instead of
		// overwriting it avoids the two processes permanently disagreeing on
		// the secret for the lifetime of this server process (see comment on
		// the local_control_secret field above).
		const fromDisk = this.readLocalControlSecretFromDisk();
		if (typeof fromDisk === "string" && fromDisk.length > 0) {
			this.data.local_control_secret = fromDisk;
			return fromDisk;
		}

		const secret = randomUUID();
		this.set("local_control_secret", secret);
		return secret;
	}

	/**
	 * Best-effort fresh read of just the local_control_secret field from the
	 * on-disk config file, bypassing the in-memory `this.data` snapshot.
	 * Mirrors the existsSync/readFileSync/JSON.parse pattern used by
	 * loadConfig(), but never mutates `this.data` or writes to disk itself —
	 * callers decide what to do with the result. Returns undefined on any
	 * read/parse failure (matching loadConfig()'s log-and-continue behavior).
	 */
	private readLocalControlSecretFromDisk(): string | undefined {
		if (!existsSync(this.configPath)) {
			return undefined;
		}
		try {
			const content = readFileSync(this.configPath, "utf8");
			const parsed = JSON.parse(content) as ConfigData;
			const value = parsed.local_control_secret;
			return typeof value === "string" && value.length > 0 ? value : undefined;
		} catch (error) {
			log.error(
				`Failed to re-read config file for local_control_secret: ${error}`,
			);
			return undefined;
		}
	}

	getSystemPromptCacheTtl1h(): boolean {
		const fromEnv = process.env.SYSTEM_PROMPT_CACHE_TTL_1H;
		if (fromEnv) {
			return fromEnv !== "false" && fromEnv !== "0";
		}
		const fromFile = this.data.system_prompt_cache_ttl_1h;
		if (typeof fromFile === "boolean") return fromFile;
		return false; // default: disabled
	}

	setSystemPromptCacheTtl1h(value: boolean): void {
		this.set("system_prompt_cache_ttl_1h", value);
	}

	getUsageThrottlingFiveHourEnabled(): boolean {
		const fromEnv = parseEnabledEnvFlag(
			process.env.USAGE_THROTTLING_FIVE_HOUR_ENABLED,
		);
		if (fromEnv !== undefined) {
			return fromEnv;
		}
		const fromFile = this.data.usage_throttling_five_hour_enabled;
		if (typeof fromFile === "boolean") return fromFile;
		return false;
	}

	getUsageThrottlingWeeklyEnabled(): boolean {
		const fromEnv = parseEnabledEnvFlag(
			process.env.USAGE_THROTTLING_WEEKLY_ENABLED,
		);
		if (fromEnv !== undefined) {
			return fromEnv;
		}
		const fromFile = this.data.usage_throttling_weekly_enabled;
		if (typeof fromFile === "boolean") return fromFile;
		return false;
	}

	/**
	 * Whether Codex accounts reachable by this install still report a 5-hour
	 * usage window. Defaults to false because OpenAI removed that window for
	 * Plus, Business, and Pro on 2026-07-12, announced only on X
	 * (https://x.com/thsottiaux/status/2076365965915467978) and never in the
	 * changelog, so the headers carry the weekly window alone; see
	 * https://github.com/openai/codex/issues/32791. The removal was framed as
	 * temporary, which is exactly why this is a flag rather than a new hardcoded
	 * assumption. Setting it to true restores the previous behavior of treating
	 * the 5-hour window as the one a session rides.
	 *
	 * Scope: this flag selects the window the rollover detector in
	 * response-processor watches. It does not reach the load-balancer's
	 * session expiry, which reads the single `rate_limit_reset` column and
	 * cannot tell which window wrote it — so with the flag on and no 5-hour
	 * window reported, a session still ends at the weekly boundary. Closing
	 * that gap needs the per-window data persisted, which is deliberately out
	 * of scope here.
	 */
	getCodexFiveHourWindowEnabled(): boolean {
		const fromEnv = parseEnabledEnvFlag(
			process.env.CODEX_FIVE_HOUR_WINDOW_ENABLED,
		);
		if (fromEnv !== undefined) {
			return fromEnv;
		}
		const fromFile = this.data.codex_five_hour_window_enabled;
		if (typeof fromFile === "boolean") return fromFile;
		return false;
	}

	/**
	 * Whether an agent's frontmatter `model` field should be used as a
	 * substitution fallback when no explicit DB preference is configured for
	 * that agent. Defaults to false: Claude Code already resolves frontmatter
	 * model aliases client-side, so the registry's copy of `agent.model` can
	 * go stale relative to what the client actually resolved and sent. With
	 * the flag off, only an explicit DB preference (set via the dashboard/CLI)
	 * triggers a rewrite; the frontmatter value is opt-in.
	 */
	getAgentFrontmatterModelFallback(): boolean {
		const fromEnv = parseEnabledEnvFlag(
			process.env.AGENT_FRONTMATTER_MODEL_FALLBACK,
		);
		if (fromEnv !== undefined) {
			return fromEnv;
		}
		const fromFile = this.data.agent_frontmatter_model_fallback;
		if (typeof fromFile === "boolean") return fromFile;
		return false;
	}

	/**
	 * Whether the automatic (non-manual) model catalog refresh is allowed to
	 * fall back to an OAuth account when no eligible API-key account exists.
	 * Defaults to false: recurring background traffic — and the proactive
	 * OAuth token refreshes it can trigger — on a consumer OAuth account is an
	 * atypical automation pattern that risks an account flag/ban, whereas
	 * API-key accounts are the sanctioned programmatic surface. A manual,
	 * human-triggered refresh always allows the OAuth fallback regardless of
	 * this flag.
	 */
	getModelCatalogOAuthRefreshEnabled(): boolean {
		const fromEnv = parseEnabledEnvFlag(
			process.env.BETTER_CCFLARE_MODELS_OAUTH_REFRESH,
		);
		if (fromEnv !== undefined) {
			return fromEnv;
		}
		const fromFile = this.data.model_catalog_oauth_refresh_enabled;
		if (typeof fromFile === "boolean") return fromFile;
		return false;
	}

	setUsageThrottlingFiveHourEnabled(value: boolean): void {
		this.set("usage_throttling_five_hour_enabled", value);
	}

	setUsageThrottlingWeeklyEnabled(value: boolean): void {
		this.set("usage_throttling_weekly_enabled", value);
	}

	setCodexFiveHourWindowEnabled(value: boolean): void {
		this.set("codex_five_hour_window_enabled", value);
	}

	/**
	 * Shared env > file > default precedence resolver: a valid environment
	 * value wins ("env"), else a valid config-file value ("file"), else
	 * `defaultValue` ("default"). Used by getModelScopedCapacityRouting() /
	 * getModelScopedCapacityRoutingSource() so the two can never drift, and
	 * is reusable for other env+file-backed string settings (e.g. a future
	 * getStrategySource() for LB_STRATEGY).
	 */
	private resolveEnvFileSetting<T extends string>(
		envValue: string | undefined,
		fileValue: T | undefined,
		isValid: (value: string) => value is T,
		defaultValue: T,
	): { value: T; source: "env" | "file" | "default" } {
		if (envValue !== undefined && isValid(envValue)) {
			return { value: envValue, source: "env" };
		}
		if (fileValue !== undefined && isValid(fileValue)) {
			return { value: fileValue, source: "file" };
		}
		return { value: defaultValue, source: "default" };
	}

	/**
	 * Resolves the routing switches the dashboard owns: file > default, with
	 * no environment layer at all.
	 *
	 * A switch on screen that an
	 * environment variable can override has to be drawn disabled, with an
	 * explanation, or it accepts a click and silently does nothing — and a
	 * control that lies is worse than no control. The legacy variables are
	 * still honoured, but once, as a migration into this file (see
	 * adoptLegacyRoutingSettings) rather than as a permanent veto.
	 */
	private resolveFlag(
		fileValue: boolean | undefined,
		defaultValue: boolean,
	): { value: boolean; source: "file" | "default" } {
		if (typeof fileValue === "boolean") {
			return { value: fileValue, source: "file" };
		}
		return { value: defaultValue, source: "default" };
	}

	/**
	 * One-time adoption of legacy combo routing behavior and the remaining
	 * disable-fallback variable, so upgrades preserve existing behavior.
	 *
	 * Runs at boot, only for fields absent from the config file, and writes
	 * what it decides — so it happens once and a later deliberate change is
	 * never undone. Returns one line per adoption for the caller to log:
	 * silently rewriting someone's routing config, even faithfully, is the
	 * kind of help nobody asked for.
	 *
	 * @param hasCombos whether any combo exists in the database
	 */
	adoptLegacyRoutingSettings(hasCombos: boolean): string[] {
		const notes: string[] = [];

		if (this.getCombosEnabledSource() === "default" && hasCombos) {
			this.setCombosEnabled(true);
			notes.push(
				"combos enabled: this install already has combos, so the routing it was already doing is kept. Turn it off in the dashboard Combos tab",
			);
		}

		if (this.getComboSessionFallbackSource() === "default") {
			const raw = process.env.CCFLARE_DISABLE_COMBO_SESSION_FALLBACK;
			if (raw !== undefined && raw !== "") {
				// The old variable is a DISABLE flag, so it inverts into the
				// positively-stored setting. Its permissive spelling is kept:
				// narrowing it here would misread a `yes` that someone is
				// relying on at the exact moment it is read for the last time.
				const allowed = !/^(1|true|yes|on)$/i.test(raw);
				this.setComboSessionFallback(allowed);
				notes.push(
					`combo session fallback ${allowed ? "allowed" : "blocked"}: adopted from CCFLARE_DISABLE_COMBO_SESSION_FALLBACK, which no longer takes effect on its own — the switch now lives in Settings → Advanced`,
				);
			} else if (hasCombos) {
				this.setComboSessionFallback(true);
				notes.push(
					"combo session fallback allowed: this install already has combos, so its historical fallthrough to the normal account pool is kept. Block it in Settings → Advanced if the combo must be exclusive",
				);
			}
		}

		return notes;
	}

	/**
	 * Resolve the effective load-balancing strategy plus its source, using the
	 * same env > file > default precedence getStrategy() has always used.
	 * Backs both getStrategy() and getStrategySource() so they cannot drift.
	 */
	private resolveStrategy(): {
		value: StrategyName;
		source: "env" | "file" | "default";
	} {
		return this.resolveEnvFileSetting(
			process.env.LB_STRATEGY,
			this.data.lb_strategy,
			isValidStrategy,
			DEFAULT_STRATEGY,
		);
	}

	private resolveModelScopedCapacityRouting(): {
		value: ModelScopedCapacityRoutingMode;
		source: "env" | "file" | "default";
	} {
		return this.resolveEnvFileSetting(
			process.env.MODEL_SCOPED_CAPACITY_ROUTING,
			this.data.model_scoped_capacity_routing,
			isValidModelScopedCapacityRoutingMode,
			"off",
		);
	}

	getModelScopedCapacityRouting(): ModelScopedCapacityRoutingMode {
		return this.resolveModelScopedCapacityRouting().value;
	}

	/**
	 * Report where the effective model-scoped capacity routing mode comes from,
	 * mirroring the precedence in getModelScopedCapacityRouting():
	 * a valid MODEL_SCOPED_CAPACITY_ROUTING env value wins ("env"), else a valid
	 * config-file field ("file"), else the built-in default ("default"). The
	 * dashboard uses "env" to lock the control, because a POST that writes the
	 * file field is ineffective while the env var overrides it.
	 */
	getModelScopedCapacityRoutingSource(): "env" | "file" | "default" {
		return this.resolveModelScopedCapacityRouting().source;
	}

	setModelScopedCapacityRouting(mode: ModelScopedCapacityRoutingMode): void {
		if (!isValidModelScopedCapacityRoutingMode(mode)) {
			throw new ValidationError(
				`Invalid model_scoped_capacity_routing mode: ${mode}`,
				"model_scoped_capacity_routing",
			);
		}
		this.set("model_scoped_capacity_routing", mode);
	}

	private resolveNightWindow(): {
		value: string;
		source: "env" | "file" | "default";
	} {
		return this.resolveEnvFileSetting(
			process.env.NIGHT_WINDOW,
			this.data.night_window,
			isValidNightWindow,
			"",
		);
	}

	private resolveNightTz(): {
		value: string;
		source: "env" | "file" | "default";
	} {
		return this.resolveEnvFileSetting(
			process.env.NIGHT_TZ,
			this.data.night_tz,
			isValidNightTz,
			"",
		);
	}

	/**
	 * Effective sailresearch night window ("HH:MM-HH:MM", local to
	 * getNightTz()), resolved as NIGHT_WINDOW env > file > default. An empty
	 * string means the feature is off; invalid values resolve to "" rather
	 * than throwing, so a typo can never take the proxy down.
	 */
	getNightWindow(): string {
		return this.resolveNightWindow().value;
	}

	/**
	 * Effective IANA zone for the night window, resolved as NIGHT_TZ env >
	 * file > default. An empty string means UTC (the parser's default).
	 */
	getNightTz(): string {
		return this.resolveNightTz().value;
	}

	setNightWindow(value: string): void {
		if (!isValidNightWindow(value)) {
			throw new ValidationError(
				`Invalid night_window: ${value} (expected HH:MM-HH:MM or empty)`,
				"night_window",
			);
		}
		this.set("night_window", value);
	}

	setNightTz(value: string): void {
		if (!isValidNightTz(value)) {
			throw new ValidationError(
				`Invalid night_tz: ${value} (expected an IANA zone name or empty)`,
				"night_tz",
			);
		}
		this.set("night_tz", value);
	}

	/**
	 * Whether combos take part in routing at all.
	 *
	 * The account selector reads this setting, while the dashboard keeps the
	 * Combos tab permanently visible so the operator can always change it.
	 *
	 * Defaults to false: combos are opt-in. An install that already has combos
	 * adopts true on boot, because upgrading must not silently change anyone's
	 * routing.
	 */
	getCombosEnabled(): boolean {
		return this.resolveFlag(this.data.combos_enabled, false).value;
	}

	/** "file" once anyone has set it, "default" while nobody has. */
	getCombosEnabledSource(): "file" | "default" {
		return this.resolveFlag(this.data.combos_enabled, false).source;
	}

	setCombosEnabled(value: boolean): void {
		this.set("combos_enabled", value);
	}

	/**
	 * Whether a combo-routed request may fall through to normal SessionStrategy
	 * routing once every slot in its combo has failed.
	 *
	 * Defaults to false — the fallthrough is blocked. Someone who built a combo
	 * named the accounts that may serve a family; spilling out of that list when
	 * they are all busy answers a question nobody asked, and it is how a request
	 * for one provider ends up served by another. Allowing it stays one click
	 * away for whoever wants the older, looser behaviour.
	 *
	 * Stored positively — the switch says whether the fallthrough is allowed —
	 * because a control labelled by what it permits beats a double negative on
	 * screen. The old CCFLARE_DISABLE_COMBO_SESSION_FALLBACK inverts into it,
	 * once, at boot (adoptLegacyRoutingSettings).
	 */
	getComboSessionFallback(): boolean {
		return this.resolveFlag(this.data.combo_session_fallback, false).value;
	}

	/** "file" once anyone has set it, "default" while nobody has. */
	getComboSessionFallbackSource(): "file" | "default" {
		return this.resolveFlag(this.data.combo_session_fallback, false).source;
	}

	setComboSessionFallback(value: boolean): void {
		this.set("combo_session_fallback", value);
	}

	/**
	 * Whether the model a client asked for must be the model that is sent.
	 *
	 * On, nothing renames the request on its way out: combos are skipped, so no
	 * slot model is applied, and every mapping — the account's own, the global
	 * override and the provider's built-in default — is inert. Account
	 * selection instead keeps only accounts that can serve the requested model,
	 * and a request with no such account gets an error rather than a different
	 * model.
	 *
	 * Off by default: this changes what a Claude family name means for anyone
	 * who relies on mapping (asking for a Claude model no longer reaches an
	 * OpenAI account), so it must be chosen deliberately.
	 */
	getForceAccountModel(): boolean {
		return this.resolveFlag(this.data.force_account_model, false).value;
	}

	/** "file" once anyone has set it, "default" while nobody has. */
	getForceAccountModelSource(): "file" | "default" {
		return this.resolveFlag(this.data.force_account_model, false).source;
	}

	setForceAccountModel(value: boolean): void {
		this.set("force_account_model", value);
	}

	/** Whether new requests receive cost estimates and budget enforcement. */
	getCostTrackingEnabled(): boolean {
		return this.resolveFlag(this.data.cost_tracking_enabled, true).value;
	}

	getCostTrackingEnabledSource(): "file" | "default" {
		return this.resolveFlag(this.data.cost_tracking_enabled, true).source;
	}

	setCostTrackingEnabled(value: boolean): void {
		this.set("cost_tracking_enabled", value);
		setCostTrackingFlag(this.getCostTrackingEnabled());
	}

	/** Whether request payloads have credentials masked before storage. */
	getCredentialMaskingEnabled(): boolean {
		return this.resolveFlag(this.data.credential_masking_enabled, false).value;
	}

	getCredentialMaskingEnabledSource(): "file" | "default" {
		return this.resolveFlag(this.data.credential_masking_enabled, false).source;
	}

	setCredentialMaskingEnabled(value: boolean): void {
		this.set("credential_masking_enabled", value);
		setCredentialMaskingFlag(this.getCredentialMaskingEnabled());
	}

	/** CLI notification: reload this flag only, keeping other live settings intact. */
	reloadCostTrackingEnabled(): void {
		const latest = JSON.parse(
			readFileSync(this.configPath, "utf8"),
		) as ConfigData;
		this.data.cost_tracking_enabled = latest.cost_tracking_enabled;
		setCostTrackingFlag(this.getCostTrackingEnabled());
	}

	/**
	 * Whether an account whose plan window is spent stays routable while its
	 * provider reports billed capacity beyond the plan — Codex credits,
	 * Anthropic extra usage. The provider keeps serving such an account (the
	 * official Codex CLI carries on against credits); without this switch it is
	 * left out of selection until the window resets.
	 *
	 * Off by default: extra usage is billed, so spending it must be chosen.
	 * Owned by the dashboard like the other routing switches; the environment
	 * can only seed it once (adoptUseExtraUsageFromEnv).
	 */
	getUseExtraUsage(): boolean {
		return this.resolveFlag(this.data.use_extra_usage, false).value;
	}

	/** "file" once anyone has set it, "default" while nobody has. */
	getUseExtraUsageSource(): "file" | "default" {
		return this.resolveFlag(this.data.use_extra_usage, false).source;
	}

	setUseExtraUsage(value: boolean): void {
		this.set("use_extra_usage", value);
	}

	/**
	 * Seed "use extra usage" from CCFLARE_USE_EXTRA_USAGE, once, for installs
	 * configured from the environment (containers) — then the dashboard owns
	 * it. Only an unset switch is seeded, and the value is written to the
	 * config file, so a later deliberate change is never undone and the
	 * dashboard never draws a switch an environment variable silently
	 * overrides. Returns a line for the caller to log, or null when nothing
	 * was adopted (absent, unreadable, or already set).
	 */
	adoptUseExtraUsageFromEnv(): string | null {
		if (this.getUseExtraUsageSource() !== "default") return null;
		const raw = process.env.CCFLARE_USE_EXTRA_USAGE?.trim();
		if (!raw) return null;
		let value: boolean;
		if (/^(1|true|yes|on)$/i.test(raw)) value = true;
		else if (/^(0|false|no|off)$/i.test(raw)) value = false;
		else return null;
		this.setUseExtraUsage(value);
		return `use extra usage ${value ? "enabled" : "disabled"}: adopted from CCFLARE_USE_EXTRA_USAGE, which only seeds the setting — change it in Settings → Advanced`;
	}

	/**
	 * Master switch for the server-side web-search tool. Off by default: the
	 * proxy only filters search backends into requests once someone has
	 * deliberately configured providers and turned the feature on.
	 */
	getWebSearchEnabled(): boolean {
		return this.resolveFlag(this.data.web_search_enabled, false).value;
	}

	/** "file" once anyone has set it, "default" while nobody has. */
	getWebSearchEnabledSource(): "file" | "default" {
		return this.resolveFlag(this.data.web_search_enabled, false).source;
	}

	setWebSearchEnabled(value: boolean): void {
		this.set("web_search_enabled", value);
	}

	/** Maximum characters of search results injected back into a request. */
	getWebSearchMaxResultChars(): number {
		const fromFile = this.data.web_search_max_result_chars;
		if (typeof fromFile === "number" && Number.isFinite(fromFile))
			return this.clamp(Math.floor(fromFile), 500, 100000);
		return 4000;
	}

	setWebSearchMaxResultChars(chars: number): void {
		this.set(
			"web_search_max_result_chars",
			this.clamp(Math.floor(chars), 500, 100000),
		);
	}

	/**
	 * Whether clients may bypass search filtering with a request header.
	 * On by default so callers that want raw search tools keep them.
	 */
	getWebSearchBypassHeader(): boolean {
		return this.resolveFlag(this.data.web_search_bypass_header, true).value;
	}

	/** "file" once anyone has set it, "default" while nobody has. */
	getWebSearchBypassHeaderSource(): "file" | "default" {
		return this.resolveFlag(this.data.web_search_bypass_header, true).source;
	}

	setWebSearchBypassHeader(value: boolean): void {
		this.set("web_search_bypass_header", value);
	}

	getProviderModelDefaultOverrides(): ProviderModelDefaultOverrides {
		const raw = this.data.provider_model_default_overrides;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const overrides: ProviderModelDefaultOverrides = {};
		for (const [provider, families] of Object.entries(raw)) {
			if (!families || typeof families !== "object" || Array.isArray(families))
				continue;
			const values: Record<string, string> = {};
			for (const [family, model] of Object.entries(families)) {
				if (typeof model === "string" && model.trim())
					values[family] = model.trim();
			}
			if (Object.keys(values).length > 0) overrides[provider] = values;
		}
		return overrides;
	}

	setProviderModelDefaultOverrides(
		overrides: ProviderModelDefaultOverrides,
	): void {
		this.data.provider_model_default_overrides = overrides;
		this.saveConfig();
		this.emit("change", {
			key: "provider_model_default_overrides",
			newValue: overrides,
		});
	}

	/**
	 * Operator reasoning-effort capability map (model -> supported levels),
	 * used only to clamp a client-supplied effort. Precedence: the
	 * CCFLARE_REASONING_EFFORTS env var (JSON object), then the
	 * `reasoning_efforts` config-file field, then an empty map. An env value
	 * that is blank, not valid JSON or not an object is ignored (with a
	 * warning for the latter two) and the file value applies.
	 */
	getReasoningEffortOverrides(): ReasoningEffortOverrides {
		const fromEnv = process.env[REASONING_EFFORTS_ENV_VAR];
		if (fromEnv?.trim()) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(fromEnv);
			} catch {
				parsed = undefined;
			}
			const overrides = sanitizeReasoningEffortOverrides(parsed);
			if (overrides) return overrides;
			log.warn(
				`${REASONING_EFFORTS_ENV_VAR} must be a JSON object of model -> levels; ignoring it`,
			);
		}
		return sanitizeReasoningEffortOverrides(this.data.reasoning_efforts) ?? {};
	}

	setReasoningEffortOverrides(overrides: ReasoningEffortOverrides): void {
		this.data.reasoning_efforts = overrides;
		this.saveConfig();
		this.emit("change", { key: "reasoning_efforts", newValue: overrides });
	}

	/**
	 * Providers currently allowed to edit their model-default overrides:
	 * "codex" by default, or the exact CCFLARE_MODEL_DEFAULTS_PROVIDERS
	 * list when that env var is set (comma-separated, trimmed). Never
	 * affects which providers HAVE a built-in factory map — only which
	 * of them expose that map for override via the API/dashboard.
	 */
	getEnabledProviderModelDefaultProviders(): string[] {
		const fromEnv = process.env.CCFLARE_MODEL_DEFAULTS_PROVIDERS;
		if (fromEnv) {
			const parsed = fromEnv
				.split(",")
				.map((provider) => provider.trim())
				.filter(Boolean);
			if (parsed.length > 0) return parsed;
		}
		return [...DEFAULT_PROVIDER_MODEL_DEFAULTS_PROVIDERS];
	}

	getHealthDetailEnabled(): boolean {
		const fromEnv = parseEnabledEnvFlag(process.env.HEALTH_DETAIL_ENABLED);
		if (fromEnv !== undefined) {
			return fromEnv;
		}
		const fromFile = this.data.health_detail_enabled;
		if (typeof fromFile === "boolean") return fromFile;
		return false;
	}

	getAlertDailySpendUsd(): number {
		const fromEnv = process.env.ALERT_DAILY_SPEND_USD;
		if (fromEnv) {
			const n = Number.parseFloat(fromEnv);
			if (!Number.isNaN(n)) return this.clamp(n, 0, 1_000_000);
		}
		const fromFile = this.data.alert_daily_spend_usd;
		if (typeof fromFile === "number") return this.clamp(fromFile, 0, 1_000_000);
		return 0;
	}

	setAlertDailySpendUsd(value: number): void {
		if (!Number.isFinite(value)) return;
		this.set("alert_daily_spend_usd", this.clamp(value, 0, 1_000_000));
	}

	getAlertTokensPerHour(): number {
		const fromEnv = process.env.ALERT_TOKENS_PER_HOUR;
		if (fromEnv) {
			const n = Number.parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 0, 1_000_000_000);
		}
		const fromFile = this.data.alert_tokens_per_hour;
		if (typeof fromFile === "number") {
			return this.clamp(fromFile, 0, 1_000_000_000);
		}
		return 0;
	}

	setAlertTokensPerHour(value: number): void {
		if (!Number.isFinite(value)) return;
		this.set("alert_tokens_per_hour", this.clamp(value, 0, 1_000_000_000));
	}

	getAlertRequestTokens(): number {
		const fromEnv = process.env.ALERT_REQUEST_TOKENS;
		if (fromEnv) {
			const n = Number.parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 0, 1_000_000_000);
		}
		const fromFile = this.data.alert_request_tokens;
		if (typeof fromFile === "number") {
			return this.clamp(fromFile, 0, 1_000_000_000);
		}
		return 0;
	}

	setAlertRequestTokens(value: number): void {
		if (!Number.isFinite(value)) return;
		this.set("alert_request_tokens", this.clamp(value, 0, 1_000_000_000));
	}

	getAlertAnomalyEnabled(): boolean {
		const fromEnv = parseEnabledEnvFlag(process.env.ALERT_ANOMALY_ENABLED);
		if (fromEnv !== undefined) {
			return fromEnv;
		}
		const fromFile = this.data.alert_anomaly_enabled;
		if (typeof fromFile === "boolean") return fromFile;
		return false;
	}

	setAlertAnomalyEnabled(value: boolean): void {
		this.set("alert_anomaly_enabled", value);
	}

	getAlertAnomalyIntervalMinutes(): number {
		const fromEnv = process.env.ALERT_ANOMALY_INTERVAL_MINUTES;
		if (fromEnv) {
			const n = Number.parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 5, 1440);
		}
		const fromFile = this.data.alert_anomaly_interval_minutes;
		if (typeof fromFile === "number") return this.clamp(fromFile, 5, 1440);
		return 15;
	}

	setAlertAnomalyIntervalMinutes(value: number): void {
		if (!Number.isFinite(value)) return;
		this.set("alert_anomaly_interval_minutes", this.clamp(value, 5, 1440));
	}

	getAlertAnomalyBaselineWindowMinutes(): number {
		const fromEnv = process.env.ALERT_ANOMALY_BASELINE_WINDOW_MINUTES;
		if (fromEnv) {
			const n = Number.parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 60, 43200);
		}
		const fromFile = this.data.alert_anomaly_baseline_window_minutes;
		if (typeof fromFile === "number") return this.clamp(fromFile, 60, 43200);
		return 1440;
	}

	setAlertAnomalyBaselineWindowMinutes(value: number): void {
		if (!Number.isFinite(value)) return;
		this.set(
			"alert_anomaly_baseline_window_minutes",
			this.clamp(value, 60, 43200),
		);
	}

	getAlertAnomalyLoopMinRequests(): number {
		const fromEnv = process.env.ALERT_ANOMALY_LOOP_MIN_REQUESTS;
		if (fromEnv) {
			const n = Number.parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 5, 1000);
		}
		const fromFile = this.data.alert_anomaly_loop_min_requests;
		if (typeof fromFile === "number") return this.clamp(fromFile, 5, 1000);
		// Default 25 — above the per-agent request rate we expect from any
		// single legitimate worker in a 5-minute window, while still well
		// below the rate a true runaway loop reaches (50+ req/min).
		return 25;
	}

	setAlertAnomalyLoopMinRequests(value: number): void {
		if (!Number.isFinite(value)) return;
		this.set("alert_anomaly_loop_min_requests", this.clamp(value, 5, 1000));
	}

	getAlertCooldownMinutes(): number {
		const fromEnv = process.env.ALERT_COOLDOWN_MINUTES;
		if (fromEnv) {
			const n = Number.parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 1, 1440);
		}
		const fromFile = this.data.alert_cooldown_minutes;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 1440);
		return 60;
	}

	setAlertCooldownMinutes(value: number): void {
		if (!Number.isFinite(value)) return;
		this.set("alert_cooldown_minutes", this.clamp(value, 1, 1440));
	}

	getAlertWebhookUrl(): string {
		const fromEnv = process.env.ALERT_WEBHOOK_URL;
		if (fromEnv !== undefined) return fromEnv;
		const fromFile = this.data.alert_webhook_url;
		if (typeof fromFile === "string") return fromFile;
		return "";
	}

	setAlertWebhookUrl(value: string): void {
		if (value !== "") {
			let parsed: URL;
			try {
				parsed = new URL(value);
			} catch (_error) {
				throw new ValidationError(
					"Invalid alert webhook URL",
					"alert_webhook_url",
				);
			}
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				throw new ValidationError(
					"Invalid alert webhook URL",
					"alert_webhook_url",
				);
			}
		}
		this.set("alert_webhook_url", value);
	}

	getAllSettings(): Record<
		string,
		| string
		| number
		| boolean
		| ProviderModelDefaultOverrides
		| ReasoningEffortOverrides
		| undefined
	> {
		// Include current strategy (which might come from env)
		return {
			...this.data,
			lb_strategy: this.getStrategy(),
			default_agent_model: this.getDefaultAgentModel(),
			data_retention_days: this.getDataRetentionDays(),
			request_retention_days: this.getRequestRetentionDays(),
			usage_history_retention_days: this.getUsageHistoryRetentionDays(),
			store_payloads: this.getStorePayloads(),
			auto_vacuum_enabled: this.getAutoVacuumEnabled(),
			usage_poll_interval_ms: this.getUsagePollIntervalMs(),
			cache_keepalive_ttl_minutes: this.getCacheKeepaliveTtlMinutes(),
			system_prompt_cache_ttl_1h: this.getSystemPromptCacheTtl1h(),
			usage_throttling_five_hour_enabled:
				this.getUsageThrottlingFiveHourEnabled(),
			usage_throttling_weekly_enabled: this.getUsageThrottlingWeeklyEnabled(),
			codex_five_hour_window_enabled: this.getCodexFiveHourWindowEnabled(),
			model_scoped_capacity_routing: this.getModelScopedCapacityRouting(),
			night_window: this.getNightWindow(),
			night_tz: this.getNightTz(),
			combos_enabled: this.getCombosEnabled(),
			combo_session_fallback: this.getComboSessionFallback(),
			force_account_model: this.getForceAccountModel(),
			web_search_enabled: this.getWebSearchEnabled(),
			web_search_max_result_chars: this.getWebSearchMaxResultChars(),
			web_search_bypass_header: this.getWebSearchBypassHeader(),
			agent_frontmatter_model_fallback: this.getAgentFrontmatterModelFallback(),
			model_catalog_oauth_refresh_enabled:
				this.getModelCatalogOAuthRefreshEnabled(),
			health_detail_enabled: this.getHealthDetailEnabled(),
			alert_daily_spend_usd: this.getAlertDailySpendUsd(),
			alert_tokens_per_hour: this.getAlertTokensPerHour(),
			alert_request_tokens: this.getAlertRequestTokens(),
			alert_anomaly_enabled: this.getAlertAnomalyEnabled(),
			alert_anomaly_interval_minutes: this.getAlertAnomalyIntervalMinutes(),
			alert_anomaly_baseline_window_minutes:
				this.getAlertAnomalyBaselineWindowMinutes(),
			alert_anomaly_loop_min_requests: this.getAlertAnomalyLoopMinRequests(),
			alert_cooldown_minutes: this.getAlertCooldownMinutes(),
			alert_webhook_url: this.getAlertWebhookUrl(),
		};
	}

	getRuntime(): RuntimeConfig {
		// Default values
		const defaults: RuntimeConfig = {
			clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
			retry: {
				attempts: 3,
				delayMs: TIME_CONSTANTS.RETRY_DELAY_DEFAULT,
				backoff: 2,
			},
			sessionDurationMs: TIME_CONSTANTS.SESSION_DURATION_DEFAULT,
			port: NETWORK.DEFAULT_PORT,
			database: {
				walMode: true,
				busyTimeoutMs: 5000,
				cacheSize: -20000, // 20MB cache
				synchronous: "NORMAL",
				mmapSize: 268435456, // 256MB
				retry: {
					attempts: 3,
					delayMs: 100,
					backoff: 2,
					maxDelayMs: 5000,
				},
			},
		};

		// Override with environment variables if present
		if (process.env.CLIENT_ID) {
			defaults.clientId = process.env.CLIENT_ID;
		}
		if (process.env.RETRY_ATTEMPTS) {
			defaults.retry.attempts = parseInt(process.env.RETRY_ATTEMPTS, 10);
		}
		if (process.env.RETRY_DELAY_MS) {
			defaults.retry.delayMs = parseInt(process.env.RETRY_DELAY_MS, 10);
		}
		if (process.env.RETRY_BACKOFF) {
			defaults.retry.backoff = parseFloat(process.env.RETRY_BACKOFF);
		}
		if (process.env.SESSION_DURATION_MS) {
			defaults.sessionDurationMs = parseInt(
				process.env.SESSION_DURATION_MS,
				10,
			);
		}
		if (process.env.PORT) {
			defaults.port = parseInt(process.env.PORT, 10);
		}

		// Override with config file settings if present
		if (this.data.client_id) {
			defaults.clientId = this.data.client_id;
		}
		if (typeof this.data.retry_attempts === "number") {
			defaults.retry.attempts = this.data.retry_attempts;
		}
		if (typeof this.data.retry_delay_ms === "number") {
			defaults.retry.delayMs = this.data.retry_delay_ms;
		}
		if (typeof this.data.retry_backoff === "number") {
			defaults.retry.backoff = this.data.retry_backoff;
		}
		if (typeof this.data.session_duration_ms === "number") {
			defaults.sessionDurationMs = this.data.session_duration_ms;
		}
		if (typeof this.data.port === "number") {
			defaults.port = this.data.port;
		}

		// Database configuration overrides
		// Ensure database configuration object exists
		if (!defaults.database) {
			defaults.database = {
				walMode: true,
				busyTimeoutMs: 5000,
				cacheSize: -20000,
				synchronous: "NORMAL",
				mmapSize: 268435456,
				retry: {
					attempts: 3,
					delayMs: 100,
					backoff: 2,
					maxDelayMs: 5000,
				},
			};
		}

		// Ensure retry configuration object exists
		if (!defaults.database.retry) {
			defaults.database.retry = {
				attempts: 3,
				delayMs: 100,
				backoff: 2,
				maxDelayMs: 5000,
			};
		}

		if (typeof this.data.db_wal_mode === "boolean") {
			defaults.database.walMode = this.data.db_wal_mode;
		}
		if (typeof this.data.db_busy_timeout_ms === "number") {
			defaults.database.busyTimeoutMs = this.data.db_busy_timeout_ms;
		}
		if (typeof this.data.db_cache_size === "number") {
			defaults.database.cacheSize = this.data.db_cache_size;
		}
		if (typeof this.data.db_synchronous === "string") {
			defaults.database.synchronous = this.data.db_synchronous as
				| "OFF"
				| "NORMAL"
				| "FULL";
		}
		if (typeof this.data.db_mmap_size === "number") {
			defaults.database.mmapSize = this.data.db_mmap_size;
		}
		// Page size: default 2048 (2KB) for better memory efficiency, recommend 4096 (4KB)
		if (typeof this.data.db_page_size === "number") {
			defaults.database.pageSize = this.data.db_page_size;
		} else {
			defaults.database.pageSize = 2048;
		}
		// SQLite -wal size cap. 0 means "no limit" (SQLite's default).
		if (typeof this.data.db_journal_size_limit_bytes === "number") {
			defaults.database.journalSizeLimitBytes =
				this.data.db_journal_size_limit_bytes;
		}
		if (typeof this.data.db_retry_attempts === "number") {
			defaults.database.retry.attempts = this.data.db_retry_attempts;
		}
		if (typeof this.data.db_retry_delay_ms === "number") {
			defaults.database.retry.delayMs = this.data.db_retry_delay_ms;
		}
		if (typeof this.data.db_retry_backoff === "number") {
			defaults.database.retry.backoff = this.data.db_retry_backoff;
		}
		if (typeof this.data.db_retry_max_delay_ms === "number") {
			defaults.database.retry.maxDelayMs = this.data.db_retry_max_delay_ms;
		}

		// Validate the final database configuration
		try {
			validateDatabaseConfig(defaults.database);
		} catch (error) {
			if (error instanceof ValidationError) {
				log.error(`Database configuration validation failed: ${error.message}`);
				throw error;
			}
			throw error;
		}

		return defaults;
	}
}

// Re-export types
export type { StrategyName } from "@better-ccflare/core";
export { resolveConfigPath } from "./paths";
export { getLegacyConfigDir, getPlatformConfigDir } from "./paths-common";
