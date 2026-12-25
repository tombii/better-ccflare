import { Logger } from "@better-ccflare/logger";
import type { BunSqlAdapter } from "./adapters/bun-sql-adapter";
import {
	addTokenHarborToAllowedProviders,
	isTokenHarborCustomEndpoint,
} from "./tokenharbor-promotion";

const log = new Logger("DatabaseMigrations-PG");

/** Marker id for the one-time double-counted request-counter correction. */
const RECOUNT_ACCOUNT_REQUESTS_V1 = "recount_account_requests_v1";

/**
 * PostgreSQL SQLSTATE for duplicate_column. Bun's `Bun.SQL` PostgresError
 * surfaces the raw Postgres SQLSTATE code on `.code` (there is no separate
 * `sqlState` field, unlike the MySQL error class), so this is safe to match
 * directly rather than sniffing the error message.
 */
const PG_DUPLICATE_COLUMN = "42701";

/**
 * Check if a column exists in a PostgreSQL table using information_schema
 */
async function columnExists(
	adapter: BunSqlAdapter,
	table: string,
	column: string,
): Promise<boolean> {
	const result = await adapter.get<{ exists: number }>(
		`SELECT COUNT(*) as exists
		 FROM information_schema.columns
		 WHERE table_name = ? AND column_name = ?`,
		[table, column],
	);
	return (result?.exists ?? 0) > 0;
}

/**
 * Check if a table exists in PostgreSQL
 */
async function _tableExists(
	adapter: BunSqlAdapter,
	table: string,
): Promise<boolean> {
	const result = await adapter.get<{ exists: number }>(
		`SELECT COUNT(*) as exists
		 FROM information_schema.tables
		 WHERE table_name = ?`,
		[table],
	);
	return (result?.exists ?? 0) > 0;
}

/**
 * Get a column's data_type from information_schema (e.g. "integer", "bigint").
 * Returns null if the table/column doesn't exist yet.
 */
async function columnDataType(
	adapter: BunSqlAdapter,
	table: string,
	column: string,
): Promise<string | null> {
	const result = await adapter.get<{ data_type: string }>(
		`SELECT data_type
		 FROM information_schema.columns
		 WHERE table_name = ? AND column_name = ?`,
		[table, column],
	);
	return result?.data_type ?? null;
}

/**
 * Ensure the full schema exists for PostgreSQL
 */
export async function ensureSchemaPg(adapter: BunSqlAdapter): Promise<void> {
	// Create accounts table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS accounts (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			provider TEXT DEFAULT 'anthropic',
			api_key TEXT,
			refresh_token TEXT,
			access_token TEXT,
			expires_at BIGINT,
			created_at BIGINT NOT NULL,
			last_used BIGINT,
			request_count INTEGER DEFAULT 0,
			total_requests INTEGER DEFAULT 0,
			priority INTEGER DEFAULT 0,
			rate_limited_until BIGINT,
			session_start BIGINT,
			session_request_count INTEGER DEFAULT 0,
			paused INTEGER DEFAULT 0,
			rate_limit_reset BIGINT,
			rate_limit_reset_at BIGINT,
			rate_limit_status TEXT,
			rate_limit_remaining INTEGER,
			auto_fallback_enabled INTEGER DEFAULT 0,
			custom_endpoint TEXT,
			auto_refresh_enabled INTEGER DEFAULT 0,
			model_mappings TEXT,
			request_transformer TEXT,
			model_fallbacks TEXT,
			cross_region_mode TEXT DEFAULT 'geographic',
			auto_pause_on_overage_enabled INTEGER DEFAULT 0,
			peak_hours_pause_enabled INTEGER NOT NULL DEFAULT 0,
			night_window_enabled BOOLEAN NOT NULL DEFAULT false,
			usage_pause_five_hour_threshold INTEGER,
			usage_pause_weekly_threshold INTEGER,
			usage_pause_five_hour_enabled INTEGER NOT NULL DEFAULT 0,
			usage_pause_weekly_enabled INTEGER NOT NULL DEFAULT 0,
			pause_reason TEXT,
			requires_reauth INTEGER DEFAULT 0,
			billing_type TEXT DEFAULT NULL,
			refresh_token_issued_at BIGINT,
			last_manual_reauth_at BIGINT,
			rate_limited_reason TEXT,
			rate_limited_at BIGINT,
			consecutive_rate_limits INTEGER NOT NULL DEFAULT 0,
			plan_monthly_usd REAL
		)
	`);

	// Create requests table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS requests (
			id TEXT PRIMARY KEY,
			timestamp BIGINT NOT NULL,
			method TEXT NOT NULL,
			path TEXT NOT NULL,
			account_used TEXT,
			status_code INTEGER,
			success BOOLEAN,
			error_message TEXT,
			response_time_ms INTEGER,
			failover_attempts INTEGER DEFAULT 0,
			model TEXT,
			prompt_tokens INTEGER DEFAULT 0,
			completion_tokens INTEGER DEFAULT 0,
			total_tokens INTEGER DEFAULT 0,
			cost_usd REAL DEFAULT 0,
			output_tokens_per_second REAL,
			input_tokens INTEGER DEFAULT 0,
			cache_read_input_tokens INTEGER DEFAULT 0,
			cache_creation_input_tokens INTEGER DEFAULT 0,
			cache_creation_1h_input_tokens INTEGER,
			output_tokens INTEGER DEFAULT 0,
			agent_used TEXT,
			api_key_id TEXT,
			api_key_name TEXT,
			project TEXT,
			billing_type TEXT DEFAULT 'api',
			combo_name TEXT,
			original_model TEXT,
			applied_model TEXT,
			project_attribution_source TEXT,
			agent_attribution_source TEXT,
			stream_terminal_state TEXT,
			client_session_id TEXT,
			gateway_hint_request_class TEXT,
			gateway_hint_agent_type TEXT,
			gateway_hint_prev_tool_durations TEXT,
			gateway_hint_compaction TEXT,
			gateway_hint_context_compacted TEXT,
			provider_served TEXT,
			completion_tier TEXT,
			limit_model TEXT,
			spend_recorded_at BIGINT
		)
	`);

	// Create alerts table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS alerts (
			id TEXT PRIMARY KEY,
			timestamp BIGINT NOT NULL,
			type TEXT NOT NULL,
			severity TEXT NOT NULL,
			title TEXT NOT NULL,
			message TEXT NOT NULL,
			value DOUBLE PRECISION,
			threshold DOUBLE PRECISION,
			account TEXT,
			model TEXT,
			project TEXT,
			request_id TEXT,
			acknowledged INTEGER NOT NULL DEFAULT 0
		)
	`);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_alerts_timestamp ON alerts(timestamp DESC)`,
	);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_alerts_acknowledged ON alerts(acknowledged)`,
	);

	// Create request_payloads table
	//
	// `payload` holds the binary envelope (flags byte + zstd frame and/or
	// AES-GCM ciphertext) and is where every new row goes. `json` holds the
	// legacy text envelope (`zst:`/`enc:` + base64) written before the binary
	// format existed; it is NOT NULL because older databases were created
	// that way, and new rows leave it empty. Legacy rows age out through the
	// payload retention sweep, so no data migration is needed.
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS request_payloads (
			id TEXT PRIMARY KEY,
			json TEXT NOT NULL,
			payload BYTEA,
			timestamp BIGINT,
			FOREIGN KEY (id) REFERENCES requests(id) ON DELETE CASCADE
		)
	`);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_request_payloads_timestamp ON request_payloads(timestamp)`,
	);

	// Create oauth_sessions table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS oauth_sessions (
			id TEXT PRIMARY KEY,
			account_name TEXT NOT NULL,
			account_id TEXT,
			verifier TEXT NOT NULL,
			mode TEXT NOT NULL,
			custom_endpoint TEXT,
			priority INTEGER NOT NULL DEFAULT 0,
			created_at BIGINT NOT NULL,
			expires_at BIGINT NOT NULL
		)
	`);

	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_oauth_sessions_expires ON oauth_sessions(expires_at)`,
	);

	// Create agent_preferences table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS agent_preferences (
			agent_id TEXT PRIMARY KEY,
			model TEXT NOT NULL,
			updated_at BIGINT NOT NULL
		)
	`);

	// Create api_keys table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS api_keys (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			hashed_key TEXT NOT NULL UNIQUE,
			prefix_last_8 TEXT NOT NULL,
			created_at BIGINT NOT NULL,
			last_used BIGINT,
			usage_count INTEGER DEFAULT 0,
			is_active INTEGER DEFAULT 1,
			role TEXT NOT NULL DEFAULT 'api-only',
			allowed_accounts TEXT,
			allowed_models TEXT,
			allowed_providers TEXT,
			limit_usd REAL,
			limit_window TEXT,
			limit_enforce TEXT,
   limit_window_mode TEXT NOT NULL DEFAULT 'calendar' CHECK (limit_window_mode IN ('calendar', 'rolling')),
   family_combo_overrides TEXT,
   spend_reset_at BIGINT,
   spend_reset_by TEXT
		)
	`);

	// Multi-window limits are available on fresh installations before upgrades.
	await adapter.unsafe(`CREATE TABLE IF NOT EXISTS api_key_limits (
  id TEXT PRIMARY KEY,
  api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  scope_model TEXT,
  "window" TEXT NOT NULL CHECK ("window" IN ('hour','day','week','month')),
  limit_usd REAL NOT NULL CHECK (limit_usd > 0),
  enforce TEXT NOT NULL CHECK (enforce IN ('block','warn')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (api_key_id, scope_model, "window")
 )`);
	await adapter.unsafe(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_api_key_limits_scope ON api_key_limits(api_key_id, (COALESCE(scope_model, '')), "window")`,
	);

	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_api_keys_hashed_key ON api_keys(hashed_key)`,
	);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active)`,
	);

	// Create model_translations table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS model_translations (
			id TEXT PRIMARY KEY,
			client_name TEXT NOT NULL,
			bedrock_model_id TEXT NOT NULL,
			is_default INTEGER DEFAULT 1,
			auto_discovered INTEGER DEFAULT 0,
			created_at BIGINT NOT NULL,
			updated_at BIGINT NOT NULL
		)
	`);

	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_model_translations_client_name ON model_translations(client_name)`,
	);
	await adapter.unsafe(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_model_translations_unique ON model_translations(client_name, bedrock_model_id)`,
	);

	// Create combos table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS combos (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			description TEXT,
			enabled INTEGER DEFAULT 1,
			created_at BIGINT NOT NULL,
			updated_at BIGINT NOT NULL
		)
	`);

	// Create combo_slots table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS combo_slots (
			id TEXT PRIMARY KEY,
			combo_id TEXT NOT NULL,
			account_id TEXT NOT NULL,
			model TEXT NOT NULL,
			priority INTEGER NOT NULL,
			enabled INTEGER DEFAULT 1,
			FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE CASCADE,
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_combo_slots_combo_id ON combo_slots(combo_id, priority)`,
	);
	await adapter.unsafe(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_combo_slots_unique ON combo_slots(combo_id, account_id, model)`,
	);

	// Create combo_family_assignments table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS combo_family_assignments (
			family TEXT PRIMARY KEY,
			combo_id TEXT,
			enabled INTEGER DEFAULT 0,
			FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE SET NULL
		)
	`);

	// Seed canonical families
	await adapter.unsafe(`
		INSERT INTO combo_family_assignments (family, combo_id, enabled)
		VALUES ('fable', NULL, 0), ('opus', NULL, 0), ('sonnet', NULL, 0), ('haiku', NULL, 0)
		ON CONFLICT (family) DO NOTHING
	`);

	// Create strategies table
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS strategies (
			name TEXT PRIMARY KEY,
			config TEXT NOT NULL,
			updated_at BIGINT NOT NULL
		)
	`);

	// Create usage_snapshots table (see SQLite migration for rationale).
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS usage_snapshots (
			account_id TEXT NOT NULL,
			timestamp BIGINT NOT NULL,
			window_key TEXT NOT NULL,
			utilization DOUBLE PRECISION NOT NULL,
			resets_at BIGINT
		)
	`);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_usage_snapshots_acct_win_time ON usage_snapshots(account_id, window_key, timestamp DESC)`,
	);
	// Secondary index on timestamp alone for retention pruning (see SQLite migration).
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_usage_snapshots_ts ON usage_snapshots(timestamp)`,
	);

	// Create instance_heartbeats table: per-process heartbeat for the
	// multi-instance guard (see packages/database/src/multi-instance-guard.ts
	// and tombii/better-ccflare#351). Each instance writes one row and
	// refreshes `last_heartbeat` on a tick. Rows older than the expiry
	// window are treated as dead predecessors so a crash never blocks a
	// legitimate restart.
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS instance_heartbeats (
			instance_id TEXT PRIMARY KEY,
			hostname TEXT NOT NULL,
			pid INTEGER NOT NULL,
			started_at BIGINT NOT NULL,
			last_heartbeat BIGINT NOT NULL,
			node_version TEXT NOT NULL,
			db_dialect TEXT NOT NULL
		)
	`);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_instance_heartbeats_last_heartbeat ON instance_heartbeats(last_heartbeat)`,
	);

	// Create search_providers table (see SQLite migration for rationale).
	await createSearchProvidersTablePg(adapter);

	// Create web_tool_calls table (see SQLite migration for rationale).
	await createWebToolCallsTablePg(adapter);

	// Applied one-time data migrations, so they run exactly once per database.
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			id TEXT PRIMARY KEY,
			applied_at BIGINT NOT NULL
		)
	`);

	log.info("PostgreSQL schema ensured");
}

