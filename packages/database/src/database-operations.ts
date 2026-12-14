import { Database } from "bun:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { RuntimeConfig } from "@better-ccflare/config";
import type { Disposable } from "@better-ccflare/core";
import { TIME_CONSTANTS } from "@better-ccflare/core";
import type {
	Account,
	AgentAttributionSource,
	ApiKey,
	ApiKeyLimit,
	ApiKeyLimitInput,
	ApiKeyLimitWindowMode,
	ApiKeyRestrictions,
	ApiKeySpendLimit,
	Combo,
	ComboFamily,
	ComboFamilyAssignment,
	ComboSlot,
	ComboWithSlots,
	IntegrityStatus,
	ProjectAttributionSource,
	RateLimitReason,
	SearchProviderInput,
	SearchProviderPublic,
	SearchProviderUpdate,
	StrategyStore,
	VacuumStatus,
	WebToolCall,
	WebToolCallStatus,
	WebToolCallSummary,
	WebToolCallWriteInput,
} from "@better-ccflare/types";
import {
	serializeRestrictionList,
	toSearchProviderPublic,
} from "@better-ccflare/types";
import {
	BunSqlAdapter,
	PG_CLIENT_QUERY_TIMEOUT_MS,
} from "./adapters/bun-sql-adapter";
import { chmodOwnerOnly, restrictDbFilePermissions } from "./file-permissions";
import { EMBEDDED_INCREMENTAL_VACUUM_WORKER_CODE } from "./inline-incremental-vacuum-worker";
import { EMBEDDED_VACUUM_WORKER_CODE } from "./inline-vacuum-worker";
import { ensureSchema, runMigrations } from "./migrations";
import { ensureSchemaPg, runMigrationsPg } from "./migrations-pg";
import {
	readMultiInstanceMode,
	runStartupGuard,
	startHeartbeatLoop,
} from "./multi-instance-guard";
import { resolveDbPath } from "./paths";
import {
	AccountRepository,
	type ClearedRateLimit,
	type MarkAccountRateLimitedResult,
} from "./repositories/account.repository";
import { AgentPreferenceRepository } from "./repositories/agent-preference.repository";
import { ApiKeyRepository } from "./repositories/api-key.repository";
import { ComboRepository } from "./repositories/combo.repository";
import { OAuthRepository } from "./repositories/oauth.repository";
import {
	type ComboRoutingAggregateRow,
	type RequestData,
	RequestRepository,
} from "./repositories/request.repository";
import { SearchProviderRepository } from "./repositories/search-provider.repository";
import { StatsRepository } from "./repositories/stats.repository";
import { StrategyRepository } from "./repositories/strategy.repository";
import { UsageHistoryRepository } from "./repositories/usage-history.repository";
import { WebToolCallRepository } from "./repositories/web-tool-call.repository";
import { withDatabaseRetry } from "./retry";
import {
	seedFreeSearchProviders,
	setFreeSearchTiersEnabled,
} from "./search-tier-seeding";
import { runWalTruncateInWorker } from "./wal-truncate-runner";

// Bound history scans by request start while precise accounting uses completion
// time, allowing a day of completion/pricing lag before the window starts.
const MAX_COMPLETION_LAG_MS = 24 * 60 * 60 * 1000;

export interface DatabaseConfig {
	/** Enable WAL (Write-Ahead Logging) mode for better concurrency */
	walMode?: boolean;
	/** SQLite busy timeout in milliseconds */
	busyTimeoutMs?: number;
	/** Cache size in pages (negative value = KB) */
	cacheSize?: number;
	/** Synchronous mode: OFF, NORMAL, FULL */
	synchronous?: "OFF" | "NORMAL" | "FULL";
	/** Memory-mapped I/O size in bytes */
	mmapSize?: number;
	/** Retry configuration for database operations */
	retry?: DatabaseRetryConfig;
	/** Page size in bytes - default 2048 (2KB), recommend 4096 (4KB) for better memory efficiency */
	pageSize?: number;
	/**
	 * `PRAGMA journal_size_limit` in bytes: the size the -wal file is trimmed
	 * back to whenever SQLite resets the WAL. Undefined leaves SQLite's
	 * default (no limit). Defaults to `CCFLARE_WAL_SIZE_LIMIT_BYTES` /
	 * 64 MiB — see `resolveWalSizeLimitBytes()`.
	 */
	journalSizeLimitBytes?: number;
}

/** Default `journal_size_limit` for the main SQLite connection (64 MiB). */
export const DEFAULT_WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

/**
 * Resolve the main connection's `journal_size_limit` from
 * `CCFLARE_WAL_SIZE_LIMIT_BYTES`: unset/empty → 64 MiB; positive integer →
 * that many bytes; `0` → `undefined` (don't issue the PRAGMA, keep SQLite's
 * "no limit" default); anything else → warn + default.
 */
export function resolveWalSizeLimitBytes(
	raw: string | undefined = process.env.CCFLARE_WAL_SIZE_LIMIT_BYTES,
): number | undefined {
	if (raw === undefined || raw.trim() === "") {
		return DEFAULT_WAL_SIZE_LIMIT_BYTES;
	}
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 0) {
		console.warn(
			`Invalid CCFLARE_WAL_SIZE_LIMIT_BYTES="${raw}", using default ${DEFAULT_WAL_SIZE_LIMIT_BYTES}`,
		);
		return DEFAULT_WAL_SIZE_LIMIT_BYTES;
	}
	if (parsed === 0) return undefined;
	return parsed;
}

/** Default interval for the periodic `wal_checkpoint(TRUNCATE)` (minutes). */
export const DEFAULT_WAL_TRUNCATE_INTERVAL_MINUTES = 10;

/**
 * Largest interval a JS timer can express. `setTimeout`/`setInterval` take
 * a 32-bit signed millisecond delay, so anything above
 * `2^31 - 1 ms` (≈ 24.8 days) overflows: the runtime silently replaces it
 * with 1 ms and the job fires in a tight loop. 35 791 minutes is the
 * largest whole-minute value that still fits
 * (35 791 × 60 000 ms = 2 147 460 000 ms < 2 147 483 647 ms).
 */
export const MAX_TIMER_INTERVAL_MINUTES = 35791;

/**
 * Resolve the periodic `wal_checkpoint(TRUNCATE)` interval from
 * `CCFLARE_WAL_TRUNCATE_INTERVAL_MINUTES`: unset/empty → 10; positive
 * integer → that many minutes; `0` → `null` (disabled, including the
 * checkpoint after integrity checks); anything else → warn + default.
 *
 * Values above {@link MAX_TIMER_INTERVAL_MINUTES} are clamped down to it
 * (with a warning) — an unclamped value would overflow the timer's 32-bit
 * delay and turn the job into a continuous checkpoint loop.
 */
export function resolveWalTruncateIntervalMinutes(
	raw: string | undefined = process.env.CCFLARE_WAL_TRUNCATE_INTERVAL_MINUTES,
): number | null {
	if (raw === undefined || raw.trim() === "") {
		return DEFAULT_WAL_TRUNCATE_INTERVAL_MINUTES;
	}
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 0) {
		console.warn(
			`Invalid CCFLARE_WAL_TRUNCATE_INTERVAL_MINUTES="${raw}", using default ${DEFAULT_WAL_TRUNCATE_INTERVAL_MINUTES}`,
		);
		return DEFAULT_WAL_TRUNCATE_INTERVAL_MINUTES;
	}
	if (parsed === 0) return null;
	return clampTimerIntervalMinutes(parsed);
}

/**
 * Clamp an interval (in minutes) to the largest value a JS timer can
 * express. `minutes * 60 * 1000` above `2^31 - 1` overflows the delay and
 * the runtime turns it into 1 ms, which would run the job continuously.
 */
export function clampTimerIntervalMinutes(minutes: number): number {
	if (!Number.isFinite(minutes)) return DEFAULT_WAL_TRUNCATE_INTERVAL_MINUTES;
	if (minutes > MAX_TIMER_INTERVAL_MINUTES) {
		console.warn(
			`WAL truncate interval ${minutes}min exceeds the maximum timer delay (${MAX_TIMER_INTERVAL_MINUTES}min), clamping`,
		);
		return MAX_TIMER_INTERVAL_MINUTES;
	}
	return minutes;
}

/** Outcome of {@link DatabaseOperations.truncateWal}. */
export type WalTruncateResult = {
	/**
	 * True when the checkpoint could not complete because the WAL was held
	 * by someone else (a reader with an open snapshot, another
	 * checkpointer). Harmless — the -wal file is left as is until the next
	 * try. Also true for a SQLITE_BUSY / SQLITE_LOCKED failure.
	 */
	busy: boolean;
	/** WAL frames at checkpoint time (`-1` if not in WAL mode). */
	log: number;
	/** WAL frames copied back into the database file (`-1` if unknown). */
	checkpointed: number;
	/**
	 * Set when the checkpoint failed for a reason other than contention
	 * (I/O error, disk full, worker crash, timeout). Contention is
	 * reported through `busy` instead.
	 */
	error?: string;
};

export interface DatabaseRetryConfig {
	/** Maximum number of retry attempts for database operations */
	attempts?: number;
	/** Initial delay between retries in milliseconds */
	delayMs?: number;
	/** Backoff multiplier for exponential backoff */
	backoff?: number;
	/** Maximum delay between retries in milliseconds */
	maxDelayMs?: number;
}

/**
 * Apply SQLite pragmas for optimal performance on distributed filesystems.
 *
 * Note: `PRAGMA integrity_check` is NOT run here. The check is moved to a
 * background worker (see `packages/proxy/src/integrity-scheduler.ts`) so it
 * doesn't gate startup — on a multi-GB DB it can block the event loop for
 * tens of seconds. The scheduler runs `quick_check` every few hours and a
 * full `integrity_check` daily, surfacing corruption through `/api/storage`
 * and the dashboard "Storage Integrity" card.
 */
function configureSqlite(db: Database, config: DatabaseConfig): void {
	try {
		// MUST be the first write-affecting PRAGMA. SQLite's auto_vacuum
		// mode is locked in the DB header at first-write time. Anything that
		// causes pages to be allocated (notably `PRAGMA journal_mode = WAL`
		// below) BEFORE this call would leave a fresh DB stuck at
		// auto_vacuum=NONE. For DBs created prior to this change the PRAGMA
		// is a no-op (rejected on non-empty mode-0 DBs); the migration
		// happens via `bootstrapAutoVacuum()` at server startup.
		//
		// We ONLY issue the PRAGMA when the current mode is 0. SQLite quietly
		// allows mode 1 (FULL) → mode 2 (INCREMENTAL) transitions without a
		// VACUUM — issuing the PRAGMA unconditionally would silently rewrite
		// an operator's `auto_vacuum=FULL` choice, which is a behavior change
		// Greptile flagged on the original PR. (Greptile #230)
		const currentMode = (
			db.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number }
		).auto_vacuum;
		if (currentMode === 0) {
			db.exec("PRAGMA auto_vacuum = INCREMENTAL");
		}

		// Enable WAL mode for better concurrency (with error handling)
		if (config.walMode !== false) {
			try {
				const result = db.query("PRAGMA journal_mode = WAL").get() as {
					journal_mode: string;
				};
				if (result.journal_mode !== "wal") {
					console.warn(
						"Failed to enable WAL mode, falling back to DELETE mode",
					);
					db.run("PRAGMA journal_mode = DELETE");
				}
			} catch (error) {
				console.warn("WAL mode failed, using DELETE mode:", error);
				db.run("PRAGMA journal_mode = DELETE");
			}
		}

		// Set busy timeout for lock handling
		if (config.busyTimeoutMs !== undefined) {
			db.run(`PRAGMA busy_timeout = ${config.busyTimeoutMs}`);
		}

		// Configure cache size
		if (config.cacheSize !== undefined) {
			db.run(`PRAGMA cache_size = ${config.cacheSize}`);
		}

		// Set synchronous mode (more conservative for distributed filesystems)
		const syncMode = config.synchronous || "FULL"; // Default to FULL for safety
		db.run(`PRAGMA synchronous = ${syncMode}`);

		// Configure memory-mapped I/O. `mmap_size = 0` is the SQLite-defined
		// way to *disable* mmap, so the value 0 is a meaningful setting — not
		// "no preference". Previously this branch was gated on `> 0`, which
		// meant the default `mmapSize: 0` silently fell through and bun:sqlite
		// used its built-in default (~15 GiB observed on a 15 GiB DB). That
		// memory-maps the entire file, which is invisible until something
		// walks every page — e.g. a full-DB VACUUM — at which point the
		// resident set explodes and the cgroup OOM-kills the process. Treat
		// `mmapSize` as "issue the PRAGMA whenever the operator has specified
		// a value, including 0".
		if (config.mmapSize !== undefined) {
			try {
				db.run(`PRAGMA mmap_size = ${config.mmapSize}`);
			} catch (error) {
				console.warn("Failed to set mmap_size:", error);
			}
		}

		// Set page size (only effective before any data is written, or after VACUUM)
		if (config.pageSize !== undefined) {
			const currentPageSize = (
				db.query("PRAGMA page_size").get() as { page_size: number }
			).page_size;
			if (currentPageSize !== config.pageSize) {
				db.run(`PRAGMA page_size = ${config.pageSize}`);
			}
		}

		// Additional optimizations for distributed filesystems
		db.run("PRAGMA temp_store = MEMORY");
		db.run("PRAGMA foreign_keys = ON");

		// Add checkpoint interval for WAL mode (1000 pages = ~4MB with 4KB pages)
		// Higher threshold reduces checkpoint frequency for better throughput under high traffic
		db.run("PRAGMA wal_autocheckpoint = 1000");

		// Trim the -wal file back to this size whenever the WAL is reset.
		// Without a limit the file stays at its high-water mark indefinitely:
		// a long-lived reader (e.g. a scheduled integrity check on a multi-GB
		// DB) stops checkpoints from resetting the WAL, it grows, and the disk
		// space is never given back. That grows the data dir and, in a
		// memory-limited container, the page cache charged to the cgroup.
		//
		// This is not a hard cap: SQLite only applies the limit when it
		// resets the WAL (i.e. after a checkpoint that emptied it). While a
		// reader pins the WAL, the file can grow past the limit. The limit
		// therefore bounds what is left behind between resets — the periodic
		// TRUNCATE checkpoint is what shrinks the file in the meantime.
		//
		// `0` means "no limit" (SQLite's default) — the same meaning the
		// `CCFLARE_WAL_SIZE_LIMIT_BYTES=0` env var has. Note this is *not*
		// SQLite's own `journal_size_limit = 0`, which means "truncate the
		// WAL to zero bytes on every reset"; the setting is skipped instead
		// so the two spellings of "0" agree.
		if (
			config.journalSizeLimitBytes !== undefined &&
			config.journalSizeLimitBytes > 0
		) {
			db.run(`PRAGMA journal_size_limit = ${config.journalSizeLimitBytes}`);
		}
	} catch (error) {
		console.error("Database configuration failed:", error);
		throw new Error(`Failed to configure SQLite database: ${error}`);
	}
}

/**
 * After this many consecutive `incrementalVacuum()` ticks fail to claim
 * the writer slot, the per-tick console.warn escalates to a louder
 * "sustained-busy" line. 3 ticks = 3 hours of missed reclamation, which
 * is the threshold where free pages start growing noticeably on a
 * write-heavy DB. (Greptile #230)
 */
