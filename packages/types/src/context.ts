import type { Config } from "@better-ccflare/config";
import type {
	BunSqlAdapter,
	DatabaseOperations,
} from "@better-ccflare/database";
import type { CircuitBreaker } from "@better-ccflare/proxy";
import type { Account } from "./account";
import type { AlertEvent } from "./alerts";
import type { RequestMeta } from "./api";
import type { ApiKey } from "./api-key";
import type { IntegrityStatus, RetentionStatus, VacuumStatus } from "./stats";
import type { StrategyStore } from "./strategy";

// API context for HTTP handlers
export interface APIContext {
	db: BunSqlAdapter;
	config: Config;
	dbOps: DatabaseOperations;
	alertService: {
		listAlerts(limit?: number): Promise<AlertEvent[]>;
		getUnacknowledgedCount(): Promise<number>;
		acknowledgeAlert(id: string): Promise<boolean>;
		acknowledgeAll(): Promise<void>;
	};
	auth?: {
		isAuthenticated: boolean;
		apiKey?: ApiKey;
	};
	runtime?: {
		port: number;
		tlsEnabled: boolean;
	};
	getAsyncWriterHealth?: () => {
		healthy: boolean;
		failureCount: number;
		recentDrops: number;
		queuedJobs: number;
		metadataQueuedJobs: number;
		payloadQueuedJobs: number;
		payloadBytesPending: number;
		oldestMetadataAgeMs: number;
		oldestPayloadAgeMs: number;
		metadataDropped: number;
		payloadDropped: number;
		payloadDroppedBytes: number;
	};
	getUsageWorkerHealth?: () => {
		state: string;
	};
	getIntegrityStatus?: () => IntegrityStatus;
	getRetentionStatus?: () => RetentionStatus;
	getVacuumStatus?: () => VacuumStatus;
	getStrategy?: () => LoadBalancingStrategy | null;
	/**
	 * Live circuit breaker exposed by the proxy path. Optional so older
	 * entrypoints that don't wire the breaker can still construct an
	 * APIRouter; the capacity-state handler takes its own copy from this
	 * field when present.
	 */
	circuitBreaker?: CircuitBreaker;
	/**
	 * Live Anthropic model catalog access, injected by the server entrypoint
	 * (avoids a direct http-api -> proxy type dependency here). Absent when
	 * the catalog has not been wired up (e.g. in narrower test contexts).
	 */
	modelCatalog?: {
		get: () => Promise<{
			models: Array<{
				id: string;
				displayName: string;
				createdAt: string | null;
			}>;
			fetchedAt: number;
			source: "live" | "fallback";
		}>;
		refresh: () => Promise<{ success: boolean; error?: string }>;
		/**
		 * Models one account can actually call, from the provider's own
		 * per-account listing. Null when the account is unknown, is not of a
		 * provider with such a listing, or none has ever been read.
		 */
		codexModels?: (accountId: string) => Promise<{
			models: Array<{
				id: string;
				displayName: string;
				description: string | null;
				contextWindow: number | null;
				supersededBy: string | null;
			}>;
			fetchedAt: number;
			/** "shared" = read from another account of the same provider. */
			source: "live" | "cached" | "shared";
			borrowedFrom?: string;
		} | null>;
		/**
		 * Models one openai-compatible account can actually call, read from that
		 * account's own endpoint. Null when the account is unknown, is not an
		 * openai-compatible account, or none has ever been read. Unlike
		 * `codexModels`, never borrowed between accounts — each points at an
		 * arbitrary, operator-chosen endpoint.
		 */
		openaiCompatibleModels?: (accountId: string) => Promise<{
			models: Array<{ id: string; displayName: string }>;
			fetchedAt: number;
			source: "live" | "cached";
		} | null>;
	};
	/**
	 * Process-local secret gating internal-probe requests (auto-refresh /
	 * cache-keepalive self-loops) at the AuthService HTTP auth gate (#216).
	 * Optional so older entrypoints/tests that don't wire it still construct
	 * an APIRouter; AuthService fails closed (no exemption) when absent.
	 */
	internalProbeSecret?: string;
	/**
	 * Persisted secret (shared with the CLI via the on-disk config file)
	 * allowing the user's own CLI to notify their own locally-running server
	 * of DB-side changes (token reload, force-reset-rate-limit) even when
	 * API-key auth is enabled (#216). Optional for the same reason as
	 * internalProbeSecret above.
	 */
	localControlSecret?: string;
}

// Load balancing strategy interface
export interface LoadBalancingStrategy {
	/**
	 * Return a filtered & ordered list of candidate accounts.
	 * Accounts that are rate-limited should be filtered out.
	 * The first account in the list should be tried first.
	 * `bypassSession` is set only after the caller has verified an internal
	 * probe (never from the client-settable bypass header).
	 */
	select(
		accounts: Account[],
		meta: RequestMeta,
		bypassSession?: boolean,
	): Account[];

	/**
	 * Side-effect-free preview: return the ID of the account that would
	 * be picked first by select() given the current state, or null if
	 * no account is available. MUST NOT mutate any state (no DB writes,
	 * no resumeAccount, no resetSession, no internal counters).
	 */
	peek(accounts: Account[]): string | null;

	/**
	 * Optional initialization method to inject dependencies
	 * Used for strategies that need access to a StrategyStore
	 */
	initialize?(store: StrategyStore): void;
}