/**
 * Create the `search_providers` table and its indexes. Shared by
 * `ensureSchemaPg()` (fresh DBs) and `runMigrationsPg()` (upgrades).
 */
async function createSearchProvidersTablePg(
	adapter: BunSqlAdapter,
): Promise<void> {
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS search_providers (
			id TEXT PRIMARY KEY,
			provider TEXT NOT NULL,
			label TEXT NOT NULL,
			api_key TEXT,
			priority INTEGER NOT NULL DEFAULT 0,
			enabled INTEGER NOT NULL DEFAULT 1,
			max_results INTEGER NOT NULL DEFAULT 10,
			extra_config TEXT,
			tier TEXT NOT NULL DEFAULT 'paid',
			status TEXT NOT NULL DEFAULT 'unknown',
			status_message TEXT,
			status_checked_at BIGINT,
			cooldown_until BIGINT,
			created_at BIGINT NOT NULL,
			updated_at BIGINT NOT NULL
		)
	`);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_search_providers_priority ON search_providers(priority)`,
	);
	await adapter.unsafe(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_search_providers_label ON search_providers(label)`,
	);
}

/**
 * Create the `web_tool_calls` table and its indexes. Shared by
 * `ensureSchemaPg()` (fresh DBs) and `runMigrationsPg()` (upgrades).
 * `status` semantics match the SQLite migration's doc comment.
 */
async function createWebToolCallsTablePg(
	adapter: BunSqlAdapter,
): Promise<void> {
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS web_tool_calls (
			id TEXT PRIMARY KEY,
			timestamp BIGINT NOT NULL,
			tool TEXT NOT NULL,
			provider_id TEXT,
			provider_kind TEXT,
			account_id TEXT,
			project TEXT,
			query_text TEXT,
			query_chars BIGINT NOT NULL,
			result_count BIGINT,
			latency_ms BIGINT NOT NULL,
			status TEXT NOT NULL,
			error_code TEXT,
			estimated_cost_usd DOUBLE PRECISION
		)
	`);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_web_tool_calls_timestamp ON web_tool_calls(timestamp DESC)`,
	);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_web_tool_calls_kind_timestamp ON web_tool_calls(provider_kind, timestamp DESC)`,
	);
}

/**
 * A column to add to an existing table, expressed as an ALTER TABLE
 * definition (used by the ADD COLUMN backfill loop in runMigrationsPg).
 */
interface ColumnToAdd {
	table: string;
	column: string;
	definition: string;
}

/**
 * Run a single ADD COLUMN migration, tolerating only the expected
 * concurrent-instance race (another process winning the race to add the
 * same column, surfaced as SQLSTATE 42701 duplicate_column). Any other
 * failure (permissions, lock timeout, etc) is rethrown so startup aborts
 * loudly instead of silently continuing with a missing column that later
 * writes (e.g. RequestRepository) would fail against on every request.
 *
 * Exported for testing.
 */
export async function addColumnTolerant(
	adapter: BunSqlAdapter,
	col: ColumnToAdd,
): Promise<void> {
	try {
		await adapter.unsafe(col.definition);
		log.info(`Added column ${col.table}.${col.column}`);
	} catch (error) {
		const code = (error as { code?: string } | undefined)?.code;
		if (code !== PG_DUPLICATE_COLUMN) {
			// Not the known duplicate-column race: a genuine failure
			// (permissions, lock timeout, etc). Don't swallow it, a
			// missing column here means unconditional inserts against
			// it (e.g. RequestRepository) will fail on every write.
			throw error;
		}
		// Another instance won the race to add this column concurrently.
		// Re-verify it actually landed before treating this as a no-op.
		const nowExists = await columnExists(adapter, col.table, col.column);
		if (!nowExists) {
			throw error;
		}
		log.info(
			`Column ${col.table}.${col.column} already added by a concurrent migration`,
		);
	}
}

/**
 * Collapse duplicate `(name, provider, COALESCE(custom_endpoint,''))` rows in
 * the PostgreSQL `accounts` table into a single survivor per tuple, while
 * preserving as much working account state as possible. Mirrors the SQLite
 * helper `collapseAccountDuplicatesPreservingState` in semantics; differs
 * only in (a) using PostgreSQL's `ctid` as the row-ordering tiebreak
 * (PG's analogue of SQLite's `rowid`) and (b) using the async adapter API.
 *
 * Survivor selection (deterministic, stable across rows):
 *   1. Most recent `last_used`.
 *   2. Most recent `refresh_token_issued_at`.
 *   3. Most recent `created_at`.
 *   4. Smallest `ctid` (final tiebreak — older insert wins on full ties).
 *
 * State that is merged into the survivor before the discarded rows are
 * deleted (see SQLite helper for the full rationale and column-by-column
 * rules). Dependent rows are repointed at the survivor's id before the
 * account row is removed: `combo_slots.account_id`, `requests.account_used`,
 * `usage_snapshots.account_id`. `combo_slots.account_id` has a real
 * `ON DELETE CASCADE` FK, so without this repointing we would silently
 * delete combo configurations. `requests.account_used` and
 * `usage_snapshots.account_id` are plain TEXT columns with no FK, so
 * without this repointing the request history would orphan.
 *
 * Idempotent — a no-op on already-deduped accounts.
 */
/**
 * Duplicate-group scope for the survivor merge below. PostgreSQL permits a
 * numbered parameter to be referenced repeatedly, so the whole statement reuses
 * $5/$6/$7 for (name, provider, endpoint) rather than re-binding them per
 * column.
 */
const PG_GROUP_SCOPE = `WHERE name = $5 AND provider = $6
	                          AND COALESCE(custom_endpoint, '') = $7`;

/**
 * Freshest non-NULL value of `col` across the duplicate group, using the same
 * ordering that selects the credential set: newest refresh token first, then
 * newest row. `col` is an internal literal, never user input.
 */
function pgFreshest(col: string): string {
	return `(SELECT ${col} FROM accounts ${PG_GROUP_SCOPE} AND ${col} IS NOT NULL
		    ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, created_at DESC
		    LIMIT 1)`;
}

export interface PgCollapseResult {
	/** Duplicate `accounts` rows that were removed. */
	deletedAccounts: number;
	/** `requests` rows repointed to the surviving account id. */
	repointedRequests: number;
	/** `combo_slots` rows repointed to the surviving account id. */
	repointedComboSlots: number;
	/** `usage_snapshots` rows repointed to the surviving account id. */
	repointedUsageSnapshots: number;
}