const INC_VAC_SKIP_ESCALATE_AT = 3;

/**
 * Per-chunk worker timeout for `incrementalVacuum()` (internal-3). The
 * awaited worker promise previously had no timer at all: `resolve` fires on
 * `onmessage`, `reject` on `onerror`, and nothing else — a worker that dies
 * without delivering either (a thread-level OOM kill on a constrained
 * container, or a `Blob`-URL worker that fails to start without raising
 * `onerror`) left the await pending forever, which — once the shared
 * `vacuumTickInFlight` guard in `apps/server/src/vacuum-scheduler.ts` was
 * introduced — permanently disables both the hourly and catch-up reclaim
 * ticks. A worker message round trip for the default 16384-page chunk
 * (`incrementalVacuumAdaptive`'s `CHUNK`) completes in well under a second
 * on the production file, so 120s is generous headroom while still bounding
 * a genuinely hung worker.
 */
const INC_VACUUM_WORKER_TIMEOUT_MS = 120_000;

/** How long getTableRowCounts() results are cached. */
const TABLE_ROW_COUNTS_TTL_MS = 60_000;

/**
 * DatabaseOperations using Repository Pattern
 * Provides a clean, organized interface for database operations
 *
 * Supports both SQLite (default) and PostgreSQL (via DATABASE_URL env var).
 * All public methods are async to support both backends.
 */
export class DatabaseOperations implements StrategyStore, Disposable {
	private adapter: BunSqlAdapter;
	/** Raw bun:sqlite Database — only set in SQLite mode */
	private sqliteDb?: Database;
	/** Resolved path to the SQLite DB file — used by the vacuum worker */
	private resolvedDbPath?: string;
	/**
	 * auto_vacuum mode as it was on disk when this handle was opened, captured
	 * BEFORE `configureSqlite()` issues its own `PRAGMA auto_vacuum =
	 * INCREMENTAL`. SQLite quirk: that PRAGMA flips the connection-local view
	 * to the requested value even though the on-disk header can't change
	 * without a VACUUM — so a later `PRAGMA auto_vacuum` query on this
	 * connection returns the requested value, not the persisted one. Used by
	 * `bootstrapAutoVacuum()` to decide whether a migration VACUUM is actually
	 * needed. (Greptile #230)
	 */
	private originalAutoVacuumMode?: number;
	/** Prevents concurrent compact() calls from spawning multiple vacuum workers */
	private compacting = false;
	/**
	 * The incremental-vacuum worker, kept alive for the duration of an
	 * adaptive tick so one tick spawns ONE worker instead of one per chunk
	 * (WP08). `incrementalVacuumAdaptive()` reclaims in up to 16 chunks
	 * (MAX/CHUNK), and every chunk used to spawn a fresh thread — 16 spawn /
	 * teardown cycles per hourly tick, each of which also leaked a blob URL
	 * (the URL registry holds the worker source until it is revoked;
	 * `terminate()` alone does not release it). The worker script handles
	 * messages one at a time and stays alive, so the same thread serves every
	 * chunk of a tick.
	 */
	private incVacuumWorker: {
		worker: Worker;
		/** Set only for the embedded (blob URL) worker; the file-URL worker needs no revoke. */
		blobUrl?: string;
	} | null = null;
	/**
	 * True while `incrementalVacuumAdaptive()` is running its chunk loop. While
	 * set, a single-chunk `incrementalVacuum()` call keeps the shared worker
	 * alive instead of tearing it down after the call — the tick closes it when
	 * the loop ends. Outside a tick the worker is single-use and is closed by
	 * the call that created it.
	 */
	private incVacuumTickActive = false;
	/** Short-TTL cache of getTableRowCounts (the payload SUM is a full scan). */
	private tableCountsCache: {
		at: number;
		value: Array<{ name: string; rowCount: number; dataBytes?: number }>;
	} | null = null;
	private tableCountsInflight: Promise<
		Array<{ name: string; rowCount: number; dataBytes?: number }>
	> | null = null;
	/** Bumped on invalidation so an in-flight load cannot repopulate stale data. */
	private tableCountsGeneration = 0;
	private readonly requestsDeletedListeners = new Set<() => void>();
	/** Injectable clock (tests only). */
	private tableCountsClock: () => number = () => Date.now();
	/** Stop function returned by the multi-instance guard's heartbeat loop. */
	private heartbeatStop: (() => Promise<void>) | null = null;
	/**
	 * Hourly `incrementalVacuum()` ticks that bailed because the worker
	 * couldn't claim the writer slot (SQLITE_BUSY). Bumped on every failure,
	 * reset on every success. Once it crosses `INC_VAC_SKIP_ESCALATE_AT` we
	 * upgrade the per-tick `console.warn` to a louder warning so an operator
	 * notices the DB isn't reclaiming pages — without that, sustained write
	 * activity at tick time could leave free pages unreclaimed indefinitely.
	 * (Greptile #230)
	 */
	private incVacuumConsecutiveSkips = 0;
	private runtime?: RuntimeConfig;
	private dbConfig: DatabaseConfig;
	private retryConfig: DatabaseRetryConfig;
	readonly isSQLite: boolean;
	/** Cached integrity check status; surfaced via /api/storage and /health. */
	private integrityStatus: IntegrityStatus = {
		status: "unchecked",
		runningKind: null,
		lastCheckAt: null,
		lastError: null,
		lastQuickCheckAt: null,
		lastQuickResult: null,
		lastQuickError: null,
		lastFullCheckAt: null,
		lastFullResult: null,
		lastFullError: null,
		lastQuickSkipReason: null,
		lastFullSkipReason: null,
	};
	/**
	 * Cached adaptive-vacuum status; surfaced via /health. Written by
	 * incrementalVacuumAdaptive() (via recordVacuumStatus(), and directly on
	 * the unsupported-backend and rejected-reclaim paths — see those call
	 * sites) and by recordVacuumCatchUpBusySkip()/resetVacuumCatchUpBusySkips()
	 * (the catch-up tick's busy-skip counters, updated from
	 * apps/server/src/vacuum-scheduler.ts since that backoff happens before
	 * incrementalVacuumAdaptive() is ever called). Corrected for the
	 * PostgreSQL backend just below the constructor's isSQLite branch (field
	 * initializers run before `this.isSQLite` is assigned, so
	 * `supported`/`enabled` start at their SQLite-shaped defaults here and are
	 * flipped there for PG).
	 */
	private vacuumStatus: VacuumStatus = {
		enabled: true,
		supported: true,
		lastRunAt: null,
		lastReclaimedPages: 0,
		lastChunks: 0,
		freelistPages: 0,
		freelistRatio: 0,
		consecutiveBusySkips: 0,
		escalated: false,
		lastError: null,
		catchUpBusySkips: 0,
		catchUpBusySkipsTotal: 0,
	};

	// Repositories
	private accounts: AccountRepository;
	private requests: RequestRepository;
	private oauth: OAuthRepository;
	private strategy: StrategyRepository;
	private stats: StatsRepository;
	private agentPreferences: AgentPreferenceRepository;
	private apiKeys: ApiKeyRepository;
	private combo: ComboRepository;
	private usageHistory: UsageHistoryRepository;
	private searchProviders: SearchProviderRepository;
	private webToolCalls: WebToolCallRepository;

	constructor(
		dbPath?: string,
		dbConfig?: DatabaseConfig,
		retryConfig?: DatabaseRetryConfig,
	) {
		// Default database configuration optimized for distributed filesystems
		this.dbConfig = {
			walMode: true,
			busyTimeoutMs: 10000,
			cacheSize: -5000,
			synchronous: "FULL",
			mmapSize: 0,
			pageSize: 2048,
			journalSizeLimitBytes: resolveWalSizeLimitBytes(),
			...dbConfig,
		};

		// Default retry configuration for database operations
		this.retryConfig = {
			attempts: 3,
			delayMs: 100,
			backoff: 2,
			maxDelayMs: 5000,
			...retryConfig,
		};

		// Detect PostgreSQL mode from DATABASE_URL
		const databaseUrl = process.env.DATABASE_URL;
		const isPostgres =
			databaseUrl &&
			(databaseUrl.startsWith("postgres://") ||
				databaseUrl.startsWith("postgresql://"));

		if (isPostgres) {
			this.isSQLite = false;
			// Import SQL lazily to avoid issues when not needed
			const { SQL } = require("bun");
			const pgMax = Number(process.env.BETTER_CCFLARE_DB_POOL_MAX ?? 10);
			const pgIdleTimeout = Number(
				process.env.BETTER_CCFLARE_DB_IDLE_TIMEOUT ?? 0,
			);
			// Server-side timeout must stay below the adapter's client-side race
			// (PG_CLIENT_QUERY_TIMEOUT_MS) so PG cancels the statement — freeing
			// its pool connection — before the client gives up. A non-numeric,
			// zero/negative (PG treats 0 as "disabled"), or too-large override is
			// silently clamped rather than trusted, since an unbounded value here
			// reopens the exact connection-leak bug this timeout exists to close.
			// PG_CLIENT_QUERY_TIMEOUT_MS itself is configurable via
			// BETTER_CCFLARE_DB_CLIENT_TIMEOUT (default 8000ms), so raising that
			// env var also raises this clamp's ceiling (#412).
			const requestedPgStatementTimeout = Number(
				process.env.BETTER_CCFLARE_DB_STATEMENT_TIMEOUT,
			);
			const maxPgStatementTimeout = PG_CLIENT_QUERY_TIMEOUT_MS - 1000;
			const pgStatementTimeout =
				Number.isFinite(requestedPgStatementTimeout) &&
				requestedPgStatementTimeout > 0 &&
				requestedPgStatementTimeout <= maxPgStatementTimeout
					? requestedPgStatementTimeout
					: maxPgStatementTimeout;
			// Named prepared statements are disabled by default: Bun's native PG
			// driver has a known class of bugs (oven-sh/bun#16774) where concurrent
			// queries sharing a pooled connection can misattribute a cached
			// statement's column metadata, corrupting binary integer decoding
			// (ERR_POSTGRES_UNSUPPORTED_INTEGER_SIZE — #284). Unnamed prepared
			// statements close this window since they don't persist across queries.
			const pgPrepare = process.env.BETTER_CCFLARE_DB_PG_PREPARE === "true";
			const sqlClient = new SQL({
				url: databaseUrl,
				max: pgMax,
				idleTimeout: pgIdleTimeout,
				prepare: pgPrepare,
				connection: {
					// Server-side timeout so PG cancels the query and frees the
					// connection instead of leaving it occupied after the client
					// gives up. Matches the client-side Promise.race in BunSqlAdapter.
					statement_timeout: pgStatementTimeout,
				},
			});
			// ERR_POSTGRES_IDLE_TIMEOUT is a normal pool lifecycle event (idle
			// connection reaped). Without this handler it bubbles as an unhandled
			// error and crashes the process, causing 502s behind a load balancer.
			sqlClient.on?.("error", (err: Error & { code?: string }) => {
				if (err?.code === "ERR_POSTGRES_IDLE_TIMEOUT") return;
				console.error("[postgres] pool error:", err);
			});
			this.adapter = new BunSqlAdapter(sqlClient, false);
		} else {
			this.isSQLite = true;
			const resolvedPath = dbPath ?? resolveDbPath();
			this.resolvedDbPath = resolvedPath;

			// Ensure the directory exists, owner-only — the DB inside holds
			// tokens and provider keys.
			const dir = dirname(resolvedPath);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			// mkdirSync's mode only applies to a newly created directory, so
			// tighten an upgraded install's existing one too — but only the
			// app's own config dir. An explicit DB path may live in a shared
			// project dir whose permissions are not ours to change (the DB file
			// itself is still 0600). Skip world-writable dirs (e.g. /tmp).
			const usesDefaultConfigDir =
				dbPath === undefined &&
				!process.env.BETTER_CCFLARE_DB_PATH &&
				!process.env.ccflare_DB_PATH;
			if (usesDefaultConfigDir && (statSync(dir).mode & 0o002) === 0) {
				chmodOwnerOnly(dir, 0o700);
			}

			this.sqliteDb = new Database(resolvedPath, { create: true });
			restrictDbFilePermissions(resolvedPath);

			// Capture the persisted auto_vacuum mode BEFORE configureSqlite's
			// leading PRAGMA flips the connection-local view. See the field
			// docstring for the SQLite quirk this works around. (Greptile #230)
			this.originalAutoVacuumMode = (
				this.sqliteDb.query("PRAGMA auto_vacuum").get() as {
					auto_vacuum: number;
				}
			).auto_vacuum;

			// Apply SQLite configuration
			configureSqlite(this.sqliteDb, this.dbConfig);

			ensureSchema(this.sqliteDb);
			runMigrations(this.sqliteDb, resolvedPath);
			// WAL mode + the migrations above create -wal/-shm under the default
			// umask, so restrict them once they exist.
			restrictDbFilePermissions(resolvedPath);

			this.adapter = new BunSqlAdapter(this.sqliteDb);
		}

		// internal-4: PostgreSQL has no freelist or incremental_vacuum concept,
		// so reclaim can never run there. Correct the vacuumStatus field
		// initializer's SQLite-shaped defaults here — this must happen AFTER
		// `this.isSQLite` is assigned above, since class field initializers run
		// before the constructor body (referencing `this.isSQLite` inside the
		// field initializer itself would read `undefined`).
		if (!this.isSQLite) {
			this.vacuumStatus = {
				...this.vacuumStatus,
				enabled: false,
				supported: false,
			};
		}

		// Initialize repositories
		this.accounts = new AccountRepository(this.adapter);
		this.requests = new RequestRepository(this.adapter);
		this.oauth = new OAuthRepository(this.adapter);
		this.strategy = new StrategyRepository(this.adapter);
		this.stats = new StatsRepository(this.adapter);
		this.agentPreferences = new AgentPreferenceRepository(this.adapter);
		this.apiKeys = new ApiKeyRepository(this.adapter);
		this.combo = new ComboRepository(this.adapter);
		this.usageHistory = new UsageHistoryRepository(this.adapter);
		this.searchProviders = new SearchProviderRepository(this.adapter);
		this.webToolCalls = new WebToolCallRepository(this.adapter);
	}

	/**
	 * Initialize the PostgreSQL schema (async, must be called after construction in PG mode)
	 */
	async initializeAsync(): Promise<void> {
		if (!this.isSQLite) {
			await ensureSchemaPg(this.adapter);
			await runMigrationsPg(this.adapter);
		}
		// Run the multi-instance guard after migrations so the heartbeat table
		// exists before we probe it. SQLite migrations are synchronous so they
		// were applied inside the constructor; for PG we just ran them above.
		// Default mode is "warn" — see #351.
		const mode = readMultiInstanceMode();
		await runStartupGuard(this.adapter, { mode });
		// Install any missing free-tier search rows (disabled, last resort).
		// Idempotent and create-only, so operator edits are never overwritten.
		try {
			const created = await seedFreeSearchProviders(this.searchProviders);
			if (created.length > 0) {
				console.log(
					`[database] seeded free search providers: ${created.join(", ")}`,
				);
			}
		} catch (error) {
			// Seeding is a convenience; a failure must not block startup.
			console.warn("Failed to seed free search providers:", error);
		}
		// Start the heartbeat loop so this instance's row is refreshed
		// while it lives. The stopper is invoked from close().
		this.heartbeatStop = startHeartbeatLoop(this.adapter);
	}