async function collapseAccountDuplicatesPreservingStatePg(
	adapter: BunSqlAdapter,
): Promise<PgCollapseResult> {
	// Find every tuple with > 1 row. COALESCE(custom_endpoint,'') is the
	// canonical form of the future UNIQUE index, matching the SQLite path.
	// adapter.get returns one row; we need all groups — use unsafe.
	const groups = (await adapter.unsafe(
		`SELECT name, provider, COALESCE(custom_endpoint, '') AS ep
		 FROM accounts
		 GROUP BY name, provider, COALESCE(custom_endpoint, '')
		 HAVING COUNT(*) > 1`,
	)) as Array<{ name: string; provider: string; ep: string }>;
	if (groups.length === 0) {
		return {
			deletedAccounts: 0,
			repointedRequests: 0,
			repointedComboSlots: 0,
			repointedUsageSnapshots: 0,
		};
	}

	let totalDeleted = 0;
	let totalRepointedSlots = 0;
	let totalRepointedRequests = 0;
	let totalRepointedSnapshots = 0;

	for (const grp of groups) {
		// Pick the survivor per tuple group.
		const survivorRows = (await adapter.unsafe(
			`SELECT id FROM accounts
			 WHERE name = $1 AND provider = $2 AND COALESCE(custom_endpoint, '') = $3
			 ORDER BY
			   COALESCE(last_used, 0) DESC,
			   COALESCE(refresh_token_issued_at, 0) DESC,
			   created_at DESC,
			   ctid::text ASC
			 LIMIT 1`,
			[grp.name, grp.provider, grp.ep],
		)) as Array<{ id: string }>;
		const survivor = survivorRows[0];
		if (!survivor) {
			continue;
		}

		// Pull discarded ids for this tuple group.
		const discardedRows = (await adapter.unsafe(
			`SELECT id FROM accounts
			 WHERE name = $1 AND provider = $2 AND COALESCE(custom_endpoint, '') = $3
			   AND id <> $4`,
			[grp.name, grp.provider, grp.ep, survivor.id],
		)) as Array<{ id: string }>;
		const discardedIds = discardedRows.map((r) => r.id);

		// Best (most-recently-issued) credentials from any row in the group.
		const mergedRows = (await adapter.unsafe(
			`SELECT
			   (SELECT refresh_token FROM accounts
			    WHERE name = $1 AND provider = $2 AND COALESCE(custom_endpoint, '') = $3
			      AND refresh_token IS NOT NULL AND refresh_token <> ''
			    ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, ctid::text ASC
			    LIMIT 1) AS merged_refresh_token,
			   (SELECT access_token FROM accounts
			    WHERE name = $1 AND provider = $2 AND COALESCE(custom_endpoint, '') = $3
			      AND access_token IS NOT NULL AND access_token <> ''
			    ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, ctid::text ASC
			    LIMIT 1) AS merged_access_token,
			   (SELECT expires_at FROM accounts
			    WHERE name = $1 AND provider = $2 AND COALESCE(custom_endpoint, '') = $3
			      AND expires_at IS NOT NULL
			    ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, ctid::text ASC
			    LIMIT 1) AS merged_expires_at,
			   (SELECT api_key FROM accounts
			    WHERE name = $1 AND provider = $2 AND COALESCE(custom_endpoint, '') = $3
			      AND api_key IS NOT NULL AND api_key <> ''
			    ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, created_at DESC, ctid::text ASC
			    LIMIT 1) AS merged_api_key,
			   -- Read from the SAME freshest row as the three token fields
			   -- above, using the identical ordering, so the survivor's
			   -- issued-at always describes the tokens it actually holds.
			   (SELECT refresh_token_issued_at FROM accounts
			    WHERE name = $1 AND provider = $2 AND COALESCE(custom_endpoint, '') = $3
			      AND refresh_token IS NOT NULL AND refresh_token <> ''
			    ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, ctid::text ASC
			    LIMIT 1) AS merged_refresh_token_issued_at`,
			[grp.name, grp.provider, grp.ep],
		)) as Array<{
			merged_refresh_token: string | null;
			merged_access_token: string | null;
			merged_expires_at: string | null;
			merged_api_key: string | null;
			merged_refresh_token_issued_at: string | null;
		}>;
		const merged = mergedRows[0] ?? {
			merged_refresh_token: null,
			merged_access_token: null,
			merged_expires_at: null,
			merged_api_key: null,
			merged_refresh_token_issued_at: null,
		};

		// Merge aggregates into the survivor. Parameter slots $1..$4 carry
		// the credential pre-fills; $5..$34 are the per-aggregate (group
		// triple + max/min/sum) lookups (10 aggregates × 3 group keys);
		// $35 is the survivor id.
		await adapter.unsafe(
			// Must stay behaviourally identical to the SQLite merge in
			// migrations.ts — same column set, same rule per column. This is the
			// path that runs against PostgreSQL deployments, so a column merged
			// there and missed here loses real account state on upgrade.
			//
			//   MAX      — cooldown timestamps/counters (a collapse must never
			//              shorten a cooldown) and the 0/1 flag columns.
			//   MIN      — created_at (oldest birth), rate_limit_remaining (most
			//              conservative estimate of what is left).
			//   SUM      — lifetime counters, so history survives. session_request_count
			//              is the exception: it counts one session, so the survivor
			//              takes the count from the row owning the latest session_start.
			//   COALESCE — survivor's own value, else the freshest non-NULL in
			//              the group (credentials and config columns).
			//
			// The flag columns are INTEGER, not BOOLEAN: 0 is a legitimate value,
			// not "unset". MAX is therefore the deliberate policy "enabled on any
			// duplicate wins", matching paused/requires_reauth.
			//
			// Not merged: id (survivor keeps its own; dependents are repointed),
			// and name/provider/custom_endpoint, which are the dedup key and are
			// identical across the group by construction.
			//
			// PostgreSQL allows a numbered parameter to be referenced more than
			// once, so the group key is just $5/$6/$7 throughout instead of the
			// 30 repeated bindings this previously carried — adding columns to a
			// positional list that long is how a binding silently shifts.
			`UPDATE accounts SET
			   refresh_token = $1,
			   access_token = $2,
			   expires_at = $3::BIGINT,
			   api_key = COALESCE(api_key, $4),
			   -- Must come from the SAME row as refresh_token/access_token/
			   -- expires_at above (all four are read from the single freshest
			   -- row), not recomputed as MAX across the group. Taking the group
			   -- MAX independently can pair row A's tokens with row B's newer
			   -- issued-at, so the stored "when were these tokens issued" no
			   -- longer describes the tokens actually held — which silently
			   -- misleads anything reasoning about token freshness. The SQLite
			   -- path already sources it from the merged row; this matches it.
			   refresh_token_issued_at = $9::BIGINT,
			   last_used = (SELECT MAX(COALESCE(last_used, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   created_at = (SELECT MIN(created_at) FROM accounts ${PG_GROUP_SCOPE}),
			   request_count = (SELECT SUM(COALESCE(request_count, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   total_requests = (SELECT SUM(COALESCE(total_requests, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   session_request_count = (SELECT COALESCE(session_request_count, 0) FROM accounts ${PG_GROUP_SCOPE}
			                            ORDER BY COALESCE(session_start, 0) DESC, created_at DESC LIMIT 1),
			   priority = (SELECT MAX(COALESCE(priority, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   consecutive_rate_limits = (SELECT MAX(COALESCE(consecutive_rate_limits, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   paused = (SELECT MAX(COALESCE(paused, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   requires_reauth = (SELECT MAX(COALESCE(requires_reauth, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   rate_limited_until = (SELECT MAX(COALESCE(rate_limited_until, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   session_start = (SELECT MAX(COALESCE(session_start, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   rate_limit_reset = (SELECT MAX(COALESCE(rate_limit_reset, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   rate_limited_at = (SELECT MAX(COALESCE(rate_limited_at, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   auto_fallback_enabled = (SELECT MAX(COALESCE(auto_fallback_enabled, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   auto_refresh_enabled = (SELECT MAX(COALESCE(auto_refresh_enabled, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   auto_pause_on_overage_enabled = (SELECT MAX(COALESCE(auto_pause_on_overage_enabled, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   peak_hours_pause_enabled = (SELECT MAX(COALESCE(peak_hours_pause_enabled, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   rate_limit_remaining = (SELECT MIN(rate_limit_remaining) FROM accounts ${PG_GROUP_SCOPE} AND rate_limit_remaining IS NOT NULL),
			   rate_limit_status = COALESCE(rate_limit_status, ${pgFreshest("rate_limit_status")}),
			   pause_reason = COALESCE(pause_reason, ${pgFreshest("pause_reason")}),
			   rate_limited_reason = COALESCE(rate_limited_reason, ${pgFreshest("rate_limited_reason")}),
			   model_mappings = COALESCE(model_mappings, ${pgFreshest("model_mappings")}),
			   request_transformer = COALESCE(request_transformer, ${pgFreshest("request_transformer")}),
			   model_fallbacks = COALESCE(model_fallbacks, ${pgFreshest("model_fallbacks")}),
			   cross_region_mode = COALESCE(cross_region_mode, ${pgFreshest("cross_region_mode")}),
			   usage_pause_five_hour_threshold = COALESCE(usage_pause_five_hour_threshold, ${pgFreshest("usage_pause_five_hour_threshold")}),
			   usage_pause_weekly_threshold = COALESCE(usage_pause_weekly_threshold, ${pgFreshest("usage_pause_weekly_threshold")}),
			   usage_pause_five_hour_enabled = (SELECT MAX(COALESCE(usage_pause_five_hour_enabled, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   usage_pause_weekly_enabled = (SELECT MAX(COALESCE(usage_pause_weekly_enabled, 0)) FROM accounts ${PG_GROUP_SCOPE}),
			   billing_type = COALESCE(billing_type, ${pgFreshest("billing_type")})
			 WHERE id = $8`,
			[
				merged.merged_refresh_token, // $1
				merged.merged_access_token, // $2
				merged.merged_expires_at, // $3
				merged.merged_api_key, // $4
				grp.name, // $5
				grp.provider, // $6
				grp.ep, // $7
				survivor.id, // $8
				merged.merged_refresh_token_issued_at, // $9
			],
		);

		if (discardedIds.length > 0) {
			// For the repointing UPDATEs the survivor id is $1 and the
			// discarded ids fill $2..$N. Build the IN-list placeholder
			// list once and reuse it across all three repoint targets.
			const idListPlaceholders = discardedIds
				.map((_, i) => `$${i + 2}`)
				.join(",");
			const repointSlots = await adapter.runWithChanges(
				`UPDATE combo_slots SET account_id = $1 WHERE account_id IN (${idListPlaceholders})`,
				[survivor.id, ...discardedIds],
			);
			const repointRequests = await adapter.runWithChanges(
				`UPDATE requests SET account_used = $1 WHERE account_used IN (${idListPlaceholders})`,
				[survivor.id, ...discardedIds],
			);
			const repointSnapshots = await adapter.runWithChanges(
				`UPDATE usage_snapshots SET account_id = $1 WHERE account_id IN (${idListPlaceholders})`,
				[survivor.id, ...discardedIds],
			);

			const idPlaceholders = discardedIds.map((_, i) => `$${i + 1}`).join(",");
			const deleted = await adapter.runWithChanges(
				`DELETE FROM accounts WHERE id IN (${idPlaceholders})`,
				discardedIds,
			);

			totalDeleted += deleted;
			totalRepointedSlots += repointSlots;
			totalRepointedRequests += repointRequests;
			totalRepointedSnapshots += repointSnapshots;
		}
	}

	if (totalDeleted > 0) {
		log.warn(
			`Collapsed ${totalDeleted} duplicate account row(s) across ${groups.length} ` +
				`(name, provider, COALESCE(custom_endpoint,'')) tuple group(s) before creating ` +
				`UNIQUE index. Each group kept the row with the freshest credentials ` +
				`(most recent last_used → refresh_token_issued_at → created_at → smallest ctid) ` +
				`and merged request counts / priority / paused state from the rest. ` +
				`Repointed ${totalRepointedSlots} combo slot(s), ${totalRepointedRequests} ` +
				`request-history row(s), and ${totalRepointedSnapshots} usage-snapshot row(s) ` +
				`to the surviving account ids.`,
		);
	}

	return {
		deletedAccounts: totalDeleted,
		repointedRequests: totalRepointedRequests,
		repointedComboSlots: totalRepointedSlots,
		repointedUsageSnapshots: totalRepointedSnapshots,
	};
}

// ---------------------------------------------------------------------------
// Post-migration statistics maintenance (ANALYZE / VACUUM ANALYZE)
// ---------------------------------------------------------------------------

/**
 * Minimum number of rows a table must have had changed by a migration run
 * before its planner statistics are refreshed.
 *
 * The floor is deliberately low (one row): the point of the guard is to skip
 * maintenance for a migration that did NO work — a fresh install, or a restart
 * where every backfill matched zero rows. A run that changed even one row did
 * real work that the planner's statistics no longer describe (row counts feed
 * the planner directly, and a single increment is enough to shift a table
 * across a plan boundary).
 */
export const PG_ANALYZE_MIN_CHANGED_ROWS = 1;

/**
 * Tables whose planner statistics are refreshed after a migration rewrote
 * them.
 *
 * `requests` is in the set but is NEVER analyzed unconditionally: it is the
 * highest-volume table and its statistics are autovacuum's job. It only
 * appears here when the dedup collapse actually rewrote request rows.
 */
const PG_ANALYZE_TABLES: ReadonlySet<string> = new Set([
	"accounts",
	"request_payloads",
	"requests",
]);

/**
 * Tables that may be VACUUMed when rows were deleted from them.
 *
 * VACUUM takes an ACCESS EXCLUSIVE lock, so it is restricted to the small
 * `accounts` table. The high-volume `requests` table only ever gets a plain
 * ANALYZE (ShareUpdateExclusiveLock — reads and writes keep working).
 */
const PG_VACUUM_ELIGIBLE_TABLES: ReadonlySet<string> = new Set(["accounts"]);

/**
 * How long the post-migration maintenance statements may wait for a lock.
 * Bounds how long a startup can be blocked by a busy server.
 */
const PG_MAINTENANCE_LOCK_TIMEOUT = "10s";

/**
 * How long a single post-migration maintenance statement may run. Lifted
 * above the pool's request-path statement_timeout (~7s) so a statistics
 * refresh on a large table is not cancelled halfway, but still bounded.
 */
const PG_MAINTENANCE_STATEMENT_TIMEOUT = "120s";

/**
 * Per-table record of the rows a migration run actually rewrote.
 *
 * The distinction this type exists for is "this migration touched this
 * table" versus "this migration *might* touch this table": only the former
 * justifies the cost of refreshing planner statistics afterwards. Every
 * count is the number of rows the statement REALLY changed (PostgreSQL
 * reports it), not the number of rows the statement could have matched.
 */
export class PgTableWorkTracker {
	private readonly changedRows = new Map<string, number>();
	private readonly deletedRows = new Map<string, number>();

	/** Record `rows` rows written (inserted or updated) in `table`. */
	recordChanged(table: string, rows: number): void {
		if (!Number.isFinite(rows) || rows <= 0) return;
		this.changedRows.set(table, (this.changedRows.get(table) ?? 0) + rows);
	}

	/** Record `rows` rows removed from `table`. */
	recordDeleted(table: string, rows: number): void {
		if (!Number.isFinite(rows) || rows <= 0) return;
		this.deletedRows.set(table, (this.deletedRows.get(table) ?? 0) + rows);
		this.recordChanged(table, rows);
	}

	/** Rows written in `table` during this run. */
	changed(table: string): number {
		return this.changedRows.get(table) ?? 0;
	}

	/** Rows removed from `table` during this run. */
	deleted(table: string): number {
		return this.deletedRows.get(table) ?? 0;
	}

	/** Tables with at least one changed row, in a stable (sorted) order. */
	changedTables(): string[] {
		return [...this.changedRows.keys()].sort();
	}
}

/**
 * The bulk backfills of `runMigrationsPg`, extracted so the work they do can
 * be measured and the planner statistics refreshed afterwards.
 *
 * Each statement reports the number of rows it REALLY changed, and that
 * count is what decides whether the table gets an ANALYZE later. On a
 * database where every backfill matches zero rows (the common case: a
 * restart of an already-migrated install) nothing is recorded and no
 * statistics maintenance runs at all.
 */
export async function runPgUsageBackfills(
	adapter: BunSqlAdapter,
	work: PgTableWorkTracker,
	options: { fiveHourFlagIsNew: boolean; weeklyFlagIsNew: boolean },
): Promise<void> {
	// A usage-pause threshold written before the enabled flags existed was in
	// force by virtue of being set at all; keep it that way (mirrors SQLite).
	// Guarded on the flags being new: from then on, `enabled = 0` with a
	// percentage still stored is a deliberate "off", not a row to repair.
	if (options.fiveHourFlagIsNew) {
		const changed = await adapter.runWithChanges(
			`UPDATE accounts
			 SET usage_pause_five_hour_enabled = 1
			 WHERE usage_pause_five_hour_threshold IS NOT NULL`,
		);
		work.recordChanged("accounts", changed);
	}
	if (options.weeklyFlagIsNew) {
		const changed = await adapter.runWithChanges(
			`UPDATE accounts
			 SET usage_pause_weekly_enabled = 1
			 WHERE usage_pause_weekly_threshold IS NOT NULL`,
		);
		work.recordChanged("accounts", changed);
	}

	// Backfill pause_reason for existing paused accounts (mirrors SQLite migration)
	const pauseReasonRows = await adapter.runWithChanges(
		`UPDATE accounts
		 SET pause_reason = 'manual'
		 WHERE COALESCE(paused, 0) = 1 AND pause_reason IS NULL`,
	);
	work.recordChanged("accounts", pauseReasonRows);

	// Backfill request_payloads.timestamp from requests table
	const payloadRows = await adapter.runWithChanges(
		`UPDATE request_payloads rp
		 SET timestamp = r.timestamp
		 FROM requests r
		 WHERE r.id = rp.id AND rp.timestamp IS NULL`,
	);
	work.recordChanged("request_payloads", payloadRows);
}

/**
 * Refresh the planner statistics of the tables a migration run actually
 * rewrote.
 *
 * `ANALYZE` takes a ShareUpdateExclusiveLock — brief, and it does not block
 * reads or writes. `VACUUM (ANALYZE)` is heavier (it rewrites the table and
 * takes an ACCESS EXCLUSIVE lock), so it is only used for the small
 * `accounts` table and only when rows were actually DELETED from it.
 *
 * Both run on one connection reserved from the pool so that the
 * `lock_timeout` set here applies to the statement that follows it (the pool
 * is multi-connection, so a `SET` issued on its own would be a no-op for the
 * next statement). The timeout bounds how long startup can be blocked
 * waiting for a lock; a timeout is a warning, never a crash.
 */