	setRuntimeConfig(runtime: RuntimeConfig): void {
		this.runtime = runtime;

		// Update retry config from runtime config if available
		if (runtime.database?.retry) {
			this.retryConfig = {
				...this.retryConfig,
				...runtime.database.retry,
			};
		}
	}

	/**
	 * Get the underlying BunSqlAdapter for direct queries.
	 * Use this instead of getDatabase() for cross-backend compatible raw queries.
	 */
	getAdapter(): BunSqlAdapter {
		return this.adapter;
	}

	/**
	 * Get the underlying bun:sqlite Database.
	 * @deprecated Use getAdapter() for cross-backend compatible code.
	 * Only valid when running in SQLite mode.
	 */
	getDatabase(): Database {
		if (!this.sqliteDb) {
			throw new Error(
				"getDatabase() is not available in PostgreSQL mode. Use getAdapter() instead.",
			);
		}
		return this.sqliteDb;
	}

	async runQuickIntegrityCheck(): Promise<string> {
		if (!this.sqliteDb) {
			// PostgreSQL: verify connectivity with a lightweight query
			await this.adapter.get("SELECT 1 AS ok");
			return "ok";
		}
		const result = this.sqliteDb.query("PRAGMA quick_check").get() as {
			quick_check: string;
		};
		return result.quick_check;
	}

	/**
	 * Run the full integrity check. Combines `PRAGMA integrity_check` and
	 * `PRAGMA foreign_key_check`: per SQLite docs `integrity_check` does NOT
	 * verify foreign keys, so detecting "silent wrong results" needs both.
	 *
	 * Returns "ok" when both pragmas pass; otherwise a multi-line error
	 * description combining the failing reports.
	 *
	 * NOTE: blocking. On a multi-GB DB this can take tens of seconds. Callers
	 * on the proxy hot path must invoke this via the integrity-check worker
	 * to avoid freezing the event loop.
	 */
	async runFullIntegrityCheck(): Promise<string> {
		if (!this.sqliteDb) {
			// PostgreSQL: verify connectivity with a lightweight query
			await this.adapter.get("SELECT 1 AS ok");
			return "ok";
		}
		// integrity_check can return multiple rows for long error reports.
		const integrityRows = this.sqliteDb
			.query("PRAGMA integrity_check")
			.all() as Array<{ integrity_check: string }>;
		const integrityMsg = integrityRows.map((r) => r.integrity_check).join("\n");

		// foreign_key_check returns one row per violation (empty result = ok).
		const fkRows = this.sqliteDb
			.query("PRAGMA foreign_key_check")
			.all() as Array<Record<string, unknown>>;
		const integrityOk = integrityMsg === "ok";
		const fkOk = fkRows.length === 0;
		if (integrityOk && fkOk) return "ok";

		const parts: string[] = [];
		if (!integrityOk) parts.push(`integrity_check: ${integrityMsg}`);
		if (!fkOk) {
			parts.push(
				`foreign_key_check: ${fkRows.length} violation(s) — ${JSON.stringify(fkRows.slice(0, 5))}${fkRows.length > 5 ? " (truncated)" : ""}`,
			);
		}
		return parts.join("\n");
	}

	/**
	 * Get cached integrity status (copy — caller can't mutate internal state).
	 */
	getIntegrityStatus(): IntegrityStatus {
		return { ...this.integrityStatus };
	}

	/** Snapshot of the adaptive-vacuum backstop's most recent call. See `VacuumStatus`. */
	getVacuumStatus(): VacuumStatus {
		return { ...this.vacuumStatus };
	}

	/**
	 * Path to the live SQLite file, or `undefined` when running against
	 * PostgreSQL or before initialization. Used by the integrity-check worker
	 * to open its own read-only handle.
	 */
	getResolvedDbPath(): string | undefined {
		return this.resolvedDbPath;
	}

	/**
	 * Mark an integrity probe as in flight. Callers must pair this with
	 * `recordIntegrityResult()`. Returns false if a probe is already running
	 * — used as a cheap mutex.
	 */
	markIntegrityCheckRunning(kind: "quick" | "full"): boolean {
		if (this.integrityStatus.status === "running") return false;
		this.integrityStatus = {
			...this.integrityStatus,
			status: "running",
			runningKind: kind,
		};
		return true;
	}

	/**
	 * Record the outcome of a quick or full integrity probe and recompute the
	 * collapsed `status` field.
	 *
	 * Sticky-corrupt rule:
	 *  - A full `corrupt` result poisons `status` until another *full* probe
	 *    returns `ok`. A subsequent quick `ok` does NOT clear it. Without
	 *    this, the 6-hourly quick_check would mask the daily full check's
	 *    silent-corruption findings (index/table mismatch, FK violations).
	 *  - A quick `corrupt` is also reflected immediately, and is cleared by
	 *    the next quick `ok` (or a full `ok` if the full result was also
	 *    quick-detectable, which any structural corruption is).
	 */
	recordIntegrityResult(
		kind: "quick" | "full",
		result: "ok" | "corrupt",
		error?: string | null,
	): void {
		const now = Date.now();
		const next: IntegrityStatus = {
			...this.integrityStatus,
			runningKind: null,
		};

		if (kind === "quick") {
			next.lastQuickCheckAt = now;
			next.lastQuickResult = result;
			next.lastQuickError = result === "corrupt" ? (error ?? null) : null;
			// A completed quick probe supersedes any prior quick skip note.
			next.lastQuickSkipReason = null;
		} else {
			next.lastFullCheckAt = now;
			next.lastFullResult = result;
			next.lastFullError = result === "corrupt" ? (error ?? null) : null;
			// A completed full probe supersedes any prior full skip note.
			next.lastFullSkipReason = null;
			// A passing full check is a strict superset of quick_check, so it
			// subsumes any lingering quick-corrupt: if the structurally-more-
			// thorough probe is clean, the structurally-less-thorough probe's
			// stale corrupt verdict is no longer accurate. Without this clear,
			// a quick `corrupt` recorded six hours ago would keep collapsed
			// `status = "corrupt"` on the dashboard until the next quick tick
			// even though a full check just returned ok.
			if (result === "ok") {
				next.lastQuickResult = "ok";
				next.lastQuickError = null;
			}
		}

		next.lastCheckAt = now;

		// Recompute collapsed status. Order: any corrupt result wins.
		const fullCorrupt = next.lastFullResult === "corrupt";
		const quickCorrupt = next.lastQuickResult === "corrupt";
		if (fullCorrupt || quickCorrupt) {
			next.status = "corrupt";
			next.lastError =
				next.lastFullError ?? next.lastQuickError ?? "integrity check failed";
		} else if (next.lastQuickResult === "ok" || next.lastFullResult === "ok") {
			next.status = "ok";
			next.lastError = null;
		} else {
			next.status = "unchecked";
			next.lastError = null;
		}

		this.integrityStatus = next;
	}

	/**
	 * Record that an integrity probe was attempted but skipped — either the DB
	 * is over the configured size threshold (so the full check would exceed the
	 * worker timeout) or the worker run itself timed out. A skip is purely
	 * informational: it preserves the last real ok/corrupt verdict and never
	 * moves the collapsed `status` to "corrupt" (a timeout is not corruption).
	 *
	 * Releases the mutex just like `recordIntegrityResult` so the next tick is
	 * eligible to run.
	 */
	recordIntegritySkipped(kind: "quick" | "full", reason: string): void {
		const now = Date.now();
		const next: IntegrityStatus = {
			...this.integrityStatus,
			runningKind: null,
		};

		next.lastCheckAt = now;

		if (kind === "quick") {
			next.lastQuickCheckAt = now;
			next.lastQuickSkipReason = reason;
			// Leave lastQuickResult/lastQuickError unchanged — preserve the last
			// real verdict.
		} else {
			next.lastFullCheckAt = now;
			next.lastFullSkipReason = reason;
			// Leave lastFullResult/lastFullError unchanged — preserve the last
			// real verdict.
		}

		// Recompute collapsed status with the SAME logic as
		// recordIntegrityResult. A skip must never set status to "corrupt".
		const fullCorrupt = next.lastFullResult === "corrupt";
		const quickCorrupt = next.lastQuickResult === "corrupt";
		if (fullCorrupt || quickCorrupt) {
			next.status = "corrupt";
			next.lastError =
				next.lastFullError ?? next.lastQuickError ?? "integrity check failed";
		} else if (next.lastQuickResult === "ok" || next.lastFullResult === "ok") {
			next.status = "ok";
			next.lastError = null;
		} else {
			next.status = "unchecked";
			next.lastError = null;
		}

		this.integrityStatus = next;
	}

	/**
	 * Get storage metrics for database health monitoring
	 */
	async getStorageMetrics(): Promise<{
		dbBytes: number;
		walBytes: number;
		orphanPages: number;
		lastRetentionSweepAt: number | null;
		nullAccountRows: number;
	}> {
		// Database file size
		const dbBytes = await this.getDbSizeBytes();

		// WAL file size (if exists)
		let walBytes = 0;
		if (this.resolvedDbPath) {
			const walPath = `${this.resolvedDbPath}-wal`;
			try {
				const { size } = await stat(walPath);
				walBytes = size;
			} catch {
				// WAL file doesn't exist or can't be accessed
			}
		}

		// Orphan pages (freelist count) - only in SQLite mode
		let orphanPages = 0;
		if (this.sqliteDb) {
			const result = this.sqliteDb.query("PRAGMA freelist_count").get() as {
				freelist_count: number;
			};
			orphanPages = result.freelist_count;
		}

		// Last retention sweep timestamp
		let lastRetentionSweepAt: number | null = null;
		try {
			const strategy = await this.getStrategy("data-retention");
			if (strategy?.config?.lastSweepAt) {
				lastRetentionSweepAt = strategy.config.lastSweepAt as number;
			}
		} catch {
			// strategies table may not exist in SQLite mode
		}

		// Null account rows (requests with account_used IS NULL in last 24h)
		const cutoff = Date.now() - TIME_CONSTANTS.DAY;
		const nullAccountRow = await this.adapter.get<{ count: number }>(
			"SELECT COUNT(*) AS count FROM requests WHERE account_used IS NULL AND timestamp >= ?",
			[cutoff],
		);
		const nullAccountRows = nullAccountRow?.count ?? 0;

		return {
			dbBytes,
			walBytes,
			orphanPages,
			lastRetentionSweepAt,
			nullAccountRows,
		};
	}

	/**
	 * Generate manual recovery instructions for corrupted database
	 */
	generateRecoveryInstructions(): string {
		const dbPath =
			this.resolvedDbPath ?? "~/.config/better-ccflare/better-ccflare.db";
		return `
DATABASE RECOVERY INSTRUCTIONS

If your database is corrupted, follow these steps:

1. STOP THE SERVER
   bun run cli --stop

2. BACKUP CORRUPTED DATABASE
   cp ${dbPath} ${dbPath}.corrupted.backup
   cp ${dbPath}-wal ${dbPath}-wal.corrupted.backup 2>/dev/null || true
   cp ${dbPath}-shm ${dbPath}-shm.corrupted.backup 2>/dev/null || true

3. ATTEMPT RECOVERY (optional)
   sqlite3 ${dbPath}.corrupted.backup ".recover" > recovered.sql
   sqlite3 ${dbPath}.new < recovered.sql
   # If successful, replace original:
   mv ${dbPath}.new ${dbPath}

4. START FRESH (if recovery fails)
   rm ${dbPath} ${dbPath}-wal ${dbPath}-shm
   # Restart server - it will create a new empty database
   bun start

5. RE-ADD ACCOUNTS
   bun run cli --add-account <name> --mode <mode> --priority <number>

NOTE: You will lose all historical request data and account configurations.
OAuth tokens will need to be re-authenticated.
`.trim();
	}

	/**
	 * Get the current retry configuration
	 */
	getRetryConfig(): DatabaseRetryConfig {
		return this.retryConfig;
	}

	// Account operations delegated to repository with retry logic
	async getAllAccounts(): Promise<Account[]> {
		return withDatabaseRetry(
			() => this.accounts.findAll(),
			this.retryConfig,
			"getAllAccounts",
		);
	}

	async getAccount(accountId: string): Promise<Account | null> {
		return withDatabaseRetry(
			() => this.accounts.findById(accountId),
			this.retryConfig,
			"getAccount",
		);
	}

	async updateAccountTokens(
		accountId: string,
		accessToken: string,
		expiresAt: number,
		refreshToken?: string,
	): Promise<void> {
		await withDatabaseRetry(
			() =>
				this.accounts.updateTokens(
					accountId,
					accessToken,
					expiresAt,
					refreshToken,
				),
			this.retryConfig,
			"updateAccountTokens",
		);
	}

	async setRequiresReauth(accountId: string, value: boolean): Promise<void> {
		await withDatabaseRetry(
			() => this.accounts.setRequiresReauth(accountId, value),
			this.retryConfig,
			"setRequiresReauth",
		);
	}

	/**
	 * Compare-and-set variant of {@link updateAccountTokens} guarded on the
	 * expected refresh token — see
	 * {@link AccountRepository.updateTokensIfRefreshTokenMatches}.
	 */
	async updateAccountTokensIfRefreshTokenMatches(
		accountId: string,
		expectedRefreshToken: string,
		accessToken: string,
		expiresAt: number,
		refreshToken?: string,
	): Promise<boolean> {
		return withDatabaseRetry(
			() =>
				this.accounts.updateTokensIfRefreshTokenMatches(
					accountId,
					expectedRefreshToken,
					accessToken,
					expiresAt,
					refreshToken,
				),
			this.retryConfig,
			"updateAccountTokensIfRefreshTokenMatches",
		);
	}

	/**
	 * Compare-and-set variant of {@link updateAccountTokens} guarded on the
	 * account currently having no refresh token — see
	 * {@link AccountRepository.updateTokensIfRefreshTokenAbsent}.
	 */
	async updateAccountTokensIfRefreshTokenAbsent(
		accountId: string,
		accessToken: string,
		expiresAt: number,
		refreshToken?: string,
	): Promise<boolean> {
		return withDatabaseRetry(
			() =>
				this.accounts.updateTokensIfRefreshTokenAbsent(
					accountId,
					accessToken,
					expiresAt,
					refreshToken,
				),
			this.retryConfig,
			"updateAccountTokensIfRefreshTokenAbsent",
		);
	}

	/**
	 * Compare-and-set variant of {@link setRequiresReauth}(accountId, true)
	 * guarded on the expected refresh token — see
	 * {@link AccountRepository.flagRequiresReauthIfTokenMatches}.
	 */
	async flagRequiresReauthIfTokenMatches(
		accountId: string,
		expectedRefreshToken: string,
	): Promise<boolean> {
		return withDatabaseRetry(
			() =>
				this.accounts.flagRequiresReauthIfTokenMatches(
					accountId,
					expectedRefreshToken,
				),
			this.retryConfig,
			"flagRequiresReauthIfTokenMatches",
		);
	}

	/**
	 * @param startedAt when the request started (epoch ms). Pass it whenever the
	 * caller knows it — see AccountRepository.incrementUsage for why the session
	 * boundary must use the request's start rather than the write time.
	 */
	async updateAccountUsage(
		accountId: string,
		startedAt?: number,
	): Promise<void> {
		const sessionDuration =
			this.runtime?.sessionDurationMs || 5 * 60 * 60 * 1000;
		await withDatabaseRetry(
			() => this.accounts.incrementUsage(accountId, sessionDuration, startedAt),
			this.retryConfig,
			"updateAccountUsage",
		);
	}