export async function analyzeRewrittenTablesPg(
	adapter: BunSqlAdapter,
	work: PgTableWorkTracker,
): Promise<void> {
	const tables = work
		.changedTables()
		.filter(
			(table) =>
				PG_ANALYZE_TABLES.has(table) &&
				work.changed(table) >= PG_ANALYZE_MIN_CHANGED_ROWS,
		);
	if (tables.length === 0) {
		return;
	}

	let conn: { unsafe(q: string): Promise<unknown>; release(): unknown };
	try {
		conn = await adapter.getSQL().reserve();
	} catch (error) {
		log.warn(
			`Skipping post-migration ANALYZE (no dedicated connection): ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}

	const analyzed: string[] = [];
	const vacuumed: string[] = [];
	let previousTimeout: string | null = null;
	try {
		// Bound the lock WAIT so a busy server cannot stall startup. ANALYZE
		// needs a ShareUpdateExclusiveLock, which autovacuum can hold for a
		// while on a big table; VACUUM needs an ACCESS EXCLUSIVE lock.
		await conn.unsafe(`SET lock_timeout = '${PG_MAINTENANCE_LOCK_TIMEOUT}'`);
		// The pool's server-side statement_timeout (~7s) is tuned for the
		// request path and would cancel a statistics refresh on a large table.
		// Lift it to a bounded value for these statements only — bounded, not
		// unlimited, so a pathological table cannot stall startup forever.
		//
		// The previous value is captured and restored explicitly rather than
		// with RESET: the pool sets statement_timeout per connection at
		// connect time, so RESET would restore the SERVER default (no timeout)
		// and leave this pooled connection unprotected for whoever uses it next.
		const shown = await conn
			.unsafe("SHOW statement_timeout")
			.then((rows) => {
				const row = (rows as Array<Record<string, unknown>> | undefined)?.[0];
				const value = row?.statement_timeout;
				return typeof value === "string" ? value : null;
			})
			.catch(() => null);
		previousTimeout = shown;
		await conn.unsafe(
			`SET statement_timeout = '${PG_MAINTENANCE_STATEMENT_TIMEOUT}'`,
		);
		for (const table of tables) {
			const deleted = work.deleted(table);
			if (deleted > 0 && PG_VACUUM_ELIGIBLE_TABLES.has(table)) {
				// VACUUM cannot run inside a transaction block. runMigrationsPg is
				// not wrapped in one, and this statement is issued on its own
				// (autocommit) connection.
				try {
					await conn.unsafe(`VACUUM (ANALYZE) ${table}`);
					vacuumed.push(table);
				} catch (error) {
					log.warn(
						`VACUUM (ANALYZE) ${table} failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				continue;
			}
			try {
				await conn.unsafe(`ANALYZE ${table}`);
				analyzed.push(table);
			} catch (error) {
				log.warn(
					`ANALYZE ${table} failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	} finally {
		try {
			await conn.unsafe("RESET lock_timeout");
			// Put the connection's own statement_timeout back (the value the
			// pool configured for it), not the server default.
			await conn.unsafe(
				previousTimeout
					? `SET statement_timeout = '${previousTimeout}'`
					: "RESET statement_timeout",
			);
		} catch {
			// Best effort: the connection is released regardless.
		}
		try {
			await conn.release();
		} catch {
			// Nothing useful to do if the pool refuses the release.
		}
	}

	if (analyzed.length > 0 || vacuumed.length > 0) {
		const parts: string[] = [];
		if (analyzed.length > 0) parts.push(`ANALYZE ${analyzed.join(", ")}`);
		if (vacuumed.length > 0)
			parts.push(`VACUUM (ANALYZE) ${vacuumed.join(", ")}`);
		log.info(`Post-migration statistics refresh: ${parts.join("; ")}`);
	}
}

/**
 * Indexes on `requests` added by this migration, built CONCURRENTLY.
 *
 * DIALECT DIFFERENCE vs SQLite for idx_requests_err_ts_cov: the SQLite variant
 * carries error_message as a trailing key column so the grouping is
 * index-only. PostgreSQL btree entries are capped at roughly 2.7KB, and
 * INCLUDE columns share that limit, so an oversized error_message (stack
 * traces, upstream bodies) would make INSERT/UPDATE on requests FAIL, and an
 * existing oversized row would make the build fail. error_message is therefore
 * referenced only in the partial predicate (the index still holds just the
 * error rows); the message itself is read from the heap.
 *
 * DELIBERATELY NO client_session index on PostgreSQL (SQLite has one). The
 * client_session_id column is client-controlled (taken from the request body's
 * metadata.user_id) and uncapped TEXT. As a btree key, a value over ~2.7KB
 * would make INSERTs on requests fail. On PostgreSQL the sessions lookup
 * therefore stays an unindexed scan, as it was before. A future fix would need
 * either a length cap at ingestion, or an expression index on
 * left(client_session_id, N) together with a matching query predicate.
 */
export const NEW_REQUEST_INDEXES_PG: ReadonlyArray<{
	name: string;
	sql: string;
}> = [
	{
		// Partial index for the Errors tab grouping (getRecentErrorGroups).
		name: "idx_requests_err_ts_cov",
		sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_requests_err_ts_cov
			 ON requests(timestamp DESC, account_used)
			 WHERE error_message IS NOT NULL`,
	},
	{
		// Per-combo recent rows for the Combo Flow view (combos-flow.ts):
		//   WHERE combo_name = ? ORDER BY timestamp DESC LIMIT 15
		// Mirrors the SQLite idx_requests_combo_timestamp. Partial, because
		// most traffic carries no combo tag; `combo_name = ?` implies NOT NULL,
		// so the planner still uses it.
		name: "idx_requests_combo_timestamp",
		sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_requests_combo_timestamp
			 ON requests(combo_name, timestamp DESC)
			 WHERE combo_name IS NOT NULL`,
	},
];

/**
 * Redundant/unusable requests indexes (mirrors REDUNDANT_REQUEST_INDEXES in
 * performance-indexes.ts). Dropped only once every NEW_REQUEST_INDEXES_PG
 * entry exists and is valid.
 */
const REDUNDANT_REQUEST_INDEXES_PG: readonly string[] = [
	"idx_requests_timestamp",
	"idx_requests_account_used",
	"idx_requests_timestamp_account",
	"idx_requests_success_timestamp",
	"idx_requests_cost_model",
	"idx_requests_response_time",
	"idx_requests_tokens",
	"idx_requests_api_key",
	"idx_requests_project_timestamp",
	"idx_requests_cleanup",
	"idx_requests_billing_type_timestamp",
	// Hand-created per the old docs/deployment.md (never by the app).
	"idx_requests_account",
];

/**
 * Create the new `requests` indexes CONCURRENTLY, then drop the redundant
 * ones. Exported for testing.
 *
 * Connection handling: everything runs on ONE connection reserved from the
 * pool (`reserve()`), because
 *   - the pool is multi-connection and BunSqlAdapter.transaction() does not
 *     bind its statements to the transaction connection, so a plain
 *     `SET lock_timeout` / `BEGIN; SET LOCAL ...` issued through
 *     adapter.unsafe() could land on a different connection than the DROP;
 *   - the pool's server-side statement_timeout (~7s, set in
 *     DatabaseOperations) would cancel a CONCURRENTLY build on a large table,
 *     leaving an INVALID index every startup. It is lifted for this connection
 *     only, and RESET before the connection returns to the pool.
 * Statements are sent via the simple-query protocol outside any transaction
 * block, which is what CREATE INDEX CONCURRENTLY requires (runMigrationsPg is
 * not wrapped in a transaction by its caller).
 *
 * Safety rules:
 *   - A failed CONCURRENTLY build leaves an INVALID index that
 *     `IF NOT EXISTS` would then skip forever, so invalid ones are dropped
 *     before creating, and validity is re-checked afterwards.
 *   - The drops run only when the new index exists and is valid; otherwise
 *     the old indexes keep serving and the next startup retries.
 *   - `lock_timeout = '5s'` is set right after lifting statement_timeout,
 *     BEFORE any DDL, so it covers the invalid-index cleanup DROP, the
 *     CONCURRENTLY builds (which wait for older transactions/snapshots) and
 *     the redundant drops (DROP INDEX needs ACCESS EXCLUSIVE on requests).
 *     On a busy server (e.g. a long-running transaction after a restart) a
 *     step gives up instead of stalling startup. Any such failure is a
 *     warning only: the new indexes count as NOT ready (no drops), a
 *     cancelled CONCURRENTLY build leaves an INVALID index that the next
 *     start's cleanup drops, and the whole thing is retried next start.
 *
 * Known limitation: lock_timeout bounds lock WAITS only, not the build
 * itself (statement_timeout is 0 here). On a very large `requests` table the
 * one-time CONCURRENTLY build still runs to completion, and since
 * runMigrationsPg awaits this function, it delays startup until it finishes.
 */
export async function ensureRequestsIndexesPg(
	adapter: BunSqlAdapter,
): Promise<void> {
	let conn: { unsafe(q: string): Promise<unknown>; release(): unknown };
	try {
		conn = await adapter.getSQL().reserve();
	} catch (error) {
		log.warn(
			`Skipping requests index migration (no dedicated connection): ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	const names = NEW_REQUEST_INDEXES_PG.map((i) => `'${i.name}'`).join(", ");
	try {
		let newIndexesReady = false;
		try {
			await conn.unsafe("SET statement_timeout = 0");
			// Bound every lock WAIT from here on (invalid-index cleanup, the
			// CONCURRENTLY builds and the drops). Set exactly once.
			await conn.unsafe("SET lock_timeout = '5s'");
			// Remove INVALID leftovers of an interrupted CONCURRENTLY build.
			const invalid = (await conn.unsafe(
				`SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
				 WHERE NOT i.indisvalid AND c.relname IN (${names})`,
			)) as Array<{ relname: string }>;
			for (const row of invalid ?? []) {
				log.warn(`Dropping invalid index ${row.relname} before rebuilding`);
				await conn.unsafe(`DROP INDEX IF EXISTS ${row.relname}`);
			}
			for (const index of NEW_REQUEST_INDEXES_PG) {
				await conn.unsafe(index.sql);
			}
			const valid = (await conn.unsafe(
				`SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
				 WHERE i.indisvalid AND c.relname IN (${names})`,
			)) as Array<{ relname: string }>;
			newIndexesReady = NEW_REQUEST_INDEXES_PG.every((i) =>
				(valid ?? []).some((r) => r.relname === i.name),
			);
			if (!newIndexesReady) {
				log.warn(
					"New requests indexes are not valid yet; keeping the old indexes",
				);
			}
		} catch (error) {
			log.warn(
				`Failed to create new requests indexes; keeping the old indexes and retrying next start: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!newIndexesReady) return;
		try {
			for (const indexName of REDUNDANT_REQUEST_INDEXES_PG) {
				await conn.unsafe(`DROP INDEX IF EXISTS ${indexName}`);
			}
			// Defensive: an unreleased earlier build created this index; it must
			// not linger (see the note above NEW_REQUEST_INDEXES_PG). Kept out of
			// the redundant list so it is not confused with the SQLite one.
			await conn.unsafe("DROP INDEX IF EXISTS idx_requests_client_session");
			log.debug("Redundant requests indexes dropped (if present)");
		} catch (error) {
			log.warn(
				`Failed to drop redundant requests indexes (will retry next start): ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	} finally {
		try {
			await conn.unsafe("RESET lock_timeout");
			await conn.unsafe("RESET statement_timeout");
		} catch {
			// Best effort: the connection is released regardless.
		}
		try {
			await conn.release();
		} catch {
			// Nothing useful to do if the pool refuses the release.
		}
	}
}

/**
 * Run PostgreSQL-specific migrations
 */
export async function runMigrationsPg(adapter: BunSqlAdapter): Promise<void> {
	// Add columns that might be missing from older schema versions
	const columnsToAdd: ColumnToAdd[] = [
		{
			table: "search_providers",
			column: "tier",
			definition:
				"ALTER TABLE search_providers ADD COLUMN tier TEXT NOT NULL DEFAULT 'paid'",
		},
		{
			table: "accounts",
			column: "cross_region_mode",
			definition:
				"ALTER TABLE accounts ADD COLUMN cross_region_mode TEXT DEFAULT 'geographic'",
		},
		{
			table: "accounts",
			column: "model_mappings",
			definition: "ALTER TABLE accounts ADD COLUMN model_mappings TEXT",
		},
		{
			table: "accounts",
			column: "request_transformer",
			definition: "ALTER TABLE accounts ADD COLUMN request_transformer TEXT",
		},
		{
			table: "accounts",
			column: "model_fallbacks",
			definition: "ALTER TABLE accounts ADD COLUMN model_fallbacks TEXT",
		},
		{
			table: "accounts",
			column: "billing_type",
			definition:
				"ALTER TABLE accounts ADD COLUMN billing_type TEXT DEFAULT NULL",
		},
		{
			table: "accounts",
			column: "plan_monthly_usd",
			definition: "ALTER TABLE accounts ADD COLUMN plan_monthly_usd REAL",
		},
		{
			table: "accounts",
			column: "auto_pause_on_overage_enabled",
			definition:
				"ALTER TABLE accounts ADD COLUMN auto_pause_on_overage_enabled INTEGER DEFAULT 0",
		},
		{
			table: "accounts",
			column: "auto_refresh_enabled",
			definition:
				"ALTER TABLE accounts ADD COLUMN auto_refresh_enabled INTEGER DEFAULT 0",
		},
		{
			table: "accounts",
			column: "refresh_token_issued_at",
			definition:
				"ALTER TABLE accounts ADD COLUMN refresh_token_issued_at BIGINT",
		},
		{
			table: "accounts",
			column: "last_manual_reauth_at",
			definition:
				"ALTER TABLE accounts ADD COLUMN last_manual_reauth_at BIGINT",
		},
		{
			table: "accounts",
			column: "rate_limited_reason",
			definition: "ALTER TABLE accounts ADD COLUMN rate_limited_reason TEXT",
		},
		{
			table: "accounts",
			column: "rate_limited_at",
			definition: "ALTER TABLE accounts ADD COLUMN rate_limited_at BIGINT",
		},
		{
			table: "accounts",
			column: "rate_limit_reset_at",
			definition: "ALTER TABLE accounts ADD COLUMN rate_limit_reset_at BIGINT",
		},
		{
			table: "accounts",
			column: "consecutive_rate_limits",
			definition:
				"ALTER TABLE accounts ADD COLUMN consecutive_rate_limits INTEGER NOT NULL DEFAULT 0",
		},
		{
			table: "requests",
			column: "api_key_id",
			definition: "ALTER TABLE requests ADD COLUMN api_key_id TEXT",
		},
		{
			table: "requests",
			column: "api_key_name",
			definition: "ALTER TABLE requests ADD COLUMN api_key_name TEXT",
		},
		{
			table: "api_keys",
			column: "role",
			definition:
				"ALTER TABLE api_keys ADD COLUMN role TEXT NOT NULL DEFAULT 'api-only'",
		},
		// Per-key restrictions. Mirrors the SQLite ALTERs in migrations.ts —
		// nullable, no default, because NULL is what "unrestricted" means and
		// every pre-existing key must survive the upgrade unrestricted.
		{
			table: "api_keys",
			column: "allowed_accounts",
			definition: "ALTER TABLE api_keys ADD COLUMN allowed_accounts TEXT",
		},
		{
			table: "api_keys",
			column: "allowed_models",
			definition: "ALTER TABLE api_keys ADD COLUMN allowed_models TEXT",
		},
		{
			table: "api_keys",
			column: "allowed_providers",
			definition: "ALTER TABLE api_keys ADD COLUMN allowed_providers TEXT",
		},
		// Per-key spend limits. Mirrors the SQLite ALTERs in migrations.ts —
		// all three nullable with no default, because NULL on limit_usd is what
		// "no limit" means and the window/enforcement defaults are applied on
		// read rather than in either schema.
		{
			table: "api_keys",
			column: "limit_usd",
			definition: "ALTER TABLE api_keys ADD COLUMN limit_usd REAL",
		},
		{
			table: "api_keys",
			column: "limit_window",
			definition: "ALTER TABLE api_keys ADD COLUMN limit_window TEXT",
		},
		{
			table: "api_keys",
			column: "limit_enforce",
			definition: "ALTER TABLE api_keys ADD COLUMN limit_enforce TEXT",
		},
		{
			table: "requests",
			column: "spend_recorded_at",
			definition: "ALTER TABLE requests ADD COLUMN spend_recorded_at BIGINT",
		},
		{
			table: "api_keys",
			column: "spend_reset_at",
			definition: "ALTER TABLE api_keys ADD COLUMN spend_reset_at BIGINT",
		},
		{
			table: "api_keys",
			column: "spend_reset_by",
			definition: "ALTER TABLE api_keys ADD COLUMN spend_reset_by TEXT",
		},
		{
			table: "requests",
			column: "project",
			definition: "ALTER TABLE requests ADD COLUMN project TEXT",
		},
		{
			table: "accounts",
			column: "peak_hours_pause_enabled",
			definition:
				"ALTER TABLE accounts ADD COLUMN peak_hours_pause_enabled INTEGER NOT NULL DEFAULT 0",
		},
		{
			table: "accounts",
			column: "night_window_enabled",
			definition:
				"ALTER TABLE accounts ADD COLUMN night_window_enabled BOOLEAN NOT NULL DEFAULT false",
		},
		{
			table: "accounts",
			column: "usage_pause_five_hour_threshold",
			definition:
				"ALTER TABLE accounts ADD COLUMN usage_pause_five_hour_threshold INTEGER",
		},
		{
			table: "accounts",
			column: "usage_pause_weekly_threshold",
			definition:
				"ALTER TABLE accounts ADD COLUMN usage_pause_weekly_threshold INTEGER",
		},
		{
			table: "accounts",
			column: "usage_pause_five_hour_enabled",
			definition:
				"ALTER TABLE accounts ADD COLUMN usage_pause_five_hour_enabled INTEGER NOT NULL DEFAULT 0",
		},
		{
			table: "accounts",
			column: "usage_pause_weekly_enabled",
			definition:
				"ALTER TABLE accounts ADD COLUMN usage_pause_weekly_enabled INTEGER NOT NULL DEFAULT 0",
		},
		{
			table: "accounts",
			column: "pause_reason",
			definition: "ALTER TABLE accounts ADD COLUMN pause_reason TEXT",
		},
		{
			table: "accounts",
			column: "requires_reauth",
			definition:
				"ALTER TABLE accounts ADD COLUMN requires_reauth INTEGER DEFAULT 0",
		},
		{
			table: "requests",
			column: "billing_type",
			definition:
				"ALTER TABLE requests ADD COLUMN billing_type TEXT DEFAULT 'api'",
		},
		{
			table: "requests",
			column: "combo_name",
			definition: "ALTER TABLE requests ADD COLUMN combo_name TEXT",
		},
		{
			table: "requests",
			column: "original_model",
			definition: "ALTER TABLE requests ADD COLUMN original_model TEXT",
		},
		{
			table: "requests",
			column: "applied_model",
			definition: "ALTER TABLE requests ADD COLUMN applied_model TEXT",
		},
		{
			table: "requests",
			column: "project_attribution_source",
			definition:
				"ALTER TABLE requests ADD COLUMN project_attribution_source TEXT",
		},
		{
			table: "requests",
			column: "agent_attribution_source",
			definition:
				"ALTER TABLE requests ADD COLUMN agent_attribution_source TEXT",
		},
		{
			table: "requests",
			column: "client_session_id",
			definition: "ALTER TABLE requests ADD COLUMN client_session_id TEXT",
		},
		{
			// Real SSE termination state for Anthropic-Messages-shaped
			// streaming responses — see packages/proxy/src/anthropic-terminal-recovery.ts
			// for the producer side. One of "complete" | "recovered" | "error"
			// | "truncated" | "client_cancelled" | NULL. NULL for non-streaming
			// responses or streams not wrapped by the terminal-recovery
			// observer. Production runs Postgres, so a sqlite-only migration
			// would silently no-op here — both backends must be updated.
			table: "requests",
			column: "stream_terminal_state",
			definition: "ALTER TABLE requests ADD COLUMN stream_terminal_state TEXT",
		},
		// Claude Code's opt-in "gateway hint" request headers (CLI >= 2.1.273,
		// CLAUDE_CODE_GATEWAY_HINT_HEADERS=1). Pure observability metadata —
		// NULL for the overwhelming majority of clients/versions that never
		// send them. See packages/proxy/src/gateway-hint-headers.ts.
		{
			table: "requests",
			column: "gateway_hint_request_class",
			definition:
				"ALTER TABLE requests ADD COLUMN gateway_hint_request_class TEXT",
		},
		{
			table: "requests",
			column: "gateway_hint_agent_type",
			definition:
				"ALTER TABLE requests ADD COLUMN gateway_hint_agent_type TEXT",
		},
		{
			table: "requests",
			column: "gateway_hint_prev_tool_durations",
			definition:
				"ALTER TABLE requests ADD COLUMN gateway_hint_prev_tool_durations TEXT",
		},
		{
			table: "requests",
			column: "gateway_hint_compaction",
			definition:
				"ALTER TABLE requests ADD COLUMN gateway_hint_compaction TEXT",
		},
		{
			table: "requests",
			column: "gateway_hint_context_compacted",
			definition:
				"ALTER TABLE requests ADD COLUMN gateway_hint_context_compacted TEXT",
		},
		{
			table: "requests",
			column: "provider_served",
			definition: "ALTER TABLE requests ADD COLUMN provider_served TEXT",
		},
		{
			table: "requests",
			column: "completion_tier",
			definition: "ALTER TABLE requests ADD COLUMN completion_tier TEXT",
		},
		{
			table: "requests",
			column: "cache_creation_1h_input_tokens",
			definition:
				"ALTER TABLE requests ADD COLUMN cache_creation_1h_input_tokens INTEGER",
		},
		{
			table: "request_payloads",
			column: "timestamp",
			definition: "ALTER TABLE request_payloads ADD COLUMN timestamp BIGINT",
		},
		{
			table: "request_payloads",
			column: "payload",
			definition: "ALTER TABLE request_payloads ADD COLUMN payload BYTEA",
		},
		{
			table: "oauth_sessions",
			column: "custom_endpoint",
			definition: "ALTER TABLE oauth_sessions ADD COLUMN custom_endpoint TEXT",
		},
		{
			table: "oauth_sessions",
			column: "priority",
			definition:
				"ALTER TABLE oauth_sessions ADD COLUMN priority INTEGER NOT NULL DEFAULT 0",
		},
		{
			table: "oauth_sessions",
			column: "account_id",
			definition: "ALTER TABLE oauth_sessions ADD COLUMN account_id TEXT",
		},
	];

	// Whether each usage-pause enabled flag is being added by THIS run. The
	// backfill below must only run then: re-running it on every startup would
	// switch a window back on that its owner had deliberately switched off
	// while keeping its percentage.
	//
	// Tracked per column, not as a pair: the two are added independently, so a
	// database that already has one and not the other would otherwise get the
	// new flag defaulted to 0 with its backfill skipped, silently switching an
	// existing threshold off.
	const fiveHourFlagIsNew = !(await columnExists(
		adapter,
		"accounts",
		"usage_pause_five_hour_enabled",
	));
	const weeklyFlagIsNew = !(await columnExists(
		adapter,
		"accounts",
		"usage_pause_weekly_enabled",
	));

	for (const col of columnsToAdd) {
		const exists = await columnExists(adapter, col.table, col.column);
		if (!exists) {
			await addColumnTolerant(adapter, col);
		}
	}

	// search_providers.tier backfill — mirrors the SQLite migration, which
	// recomputes EVERY row from its key on each startup. That is deliberate:
	// the column is added with `DEFAULT 'paid'`, so a freshly added column
	// would otherwise mark existing keyless rows paid and the free toggle
	// would never reach them. Recomputing unconditionally is safe because the
	// tier is derived from `api_key` on every write anyway — the two cannot
	// disagree once this has run.
	await adapter.unsafe(
		`UPDATE search_providers SET tier = CASE
			WHEN api_key IS NULL OR api_key = '' THEN 'free' ELSE 'paid' END`,
	);

	// Performance indexes — mirrors packages/database/src/performance-indexes.ts
	// (addPerformanceIndexes) plus idx_api_keys_role, both applied to SQLite via
	// runMigrations() but previously missing here. CREATE INDEX IF NOT EXISTS is
	// idempotent, so it's safe to run on every startup.
	try {
		// Index on api_keys.role (mirrors migrations.ts ~line 1387)
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_api_keys_role ON api_keys(role)`,
		);

		// 2. Index on requests(model, timestamp) for model analytics.
		// Used in model distribution and performance queries.
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_requests_model_timestamp
			 ON requests(model, timestamp DESC)
			 WHERE model IS NOT NULL`,
		);

		// 4. Index on accounts(paused) for finding active accounts.
		// Used in load balancer to quickly filter active accounts.
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_accounts_paused
			 ON accounts(paused)
			 WHERE paused = 0`,
		);

		// 5. Index on requests(account_used, timestamp) for per-account analytics.
		// Used in account performance queries.
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_requests_account_timestamp
			 ON requests(account_used, timestamp DESC)`,
		);

		// 6. Additional indexes based on observed query patterns

		// Index for account name lookups (used in analytics joins)
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_accounts_name
			 ON accounts(name)`,
		);

		// Index for rate limit checks
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_accounts_rate_limited
			 ON accounts(rate_limited_until)
			 WHERE rate_limited_until IS NOT NULL`,
		);

		// Index for session management
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_accounts_session
			 ON accounts(session_start, session_request_count)
			 WHERE session_start IS NOT NULL`,
		);

		// Composite index for account ordering in load balancer
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_accounts_request_count
			 ON accounts(request_count DESC, last_used)`,
		);

		// Index for the dashboard account list
		// (packages/http-api/src/handlers/accounts.ts), the only query that
		// orders accounts by priority:
		//   ORDER BY priority DESC, request_count DESC
		// Both leading keys are DESC so the index supplies the full sort order;
		// mirrored by addPerformanceIndexes() in performance-indexes.ts.
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_accounts_priority
			 ON accounts(priority DESC, request_count DESC, last_used)`,
		);

		// Index for OAuth session cleanup by account_name
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_oauth_sessions_account_name
			 ON oauth_sessions(account_name, expires_at)`,
		);

		// Composite index for API key analytics (filtering + time-based queries)
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_requests_api_key_timestamp
			 ON requests(api_key_id, timestamp DESC)
			 WHERE api_key_id IS NOT NULL`,
		);

		// 8. Covering index for request_payloads cleanup.
		// Used by deletePayloadsOlderThan() which uses a similar pattern:
		//   DELETE FROM request_payloads WHERE id IN (SELECT id FROM request_payloads WHERE timestamp < ? LIMIT ?)
		// Note: timestamp may be NULL for legacy rows, so we use a partial index
		// where timestamp IS NOT NULL.
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_request_payloads_cleanup
			 ON request_payloads(timestamp, id)
			 WHERE timestamp IS NOT NULL`,
		);

		// 9. Covering index for the Requests tab summary query.
		// Powers: SELECT r.*, a.name FROM requests r LEFT JOIN accounts a ON r.account_used = a.id
		//         ORDER BY r.timestamp DESC LIMIT ?
		// Including the most-queried scalar columns lets the DB satisfy the query
		// from the index without a heap lookup for every row.
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_requests_summary_covering
			 ON requests(timestamp DESC, id, account_used, status_code, success,
			             response_time_ms, model, total_tokens, cost_usd,
			             input_tokens, output_tokens, billing_type, combo_name,
			             failover_attempts)`,
		);

		// 10. Covering index for analytics aggregate queries (timestamp range scans).
		// Powers the analytics handler's WHERE timestamp > ? GROUP BY ts aggregate
		// queries. Includes aggregate columns so the DB can compute SUM/AVG/COUNT
		// without heap lookups. Column order: timestamp first (range filter), then
		// aggregate columns.
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_requests_analytics_covering
			 ON requests(timestamp, success, total_tokens, cost_usd, billing_type,
			             output_tokens, input_tokens, cache_read_input_tokens,
			             cache_creation_input_tokens, output_tokens_per_second,
			             response_time_ms, account_used, model)`,
		);

		log.info("Performance indexes ensured");
	} catch (_error) {
		// Indexes may already exist
	}

	// Create the error-group/client-session indexes and drop the redundant
	// requests indexes (see ensureRequestsIndexesPg for the safety rules).
	await ensureRequestsIndexesPg(adapter);

	// Bulk backfills (usage-pause flags, pause_reason, request_payloads
	// timestamps). Each statement reports how many rows it really changed, so
	// the tables that were actually rewritten can have their planner
	// statistics refreshed once the migration is done. A run that rewrote
	// nothing pays nothing.
	const backfillWork = new PgTableWorkTracker();
	await runPgUsageBackfills(adapter, backfillWork, {
		fiveHourFlagIsNew,
		weeklyFlagIsNew,
	});

	// Ensure index on request_payloads.timestamp exists
	try {
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_request_payloads_timestamp ON request_payloads(timestamp)`,
		);
	} catch (_error) {
		// Index may already exist
	}

	// Ensure alerts table exists (for upgrades from pre-alerts installs)
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS alerts (
			id TEXT PRIMARY KEY,
			timestamp BIGINT NOT NULL,
			type TEXT NOT NULL,
			severity TEXT NOT NULL,
			title TEXT NOT NULL,
			message TEXT NOT NULL,
			value DOUBLE PRECISION,
			threshold DOUBLE PRECISION,
			account TEXT,
			model TEXT,
			project TEXT,
			request_id TEXT,
			acknowledged INTEGER NOT NULL DEFAULT 0
		)
	`);
	try {
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_alerts_timestamp ON alerts(timestamp DESC)`,
		);
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_alerts_acknowledged ON alerts(acknowledged)`,
		);
	} catch (_error) {
		// Index may already exist
	}

	// Ensure combos tables exist (for upgrades from pre-combos installs)
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS combos (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			description TEXT,
			enabled INTEGER DEFAULT 1,
			created_at BIGINT NOT NULL,
			updated_at BIGINT NOT NULL
		)
	`);
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS combo_slots (
			id TEXT PRIMARY KEY,
			combo_id TEXT NOT NULL,
			account_id TEXT NOT NULL,
			model TEXT NOT NULL,
			priority INTEGER NOT NULL,
			enabled INTEGER DEFAULT 1,
			FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE CASCADE,
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`);
	try {
		await adapter.unsafe(
			`CREATE INDEX IF NOT EXISTS idx_combo_slots_combo_id ON combo_slots(combo_id, priority)`,
		);
		await adapter.unsafe(
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_combo_slots_unique ON combo_slots(combo_id, account_id, model)`,
		);
	} catch (_error) {
		// Indexes may already exist
	}
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS combo_family_assignments (
			family TEXT PRIMARY KEY,
			combo_id TEXT,
			enabled INTEGER DEFAULT 0,
			FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE SET NULL
		)
	`);
	await adapter.unsafe(`
		INSERT INTO combo_family_assignments (family, combo_id, enabled)
		VALUES ('fable', NULL, 0), ('opus', NULL, 0), ('sonnet', NULL, 0), ('haiku', NULL, 0)
		ON CONFLICT (family) DO NOTHING
	`);

	// Ensure usage_snapshots table exists (for upgrades from pre-usage-history installs)
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS usage_snapshots (
			account_id TEXT NOT NULL,
			timestamp BIGINT NOT NULL,
			window_key TEXT NOT NULL,
			utilization DOUBLE PRECISION NOT NULL,
			resets_at BIGINT
		)
	`);
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_usage_snapshots_acct_win_time ON usage_snapshots(account_id, window_key, timestamp DESC)`,
	);
	// Secondary index on timestamp alone for retention pruning (see SQLite migration).
	await adapter.unsafe(
		`CREATE INDEX IF NOT EXISTS idx_usage_snapshots_ts ON usage_snapshots(timestamp)`,
	);

	// Ensure search_providers exists (for upgrades from pre-web-search installs).
	await createSearchProvidersTablePg(adapter);

	// Ensure web_tool_calls exists (for upgrades from pre-web-tools installs).
	await createWebToolCallsTablePg(adapter);

	// Rename oauth_sessions.mode 'max' → 'claude-oauth'
	try {
		await adapter.unsafe(
			`UPDATE oauth_sessions SET mode = 'claude-oauth' WHERE mode = 'max'`,
		);
	} catch (_error) {
		// Table may not exist yet or column missing — ignore
	}

	// Migrate console accounts: provider 'anthropic' with api_key → 'claude-console-api'
	try {
		await adapter.unsafe(`
			UPDATE accounts
			SET provider = 'claude-console-api'
			WHERE provider = 'anthropic' AND api_key IS NOT NULL AND api_key != ''
		`);
	} catch (_error) {
		// Ignore if fails
	}

	// Make refresh_token nullable if it currently has NOT NULL constraint
	try {
		await adapter.unsafe(
			`ALTER TABLE accounts ALTER COLUMN refresh_token DROP NOT NULL`,
		);
		log.info("Made refresh_token nullable in accounts table");
	} catch (_error) {
		// Already nullable or column doesn't exist — ignore
	}

	// Widen instance_heartbeats.{started_at,last_heartbeat} from INTEGER (int4)
	// to BIGINT (int8). The multi-instance guard writes Date.now() epoch-ms
	// (~1.79e12), which overflows int4 and crash-loops PG deployments on the
	// first heartbeat upsert (issue #383). Widening is lossless — every int4
	// value is a valid int8. Only run the ALTER when the column is still
	// int4, so repeat startups after the first are a no-op. Errors are
	// allowed to propagate: silently swallowing a failed widening would let
	// startup continue writing epoch-ms into an unchanged int4 column,
	// reproducing the same overflow crash this migration fixes.
	//
	// The type check + ALTER is not synchronised across instances (see the
	// accounts unique-index migration below for why adapter.transaction()
	// and pg_advisory_lock both fail to give real atomicity over a pooled
	// connection). Two instances can both observe int4 and both run the
	// ALTER; that is harmless since ALTER COLUMN TYPE bigint is idempotent
	// on an already-bigint column and PostgreSQL serialises the concurrent
	// DDL. What must NOT happen is a blanket `DELETE FROM instance_heartbeats`
	// here: that would erase a peer's heartbeat written between this
	// instance's ALTER and its own scan, defeating the multi-instance guard.
	// Instead, only purge rows that are actually garbage — int4-overflow
	// wraparound from crash-looping pre-fix incarnations produces values
	// wildly outside any plausible epoch-ms range (negative, or before
	// year 2000), which a live instance's freshly written Date.now() never
	// is. This scoping makes the purge safe under concurrent startup: it
	// can never match a row a peer just wrote correctly.
	const startedAtType = await columnDataType(
		adapter,
		"instance_heartbeats",
		"started_at",
	);
	if (startedAtType === "integer") {
		await adapter.unsafe(
			`ALTER TABLE instance_heartbeats
			 ALTER COLUMN started_at TYPE bigint,
			 ALTER COLUMN last_heartbeat TYPE bigint`,
		);
		const MIN_PLAUSIBLE_EPOCH_MS = 946684800000; // 2000-01-01T00:00:00Z
		await adapter.unsafe(
			`DELETE FROM instance_heartbeats
			 WHERE started_at < ${MIN_PLAUSIBLE_EPOCH_MS}
			    OR last_heartbeat < ${MIN_PLAUSIBLE_EPOCH_MS}`,
		);
		log.info("Widened instance_heartbeats timestamps to bigint (issue #383)");
	}

	// Clean up empty-string sentinels left by old migration
	await adapter.unsafe(`
		UPDATE accounts
		SET refresh_token = NULL
		WHERE refresh_token = ''
	`);

	// Add UNIQUE index on (name, provider, COALESCE(custom_endpoint,'')) to
	// enforce atomic uniqueness for the account-add path (closes the same
	// race the SQLite path closes — see packages/database/src/migrations.ts).
	// PostgreSQL does not have an equivalent of SQLite's `CREATE UNIQUE
	// INDEX` that operates without a pre-existing index, so this migration
	// is the first place we install it. Behaviorally identical to the
	// SQLite dedup: collapse existing duplicates to one row per tuple while
	// preserving credential state and repointing dependent rows. Idempotent:
	// if the index already exists, the whole block is a no-op.
	const uniqueAccountsIndexExists = await adapter.get<{ exists: number }>(
		`SELECT COUNT(*) AS exists
		 FROM pg_indexes
		 WHERE schemaname = current_schema()
		   AND tablename = 'accounts'
		   AND indexname = 'idx_accounts_unique_name_provider_endpoint'`,
	);
	if ((uniqueAccountsIndexExists?.exists ?? 0) === 0) {
		// The existence check above is advisory only — it cannot be trusted as a
		// guard. Two server instances starting against the same database will
		// both observe "no index", and a row inserted between the collapse and
		// the CREATE would reintroduce a duplicate that makes the CREATE fail.
		//
		// Deliberately NOT solved with adapter.transaction() or a session
		// advisory lock:
		//   * adapter.transaction() does not currently give a PostgreSQL
		//     transaction. It calls `this.sql.begin(async () => fn())` and
		//     discards the reserved transaction connection `begin()` hands to
		//     the callback, so the statements inside `fn()` run on arbitrary
		//     POOL connections while an empty transaction opens and commits.
		//     Wrapping this block in it would look atomic and guarantee nothing.
		//   * `pg_advisory_lock` is session-scoped, and with a connection pool
		//     the lock and the statements it is supposed to protect can land on
		//     different connections.
		//
		// Instead the CREATE UNIQUE INDEX *is* the synchronisation primitive.
		// It is a single atomic statement that succeeds only when the table
		// genuinely holds no duplicates, so:
		//   * a concurrent insert that reintroduces a duplicate makes it fail,
		//     and we collapse and retry rather than proceeding on a false
		//     assumption;
		//   * two instances racing produce one winner; the loser sees the index
		//     already exists, which is success, not an error.
		// The collapse itself is idempotent (it is keyed on duplicate groups and
		// a no-op once none remain), so repeating it is safe.
		const MAX_ATTEMPTS = 3;
		let created = false;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS && !created; attempt++) {
			const collapse =
				await collapseAccountDuplicatesPreservingStatePg(adapter);
			// The collapse deleted account rows and repointed request-history
			// rows; both leave the planner's statistics stale, and the deleted
			// rows leave dead tuples behind. Record the real work so the
			// statistics refresh below knows what to touch.
			backfillWork.recordDeleted("accounts", collapse.deletedAccounts);
			backfillWork.recordChanged("requests", collapse.repointedRequests);
			try {
				await adapter.unsafe(
					`CREATE UNIQUE INDEX idx_accounts_unique_name_provider_endpoint
					 ON accounts (name, provider, COALESCE(custom_endpoint, ''))`,
				);
				created = true;
			} catch (error) {
				// Another instance won the race and created it first: that is the
				// desired end state, not a failure.
				const stillMissing = await adapter.get<{ exists: number }>(
					`SELECT COUNT(*) AS exists
					 FROM pg_indexes
					 WHERE schemaname = current_schema()
					   AND tablename = 'accounts'
					   AND indexname = 'idx_accounts_unique_name_provider_endpoint'`,
				);
				if ((stillMissing?.exists ?? 0) > 0) {
					created = true;
					break;
				}
				// Otherwise a duplicate was inserted between the collapse and the
				// CREATE. Collapse again and retry; give up loudly rather than
				// leaving the uniqueness guarantee silently unenforced.
				if (attempt === MAX_ATTEMPTS) {
					log.error(
						`Failed to create UNIQUE index idx_accounts_unique_name_provider_endpoint after ${MAX_ATTEMPTS} attempts — account uniqueness is NOT enforced`,
					);
					throw error;
				}
				log.warn(
					`CREATE UNIQUE INDEX on accounts failed (attempt ${attempt}/${MAX_ATTEMPTS}), duplicates reappeared concurrently — collapsing and retrying`,
				);
			}
		}
		if (created) {
			log.info(
				"Created UNIQUE index idx_accounts_unique_name_provider_endpoint on accounts",
			);
		}
	}

	// Sanitize existing account names to prevent command injection. Mirrors
	// the SQLite migration in migrations.ts ("Sanitize existing account
	// names..."): replace any character outside [a-zA-Z0-9_-] with '_'.
	// Must run after the UNIQUE index above (matching migrations.ts
	// ordering, where the same index is created before this sanitization
	// block runs), since a sanitized name can collide with another account
	// under that composite (name, provider, COALESCE(custom_endpoint,''))
	// constraint. Ported as a JS-side loop (not a single regexp_replace
	// UPDATE) so the same incrementing-suffix collision avoidance as the
	// SQLite version applies: SQLite's loop guards against collisions by
	// checking `SELECT COUNT(*) FROM accounts WHERE name = ?` (name alone,
	// not the full tuple) — stricter than the actual constraint, but this
	// matches that exact behavior rather than diverging from it.
	try {
		const accountsForSanitize = await adapter.query<{
			id: string;
			name: string;
		}>(`SELECT id, name FROM accounts`);

		let sanitizedCount = 0;
		for (const account of accountsForSanitize) {
			if (!/^[a-zA-Z0-9\-_]+$/.test(account.name)) {
				const sanitizedName = account.name.replace(/[^a-zA-Z0-9\-_]/g, "_");

				let finalName = sanitizedName;
				let suffix = 1;
				let hasCollision = true;
				while (hasCollision) {
					const collidesInBatch = accountsForSanitize.some(
						(a) => a.id !== account.id && a.name === finalName,
					);
					const existing = await adapter.get<{ count: number }>(
						`SELECT COUNT(*) as count FROM accounts WHERE name = ?`,
						[finalName],
					);
					const collidesInDb = (existing?.count ?? 0) > 0;
					hasCollision = collidesInBatch || collidesInDb;
					if (hasCollision) {
						finalName = `${sanitizedName}_${suffix}`;
						suffix++;
					}
				}

				await adapter.run(`UPDATE accounts SET name = ? WHERE id = ?`, [
					finalName,
					account.id,
				]);
				sanitizedCount++;
				log.info(`Sanitized account name: "${account.name}" -> "${finalName}"`);
			}
		}

		backfillWork.recordChanged("accounts", sanitizedCount);
		if (sanitizedCount > 0) {
			log.info(
				`Sanitized ${sanitizedCount} account name(s) to prevent command injection`,
			);
		}
	} catch (error) {
		log.warn(`Error sanitizing account names: ${(error as Error).message}`);
	}

	// Run API key storage migration to move API keys from refresh_token to
	// api_key field. Mirrors runApiKeyStorageMigration() in migrations.ts.
	// Expressible as pure SQL (no JS-side iteration needed): matches the
	// exact provider list, NULL/empty handling, and console-account
	// detection heuristics of the SQLite version.
	try {
		// 1. Move API key from refresh_token to api_key for API-key providers,
		// only when api_key is unset and refresh_token actually holds a value.
		const updatedCount = await adapter.runWithChanges(
			`UPDATE accounts
			 SET
			   api_key = refresh_token,
			   refresh_token = NULL,
			   access_token = NULL,
			   expires_at = NULL
			 WHERE
			   provider IN ('zai', 'openai-compatible', 'minimax', 'anthropic-compatible')
			   AND api_key IS NULL
			   AND refresh_token IS NOT NULL
			   AND refresh_token != ''
			   AND LENGTH(refresh_token) > 0`,
		);

		// 2. Clean up duplicate storage where the same value is present in
		// both refresh_token and api_key.
		const cleanupCount = await adapter.runWithChanges(
			`UPDATE accounts
			 SET
			   refresh_token = NULL,
			   access_token = NULL,
			   expires_at = NULL
			 WHERE
			   provider IN ('zai', 'openai-compatible', 'minimax', 'anthropic-compatible')
			   AND api_key IS NOT NULL
			   AND refresh_token = api_key`,
		);

		// 3. Console accounts (provider 'anthropic') that stored their API key
		// in refresh_token instead of api_key. Excludes real Anthropic OAuth
		// refresh tokens (sk-ant-api03-*/sk-ant-*) and anything that looks
		// like a live OAuth session (has access_token, or expires_at within
		// the last 24h).
		const cutoffTime = Date.now() - 24 * 60 * 60 * 1000;
		const consoleCount = await adapter.runWithChanges(
			`UPDATE accounts
			 SET
			   api_key = refresh_token,
			   refresh_token = NULL,
			   access_token = NULL,
			   expires_at = NULL
			 WHERE
			   provider = 'anthropic'
			   AND api_key IS NULL
			   AND refresh_token IS NOT NULL
			   AND refresh_token != ''
			   AND access_token IS NULL
			   AND (
			     expires_at IS NULL
			     OR expires_at = 0
			     OR expires_at < ?
			   )
			   AND refresh_token NOT LIKE 'sk-ant-api03-%'
			   AND refresh_token NOT LIKE 'sk-ant-%'`,
			[cutoffTime],
		);

		const totalCount = updatedCount + cleanupCount + consoleCount;
		// These rewrites flip accounts rows between the API-key and OAuth
		// credential shapes; the planner's per-column statistics are stale
		// afterwards.
		backfillWork.recordChanged("accounts", totalCount);
		if (totalCount > 0) {
			log.info(
				`Migrated ${totalCount} accounts to API key storage v2 (moved from refresh_token to api_key)`,
				{
					migrationVersion: 2,
					updatedAccounts: updatedCount,
					cleanupAccounts: cleanupCount,
					consoleAccounts: consoleCount,
				},
			);
		}
	} catch (error) {
		log.warn(
			`Error during API key storage migration: ${(error as Error).message}`,
		);
		// Continue with other migrations even if this one fails
	}

	// Populate default model translations if not present
	const now = Date.now();
	const defaultMappings = [
		{
			id: "model-trans-1",
			client: "claude-3-5-sonnet-20241022",
			bedrock: "us.anthropic.claude-3-5-sonnet-20241022-v2:0",
		},
		{
			id: "model-trans-2",
			client: "claude-3-5-sonnet-20240620",
			bedrock: "us.anthropic.claude-3-5-sonnet-20240620-v1:0",
		},
		{
			id: "model-trans-3",
			client: "claude-3-5-haiku-20241022",
			bedrock: "us.anthropic.claude-3-5-haiku-20241022-v1:0",
		},
		{
			id: "model-trans-4",
			client: "claude-3-opus-20240229",
			bedrock: "us.anthropic.claude-3-opus-20240229-v1:0",
		},
		{
			id: "model-trans-5",
			client: "claude-3-sonnet-20240229",
			bedrock: "us.anthropic.claude-3-sonnet-20240229-v1:0",
		},
		{
			id: "model-trans-6",
			client: "claude-3-haiku-20240307",
			bedrock: "us.anthropic.claude-3-haiku-20240307-v1:0",
		},
		{
			id: "model-trans-7",
			client: "claude-3-5-sonnet",
			bedrock: "us.anthropic.claude-3-5-sonnet-20241022-v2:0",
		},
		{
			id: "model-trans-8",
			client: "claude-3-5-haiku",
			bedrock: "us.anthropic.claude-3-5-haiku-20241022-v1:0",
		},
		{
			id: "model-trans-9",
			client: "claude-3-opus",
			bedrock: "us.anthropic.claude-3-opus-20240229-v1:0",
		},
		{
			id: "model-trans-10",
			client: "claude-3-sonnet",
			bedrock: "us.anthropic.claude-3-sonnet-20240229-v1:0",
		},
		{
			id: "model-trans-11",
			client: "claude-3-haiku",
			bedrock: "us.anthropic.claude-3-haiku-20240307-v1:0",
		},
	];

	for (const mapping of defaultMappings) {
		await adapter.run(
			`INSERT INTO model_translations (id, client_name, bedrock_model_id, is_default, auto_discovered, created_at, updated_at)
			 VALUES (?, ?, ?, 1, 0, ?, ?)
			 ON CONFLICT (client_name, bedrock_model_id) DO NOTHING`,
			[mapping.id, mapping.client, mapping.bedrock, now, now],
		);
	}

	// Migrate existing Muse Spark accounts to the corrected 'meta' provider key
	try {
		await adapter.unsafe(
			`UPDATE accounts SET provider = 'meta' WHERE provider = 'muse-spark'`,
		);
	} catch (_error) {
		// Ignore if fails
	}

	// TokenHarbor is now a first-class provider. Idempotent: after the first
	// run no row still matches, and the custom_endpoint is kept as-is. The host
	// is checked in JS because a LIKE cannot normalise case, ports or JSON.
	try {
		const candidates = await adapter.query<{
			id: string;
			custom_endpoint: string;
		}>(
			`SELECT id, custom_endpoint FROM accounts
			 WHERE provider = 'anthropic-compatible' AND custom_endpoint IS NOT NULL`,
		);
		const promotedIds = candidates
			.filter((row) => isTokenHarborCustomEndpoint(row.custom_endpoint))
			.map((row) => row.id);

		// Keys that allowlisted the shared `anthropic-compatible` string would
		// otherwise lose the accounts just promoted. NULL and [] keep their
		// meaning (unrestricted / deny-all). Only a real promotion backfills, so
		// an admin's later removal of "tokenharbor" survives the next boot.
		// Backfill first: if the process dies in between, the next boot still
		// sees the candidates and finishes the job.
		if (promotedIds.length > 0) {
			const apiKeys = await adapter.query<{
				id: string;
				allowed_providers: string;
			}>(
				"SELECT id, allowed_providers FROM api_keys WHERE allowed_providers IS NOT NULL",
			);
			let changedKeys = 0;
			for (const key of apiKeys) {
				const updated = addTokenHarborToAllowedProviders(key.allowed_providers);
				if (updated === null) continue;
				await adapter.run(
					"UPDATE api_keys SET allowed_providers = ? WHERE id = ?",
					[updated, key.id],
				);
				changedKeys++;
			}
			backfillWork.recordChanged("api_keys", changedKeys);
		}

		let promotedTokenHarbor = 0;
		for (const id of promotedIds) {
			promotedTokenHarbor += await adapter.runWithChanges(
				"UPDATE accounts SET provider = 'tokenharbor' WHERE id = ?",
				[id],
			);
		}
		backfillWork.recordChanged("accounts", promotedTokenHarbor);
		if (promotedTokenHarbor > 0) {
			log.info(
				`Promoted ${promotedTokenHarbor} TokenHarbor account(s) to the tokenharbor provider`,
			);
		}
	} catch (error) {
		log.warn(
			`Error promoting TokenHarbor accounts: ${(error as Error).message}`,
		);
	}

	// One-time correction for counters inflated by the duplicate
	// `updateAccountUsage` call (see the SQLite migration of the same id).
	// Complete-rows accounts get the exact retained count; older accounts lose
	// only the one increment's worth of provable double counting. A
	// `request_count` below `total_requests` is a `--reset-stats` marker and is
	// preserved.
	//
	// The claim and the UPDATE are ONE statement so they commit or roll back
	// together. `adapter.transaction()` cannot provide that — it runs statements
	// on pool connections (see the unique-index migration note below).
	await adapter.unsafe(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			id TEXT PRIMARY KEY,
			applied_at BIGINT NOT NULL
		)
	`);
	const recount = await adapter.get<{ claimed: number; corrected: number }>(
		`WITH claim AS (
			INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)
			ON CONFLICT (id) DO NOTHING
			RETURNING id
		), corrected AS (
			UPDATE accounts
			SET request_count = CASE
					WHEN accounts.request_count < accounts.total_requests THEN accounts.request_count
					WHEN c.oldest_row <= accounts.created_at + 86400000 THEN c.retained
					ELSE GREATEST(accounts.request_count - c.retained, 0)
				END,
				total_requests = CASE
					WHEN c.oldest_row <= accounts.created_at + 86400000 THEN c.retained
					ELSE GREATEST(accounts.total_requests - c.retained, 0)
				END
			FROM (
				SELECT account_used AS account_id,
					COUNT(*) AS retained,
					MIN(timestamp) AS oldest_row
				FROM requests
				WHERE account_used IS NOT NULL
				GROUP BY account_used
			) c
			WHERE c.account_id = accounts.id
				AND EXISTS (SELECT 1 FROM claim)
				AND (accounts.request_count >= 1.5 * c.retained
					OR accounts.total_requests >= 1.5 * c.retained)
			RETURNING 1
		)
		SELECT (SELECT COUNT(*) FROM claim)::int AS claimed,
			(SELECT COUNT(*) FROM corrected)::int AS corrected`,
		[RECOUNT_ACCOUNT_REQUESTS_V1, Date.now()],
	);
	if (recount?.claimed) {
		log.info(
			`Applied ${RECOUNT_ACCOUNT_REQUESTS_V1}: corrected ${recount.corrected} account request counter(s)`,
		);
	}

	await migrateApiKeyLimitsPg(adapter);
	await migrateApiKeySpendResetPg(adapter);

	// Refresh the planner statistics of the tables this run actually rewrote.
	// Skipped entirely when nothing was rewritten (a fresh install, or a
	// restart where every backfill matched zero rows).
	await analyzeRewrittenTablesPg(adapter, backfillWork);

	log.info("PostgreSQL migrations completed");
}

/** Add multi-window budgets and migrate the legacy budget exactly once. */
export async function migrateApiKeyLimitsPg(
	adapter: BunSqlAdapter,
): Promise<void> {
	const legacyModeColumn = await adapter.get<{ column_name: string }>(
		"SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'api_keys' AND column_name = 'limit_window_mode'",
	);
	// Mode and its legacy backfill must commit together: a restart after adding
	// mode must never skip an uncommitted conversion and silently lose a budget.
	const statements = [
		"ALTER TABLE requests ADD COLUMN IF NOT EXISTS limit_model TEXT",
		"ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS limit_window_mode TEXT NOT NULL DEFAULT 'calendar' CHECK (limit_window_mode IN ('calendar','rolling'))",
		"ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS family_combo_overrides TEXT",
		`CREATE TABLE IF NOT EXISTS api_key_limits (
   id TEXT PRIMARY KEY, api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
   scope_model TEXT, "window" TEXT NOT NULL CHECK ("window" IN ('hour','day','week','month')),
   limit_usd REAL NOT NULL CHECK (limit_usd > 0), enforce TEXT NOT NULL CHECK (enforce IN ('block','warn')),
   created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
   UNIQUE (api_key_id, scope_model, "window")
  )`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_api_key_limits_scope ON api_key_limits(api_key_id, (COALESCE(scope_model, '')), "window")`,
	];
	if (!legacyModeColumn) {
		statements.push(
			"UPDATE api_keys SET limit_window_mode = CASE WHEN limit_window = 'calendar_month' THEN 'calendar' ELSE 'rolling' END WHERE limit_usd > 0",
			`INSERT INTO api_key_limits (id, api_key_id, scope_model, "window", limit_usd, enforce, created_at, updated_at)
    SELECT 'legacy-' || id, id, NULL, CASE WHEN limit_window = 'rolling_7d' THEN 'week' ELSE 'month' END, limit_usd,
    CASE WHEN limit_enforce = 'warn' THEN 'warn' ELSE 'block' END, created_at, created_at
    FROM api_keys WHERE limit_usd > 0 ON CONFLICT DO NOTHING`,
		);
	}
	await adapter.atomicStatements(
		statements.map((sql) => ({ sql, params: [] })),
	);
}

/** Persist the budget reset boundary and the last actor on existing installations. */
export async function migrateApiKeySpendResetPg(
	adapter: BunSqlAdapter,
): Promise<void> {
	await adapter.unsafe(
		"ALTER TABLE requests ADD COLUMN IF NOT EXISTS spend_recorded_at BIGINT",
	);
	await adapter.unsafe(
		"ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS spend_reset_at BIGINT",
	);
	await adapter.unsafe(
		"ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS spend_reset_by TEXT",
	);
}