	async markAccountRateLimited(
		accountId: string,
		until: number,
		reason: RateLimitReason,
		incrementStreak = true,
	): Promise<MarkAccountRateLimitedResult> {
		return withDatabaseRetry(
			() =>
				this.accounts.markAccountRateLimited(
					accountId,
					until,
					reason,
					incrementStreak,
				),
			this.retryConfig,
			"markAccountRateLimited",
		);
	}

	async resetConsecutiveRateLimits(accountId: string): Promise<void> {
		await withDatabaseRetry(
			() => this.accounts.resetConsecutiveRateLimits(accountId),
			this.retryConfig,
			"resetConsecutiveRateLimits",
		);
	}

	/**
	 * Clear expired rate_limited_until values from all accounts and return
	 * the `(id, provider)` pairs that were cleared. The caller (server.ts)
	 * feeds each cleared entry to the circuit breaker via `recordSuccess` —
	 * the active-clear path from the circuit-breaker integration design §3.
	 *
	 * @param now The current timestamp to compare against
	 * @returns The accounts whose `rate_limited_until` was cleared
	 */
	async clearExpiredRateLimits(now: number): Promise<ClearedRateLimit[]> {
		return withDatabaseRetry(
			() => this.accounts.clearExpiredRateLimits(now),
			this.retryConfig,
			"clearExpiredRateLimits",
		);
	}

	async updateAccountRateLimitMeta(
		accountId: string,
		status: string,
		reset: number | null,
		remaining?: number | null,
	): Promise<void> {
		await this.accounts.updateRateLimitMeta(
			accountId,
			status,
			reset,
			remaining,
		);
	}

	async clearStaleRateLimitReset(
		accountId: string,
		expectedReset: number,
		observedAt: number,
	): Promise<boolean> {
		return withDatabaseRetry(
			() =>
				this.accounts.clearStaleRateLimitReset(
					accountId,
					expectedReset,
					observedAt,
				),
			this.retryConfig,
			"clearStaleRateLimitReset",
		);
	}

	// Usage-history operations delegated to repository
	getUsageHistoryRepository(): UsageHistoryRepository {
		return this.usageHistory;
	}

	async recordUsageSnapshot(
		accountId: string,
		usage: Record<string, unknown>,
		now: number,
	): Promise<void> {
		await this.usageHistory.recordSnapshot(accountId, usage, now);
	}

	async getUsageHistory(opts: {
		accountId: string;
		windowKey?: string;
		since?: number;
		until?: number;
	}) {
		return this.usageHistory.getSeries(opts);
	}

	async getLatestUsageSnapshot(accountId: string, windowKey: string) {
		return this.usageHistory.getLatestSnapshot(accountId, windowKey);
	}

	async pruneUsageSnapshots(cutoffTs: number): Promise<number> {
		return this.usageHistory.deleteOlderThan(cutoffTs);
	}

	// ── Web tool call analytics ───────────────────────────────────────────────

	/** Record one intercepted web tool call (id + timestamp generated here). */
	async recordWebToolCall(input: WebToolCallWriteInput): Promise<void> {
		await this.webToolCalls.record(input);
	}

	/** Newest-first web tool calls, optionally filtered. */
	async listWebToolCalls(
		limit: number,
		filters?: {
			status?: WebToolCallStatus;
			providerKind?: string;
			since?: number;
		},
	): Promise<WebToolCall[]> {
		return this.webToolCalls.listRecent(limit, filters);
	}

	/** Per `(provider_kind, status)` totals for calls at or after `since`. */
	async webToolCallSummary(since: number): Promise<WebToolCallSummary[]> {
		return this.webToolCalls.summary(since);
	}

	/** Delete web tool calls older than `cutoff`; returns rows removed. */
	async pruneWebToolCalls(cutoff: number): Promise<number> {
		return this.webToolCalls.deleteOlderThan(cutoff);
	}

	async forceResetAccountRateLimit(accountId: string): Promise<boolean> {
		return withDatabaseRetry(
			async () => {
				const changes = await this.accounts.clearRateLimitState(accountId);
				return changes >= 0;
			},
			this.retryConfig,
			"forceResetAccountRateLimit",
		);
	}

	async pauseAccount(accountId: string, reason = "manual"): Promise<void> {
		await this.accounts.pause(accountId, reason);
	}

	async resumeAccount(accountId: string): Promise<void> {
		await this.accounts.resume(accountId);
	}

	async renameAccount(accountId: string, newName: string): Promise<void> {
		await this.accounts.rename(accountId, newName);
	}

	async resetAccountSession(
		accountId: string,
		timestamp: number,
	): Promise<void> {
		await this.accounts.resetSession(accountId, timestamp);
	}

	async setAccountBillingType(
		accountId: string,
		billingType: string | null,
	): Promise<void> {
		await this.accounts.setBillingType(accountId, billingType);
	}

	async setAccountPlanMonthlyUsd(
		accountId: string,
		planMonthlyUsd: number | null,
	): Promise<void> {
		await this.accounts.setPlanMonthlyUsd(accountId, planMonthlyUsd);
	}

	async updateAccountRequestCount(
		accountId: string,
		count: number,
	): Promise<void> {
		await this.accounts.updateRequestCount(accountId, count);
	}

	async updateAccountPriority(
		accountId: string,
		priority: number,
	): Promise<void> {
		await this.accounts.updatePriority(accountId, priority);
	}

	async setAutoFallbackEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.accounts.setAutoFallbackEnabled(accountId, enabled);
	}

	async setAutoPauseOnOverageEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.accounts.setAutoPauseOnOverageEnabled(accountId, enabled);
	}

	/**
	 * Pause an account for a usage threshold only while it is still running,
	 * so a manual or overage pause written in the meantime is not overwritten.
	 */
	async pauseAccountForUsageThreshold(
		accountId: string,
		reason: string,
	): Promise<void> {
		await this.accounts.pauseForUsageThreshold(accountId, reason);
	}

	/**
	 * Resume an account only while it is still paused for the given
	 * usage-threshold reason.
	 */
	async resumeAccountFromUsageThreshold(
		accountId: string,
		reason: string,
	): Promise<void> {
		await this.accounts.resumeFromUsageThreshold(accountId, reason);
	}

	/**
	 * Set the account's usage-window pause settings: the chosen percentage and
	 * whether that window is currently in force.
	 */
	async setUsagePauseThresholds(
		accountId: string,
		fiveHour: { enabled: boolean; percent: number | null },
		weekly: { enabled: boolean; percent: number | null },
	): Promise<void> {
		await this.accounts.setUsagePauseThresholds(accountId, fiveHour, weekly);
	}

	async setPeakHoursPauseEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.adapter.run(
			"UPDATE accounts SET peak_hours_pause_enabled = ? WHERE id = ?",
			[enabled ? 1 : 0, accountId],
		);
	}

	async setNightWindowEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.adapter.run(
			"UPDATE accounts SET night_window_enabled = ? WHERE id = ?",
			[enabled ? 1 : 0, accountId],
		);
	}

	async hasAccountsForProvider(provider: string): Promise<boolean> {
		return this.accounts.hasAccountsForProvider(provider);
	}

	// Request operations delegated to repository

	/**
	 * Persist the serving backend (`provider_served`) the provider's own
	 * response body names. Written on its own, after the row exists, because
	 * the usage extractor reads it after the body has been consumed — see
	 * packages/proxy/src/handlers/response-processor.ts.
	 */
	async updateRequestProviderServed(
		requestId: string,
		providerServed: string,
	): Promise<void> {
		await withDatabaseRetry(
			() =>
				this.requests.updateUsage(requestId, {
					providerServed,
				}),
			this.retryConfig,
			"updateRequestProviderServed",
		);
	}

	async updateRequestCost(requestId: string, costUsd: number): Promise<void> {
		await withDatabaseRetry(
			() => this.requests.updateUsage(requestId, { costUsd }),
			this.retryConfig,
			"updateRequestCost",
		);
	}

	async saveRequest(
		id: string,
		method: string,
		path: string,
		accountUsed: string | null,
		statusCode: number | null,
		success: boolean,
		errorMessage: string | null,
		responseTime: number,
		failoverAttempts: number,
		usage?: RequestData["usage"],
		agentUsed?: string,
		apiKeyId?: string,
		apiKeyName?: string,
		project?: string | null,
		billingType?: string,
		comboName?: string | null,
		originalModel?: string | null,
		appliedModel?: string | null,
		projectAttributionSource?: ProjectAttributionSource | null,
		agentAttributionSource?: AgentAttributionSource | null,
		streamTerminalState?:
			| "complete"
			| "recovered"
			| "error"
			| "truncated"
			| "client_cancelled"
			| null,
		clientSessionId?: string | null,
		gatewayHintRequestClass?: string | null,
		gatewayHintAgentType?: string | null,
		gatewayHintPrevToolDurations?: string | null,
		gatewayHintCompaction?: string | null,
		gatewayHintContextCompacted?: string | null,
		/** When the request started (epoch ms); see RequestData.timestamp. */
		timestamp?: number,
		limitModel?: string | null,
		spendRecordedAt?: number,
	): Promise<void> {
		await withDatabaseRetry(
			() =>
				this.requests.save({
					id,
					timestamp,
					method,
					path,
					accountUsed,
					statusCode,
					success,
					errorMessage,
					responseTime,
					failoverAttempts,
					usage,
					agentUsed,
					apiKeyId,
					apiKeyName,
					project,
					billingType,
					comboName,
					originalModel,
					limitModel,
					spendRecordedAt,
					appliedModel,
					projectAttributionSource,
					agentAttributionSource,
					streamTerminalState,
					clientSessionId,
					gatewayHintRequestClass,
					gatewayHintAgentType,
					gatewayHintPrevToolDurations,
					gatewayHintCompaction,
					gatewayHintContextCompacted,
				}),
			this.retryConfig,
			"saveRequest",
		);
	}

	async updateRequestUsage(
		requestId: string,
		usage: RequestData["usage"],
	): Promise<void> {
		await withDatabaseRetry(
			() => this.requests.updateUsage(requestId, usage),
			this.retryConfig,
			"updateRequestUsage",
		);
	}

	async saveRequestPayload(id: string, data: unknown): Promise<void> {
		await withDatabaseRetry(
			() => this.requests.savePayload(id, data),
			this.retryConfig,
			"saveRequestPayload",
		);
	}

	async saveRequestPayloadRaw(id: string, json: string): Promise<void> {
		await withDatabaseRetry(
			() => this.requests.savePayloadRaw(id, json),
			this.retryConfig,
			"saveRequestPayloadRaw",
		);
	}

	async getRequestPayload(id: string): Promise<unknown | null> {
		return this.requests.getPayload(id);
	}

	async listRequestPayloads(
		limit = 50,
	): Promise<Array<{ id: string; json: string }>> {
		return this.requests.listPayloads(limit);
	}

	async listRequestPayloadsWithAccountNames(limit = 50): Promise<
		Array<{
			id: string;
			json: string | null;
			timestamp: number;
			account_name: string | null;
		}>
	> {
		return this.requests.listPayloadsWithAccountNames(limit);
	}

	// OAuth operations delegated to repository
	async createOAuthSession(
		sessionId: string,
		accountName: string,
		verifier: string,
		mode: "console" | "claude-oauth",
		customEndpoint?: string,
		priority: number = 0,
		ttlMinutes = 10,
		accountId?: string,
	): Promise<void> {
		await this.oauth.createSession(
			sessionId,
			accountName,
			verifier,
			mode,
			customEndpoint,
			priority,
			ttlMinutes,
			accountId,
		);
	}

	async getOAuthSession(sessionId: string): Promise<{
		accountName: string;
		accountId?: string;
		verifier: string;
		mode: "console" | "claude-oauth";
		customEndpoint?: string;
		priority: number;
	} | null> {
		return this.oauth.getSession(sessionId);
	}

	async deleteOAuthSession(sessionId: string): Promise<void> {
		await this.oauth.deleteSession(sessionId);
	}

	async cleanupExpiredOAuthSessions(): Promise<number> {
		return this.oauth.cleanupExpiredSessions();
	}

	// Strategy operations delegated to repository
	async getStrategy(name: string): Promise<{
		name: string;
		config: Record<string, unknown>;
		updatedAt: number;
	} | null> {
		return this.strategy.getStrategy(name);
	}

	async setStrategy(
		name: string,
		config: Record<string, unknown>,
	): Promise<void> {
		await this.strategy.set(name, config);
	}

	async listStrategies(): Promise<
		Array<{
			name: string;
			config: Record<string, unknown>;
			updatedAt: number;
		}>
	> {
		return this.strategy.list();
	}

	async deleteStrategy(name: string): Promise<boolean> {
		return this.strategy.delete(name);
	}

	// Analytics methods delegated to request repository
	async getRecentRequests(limit = 100): Promise<
		Array<{
			id: string;
			timestamp: number;
			method: string;
			path: string;
			account_used: string | null;
			status_code: number | null;
			success: boolean;
			response_time_ms: number | null;
		}>
	> {
		return this.requests.getRecentRequests(limit);
	}

	async aggregateStats(rangeMs?: number) {
		return this.requests.aggregateStats(rangeMs);
	}

	// Cleanup operations — three explicit passes:
	// Pass 1: delete payloads older than payloadRetentionMs (+ orphan sweep)
	// Pass 2: delete request metadata older than requestRetentionMs
	// Pass 3: delete web_tool_calls older than webToolRetentionMs (optional)
	//
	// Pass 3 is skippable: when `webToolRetentionMs` is omitted or not a finite
	// number, web-tool rows are left alone (existing two-argument callers keep
	// their exact behaviour). `removedWebToolCalls` is additive on the result.
	async cleanupOldRequests(
		payloadRetentionMs: number,
		requestRetentionMs?: number,
		webToolRetentionMs?: number,
	): Promise<{
		removedRequests: number;
		removedPayloads: number;
		removedWebToolCalls: number;
	}> {
		const now = Date.now();
		let removedPayloads = 0;
		let removedRequests = 0;
		let removedWebToolCalls = 0;
		// Set once pass 2 starts: a batched delete that throws midway may already
		// have removed rows whose count is lost with the exception.
		let requestPassStarted = false;
		try {
			// Pass 1 — payloads
			const payloadCutoff = now - payloadRetentionMs;
			const removedPayloadsByAge =
				await this.requests.deletePayloadsOlderThan(payloadCutoff);
			const removedOrphans = await this.requests.deleteOrphanedPayloads();
			removedPayloads = removedPayloadsByAge + removedOrphans;
			this.invalidateTableRowCounts();

			// Pass 2 — request metadata
			if (
				typeof requestRetentionMs === "number" &&
				Number.isFinite(requestRetentionMs)
			) {
				const requestCutoff = now - requestRetentionMs;
				requestPassStarted = true;
				removedRequests = await this.requests.deleteOlderThan(requestCutoff);
				requestPassStarted = false;
			}

			// Pass 3 — web tool call analytics (no derived stats depend on them)
			if (
				typeof webToolRetentionMs === "number" &&
				Number.isFinite(webToolRetentionMs)
			) {
				// Same `now` as the other passes: the cutoff is deterministic for
				// a run, exactly like the request/payload cutoffs above.
				removedWebToolCalls = await this.pruneWebToolCalls(
					now - webToolRetentionMs,
				);
			}
		} finally {
			// Runs on success and on a throwing pass (original error still
			// propagates). Drop counts cached before or during cleanup.
			this.invalidateTableRowCounts();
			// Only request rows feed /api/stats; payload-only deletions and no-op
			// runs leave derived caches valid, so don't notify for them.
			if (removedRequests > 0 || requestPassStarted) {
				this.notifyRequestsDeleted();
			}
		}

		return { removedRequests, removedPayloads, removedWebToolCalls };
	}

	/**
	 * Subscribe to request-row deletions performed by cleanupOldRequests() on
	 * THIS DatabaseOperations instance (scheduled retention, maintenance
	 * endpoint). Fires only when request rows were (or may have been, if a pass
	 * threw midway) deleted, not for no-op or payload-only runs.
	 * In-process only: the CLI (`--clear-history`) cleans up from a separate
	 * process, so it never triggers listeners in a running server; caches there
	 * can stay stale until their own TTL expires.
	 * Returns an unsubscribe function.
	 */
	onRequestsDeleted(listener: () => void): () => void {
		this.requestsDeletedListeners.add(listener);
		return () => {
			this.requestsDeletedListeners.delete(listener);
		};
	}

	private notifyRequestsDeleted(): void {
		for (const listener of [...this.requestsDeletedListeners]) {
			try {
				listener();
			} catch (error) {
				console.warn("[cleanup] requests-deleted listener failed:", error);
			}
		}
	}

	private invalidateTableRowCounts(): void {
		this.tableCountsCache = null;
		this.tableCountsInflight = null;
		this.tableCountsGeneration++;
	}

	async getTableRowCounts(): Promise<
		Array<{ name: string; rowCount: number; dataBytes?: number }>
	> {
		if (!this.adapter.isSQLite) {
			return [];
		}
		const cached = this.tableCountsCache;
		if (
			cached &&
			this.tableCountsClock() - cached.at < TABLE_ROW_COUNTS_TTL_MS
		) {
			return cached.value;
		}
		if (this.tableCountsInflight) {
			return this.tableCountsInflight;
		}
		const generation = this.tableCountsGeneration;
		const load = this.loadTableRowCounts().then((value) => {
			if (generation === this.tableCountsGeneration) {
				// Failures return [] — don't cache those.
				if (value.length > 0) {
					this.tableCountsCache = { at: this.tableCountsClock(), value };
				}
				this.tableCountsInflight = null;
			}
			return value;
		});
		this.tableCountsInflight = load;
		return load;
	}

	private async loadTableRowCounts(): Promise<
		Array<{ name: string; rowCount: number; dataBytes?: number }>
	> {
		try {
			const tables = await this.adapter.query<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			);
			const rows = await Promise.all(
				tables.map(async ({ name }) => {
					const countRow = await this.adapter.get<{ rowCount: number }>(
						`SELECT COUNT(*) AS rowCount FROM "${name}"`,
					);
					const rowCount = countRow?.rowCount ?? 0;
					// Measure actual data bytes for tables with known large text/blob columns
					if (name === "request_payloads") {
						// Payloads live in the binary `payload` column; the legacy
						// `json` text column only still holds rows written before
						// the binary format existed.
						const sizeRow = await this.adapter.get<{ dataBytes: number }>(
							`SELECT COALESCE(SUM(LENGTH(payload)), 0)
							      + COALESCE(SUM(CASE WHEN payload IS NULL THEN LENGTH(json) ELSE 0 END), 0) AS dataBytes
							 FROM "${name}"`,
						);
						return { name, rowCount, dataBytes: sizeRow?.dataBytes ?? 0 };
					}
					return { name, rowCount };
				}),
			);
			// Sort: tables with dataBytes first (largest first), then by rowCount
			return rows.sort((a, b) => {
				if (a.dataBytes !== undefined && b.dataBytes !== undefined)
					return b.dataBytes - a.dataBytes;
				if (a.dataBytes !== undefined) return -1;
				if (b.dataBytes !== undefined) return 1;
				return b.rowCount - a.rowCount;
			});
		} catch (err) {
			console.debug("[getTableRowCounts] query failed:", err);
			return [];
		}
	}

	async getDbSizeBytes(): Promise<number> {
		if (!this.adapter.isSQLite || !this.resolvedDbPath) {
			return 0;
		}
		try {
			const { size } = await stat(this.resolvedDbPath);
			return size;
		} catch (err) {
			console.debug("[getDbSizeBytes] stat failed:", err);
			return 0;
		}
	}

	// Agent preference operations delegated to repository
	async getAgentPreference(agentId: string): Promise<{ model: string } | null> {
		return this.agentPreferences.getPreference(agentId);
	}

	async getAllAgentPreferences(): Promise<
		Array<{ agent_id: string; model: string }>
	> {
		return this.agentPreferences.getAllPreferences();
	}

	async setAgentPreference(agentId: string, model: string): Promise<void> {
		await this.agentPreferences.setPreference(agentId, model);
	}

	async deleteAgentPreference(agentId: string): Promise<boolean> {
		return this.agentPreferences.deletePreference(agentId);
	}

	async setBulkAgentPreferences(
		agentIds: string[],
		model: string,
	): Promise<void> {
		await this.agentPreferences.setBulkPreferences(agentIds, model);
	}

	async close(): Promise<void> {
		// Terminate a shared incremental-vacuum worker that is still alive
		// (e.g. a tick that ended abnormally) so its thread — and the blob URL
		// serving its source — are released.
		this.closeIncVacuumWorker();
		// Stop the multi-instance heartbeat loop and remove this instance's
		// row before closing the adapter. Best-effort — errors here are
		// logged inside the stopper, not rethrown.
		if (this.heartbeatStop) {
			try {
				await this.heartbeatStop();
			} finally {
				this.heartbeatStop = null;
			}
		}
		await this.adapter.close();
	}

	async dispose(): Promise<void> {
		await this.close();
	}

	/**
	 * Run `PRAGMA wal_checkpoint(TRUNCATE)` against the database file: copy
	 * the WAL back into the database and truncate the -wal file to zero
	 * bytes. SQLite only; returns `null` for PostgreSQL.
	 *
	 * The checkpoint runs in a worker thread, not on the main connection.
	 * `bun:sqlite` is synchronous, so a checkpoint on the main handle would
	 * block the proxy's event loop for as long as SQLite takes to copy the
	 * WAL backlog into the database file — seconds on a multi-GB database
	 * whose WAL grew while a long-lived reader held a snapshot. During that
	 * window the proxy accepts no connections and flushes no streaming
	 * writes. The vacuum and integrity-check workers make the same
	 * trade-off.
	 *
	 * The worker's connection uses `busy_timeout = 0`, so if another
	 * connection (a reader, the vacuum/integrity workers, a second process)
	 * is holding the WAL, the checkpoint reports busy straight away instead
	 * of waiting. A busy result is harmless — `wal_autocheckpoint` and the
	 * next call catch up — so it is reported in the result, never thrown.
	 * Real failures (I/O error, disk full, worker crash) are reported
	 * through `error` so the caller can log them above debug level.
	 */
	async truncateWal(): Promise<WalTruncateResult | null> {
		if (!this.sqliteDb || !this.resolvedDbPath) return null;
		const response = await runWalTruncateInWorker(this.resolvedDbPath, {
			busyTimeoutMs: 0,
			journalSizeLimitBytes: this.dbConfig.journalSizeLimitBytes,
		});
		if (response.ok) {
			return {
				busy: response.busy !== 0,
				log: response.log,
				checkpointed: response.checkpointed,
			};
		}
		return {
			busy: response.busy,
			log: -1,
			checkpointed: -1,
			error: response.error,
		};
	}

	// Optimize database periodically to maintain performance (SQLite only)
	optimize(): void {
		if (this.sqliteDb) {
			this.sqliteDb.exec("PRAGMA optimize");
			this.sqliteDb.exec("PRAGMA wal_checkpoint(PASSIVE)");
		}
	}

	/**
	 * One-time migration: promote the DB from auto_vacuum=NONE (mode 0) to
	 * INCREMENTAL (mode 2).
	 *
	 * Fresh DBs are born in INCREMENTAL mode via `ensureSchema()`'s leading
	 * `PRAGMA auto_vacuum = INCREMENTAL`. Existing DBs created before that
	 * line was added show `PRAGMA auto_vacuum = 0` in their header — the
	 * PRAGMA from `ensureSchema()` has no effect on a non-empty DB until the
	 * next VACUUM rewrites every page. This method does that VACUUM exactly
	 * once, blocking the caller.
	 *
	 * **Only migrates mode 0 → 2.** A DB at mode 1 (FULL) is an explicit
	 * operator choice — FULL reclaims pages immediately on every COMMIT
	 * whereas INCREMENTAL only reclaims when the hourly worker tick runs, so
	 * silently promoting mode 1 → 2 would change reclamation timing for a
	 * user who chose FULL on purpose. We leave mode 1 alone and log a
	 * one-line notice instead. (Greptile #230)
	 *
	 * **MUST be called before HTTP binds.** VACUUM is a write transaction
	 * that holds SQLite's single writer slot for the entire rewrite — on a
	 * 15 GB DB on local SSD this can take many minutes. Called from
	 * `apps/server/src/server.ts` startup so the proxy never observes a
	 * blocked writer slot.
	 *
	 * Returns `{ migrated: false }` whenever no work was done — both for the
	 * mode 2 (already INCREMENTAL) and mode 1 (deliberately FULL) cases. The
	 * `modeBefore` field distinguishes them so callers can log appropriately.
	 *
	 * Throws if VACUUM fails (e.g. insufficient disk space — VACUUM needs
	 * roughly 2× the DB size in free space transiently). Surfacing the
	 * failure is the right behavior; the proxy would otherwise start in a
	 * state where periodic incremental reclamation can never run.
	 */
	bootstrapAutoVacuum(): {
		migrated: boolean;
		modeBefore: number;
		modeAfter: number;
		durationMs: number;
	} {
		if (!this.sqliteDb) {
			return {
				migrated: false,
				modeBefore: 0,
				modeAfter: 0,
				durationMs: 0,
			};
		}

		// Resolve modeBefore from two sources, picking the trustworthy one for
		// each case (see `incrementalVacuum()` for the full rationale):
		//   - originalMode != 0: trust the captured value (SQLite quirk leaks
		//     the configureSqlite PRAGMA into post-config queries when the
		//     starting mode was non-zero).
		//   - originalMode === 0: trust a fresh query. Fresh DBs end up at
		//     mode 2 here (PRAGMA applied because file was empty); existing
		//     mode-0 DBs stay at 0 (PRAGMA silently rejected on non-empty
		//     DB). The query distinguishes correctly. (Greptile #230)
		const modeBefore =
			this.originalAutoVacuumMode && this.originalAutoVacuumMode !== 0
				? this.originalAutoVacuumMode
				: (
						this.sqliteDb.query("PRAGMA auto_vacuum").get() as {
							auto_vacuum: number;
						}
					).auto_vacuum;

		// Mode 2 (INCREMENTAL): steady-state, nothing to do.
		// Mode 1 (FULL): operator-chosen, don't silently rewrite their policy.
		// Anything else (= mode 0, NONE): migrate.
		if (modeBefore !== 0) {
			return {
				migrated: false,
				modeBefore,
				modeAfter: modeBefore,
				durationMs: 0,
			};
		}

		const start = Date.now();
		// `ensureSchema()` already ran this PRAGMA, but it's idempotent and a
		// freshly-opened handle may not have absorbed the setting from a prior
		// session. Cheap to re-issue, and removes a "spooky action at a
		// distance" failure mode where the next VACUUM doesn't flip the mode
		// because the PRAGMA wasn't actually set on this connection.
		this.sqliteDb.exec("PRAGMA auto_vacuum = INCREMENTAL");
		this.sqliteDb.exec("VACUUM");

		const { auto_vacuum: modeAfter } = this.sqliteDb
			.query("PRAGMA auto_vacuum")
			.get() as { auto_vacuum: number };

		// VACUUM committed the new mode to the header, so update our captured
		// value too — otherwise a second `bootstrapAutoVacuum()` call (rare,
		// but possible in tests) would re-trigger the VACUUM because the old
		// captured mode would still say 0.
		this.originalAutoVacuumMode = modeAfter;

		return {
			migrated: true,
			modeBefore,
			modeAfter,
			durationMs: Date.now() - start,
		};
	}

	/** Compact and reclaim disk space (SQLite only).
	 *
	 * In WAL mode the sequence is:
	 *  1. RESTART checkpoint — flushes all WAL frames back into the main file
	 *     and resets the WAL write position.  Returns (busy, log, checkpointed).
	 *     If busy > 0 another connection still holds a read lock; we still proceed
	 *     so that VACUUM compacts what it can, but we log the fact.
	 *  2. VACUUM — rewrites the main database file to reclaim free pages.
	 *     In WAL mode this is safe to run while the WAL exists; it issues its own
	 *     internal checkpoint before rebuilding.
	 *  3. TRUNCATE checkpoint — resets the WAL file to zero bytes after VACUUM.
	 *
	 * @returns diagnostic info about the checkpoint and whether vacuum ran.
	 */
	async compact(): Promise<{
		walBusy: number;
		walLog: number;
		walCheckpointed: number;
		vacuumed: boolean;
		walTruncateBusy?: number;
		error?: string;
	}> {
		if (!this.sqliteDb || !this.resolvedDbPath) {
			return { walBusy: 0, walLog: 0, walCheckpointed: 0, vacuumed: false };
		}

		if (this.compacting) {
			return {
				walBusy: 0,
				walLog: 0,
				walCheckpointed: 0,
				vacuumed: false,
				error: "Compaction already in progress",
			};
		}

		// Run the WAL checkpoint + VACUUM + TRUNCATE sequence in a Worker thread
		// so the main Bun event loop stays free to serve health checks and other
		// requests during what can be a minutes-long exclusive DB operation.
		const dbPath = this.resolvedDbPath;
		let worker: Worker;
		// The blob URL is registered with the parent thread's URL registry and
		// keeps the worker source alive until it is revoked. Terminating the
		// worker does NOT release it, so the URL has to be revoked explicitly
		// once the worker is gone (see wal-truncate-runner.ts for the same
		// pattern and the reasoning behind the ordering).
		let blobUrl: string | undefined;
		if (EMBEDDED_VACUUM_WORKER_CODE) {
			const workerCode = Buffer.from(
				EMBEDDED_VACUUM_WORKER_CODE,
				"base64",
			).toString("utf8");
			const blob = new Blob([workerCode], { type: "text/javascript" });
			blobUrl = URL.createObjectURL(blob);
			worker = new Worker(blobUrl, { smol: true });
		} else {
			worker = new Worker(new URL("./vacuum-worker.ts", import.meta.url).href);
		}
		this.compacting = true;

		try {
			const result = await new Promise<{
				ok: boolean;
				walBusy?: number;
				walLog?: number;
				walCheckpointed?: number;
				walTruncateBusy?: number;
				error?: string;
			}>((resolve, reject) => {
				worker.onmessage = (event: MessageEvent) => resolve(event.data);
				worker.onerror = (event: ErrorEvent) =>
					reject(new Error(event.message));
				worker.postMessage({
					dbPath,
					busyTimeoutMs: this.dbConfig.busyTimeoutMs ?? 10000,
				});
			});

			if (!result.ok) {
				const msg = result.error ?? "Unknown error in vacuum worker";
				console.error(`[compact] Database compaction failed: ${msg}`);
				return {
					walBusy: result.walBusy ?? 0,
					walLog: result.walLog ?? 0,
					walCheckpointed: result.walCheckpointed ?? 0,
					vacuumed: false,
					walTruncateBusy: result.walTruncateBusy,
					error: msg,
				};
			}

			return {
				walBusy: result.walBusy ?? 0,
				walLog: result.walLog ?? 0,
				walCheckpointed: result.walCheckpointed ?? 0,
				vacuumed: true,
				walTruncateBusy: result.walTruncateBusy,
			};
		} finally {
			this.compacting = false;
			worker.terminate();
			// Release the blob URL (and with it the worker code) after the
			// worker is gone.
			if (blobUrl !== undefined) URL.revokeObjectURL(blobUrl);
		}
	}

	/**
	 * Incremental vacuum — reclaims a bounded number of free pages back to the
	 * OS. Off-loaded to a Worker thread so the main JS event loop stays free
	 * while the operation holds the SQLite writer slot.
	 *
	 * Refuses if `auto_vacuum != 2` (INCREMENTAL). The previous implementation
	 * silently bootstrapped INCREMENTAL mode by running a full `VACUUM` inline,
	 * which on a multi-GB DB rewrote the entire file on the main thread and
	 * froze the proxy for many minutes. Fresh DBs are now born in INCREMENTAL
	 * mode via `ensureSchema()`; existing DBs upgraded from auto_vacuum=NONE
	 * are migrated at startup before HTTP binds (see runBootstrapAutoVacuum in
	 * apps/server/src/server.ts). This method therefore expects mode 2 and
	 * logs a one-line warning otherwise — no destructive fallback.
	 *
	 * Returns a Promise; callers that don't need to await can ignore it. The
	 * inner worker handles its own errors and posts them back as
	 * `{ok: false, error}` — we surface them via the returned promise rather
	 * than throwing, so a transient failure doesn't crash the hourly tick.
	 *
	 * `opts.workerTimeoutMs` (internal-3) bounds the awaited worker round
	 * trip — see `INC_VACUUM_WORKER_TIMEOUT_MS` for the default and its
	 * derivation. A worker that never fires `onmessage` or `onerror` rejects
	 * with a descriptive timeout Error instead of hanging the await forever;
	 * the surrounding `finally` still terminates the worker either way.
	 * Injectable only so a test can shorten it — production callers should
	 * never override it.
	 */
	async incrementalVacuum(
		pages = 8000,
		opts?: { workerTimeoutMs?: number },
	): Promise<void> {
		if (!this.sqliteDb || !this.resolvedDbPath) return;

		// Resolve the effective auto_vacuum mode. The captured `originalMode`
		// is the on-disk value at handle-open time; configureSqlite then
		// issued `PRAGMA auto_vacuum = INCREMENTAL`. Two cases:
		//
		//   - originalMode != 0: SQLite quirk — the PRAGMA flips the
		//     connection-local query result to 2 even though the on-disk
		//     header can't change without a VACUUM. We trust `originalMode`.
		//
		//   - originalMode === 0: the PRAGMA either took effect (fresh DB,
		//     header now 2) or was silently rejected (non-empty mode-0 DB,
		//     header still 0). In this case the fresh PRAGMA query is
		//     reliable — it returns 0 if rejected, 2 if applied.
		//
		// (Greptile #230)
		const autoVacuum =
			this.originalAutoVacuumMode && this.originalAutoVacuumMode !== 0
				? this.originalAutoVacuumMode
				: (
						this.sqliteDb.query("PRAGMA auto_vacuum").get() as {
							auto_vacuum: number;
						}
					).auto_vacuum;
		if (autoVacuum !== 2) {
			// One-line debug; the loud startup-time warning in the bootstrap
			// path is the right place to flag this. Repeating a WARN every
			// hour would spam logs without adding signal.
			console.debug(
				`[incrementalVacuum] skipped — auto_vacuum=${autoVacuum}; expected 2 (INCREMENTAL). ` +
					`Run startup bootstrap migration to enable incremental reclamation.`,
			);
			return;
		}

		const dbPath = this.resolvedDbPath;

		// Reuse the tick's worker when one is already running (WP08): an
		// adaptive tick reclaims in up to 16 chunks and used to spawn a fresh
		// thread for each of them. Outside a tick the worker is single-use and
		// is torn down again below.
		const existing = this.incVacuumWorker;
		const session = existing ?? this.createIncVacuumWorker();
		if (!existing) this.incVacuumWorker = session;
		const worker = session.worker;

		const workerTimeoutMs =
			opts?.workerTimeoutMs ?? INC_VACUUM_WORKER_TIMEOUT_MS;
		let result: { ok: true; mode: number } | { ok: false; error: string };
		try {
			result = await new Promise<
				{ ok: true; mode: number } | { ok: false; error: string }
			>((resolve, reject) => {
				const timeoutId = setTimeout(() => {
					reject(
						new Error(
							`incremental-vacuum worker timed out after ${workerTimeoutMs}ms ` +
								`(pages=${pages}) — the worker never fired onmessage or onerror`,
						),
					);
				}, workerTimeoutMs);
				worker.onmessage = (event: MessageEvent) => {
					clearTimeout(timeoutId);
					resolve(event.data);
				};
				worker.onerror = (event: ErrorEvent) => {
					clearTimeout(timeoutId);
					// The worker thread is gone: it must not be reused for the
					// next chunk. Close it here (identity-checked, so a late
					// error from an already-replaced worker cannot kill the
					// current one) and reject the pending request.
					this.closeIncVacuumWorker(worker);
					reject(new Error(event.message ?? "incremental-vacuum worker error"));
				};
				worker.postMessage({ dbPath, pages });
			});
		} catch (err) {
			// A worker that timed out or crashed is not reusable — a wedged
			// thread would never answer the next chunk. Tear it down (and
			// release its blob URL) so the next chunk starts from a clean one.
			this.closeIncVacuumWorker(worker);
			throw err;
		} finally {
			// Outside an adaptive tick this worker was created for this one
			// call alone — close it now. Inside a tick the tick's `finally`
			// closes it once the chunk loop is done.
			if (!this.incVacuumTickActive) this.closeIncVacuumWorker(worker);
		}
		if (result.ok) {
			this.incVacuumConsecutiveSkips = 0;
		} else {
			this.incVacuumConsecutiveSkips += 1;
			// Single-tick failures are common and noise — sustained skips
			// across several hourly ticks mean the DB isn't getting any
			// reclamation, which can let free pages accumulate without
			// bound. Escalate after 3 consecutive skips (= 3 hours of
			// missed reclamation). (Greptile #230)
			if (this.incVacuumConsecutiveSkips >= INC_VAC_SKIP_ESCALATE_AT) {
				console.warn(
					`[incrementalVacuum] worker error (${this.incVacuumConsecutiveSkips} consecutive ` +
						`skips, ≈${this.incVacuumConsecutiveSkips}h of missed reclamation): ` +
						`${result.error}. ` +
						`Sustained SQLITE_BUSY suggests writer-slot contention — investigate ` +
						`whether long-running writers (large DELETEs, manual maintenance) are ` +
						`overlapping the hourly tick.`,
				);
			} else {
				console.warn(`[incrementalVacuum] worker error: ${result.error}`);
			}
		}
	}

	/**
	 * Spawns the incremental-vacuum worker.
	 *
	 * The embedded (compiled) worker is served from a `Blob` URL. That URL is
	 * registered with the parent thread's URL registry and keeps the worker
	 * source alive until it is revoked — terminating the worker does NOT
	 * release it, so every spawn would retain another copy of the worker code.
	 * The URL is therefore captured here and revoked by
	 * `closeIncVacuumWorker()` once the worker is gone (same pattern and
	 * ordering as `wal-truncate-runner.ts`).
	 */
	private createIncVacuumWorker(): {
		worker: Worker;
		blobUrl?: string;
	} {
		let blobUrl: string | undefined;
		let worker: Worker;
		if (EMBEDDED_INCREMENTAL_VACUUM_WORKER_CODE) {
			const workerCode = Buffer.from(
				EMBEDDED_INCREMENTAL_VACUUM_WORKER_CODE,
				"base64",
			).toString("utf8");
			const blob = new Blob([workerCode], { type: "text/javascript" });
			blobUrl = URL.createObjectURL(blob);
			worker = new Worker(blobUrl, { smol: true });
		} else {
			worker = new Worker(
				new URL("./incremental-vacuum-worker.ts", import.meta.url).href,
			);
		}
		return blobUrl === undefined ? { worker } : { worker, blobUrl };
	}

	/**
	 * Terminates the shared incremental-vacuum worker (if any) and releases the
	 * blob URL that served its source. The worker is terminated FIRST — the
	 * worker may still be loading its source from the blob when the revoke
	 * happens, and revoking first could break the spawn.
	 *
	 * `worker` is an optional identity check: a late error from a worker that
	 * has already been replaced must not tear down the worker that took its
	 * place.
	 */
	private closeIncVacuumWorker(worker?: Worker): void {
		const session = this.incVacuumWorker;
		if (!session) return;
		if (worker !== undefined && session.worker !== worker) return;
		this.incVacuumWorker = null;
		try {
			session.worker.terminate();
		} finally {
			if (session.blobUrl !== undefined) URL.revokeObjectURL(session.blobUrl);
		}
	}

	/**
	 * Read `PRAGMA freelist_count` — the number of free pages currently on the
	 * SQLite freelist (deleted-but-not-yet-reclaimed pages). Returns 0 when not
	 * in SQLite mode or no handle is open. Synchronous, like the other small
	 * pragma readers in this file.
	 */
	getFreelistCount(): number {
		if (!this.sqliteDb) return 0;
		const result = this.sqliteDb.query("PRAGMA freelist_count").get() as {
			freelist_count: number;
		};
		return result.freelist_count;
	}

	/**
	 * Read `PRAGMA page_count` — the total number of pages in the main
	 * database file, used pages plus free (freelist) pages. Paired with
	 * `getFreelistCount()` to compute the freelist ratio that drives the
	 * vacuum catch-up pacing decision and the `VacuumStatus` health surface.
	 * Returns 0 when not in SQLite mode or no handle is open. Synchronous,
	 * like the other small pragma readers in this file.
	 */
	getPageCount(): number {
		if (!this.sqliteDb) return 0;
		const result = this.sqliteDb.query("PRAGMA page_count").get() as {
			page_count: number;
		};
		return result.page_count;
	}

	/**
	 * Adaptive incremental vacuum — the unattended hourly backstop.
	 *
	 * With auto_vacuum=INCREMENTAL, deleted pages go to the freelist and are
	 * reused by new inserts; the file only shrinks when we return surplus free
	 * pages to the OS via `PRAGMA incremental_vacuum`. A fixed 8000-page chunk
	 * per hour is fine in steady state, but after a retention *drop* the
	 * freelist can hold hundreds of thousands of pages — at 8000/hour that file
	 * shrinks over weeks. This method instead scales reclaim with the current
	 * freelist so the file recovers over hours.
	 *
	 * It does NOT reclaim everything in one transaction. It drives the
	 * single-chunk `incrementalVacuum()` primitive repeatedly:
	 *   - each worker call reclaims at most `chunkPages` (~64 MiB at 4 KiB),
	 *     bounding how long any one write transaction holds SQLite's single
	 *     writer slot;
	 *   - a per-tick ceiling of `maxPagesPerTick` (~1 GiB) caps total reclaim
	 *     for one hourly tick;
	 *   - between chunks we yield (`setTimeout(25)`) so concurrent proxy writes
	 *     (rate-limit updates, OAuth refresh, post-processor inserts) can
	 *     interleave and aren't starved.
	 *
	 * This keeps the LIVE proxy responsive while still draining a large
	 * surplus over a handful of ticks. For a large *immediate* reclaim, the
	 * one-off `scripts/shrink-db.sh` is the fast path; this is the hands-off
	 * backstop.
	 *
	 * A STALL GUARD breaks the loop if a chunk fails to decrease the freelist
	 * (e.g. auto_vacuum != 2 makes `incrementalVacuum()` a no-op, or writer
	 * contention prevents progress) so we never spin on a no-op.
	 *
	 * `reclaimedPages` is the actual freelist delta across the whole call
	 * (first reading minus last, clamped at >= 0). Under concurrent inserts
	 * this is approximate — new deletes can re-grow the freelist mid-call — but
	 * it's a faithful "how much did the file shrink" signal for logging.
	 *
	 * Two callers drive this on different cadences (both in apps/server's
	 * `startServer()`): the hourly retention tick (default `maxPagesPerTick`,
	 * ~1 GiB ceiling) and a 5-minute catch-up tick that only fires while the
	 * freelist ratio is elevated, with a smaller per-tick ceiling so it can't
	 * out-hold the writer slot longer than the hourly tick does. This exists
	 * because on one production instance the hourly-only path could not keep
	 * up: retention was deleting ~2.2 GiB/h of payload rows while the ~1 GiB
	 * hourly ceiling reclaimed at most ~1 GiB/h, so the freelist grew without
	 * bound (48 GiB free of ~101 GiB total observed, then 83% free days
	 * later) — see the catch-up tick in server.ts for the throughput math.
	 *
	 * `opts.enabled` gates the whole call, checked BEFORE the freelist read,
	 * so the operator can pause every automatic reclaim path (both callers
	 * pass their own live `config.getAutoVacuumEnabled()` read) without this
	 * method ever touching the DB. Retention and payload cleanup are
	 * unaffected — only this reclaim step is gated. Every call — run,
	 * no-op, or disabled-skip — updates the `VacuumStatus` surfaced via
	 * `getVacuumStatus()` / `/health`, so the freelist ratio and skip streak
	 * are visible to an operator instead of only appearing in logs.
	 */
	async incrementalVacuumAdaptive(opts?: {
		maxPagesPerTick?: number;
		chunkPages?: number;
		/** Operator switch (default true). false skips the tick entirely, before the freelist read, and logs once. */
		enabled?: boolean;
	}): Promise<{ reclaimedPages: number; chunks: number }> {
		if (!this.sqliteDb || !this.resolvedDbPath) {
			// internal-4: no freelist to reclaim on this backend (PostgreSQL, or
			// a defensive "no handle open" case) — never claim `enabled: true` as
			// if reclaim could run here. Explicit rather than relying solely on
			// the constructor's isSQLite-based default so this is true even if
			// that invariant ever drifts.
			this.vacuumStatus = {
				...this.vacuumStatus,
				enabled: false,
				supported: false,
			};
			return { reclaimedPages: 0, chunks: 0 };
		}

		if (opts?.enabled === false) {
			console.info(
				"[incrementalVacuum] adaptive reclaim disabled (auto_vacuum_enabled=false) — skipping tick",
			);
			this.vacuumStatus = {
				...this.vacuumStatus,
				enabled: false,
				lastRunAt: Date.now(),
				// greptile review on PR #475: this branch previously updated only
				// enabled/lastRunAt, leaving whatever lastReclaimedPages/lastChunks/
				// lastError a PRIOR (enabled) run had recorded still in place — so
				// /health paired a brand-new timestamp with stale reclaim or error
				// data from before the switch was flipped off, reading as if this
				// disabled tick had just reclaimed pages or just failed. Reset every
				// per-attempt field the same way the steady-state no-op path a few
				// lines below does (via recordVacuumStatus(0, 0, 0)), so "disabled"
				// reads as "nothing happened this tick", not "the last real attempt's
				// result, restamped now". freelistPages/freelistRatio are
				// deliberately left untouched — those are documented as
				// stale-while-disabled (see VacuumStatus's field comments in
				// packages/types/src/stats.ts) since this path returns before ever
				// reading the freelist.
				lastReclaimedPages: 0,
				lastChunks: 0,
				lastError: null,
			};
			return { reclaimedPages: 0, chunks: 0 };
		}

		const MAX = opts?.maxPagesPerTick ?? 262144; // ~1 GiB at 4 KiB pages — per-tick reclaim ceiling
		const CHUNK = opts?.chunkPages ?? 16384; // ~64 MiB per worker call — bounds each writer-slot hold

		const initialFreelist = this.getFreelistCount();
		const freelist = initialFreelist;
		if (freelist <= 0) {
			// Nothing to reclaim — steady state. Avoid spawning a worker.
			this.recordVacuumStatus(0, 0, 0);
			return { reclaimedPages: 0, chunks: 0 };
		}

		const budget = Math.min(freelist, MAX);

		// Keep ONE worker alive for the whole chunk loop (WP08). Nesting is
		// defensive only: the server's `vacuumTickInFlight` guard already
		// serialises ticks, and without nesting an inner tick's `finally`
		// would close a worker an outer tick still expects to reuse.
		const outermost = !this.incVacuumTickActive;
		this.incVacuumTickActive = true;
		let chunks: number;
		try {
			chunks = await this.runIncrementalVacuumChunks(
				budget,
				CHUNK,
				initialFreelist,
			);
		} finally {
			if (outermost) {
				this.incVacuumTickActive = false;
				this.closeIncVacuumWorker();
			}
		}

		const finalFreelist = this.getFreelistCount();
		const reclaimedPages = Math.max(0, initialFreelist - finalFreelist);
		this.recordVacuumStatus(finalFreelist, reclaimedPages, chunks);
		return { reclaimedPages, chunks };
	}

	/**
	 * The adaptive tick's chunk loop: reclaims `budget` pages in `CHUNK`-sized
	 * worker calls, stopping early on the stall guard. Split out of
	 * `incrementalVacuumAdaptive()` so the shared-worker lifecycle (one worker
	 * per tick) wraps the loop in a single try/finally. Returns the number of
	 * chunks that ran.
	 */
	private async runIncrementalVacuumChunks(
		budget: number,
		CHUNK: number,
		initialFreelist: number,
	): Promise<number> {
		let requestedPages = 0;
		let chunks = 0;
		let freelist = initialFreelist;

		while (requestedPages < budget && freelist > 0) {
			const n = Math.min(CHUNK, budget - requestedPages);
			const before = this.getFreelistCount();
			try {
				await this.incrementalVacuum(n); // one bounded worker txn
			} catch (err) {
				// internal-4: incrementalVacuum() previously only rejected on a
				// genuine worker crash; internal-3's timeout adds a second
				// rejection path. Either way, record it (message only — no stack)
				// instead of letting it propagate silently past recordVacuumStatus,
				// then re-throw so the caller (runVacuumTick in
				// apps/server/src/vacuum-scheduler.ts) still sees the rejection —
				// its `.catch()` logs it and its `.finally()` clears the shared
				// in-flight flag.
				this.vacuumStatus = {
					...this.vacuumStatus,
					lastError: err instanceof Error ? err.message : String(err),
					lastRunAt: Date.now(),
				};
				throw err;
			}
			const after = this.getFreelistCount();
			requestedPages += n;
			chunks += 1;

			// STALL GUARD: if the freelist didn't shrink, further chunks won't
			// either (no-op auto_vacuum mode, or writer contention). Stop rather
			// than spin.
			if (after >= before) {
				break;
			}

			freelist = after;

			// More work to do — yield the writer slot briefly so concurrent
			// proxy writes can interleave between chunks.
			if (requestedPages < budget && freelist > 0) {
				await new Promise((r) => setTimeout(r, 25));
			}
		}

		return chunks;
	}

	/**
	 * Updates the cached `VacuumStatus` at the end of a call that actually
	 * reached the reclaim loop (ran chunks or no-opped on an empty freelist).
	 * Takes `freelistPages` from the caller instead of re-reading it — both
	 * call sites already have the value on hand, and this avoids a redundant
	 * `PRAGMA freelist_count` per tick. Reads `page_count` once to compute the
	 * ratio the catch-up tick's threshold and the health endpoint both use.
	 */
	private recordVacuumStatus(
		freelistPages: number,
		reclaimedPages: number,
		chunks: number,
	): void {
		const pageCount = this.getPageCount();
		this.vacuumStatus = {
			// Spread first so this never clobbers catchUpBusySkips /
			// catchUpBusySkipsTotal — owned by
			// recordVacuumCatchUpBusySkip()/resetVacuumCatchUpBusySkips() below,
			// updated from outside this class — or `supported`, owned by the
			// constructor's PG correction.
			...this.vacuumStatus,
			enabled: true,
			lastRunAt: Date.now(),
			lastReclaimedPages: reclaimedPages,
			lastChunks: chunks,
			freelistPages,
			freelistRatio: pageCount > 0 ? freelistPages / pageCount : 0,
			consecutiveBusySkips: this.incVacuumConsecutiveSkips,
			escalated: this.incVacuumConsecutiveSkips >= INC_VAC_SKIP_ESCALATE_AT,
			// Reaching this method at all means the call completed without
			// throwing (internal-4) — clear any error recorded by a prior tick.
			lastError: null,
		};
	}

	/**
	 * Records one catch-up-tick busy skip (internal-2): called from
	 * `apps/server/src/vacuum-scheduler.ts` when the 5-minute catch-up tick
	 * backs off because the async DB writer's queue is non-empty — a
	 * condition checked BEFORE `incrementalVacuumAdaptive()` is ever called,
	 * so `recordVacuumStatus()` above never runs for it. Kept narrow (touches
	 * only the two busy-skip counters) so a busy skip never overwrites the
	 * last real reclaim's freelist/ratio telemetry. Returns the updated
	 * consecutive count so the caller can decide whether to escalate to a
	 * `warn` log without a second read.
	 */
	recordVacuumCatchUpBusySkip(): number {
		const catchUpBusySkips = this.vacuumStatus.catchUpBusySkips + 1;
		this.vacuumStatus = {
			...this.vacuumStatus,
			catchUpBusySkips,
			catchUpBusySkipsTotal: this.vacuumStatus.catchUpBusySkipsTotal + 1,
		};
		return catchUpBusySkips;
	}

	/**
	 * Resets the consecutive catch-up busy-skip counter (internal-2), called
	 * once a catch-up reclaim actually dispatches. Never touches
	 * `catchUpBusySkipsTotal`, which is a lifetime counter.
	 */
	resetVacuumCatchUpBusySkips(): void {
		if (this.vacuumStatus.catchUpBusySkips === 0) return;
		this.vacuumStatus = { ...this.vacuumStatus, catchUpBusySkips: 0 };
	}

	// API Key operations delegated to repository
	async getApiKeys() {
		return withDatabaseRetry(
			() => this.apiKeys.findAll(),
			this.retryConfig,
			"getApiKeys",
		);
	}

	async getActiveApiKeys() {
		return withDatabaseRetry(
			() => this.apiKeys.findActive(),
			this.retryConfig,
			"getActiveApiKeys",
		);
	}

	async getApiKey(id: string) {
		return withDatabaseRetry(
			() => this.apiKeys.findById(id),
			this.retryConfig,
			"getApiKey",
		);
	}

	async getApiKeyByHashedKey(hashedKey: string) {
		return withDatabaseRetry(
			() => this.apiKeys.findByHashedKey(hashedKey),
			this.retryConfig,
			"getApiKeyByHashedKey",
		);
	}

	async getApiKeyByName(name: string) {
		return withDatabaseRetry(
			() => this.apiKeys.findByName(name),
			this.retryConfig,
			"getApiKeyByName",
		);
	}

	async apiKeyNameExists(name: string): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.nameExists(name),
			this.retryConfig,
			"apiKeyNameExists",
		);
	}

	async createApiKey(apiKey: {
		id: string;
		name: string;
		hashedKey: string;
		prefixLast8: string;
		createdAt: number;
		lastUsed?: number | null;
		isActive: boolean;
		role?: "admin" | "api-only";
		restrictions?: Partial<ApiKeyRestrictions>;
		spendLimit?: ApiKeySpendLimit | null;
	}): Promise<void> {
		await withDatabaseRetry(
			() =>
				this.apiKeys.create({
					id: apiKey.id,
					name: apiKey.name,
					hashed_key: apiKey.hashedKey,
					prefix_last_8: apiKey.prefixLast8,
					created_at: apiKey.createdAt,
					last_used: apiKey.lastUsed || null,
					is_active: apiKey.isActive ? 1 : 0,
					role: apiKey.role || "api-only",
					// `?? null` throughout: an omitted restriction is NULL
					// (unrestricted), which is not the same as '[]' (deny-all).
					allowed_accounts: serializeRestrictionList(
						apiKey.restrictions?.allowedAccounts ?? null,
					),
					allowed_models: serializeRestrictionList(
						apiKey.restrictions?.allowedModels ?? null,
					),
					allowed_providers: serializeRestrictionList(
						apiKey.restrictions?.allowedProviders ?? null,
					),
					// An omitted spend limit is NULL (no limit). The window and
					// enforcement columns only travel with a limit — storing them
					// alone would describe a budget that does not exist.
					limit_usd: apiKey.spendLimit?.limitUsd ?? null,
					limit_window: apiKey.spendLimit?.limitWindow ?? null,
					limit_enforce: apiKey.spendLimit?.limitEnforce ?? null,
				}),
			this.retryConfig,
			"createApiKey",
		);
	}

	async updateApiKeyUsage(id: string, timestamp: number): Promise<void> {
		await withDatabaseRetry(
			() => this.apiKeys.updateUsage(id, timestamp),
			this.retryConfig,
			"updateApiKeyUsage",
		);
	}

	async disableApiKey(id: string): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.disable(id),
			this.retryConfig,
			"disableApiKey",
		);
	}

	async enableApiKey(id: string): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.enable(id),
			this.retryConfig,
			"enableApiKey",
		);
	}

	async deleteApiKey(id: string): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.delete(id),
			this.retryConfig,
			"deleteApiKey",
		);
	}

	async updateApiKeyRole(
		id: string,
		role: "admin" | "api-only",
	): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.updateRole(id, role),
			this.retryConfig,
			"updateApiKeyRole",
		);
	}

	/**
	 * Replace an API key's account / model / provider restrictions.
	 * `null` on a field means unrestricted; `[]` means deny-all.
	 */
	async updateApiKeyRestrictions(
		id: string,
		restrictions: ApiKeyRestrictions,
	): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.updateRestrictions(id, restrictions),
			this.retryConfig,
			"updateApiKeyRestrictions",
		);
	}

	/**
	 * Replace an API key's spend limit. `null` clears it entirely.
	 */
	async updateApiKeySpendLimit(
		id: string,
		spendLimit: ApiKeySpendLimit | null,
	): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.updateSpendLimit(id, spendLimit),
			this.retryConfig,
			"updateApiKeySpendLimit",
		);
	}

	/** Persist the accounting reset without deleting usage or changing limits. */
	async resetApiKeySpend(
		id: string,
		timestamp: number,
		actor: string,
	): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.resetSpend(id, timestamp, actor),
			this.retryConfig,
			"resetApiKeySpend",
		);
	}

	async getApiKeyLimits(id: string): Promise<ApiKeyLimit[]> {
		return withDatabaseRetry(
			() => this.apiKeys.getLimits(id),
			this.retryConfig,
			"getApiKeyLimits",
		);
	}
	async replaceApiKeyLimits(
		id: string,
		limits: ApiKeyLimitInput[],
		mode: ApiKeyLimitWindowMode,
	): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.replaceLimits(id, limits, mode),
			this.retryConfig,
			"replaceApiKeyLimits",
		);
	}
	async updateApiKeyRouting(
		id: string,
		overrides: Record<string, string> | null,
	): Promise<boolean> {
		return withDatabaseRetry(
			() => this.apiKeys.updateRouting(id, overrides),
			this.retryConfig,
			"updateApiKeyRouting",
		);
	}
	/**
	 * Reconcile a key in one SQL snapshot. Calendar windows return grouped SUMs;
	 * rolling windows also return SUMs with a bounded expiry edge. Individual
	 * events are returned only for rolling expiry and the short local
	 * completion acknowledgement tail. Cost-recorded time preserves budget attribution
	 * across delayed pricing, asynchronous writes, and a process restart.
	 */
	async getApiKeySpendReconciliation(
		apiKeyId: string,
		windows: Array<{ window: string; startMs: number; endMs: number }>,
		rollingSinceMs: number | null,
		tailSinceMs: number,
		nowMs: number,
		expiryTailMs?: number,
	): Promise<{
		calendar: Array<{
			window: string;
			totals: Array<{
				model: string | null;
				requestedModel: string | null;
				totalUsd: number;
				firstTimestampMs?: number | null;
			}>;
			/** Omitted settled events, rounded up to hourly completion boundaries. */
			buckets?: Array<{
				timestamp: number;
				costUsd: number;
				model: string | null;
				requestedModel: string | null;
			}>;
		}>;
		events: Array<{
			requestId: string;
			timestamp: number;
			costUsd: number;
			model: string | null;
			requestedModel: string | null;
		}>;
	}> {
		const count = Math.max(1, windows.length);
		const sums = Array.from({ length: count }, (_, index) =>
			windows[index]
				? `SUM(CASE WHEN completed_ms ${rollingSinceMs === null ? ">=" : ">"} ? AND completed_ms < ? THEN cost_usd ELSE 0 END) AS total_${index}`
				: `SUM(cost_usd) AS total_${index}`,
		);
		const eventCosts = Array.from({ length: count }, (_, index) =>
			index === 0 ? "cost_usd" : "0",
		);
		const firstTimestamps = Array.from({ length: count }, (_, index) =>
			windows[index]
				? `MIN(CASE WHEN completed_ms ${rollingSinceMs === null ? ">=" : ">"} ? AND completed_ms < ? THEN completed_ms ELSE NULL END) AS first_${index}`
				: `MIN(completed_ms) AS first_${index}`,
		);
		// Legacy callers without aggregate windows can still request full events.
		// Normal reconciliation returns only acknowledgements and the oldest
		// edge of each rolling window, which can expire before the next sync.
		const boundedExpiry = expiryTailMs !== undefined && rollingSinceMs !== null;
		const eventSinceMs = boundedExpiry
			? tailSinceMs
			: Math.min(tailSinceMs, rollingSinceMs ?? tailSinceMs);
		const sinceMs = Math.min(
			eventSinceMs,
			...windows.map((window) => window.startMs),
		);
		const params: Array<string | number> = [
			apiKeyId,
			sinceMs - MAX_COMPLETION_LAG_MS,
			nowMs,
			sinceMs,
			nowMs,
			apiKeyId,
		];
		params.push(eventSinceMs);
		const expiryClauses = boundedExpiry
			? windows.map((window) => {
					params.push(window.startMs, window.startMs + expiryTailMs);
					return "(completed_ms > ? AND completed_ms <= ?)";
				})
			: [];
		for (const window of windows) params.push(window.startMs, window.endMs);
		for (const window of windows) params.push(window.startMs, window.endMs);
		// Integer division works on both SQLite and PostgreSQL. Round up so
		// these compact relief points can never expire a cost early.
		const bucketEnd = "(CAST(completed_ms / 3600000 AS BIGINT) + 1) * 3600000";
		if (boundedExpiry)
			for (const window of windows) params.push(window.startMs, window.endMs);
		const rows = await withDatabaseRetry(
			() =>
				this.adapter.query<{
					kind: string;
					request_id: string | null;
					completed_ms: number | null;
					model: string | null;
					requested_model: string | null;
					[key: string]: string | number | null;
				}>(
					`
			WITH completed AS (
				SELECT id, COALESCE(spend_recorded_at, timestamp + COALESCE(response_time_ms, 0)) AS completed_ms,
					cost_usd, model, COALESCE(limit_model, original_model) AS requested_model
				FROM requests WHERE api_key_id = ? AND requests.timestamp >= ? AND requests.timestamp <= ? AND cost_usd > 0
			), eligible AS (SELECT * FROM completed WHERE completed_ms >= ? AND completed_ms <= ? AND completed_ms >= COALESCE((SELECT spend_reset_at FROM api_keys WHERE id = ?), 0)),
			classified AS (SELECT *, CASE WHEN completed_ms >= ?${expiryClauses.map((clause) => ` OR ${clause}`).join("")} THEN 1 ELSE 0 END AS exact_event FROM eligible)
			SELECT 'total' AS kind, NULL AS request_id, NULL AS completed_ms, model, requested_model, ${sums.join(", ")}, ${firstTimestamps.join(", ")}
			FROM classified GROUP BY model, requested_model
			UNION ALL
			SELECT 'event' AS kind, id AS request_id, completed_ms, model, requested_model, ${eventCosts.join(", ")}, ${Array(count).fill("NULL").join(", ")}
			FROM classified WHERE exact_event = 1${
				boundedExpiry
					? `
			UNION ALL
			SELECT 'bucket' AS kind, NULL AS request_id, ${bucketEnd} AS completed_ms, model, requested_model, ${sums.join(", ")}, ${Array(count).fill("NULL").join(", ")}
			FROM classified WHERE exact_event = 0 GROUP BY ${bucketEnd}, model, requested_model`
					: ""
			}
		`,
					params,
				),
			this.retryConfig,
			"getApiKeySpendReconciliation",
		);
		return {
			calendar: windows.map((window, index) => ({
				window: window.window,
				totals: rows
					.filter((row) => row.kind === "total")
					.map((row) => ({
						model: row.model,
						requestedModel: row.requested_model,
						totalUsd: Number(row[`total_${index}`]),
						...(rollingSinceMs !== null
							? {
									firstTimestampMs:
										row[`first_${index}`] == null
											? null
											: Number(row[`first_${index}`]),
								}
							: {}),
					})),
				...(boundedExpiry
					? {
							buckets: rows
								.filter(
									(row) =>
										row.kind === "bucket" && Number(row[`total_${index}`]) > 0,
								)
								.map((row) => ({
									timestamp: Number(row.completed_ms),
									costUsd: Number(row[`total_${index}`]),
									model: row.model,
									requestedModel: row.requested_model,
								})),
						}
					: {}),
			})),
			events: rows
				.filter((row) => row.kind === "event")
				.map((row) => ({
					requestId: row.request_id as string,
					timestamp: Number(row.completed_ms),
					costUsd: Number(row.total_0),
					model: row.model,
					requestedModel: row.requested_model,
				})),
		};
	}

	/** Cost events retained in memory for precise rolling relief and model scopes. */
	async getApiKeySpendEventsSince(
		apiKeyId: string,
		sinceMs: number,
		nowMs = Date.now(),
	): Promise<
		Array<{
			requestId: string;
			timestamp: number;
			costUsd: number;
			model: string | null;
			requestedModel: string | null;
		}>
	> {
		const rows = await withDatabaseRetry(
			() =>
				this.adapter.query<{
					id: string;
					timestamp: number;
					cost_usd: number;
					model: string | null;
					requested_model: string | null;
				}>(
					"SELECT id, COALESCE(spend_recorded_at, timestamp + COALESCE(response_time_ms, 0)) AS timestamp, cost_usd, model, COALESCE(limit_model, original_model) AS requested_model FROM requests WHERE api_key_id = ? AND requests.timestamp >= ? AND requests.timestamp <= ? AND COALESCE(spend_recorded_at, timestamp + COALESCE(response_time_ms, 0)) >= ? AND COALESCE(spend_recorded_at, timestamp + COALESCE(response_time_ms, 0)) <= ? AND COALESCE(spend_recorded_at, timestamp + COALESCE(response_time_ms, 0)) >= COALESCE((SELECT spend_reset_at FROM api_keys WHERE id = ?), 0) AND cost_usd > 0 ORDER BY timestamp",
					[
						apiKeyId,
						sinceMs - MAX_COMPLETION_LAG_MS,
						nowMs,
						sinceMs,
						nowMs,
						apiKeyId,
					],
				),
			this.retryConfig,
			"getApiKeySpendEventsSince",
		);
		return rows.map((row) => ({
			requestId: row.id,
			timestamp: Number(row.timestamp),
			costUsd: Number(row.cost_usd),
			model: row.model,
			requestedModel: row.requested_model,
		}));
	}

	/** Every active key that carries a spend limit — the counter's seed set. */
	async listApiKeysWithSpendLimits(): Promise<ApiKey[]> {
		return withDatabaseRetry(
			() => this.apiKeys.listWithSpendLimits(),
			this.retryConfig,
			"listApiKeysWithSpendLimits",
		);
	}

	/**
	 * Total API-cost-equivalent spend attributed to one API key since
	 * `sinceMs`, plus the timestamp of the OLDEST request in that total.
	 *
	 * This is the spend counter's seed and resync query, and the only new SQL
	 * this feature adds. Notes on its shape, all deliberate:
	 *
	 *  - Completion-time filtering is precise; additional absolute request-start
	 *    bounds keep idx_requests_api_key_timestamp usable on both backends.
	 *    The lower bound allows up to 24 hours for completion/pricing lag.
	 *  - No `billing_type` predicate AT ALL. Every request in this codebase is
	 *    priced at public pay-per-token rates regardless of whether the account
	 *    is on a subscription, so `cost_usd` already IS the API-cost-equivalent
	 *    the limit is expressed in. Filtering on billing_type would both change
	 *    the meaning of the limit and walk into the `billing_type IS NULL` trap
	 *    that a plain `= 'x'` / `!= 'x'` comparison hides. (The existing
	 *    analytics queries are a separate question and are out of scope here.)
	 *  - `cost_usd IS NOT NULL` so MIN(timestamp) reports the oldest row that
	 *    actually CONTRIBUTES to the total: a zero-cost row ageing out relieves
	 *    nothing, and reporting it would promise a reset that does not happen.
	 *  - Served by the existing idx_requests_api_key_timestamp. The caller runs
	 *    this once at startup and then on a TTL, never per request.
	 */
	async getApiKeySpendSince(
		apiKeyId: string,
		sinceMs: number,
		nowMs = Date.now(),
	): Promise<{ totalUsd: number; oldestMs: number | null }> {
		const row = await withDatabaseRetry(
			() =>
				this.adapter.get<{
					total: number | string | null;
					oldest: number | string | null;
				}>(
					`SELECT SUM(cost_usd) AS total, MIN(COALESCE(spend_recorded_at, timestamp + COALESCE(response_time_ms, 0))) AS oldest
					 FROM requests
					 WHERE api_key_id = ? AND requests.timestamp >= ? AND requests.timestamp <= ?
					 AND COALESCE(spend_recorded_at, timestamp + COALESCE(response_time_ms, 0)) > ?
					 AND COALESCE(spend_recorded_at, timestamp + COALESCE(response_time_ms, 0)) <= ?
					 AND COALESCE(spend_recorded_at, timestamp + COALESCE(response_time_ms, 0)) >= COALESCE((SELECT spend_reset_at FROM api_keys WHERE id = ?), 0) AND cost_usd IS NOT NULL`,
					[
						apiKeyId,
						sinceMs - MAX_COMPLETION_LAG_MS,
						nowMs,
						sinceMs,
						nowMs,
						apiKeyId,
					],
				),
			this.retryConfig,
			"getApiKeySpendSince",
		);

		// SUM() over no rows is SQL NULL, and PostgreSQL hands numerics back as
		// strings, so both values are coerced rather than trusted.
		const total = row?.total != null ? Number(row.total) : 0;
		const oldest = row?.oldest != null ? Number(row.oldest) : null;
		return {
			totalUsd: Number.isFinite(total) ? total : 0,
			oldestMs: oldest != null && Number.isFinite(oldest) ? oldest : null,
		};
	}

	async countActiveApiKeys(): Promise<number> {
		return withDatabaseRetry(
			() => this.apiKeys.countActive(),
			this.retryConfig,
			"countActiveApiKeys",
		);
	}

	async countAllApiKeys(): Promise<number> {
		return withDatabaseRetry(
			() => this.apiKeys.countAll(),
			this.retryConfig,
			"countAllApiKeys",
		);
	}

	/**
	 * Clear all API keys (for testing purposes)
	 */
	async clearApiKeys(): Promise<void> {
		await withDatabaseRetry(
			() => this.apiKeys.clearAll(),
			this.retryConfig,
			"clearApiKeys",
		);
	}

	/**
	 * Get the API key repository for direct access
	 */
	getApiKeyRepository(): ApiKeyRepository {
		return this.apiKeys;
	}

	/**
	 * Get the stats repository for consolidated stats access
	 */
	getStatsRepository(): StatsRepository {
		return this.stats;
	}

	// ── Combo operations delegated to repository ──────────────────────────────

	async createCombo(name: string, description?: string | null): Promise<Combo> {
		return this.combo.create(name, description);
	}

	async listCombos(): Promise<Combo[]> {
		return this.combo.findAll();
	}

	async getCombo(id: string): Promise<Combo | null> {
		return this.combo.findById(id);
	}

	async updateCombo(
		id: string,
		fields: Partial<{
			name: string;
			description: string | null;
			enabled: boolean;
		}>,
	): Promise<Combo> {
		return this.combo.update(id, fields);
	}

	async deleteCombo(id: string): Promise<void> {
		await this.combo.delete(id);
	}

	async addComboSlot(
		comboId: string,
		accountId: string,
		model: string,
		priority: number,
	): Promise<ComboSlot> {
		return this.combo.addSlot(comboId, accountId, model, priority);
	}

	async updateComboSlot(
		slotId: string,
		fields: Partial<{ model: string; priority: number; enabled: boolean }>,
	): Promise<ComboSlot> {
		return this.combo.updateSlot(slotId, fields);
	}

	/**
	 * Deletes a combo slot; resolves to the removed slot's account id, or null
	 * when no such slot existed.
	 */
	async removeComboSlot(slotId: string): Promise<string | null> {
		return this.combo.removeSlot(slotId);
	}

	async getComboSlots(comboId: string): Promise<ComboSlot[]> {
		return this.combo.getSlots(comboId);
	}

	async reorderComboSlots(comboId: string, slotIds: string[]): Promise<void> {
		await this.combo.reorderSlots(comboId, slotIds);
	}

	async setFamilyCombo(
		family: ComboFamily,
		comboId: string | null,
		enabled: boolean,
	): Promise<void> {
		await this.combo.setFamilyAssignment(family, comboId, enabled);
	}

	async getFamilyAssignments(): Promise<ComboFamilyAssignment[]> {
		return this.combo.getFamilyAssignments();
	}

	/**
	 * Per-(combo, original model, applied model, account) routing aggregates
	 * since `sinceMs` — powers the Combo Flow view (GET /api/combos/flow).
	 * Dialect-neutral SQL; see RequestRepository.getComboRoutingAggregates.
	 */
	async getComboRoutingAggregates(
		sinceMs: number,
	): Promise<ComboRoutingAggregateRow[]> {
		return this.requests.getComboRoutingAggregates(sinceMs);
	}

	/**
	 * Re-tags request history after a combo rename so the flow view's totals
	 * follow the combo. Resolves to the number of migrated rows.
	 */
	async updateComboTags(
		oldComboName: string,
		newComboName: string,
	): Promise<number> {
		return this.requests.updateComboTags(oldComboName, newComboName);
	}

	async getActiveComboForFamily(
		family: ComboFamily,
	): Promise<ComboWithSlots | null> {
		return this.combo.getActiveComboForFamily(family);
	}

	// ── Search provider operations delegated to repository ────────────────────
	// `getSearchProvider` / `listSearchProviders` return the masked
	// (API-facing) shape; the full model, plaintext key included, is only
	// reachable via `getSearchProviderRepository()` for proxy-side routing.

	/**
	 * Get the search provider repository for direct access. Holds plaintext
	 * API keys — never serialise its results onto an HTTP response.
	 */
	getSearchProviderRepository(): SearchProviderRepository {
		return this.searchProviders;
	}

	async createSearchProvider(
		input: SearchProviderInput,
	): Promise<SearchProviderPublic> {
		const created = await this.searchProviders.create(input);
		return toSearchProviderPublic(created);
	}

	async listSearchProviders(): Promise<SearchProviderPublic[]> {
		return this.searchProviders.findAllPublic();
	}

	async getSearchProvider(id: string): Promise<SearchProviderPublic | null> {
		return this.searchProviders.findByIdPublic(id);
	}

	async updateSearchProvider(
		id: string,
		fields: SearchProviderUpdate,
	): Promise<SearchProviderPublic> {
		const updated = await this.searchProviders.update(id, fields);
		return toSearchProviderPublic(updated);
	}

	/**
	 * Update, but only if the stored key is still `expectedApiKey` (null for
	 * "still no key"). Returns null when it moved — the caller re-reads and
	 * retries, so a tier derived from a stale key is never written.
	 */
	async updateSearchProviderExpectingKey(
		id: string,
		fields: SearchProviderUpdate,
		expectedApiKey: string | null,
	): Promise<SearchProviderPublic | null> {
		const updated = await this.searchProviders.updateExpectingKey(
			id,
			fields,
			expectedApiKey,
		);
		return updated ? toSearchProviderPublic(updated) : null;
	}

	/** @returns true if a row was deleted, false if the id didn't exist. */
	async deleteSearchProvider(id: string): Promise<boolean> {
		return this.searchProviders.delete(id);
	}

	/**
	 * Enable/disable every free-tier row (the "use free tier" toggle).
	 * @returns ids of the rows whose state changed.
	 */
	async setFreeSearchTiersEnabled(enabled: boolean): Promise<string[]> {
		return setFreeSearchTiersEnabled(this.searchProviders, enabled);
	}

	/** Enabled providers by priority ASC (proxy routing order). */
	async listActiveSearchProvidersByPriority(): Promise<SearchProviderPublic[]> {
		const providers = await this.searchProviders.listActiveByPriority();
		return providers.map(toSearchProviderPublic);
	}
}
