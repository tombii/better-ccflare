import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { Logger } from "@better-ccflare/logger";
import { chmodOwnerOnly } from "./file-permissions";
import {
	addPerformanceIndexes,
	dropRedundantRequestIndexes,
} from "./performance-indexes";
import {
	addTokenHarborToAllowedProviders,
	isTokenHarborCustomEndpoint,
} from "./tokenharbor-promotion";

const log = new Logger("DatabaseMigrations");

const DEFAULT_BACKUP_RETENTION = 3;
const INTEGER_RE = /^\d+$/;

/** Marker id for the one-time double-counted request-counter correction. */
const RECOUNT_ACCOUNT_REQUESTS_V1 = "recount_account_requests_v1";

/**
 * Every column `runMigrations()` adds to `accounts` with `ALTER TABLE ADD
 * COLUMN`. The `account_tier` rebuild copies columns across by name and reads
 * `PRAGMA table_info` before those ALTERs run, so it needs this list to know
 * which columns it must carry even though the PRAGMA does not show them yet.
 *
 * Keep in sync with the ADD COLUMN statements in runMigrations(); the
 * `account_tier rebuild keeps every column` test fails if this drifts.
 */
const ACCOUNT_ADDITIVE_COLUMNS = [
	"rate_limited_until",
	"session_start",
	"session_request_count",
	"paused",
	"rate_limit_reset",
	"rate_limit_reset_at",
	"rate_limit_status",
	"rate_limit_remaining",
	"priority",
	"auto_fallback_enabled",
	"custom_endpoint",
	"auto_refresh_enabled",
	"model_mappings",
	"request_transformer",
	"cross_region_mode",
	"model_fallbacks",
	"billing_type",
	"auto_pause_on_overage_enabled",
	"pause_reason",
	"requires_reauth",
	"consecutive_rate_limits",
	"last_manual_reauth_at",
	"peak_hours_pause_enabled",
	"night_window_enabled",
	"usage_pause_five_hour_threshold",
	"usage_pause_weekly_threshold",
	"usage_pause_five_hour_enabled",
	"usage_pause_weekly_enabled",
	"refresh_token_issued_at",
	"rate_limited_at",
	"rate_limited_reason",
	"total_requests",
] as const;

/**
 * Keep at most this many `.backup.<timestamp>` files alongside the live DB.
 * Each backup is a full copy of the DB (multi-GB in practice), so without a
 * cap they accumulate quickly when rapid restarts trigger repeat migrations.
 *
 * Override with `BETTER_CCFLARE_MIGRATION_BACKUP_KEEP`. 0 disables pruning
 * entirely — operators who manage retention externally (e.g. via a separate
 * cron + S3 sync) can opt out without losing the pre-migration safety net.
 *
 * Inputs that look like garbled integers (`"3abc"`, `"1.5"`, `""`,
 * `"infinity"`) fall back to the default rather than silently truncating to
 * a partial parse — `Number.parseInt` is too forgiving for that.
 */
function getBackupRetention(): number {
	const raw = process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
	if (raw === undefined || raw === "") return DEFAULT_BACKUP_RETENTION;
	if (!INTEGER_RE.test(raw)) {
		log.warn(
			`BETTER_CCFLARE_MIGRATION_BACKUP_KEEP="${raw}" is not a non-negative integer — using default ${DEFAULT_BACKUP_RETENTION}`,
		);
		return DEFAULT_BACKUP_RETENTION;
	}
	return Number.parseInt(raw, 10);
}

function pruneOldBackups(absoluteSourcePath: string): void {
	const keep = getBackupRetention();
	// keep === 0 means "do nothing", not "delete everything" — leaves all
	// existing backups in place for operators managing retention externally.
	if (keep === 0) return;

	const dir = path.dirname(absoluteSourcePath);
	const base = path.basename(absoluteSourcePath);
	const prefix = `${base}.backup.`;

	let entries: string[];
	try {
		entries = fs.readdirSync(dir);
	} catch (error) {
		log.warn(
			`Could not list backup directory for pruning: ${(error as Error).message}`,
		);
		return;
	}

	// Order by the embedded `Date.now()` suffix, not mtime — survives clock
	// drift, `touch`, and rsync timestamps. Names whose suffix isn't a pure
	// integer (e.g. `db.backup.3abc`, `db.backup.notes`) are skipped — left
	// untouched on disk — to honour an operator's manually-renamed files.
	// `INTEGER_RE` matches before `parseInt` so trailing garbage can't
	// silently truncate `db.backup.3abc` to timestamp 3 and prune a file
	// that doesn't match the convention.
	const backups = entries
		.filter((name) => name.startsWith(prefix))
		.map((name) => ({ name, suffix: name.slice(prefix.length) }))
		.filter((entry) => INTEGER_RE.test(entry.suffix))
		.map((entry) => ({
			name: entry.name,
			ts: Number.parseInt(entry.suffix, 10),
		}))
		.sort((a, b) => b.ts - a.ts);

	const toDelete = backups.slice(keep);
	for (const entry of toDelete) {
		const filePath = path.join(dir, entry.name);
		try {
			fs.unlinkSync(filePath);
			log.info(`Pruned old DB backup: ${entry.name}`);
		} catch (error) {
			log.warn(
				`Failed to prune backup ${entry.name}: ${(error as Error).message}`,
			);
		}
	}
}

export function ensureSchema(db: Database): void {
	// Apply auto_vacuum = INCREMENTAL before any tables exist so fresh DBs are
	// born in incremental-vacuum mode. SQLite stores this in the DB header and
	// the mode can only change when no tables exist OR by a full VACUUM — once
	// committed, the periodic `PRAGMA incremental_vacuum(N)` worker can reclaim
	// free pages a chunk at a time without ever needing a multi-minute
	// blocking VACUUM. Existing DBs upgraded from auto_vacuum=NONE (mode 0)
	// take the one-shot migration VACUUM at server startup; this PRAGMA is a
	// no-op for them until that migration runs (see bootstrapAutoVacuum in
	// apps/server/src/server.ts).
	//
	// Gated on current mode === 0 to preserve `auto_vacuum=FULL` (mode 1) as
	// an explicit operator choice — SQLite quietly allows mode 1 → mode 2
	// transitions without VACUUM, and issuing the PRAGMA unconditionally
	// would silently rewrite that policy. (Greptile #230)
	const currentAutoVacuum = (
		db.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number }
	).auto_vacuum;
	if (currentAutoVacuum === 0) {
		db.exec("PRAGMA auto_vacuum = INCREMENTAL");
	}

	// Create accounts table
	db.run(`
		CREATE TABLE IF NOT EXISTS accounts (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			provider TEXT DEFAULT 'anthropic',
			api_key TEXT,
			refresh_token TEXT,
			access_token TEXT,
			expires_at INTEGER,
			created_at INTEGER NOT NULL,
			last_used INTEGER,
			request_count INTEGER DEFAULT 0,
			total_requests INTEGER DEFAULT 0,
			priority INTEGER DEFAULT 0,
			consecutive_rate_limits INTEGER NOT NULL DEFAULT 0,
			requires_reauth INTEGER DEFAULT 0,
			last_manual_reauth_at INTEGER,
			request_transformer TEXT,
			night_window_enabled INTEGER NOT NULL DEFAULT 0,
			plan_monthly_usd REAL
		)
	`);

	// Create requests table
	db.run(`
		CREATE TABLE IF NOT EXISTS requests (
			id TEXT PRIMARY KEY,
			timestamp INTEGER NOT NULL,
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
			project TEXT,
			billing_type TEXT DEFAULT 'api',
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
			spend_recorded_at INTEGER
		)
	`);

	// Create alerts table for threshold and anomaly alert history
	db.run(`
		CREATE TABLE IF NOT EXISTS alerts (
			id TEXT PRIMARY KEY,
			timestamp INTEGER NOT NULL,
			type TEXT NOT NULL,
			severity TEXT NOT NULL,
			title TEXT NOT NULL,
			message TEXT NOT NULL,
			value REAL,
			threshold REAL,
			account TEXT,
			model TEXT,
			project TEXT,
			request_id TEXT,
			acknowledged INTEGER NOT NULL DEFAULT 0
		)
	`);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_alerts_timestamp ON alerts(timestamp DESC)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_alerts_acknowledged ON alerts(acknowledged)`,
	);

	// Create request_payloads table for storing full request/response data
	//
	// `payload` holds the binary envelope (flags byte + zstd frame and/or
	// AES-GCM ciphertext) and is where every new row goes. `json` holds the
	// legacy text envelope (`zst:`/`enc:` + base64) written before the binary
	// format existed; it is NOT NULL because older databases were created
	// that way, and new rows leave it empty. Legacy rows age out through the
	// payload retention sweep, so no data migration is needed.
	db.run(`
		CREATE TABLE IF NOT EXISTS request_payloads (
			id TEXT PRIMARY KEY,
			json TEXT NOT NULL,
			payload BLOB,
			timestamp INTEGER,
			FOREIGN KEY (id) REFERENCES requests(id) ON DELETE CASCADE
		)
	`);

	// Index for efficient age-based payload cleanup — only if column exists
	// (may not exist if table was inherited from a legacy ccflare database)
	const payloadCols = (
		db.prepare("PRAGMA table_info(request_payloads)").all() as Array<{
			name: string;
		}>
	).map((c) => c.name);
	if (payloadCols.includes("timestamp")) {
		db.run(
			`CREATE INDEX IF NOT EXISTS idx_request_payloads_timestamp ON request_payloads(timestamp)`,
		);
	}

	// Create oauth_sessions table for secure PKCE verifier storage
	db.run(`
		CREATE TABLE IF NOT EXISTS oauth_sessions (
			id TEXT PRIMARY KEY,
			account_name TEXT NOT NULL,
			account_id TEXT,
			verifier TEXT NOT NULL,
			mode TEXT NOT NULL,
			custom_endpoint TEXT,
			priority INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL
		)
	`);

	// Create index for faster cleanup of expired sessions
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_oauth_sessions_expires ON oauth_sessions(expires_at)`,
	);

	// Create agent_preferences table for storing user-defined agent settings
	db.run(`
		CREATE TABLE IF NOT EXISTS agent_preferences (
			agent_id TEXT PRIMARY KEY,
			model TEXT NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`);

	// Create api_keys table for optional API authentication
	db.run(`
		CREATE TABLE IF NOT EXISTS api_keys (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			hashed_key TEXT NOT NULL UNIQUE,
			prefix_last_8 TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			last_used INTEGER,
			usage_count INTEGER DEFAULT 0,
			is_active INTEGER DEFAULT 1,
			allowed_accounts TEXT,
			allowed_models TEXT,
			allowed_providers TEXT,
			limit_usd REAL,
			limit_window TEXT,
			limit_enforce TEXT,
   limit_window_mode TEXT NOT NULL DEFAULT 'calendar' CHECK (limit_window_mode IN ('calendar', 'rolling')),
   family_combo_overrides TEXT,
   spend_reset_at INTEGER,
   spend_reset_by TEXT
		)
	`);

	// Multi-window limits are available on fresh installations before upgrades.
	db.run(`CREATE TABLE IF NOT EXISTS api_key_limits (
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
	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_api_key_limits_scope ON api_key_limits(api_key_id, (COALESCE(scope_model, '')), "window")`,
	);

	// Create index for faster API key lookups
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_api_keys_hashed_key ON api_keys(hashed_key)`,
	);

	// Create index for active API keys
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active)`,
	);

	// Create model_translations table for mapping client model names to Bedrock model IDs
	db.run(`
		CREATE TABLE IF NOT EXISTS model_translations (
			id TEXT PRIMARY KEY,
			client_name TEXT NOT NULL,
			bedrock_model_id TEXT NOT NULL,
			is_default INTEGER DEFAULT 1,
			auto_discovered INTEGER DEFAULT 0,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`);

	// Create index for fast lookups by client name
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_model_translations_client_name ON model_translations(client_name)`,
	);

	// Create unique index to prevent duplicate mappings
	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_model_translations_unique ON model_translations(client_name, bedrock_model_id)`,
	);

	// Create combos table
	db.run(`
		CREATE TABLE IF NOT EXISTS combos (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			description TEXT,
			enabled INTEGER DEFAULT 1,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`);

	// Create combo_slots table
	// account_id CASCADE: deleting an account removes its slots (REQ-17)
	// combo_id CASCADE: deleting a combo removes all its slots (REQ-18)
	db.run(`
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

	// Index for fast slot lookups by combo, ordered by priority
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_combo_slots_combo_id ON combo_slots(combo_id, priority)`,
	);

	// Unique constraint to prevent duplicate (combo_id, account_id, model) slots
	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_combo_slots_unique ON combo_slots(combo_id, account_id, model)`,
	);

	// Create combo_family_assignments table
	// combo_id SET NULL: deleting a combo clears the family assignment without error
	db.run(`
		CREATE TABLE IF NOT EXISTS combo_family_assignments (
			family TEXT PRIMARY KEY,
			combo_id TEXT,
			enabled INTEGER DEFAULT 0,
			FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE SET NULL
		)
	`);

	// Seed the canonical families so fresh installs have assignment rows
	// (INSERT OR IGNORE also backfills new families on existing installs)
	db.run(`
		INSERT OR IGNORE INTO combo_family_assignments (family, combo_id, enabled)
		VALUES ('fable',  NULL, 0),
		       ('opus',   NULL, 0),
		       ('sonnet', NULL, 0),
		       ('haiku',  NULL, 0);
	`);

	// Create strategies table
	db.run(`
		CREATE TABLE IF NOT EXISTS strategies (
			name TEXT PRIMARY KEY,
			config TEXT NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`);

	// Create usage_snapshots table: time series of per-account usage-window
	// utilization (0–100) captured on each /oauth/usage poll. Append-only, no
	// surrogate key; queried and pruned by (account_id, window_key, timestamp).
	db.run(`
		CREATE TABLE IF NOT EXISTS usage_snapshots (
			account_id TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			window_key TEXT NOT NULL,
			utilization REAL NOT NULL,
			resets_at INTEGER
		)
	`);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_usage_snapshots_acct_win_time ON usage_snapshots(account_id, window_key, timestamp DESC)`,
	);
	// Secondary index on timestamp alone so retention pruning
	// (`DELETE ... WHERE timestamp < ?`) uses an index instead of full-scanning —
	// the composite index above can't serve it because timestamp isn't leading.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_usage_snapshots_ts ON usage_snapshots(timestamp)`,
	);

	// Create instance_heartbeats table: per-process heartbeat for the
	// multi-instance guard (see packages/database/src/multi-instance-guard.ts
	// and tombii/better-ccflare#351). Each instance writes one row and
	// refreshes `last_heartbeat` on a tick. Rows older than the expiry
	// window are treated as dead predecessors so a crash never blocks a
	// legitimate restart.
	db.run(`
		CREATE TABLE IF NOT EXISTS instance_heartbeats (
			instance_id TEXT PRIMARY KEY,
			hostname TEXT NOT NULL,
			pid INTEGER NOT NULL,
			started_at INTEGER NOT NULL,
			last_heartbeat INTEGER NOT NULL,
			node_version TEXT NOT NULL,
			db_dialect TEXT NOT NULL
		)
	`);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_instance_heartbeats_last_heartbeat ON instance_heartbeats(last_heartbeat)`,
	);

	// Create search_providers table: third-party web-search APIs (Tavily, ...)
	// routed to by the proxy. `api_key` is stored plaintext like accounts'
	// keys but never leaves the server — the API only ever sees a mask.
	// `status` / `cooldown_until` hold the last health probe result.
	createSearchProvidersTable(db);

	// Create web_tool_calls table: one row per intercepted web tool call
	// (web_search, later web_fetch). These requests never select an account,
	// so they write no `requests` row — this is their only record.
	createWebToolCallsTable(db);

	// Applied one-time data migrations, so they run exactly once per database.
	db.run(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			id TEXT PRIMARY KEY,
			applied_at BIGINT NOT NULL
		)
	`);
}

/**
 * Shared DDL for the `search_providers` table and its indexes. Called from
 * both `ensureSchema()` (fresh DBs) and `runMigrations()` (upgrades).
 */
function createSearchProvidersTable(db: Database): void {
	db.run(`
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
			status_checked_at INTEGER,
			cooldown_until INTEGER,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_search_providers_priority ON search_providers(priority)`,
	);
	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_search_providers_label ON search_providers(label)`,
	);
}

/**
 * Shared DDL for the `web_tool_calls` table and its indexes. Called from
 * both `ensureSchema()` (fresh DBs) and `runMigrations()` (upgrades).
 *
 * `status` is one of:
 * - 'ok'          served locally; result_count set (0 = no results)
 * - 'error'       a provider was tried and failed; nothing else served it
 * - 'fallthrough' no provider was eligible / the chain gave up, so the
 *                 request went upstream (still paid for at Anthropic)
 *
 * `estimated_cost_usd` is a placeholder, always NULL today: nothing computes
 * or writes pricing. Cost modelling was deprioritised.
 *
 * `query_text` is deliberate, and is the one place this table stores prompt
 * content. A search trace without its query cannot answer "what search ran",
 * which is the table's whole purpose. It is retained on the request-metadata
 * window (90 days by default) rather than the 1-day payload window: a query
 * is closer to a requested URL than to a conversation body. Set
 * REQUEST_RETENTION_DAYS lower if that trade is not acceptable.
 */
function createWebToolCallsTable(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS web_tool_calls (
			id TEXT PRIMARY KEY,
			timestamp INTEGER NOT NULL,
			tool TEXT NOT NULL,
			provider_id TEXT,
			provider_kind TEXT,
			account_id TEXT,
			project TEXT,
			query_text TEXT,
			query_chars INTEGER NOT NULL,
			result_count INTEGER,
			latency_ms INTEGER NOT NULL,
			status TEXT NOT NULL,
			error_code TEXT,
			estimated_cost_usd REAL
		)
	`);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_web_tool_calls_timestamp ON web_tool_calls(timestamp DESC)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_web_tool_calls_kind_timestamp ON web_tool_calls(provider_kind, timestamp DESC)`,
	);
}

/**
 * Collapse duplicate `(name, provider, COALESCE(custom_endpoint,''))` rows in
 * the `accounts` table into a single survivor per tuple, while preserving as
 * much working account state as possible.
 *
 * Survivor selection (deterministic, stable across rows):
 *   1. Most recent `last_used` (most-recently-active row, which is most
 *      likely to hold working OAuth credentials).
 *   2. Most recent `refresh_token_issued_at` (freshest tokens win on ties).
 *   3. Most recent `created_at` (newer row wins on ties — mirror of the
 *      intuition that the newer row represents the operator's "current"
 *      intent for that account name).
 *   4. Smallest `rowid` (final tiebreak; monotone insert order — gives the
 *      older insert a deterministic stable choice when all three timestamps
 *      above are NULL).
 *
 * For each tuple group the non-survivor rows are deleted only after their
 * state has been merged into the survivor and every dependent row
 * (`combo_slots.account_id`, `requests.account_used`,
 * `usage_snapshots.account_id`) has been repointed at the survivor's id.
 * State that is merged into the survivor:
 *   - `refresh_token`, `access_token`, `expires_at`: from the row whose
 *     `refresh_token_issued_at` is most recent (i.e. freshest credentials).
 *   - `api_key`: from the row whose `refresh_token_issued_at`/`created_at`
 *     is most recent among rows with a non-empty api_key (API-key providers
 *     would otherwise lose their key if a stale OAuth duplicate "won" the
 *     survivor selection).
 *   - `last_used`, `rate_limited_until`, `session_start`, `rate_limit_reset`,
 *     `refresh_token_issued_at`: MAX (most-recent state wins).
 *   - `created_at`: MIN (preserves the original creation time).
 *   - `request_count`, `total_requests`, `session_request_count`: SUM
 *     (no request accounting is lost across the merge).
 *   - `priority`, `consecutive_rate_limits`, `paused`, `requires_reauth`:
 *     MAX (most-restrictive setting wins; e.g. if any duplicate is paused,
 *     the merged survivor is paused).
 *
 * The function is idempotent — running it on an already-deduped accounts
 * table is a no-op. It must be called inside a transaction (runMigrations
 * wraps it in `db.transaction(() => { ... })`).
 */
function collapseAccountDuplicatesPreservingState(db: Database): void {
	// The merge below orders by refresh_token_issued_at and reads columns that
	// additive migrations introduce. It is called before those migrations run,
	// so on a legacy database they may not exist yet — restore the ones it
	// needs first. None of these carry account state that can be lost: without
	// the column there is nothing to preserve.
	const present = new Set(
		(
			db.prepare("PRAGMA table_info(accounts)").all() as Array<{ name: string }>
		).map((c) => c.name),
	);
	for (const [column, decl] of [
		["refresh_token_issued_at", "INTEGER"],
		["last_manual_reauth_at", "INTEGER"],
		["consecutive_rate_limits", "INTEGER NOT NULL DEFAULT 0"],
		["peak_hours_pause_enabled", "INTEGER NOT NULL DEFAULT 0"],
		["billing_type", "TEXT DEFAULT NULL"],
		["rate_limit_reset_at", "INTEGER"],
		["rate_limited_at", "INTEGER"],
		["rate_limited_reason", "TEXT"],
	] as const) {
		if (!present.has(column)) {
			db.prepare(`ALTER TABLE accounts ADD COLUMN ${column} ${decl}`).run();
			present.add(column);
		}
	}

	// Find every tuple (name, provider, COALESCE(custom_endpoint,'')) that
	// currently has more than one row. For each, pick the survivor and merge.
	const dupGroups = db
		.prepare(
			`SELECT name, provider, COALESCE(custom_endpoint, '') AS ep
			 FROM accounts
			 GROUP BY name, provider, COALESCE(custom_endpoint, '')
			 HAVING COUNT(*) > 1`,
		)
		.all() as Array<{ name: string; provider: string; ep: string }>;

	if (dupGroups.length === 0) {
		return;
	}

	const pickSurvivor = db.prepare(
		`SELECT rowid AS survivor_rowid, id AS survivor_id
		 FROM accounts
		 WHERE name = ? AND provider = ? AND COALESCE(custom_endpoint, '') = ?
		 ORDER BY
		   COALESCE(last_used, 0) DESC,
		   COALESCE(refresh_token_issued_at, 0) DESC,
		   created_at DESC,
		   rowid ASC
		 LIMIT 1`,
	);

	const findDiscardedIds = db.prepare(
		`SELECT id FROM accounts
		 WHERE name = ? AND provider = ? AND COALESCE(custom_endpoint, '') = ?
		   AND rowid != ?`,
	);

	// Merged freshest-credentials lookup. The "best" credentials come from a
	// single row — the one with the most recent refresh_token_issued_at among
	// rows that have a non-empty refresh_token — so refresh_token, access_token
	// and expires_at are guaranteed consistent with each other (otherwise we
	// could pair an access_token from one row with a refresh_token from
	// another, which would never successfully refresh). If no row in the group
	// has a refresh_token at all (e.g. all rows are API-key providers) we fall
	// back to picking the most-recently-issued api_key from any row.
	const bestCredentials = db.prepare(
		`SELECT
		   (SELECT refresh_token FROM accounts
		    WHERE rowid = (
		      SELECT rowid FROM accounts
		      WHERE name = ? AND provider = ? AND COALESCE(custom_endpoint, '') = ?
		        AND refresh_token IS NOT NULL AND refresh_token != ''
		      ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, rowid ASC
		      LIMIT 1
		    )) AS merged_refresh_token,
		   (SELECT access_token FROM accounts
		    WHERE rowid = (
		      SELECT rowid FROM accounts
		      WHERE name = ? AND provider = ? AND COALESCE(custom_endpoint, '') = ?
		        AND refresh_token IS NOT NULL AND refresh_token != ''
		      ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, rowid ASC
		      LIMIT 1
		    )) AS merged_access_token,
		   (SELECT expires_at FROM accounts
		    WHERE rowid = (
		      SELECT rowid FROM accounts
		      WHERE name = ? AND provider = ? AND COALESCE(custom_endpoint, '') = ?
		        AND refresh_token IS NOT NULL AND refresh_token != ''
		      ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, rowid ASC
		      LIMIT 1
		    )) AS merged_expires_at,
		   (SELECT refresh_token_issued_at FROM accounts
		    WHERE rowid = (
		      SELECT rowid FROM accounts
		      WHERE name = ? AND provider = ? AND COALESCE(custom_endpoint, '') = ?
		        AND refresh_token IS NOT NULL AND refresh_token != ''
		      ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, rowid ASC
		      LIMIT 1
		    )) AS merged_refresh_token_issued_at,
		   (SELECT api_key FROM accounts
		    WHERE name = ? AND provider = ? AND COALESCE(custom_endpoint, '') = ?
		      AND api_key IS NOT NULL AND api_key != ''
		    ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, created_at DESC, rowid ASC
		    LIMIT 1) AS merged_api_key`,
	);

	// Merge policy, one rule per column. Every non-key column on the accounts
	// table appears here or is deliberately excluded below — a column that is
	// silently absent is how a discarded duplicate's only copy of a value gets
	// destroyed, which is the whole failure mode this collapse has to avoid.
	//
	//   MAX      — timestamps/counters where "the most advanced value" is the
	//              safe one to keep (a cooldown must not be shortened by the
	//              collapse), and the 0/1 flag columns, where enabled wins.
	//   MIN      — created_at (oldest birth) and rate_limit_remaining (the most
	//              conservative estimate of what is left).
	//   SUM      — lifetime counters, so history is preserved. session_request_count
	//              is NOT summed: it counts one session, so the survivor takes the
	//              count from the row owning the latest session_start.
	//   COALESCE — survivor's own value if it has one, otherwise the freshest
	//              non-NULL from the group. Used for credentials and for config
	//              columns where there is no meaningful ordering.
	//
	// NOTE on the 0/1 flag columns: they are INTEGER, not BOOLEAN, and 0 is a
	// legitimate stored value rather than "unset". MAX therefore means "if any
	// duplicate had this enabled, the survivor keeps it enabled" — the same
	// treatment `paused` and `requires_reauth` already had. It is a deliberate
	// policy choice, not a coincidence of the aggregate.
	//
	// Deliberately NOT merged: id (the survivor keeps its own, and every
	// dependent row is repointed to it), and name / provider / custom_endpoint,
	// which are the dedup key itself and are identical across the group by
	// construction.
	//
	// Named parameters rather than positional: this statement previously bound
	// 42 positional `?`s, most of them the same (name, provider, endpoint)
	// triple repeated per column. Adding columns to that was a silent-corruption
	// hazard — one misplaced argument shifts every subsequent binding.
	const groupScope = `WHERE name = $name AND provider = $provider
		                      AND COALESCE(custom_endpoint, '') = $ep`;
	// Freshest non-NULL value of a column across the duplicate group, using the
	// same ordering that picks the credential set: newest refresh token first,
	// then newest row.
	const freshest = (col: string) =>
		`(SELECT ${col} FROM accounts ${groupScope} AND ${col} IS NOT NULL
		    ORDER BY COALESCE(refresh_token_issued_at, 0) DESC, created_at DESC, rowid ASC
		    LIMIT 1)`;
	const agg = (fn: "MAX" | "MIN" | "SUM", col: string, dflt = "0") =>
		`(SELECT ${fn}(COALESCE(${col}, ${dflt})) FROM accounts ${groupScope})`;

	const mergeSurvivor = db.prepare(
		`UPDATE accounts SET
		   refresh_token = $refresh_token,
		   access_token = $access_token,
		   expires_at = $expires_at,
		   refresh_token_issued_at = $refresh_token_issued_at,
		   api_key = COALESCE(api_key, $api_key),
		   last_used = ${agg("MAX", "last_used")},
		   created_at = (SELECT MIN(created_at) FROM accounts ${groupScope}),
		   request_count = ${agg("SUM", "request_count")},
		   total_requests = ${agg("SUM", "total_requests")},
		   session_request_count = (SELECT COALESCE(session_request_count, 0) FROM accounts ${groupScope}
		                            ORDER BY COALESCE(session_start, 0) DESC, rowid ASC LIMIT 1),
		   priority = ${agg("MAX", "priority")},
		   consecutive_rate_limits = ${agg("MAX", "consecutive_rate_limits")},
		   rate_limited_until = ${agg("MAX", "rate_limited_until")},
		   session_start = ${agg("MAX", "session_start")},
		   rate_limit_reset = ${agg("MAX", "rate_limit_reset")},
		   paused = ${agg("MAX", "paused")},
		   requires_reauth = ${agg("MAX", "requires_reauth")},
		   rate_limited_at = ${agg("MAX", "rate_limited_at")},
		   auto_fallback_enabled = ${agg("MAX", "auto_fallback_enabled")},
		   auto_refresh_enabled = ${agg("MAX", "auto_refresh_enabled")},
		   auto_pause_on_overage_enabled = ${agg("MAX", "auto_pause_on_overage_enabled")},
		   peak_hours_pause_enabled = ${agg("MAX", "peak_hours_pause_enabled")},
		   rate_limit_remaining = (SELECT MIN(rate_limit_remaining) FROM accounts
		                           ${groupScope} AND rate_limit_remaining IS NOT NULL),
		   rate_limit_status = COALESCE(rate_limit_status, ${freshest("rate_limit_status")}),
		   pause_reason = COALESCE(pause_reason, ${freshest("pause_reason")}),
		   rate_limited_reason = COALESCE(rate_limited_reason, ${freshest("rate_limited_reason")}),
		   model_mappings = COALESCE(model_mappings, ${freshest("model_mappings")}),
		   request_transformer = COALESCE(request_transformer, ${freshest("request_transformer")}),
		   model_fallbacks = COALESCE(model_fallbacks, ${freshest("model_fallbacks")}),
		   cross_region_mode = COALESCE(cross_region_mode, ${freshest("cross_region_mode")}),
		   usage_pause_five_hour_threshold = COALESCE(usage_pause_five_hour_threshold, ${freshest("usage_pause_five_hour_threshold")}),
		   usage_pause_weekly_threshold = COALESCE(usage_pause_weekly_threshold, ${freshest("usage_pause_weekly_threshold")}),
		   usage_pause_five_hour_enabled = ${agg("MAX", "usage_pause_five_hour_enabled")},
		   usage_pause_weekly_enabled = ${agg("MAX", "usage_pause_weekly_enabled")},
		   billing_type = COALESCE(billing_type, ${freshest("billing_type")})
		 WHERE rowid = $rowid`,
	);

	let totalDeleted = 0;
	let totalRepointedSlots = 0;
	let totalRepointedRequests = 0;
	let totalRepointedSnapshots = 0;

	for (const grp of dupGroups) {
		const survivor = pickSurvivor.get(grp.name, grp.provider, grp.ep) as {
			survivor_rowid: number;
			survivor_id: string;
		};
		if (!survivor) {
			continue;
		}

		const discardedRows = findDiscardedIds.all(
			grp.name,
			grp.provider,
			grp.ep,
			survivor.survivor_rowid,
		) as Array<{ id: string }>;
		const discardedIds = discardedRows.map((r) => r.id);

		const merged = bestCredentials.get(
			grp.name,
			grp.provider,
			grp.ep, // refresh_token subquery
			grp.name,
			grp.provider,
			grp.ep, // access_token subquery
			grp.name,
			grp.provider,
			grp.ep, // expires_at subquery
			grp.name,
			grp.provider,
			grp.ep, // refresh_token_issued_at subquery
			grp.name,
			grp.provider,
			grp.ep, // api_key subquery
		) as {
			merged_refresh_token: string | null;
			merged_access_token: string | null;
			merged_expires_at: number | null;
			merged_refresh_token_issued_at: number | null;
			merged_api_key: string | null;
		};

		// The merge UPDATE has 12 aggregate subqueries × 3 group-key params each
		// (= 36 placeholders), plus 5 credential pre-fills (refresh_token,
		// access_token, expires_at, refresh_token_issued_at, api_key) and the
		// final WHERE rowid = ?. Total 42 placeholders. Bindings are
		// positional; the order below mirrors the `?` positions in the SQL.
		mergeSurvivor.run({
			$refresh_token: merged.merged_refresh_token,
			$access_token: merged.merged_access_token,
			$expires_at: merged.merged_expires_at,
			$refresh_token_issued_at: merged.merged_refresh_token_issued_at,
			$api_key: merged.merged_api_key,
			$name: grp.name,
			$provider: grp.provider,
			$ep: grp.ep,
			$rowid: survivor.survivor_rowid,
		});

		if (discardedIds.length > 0) {
			const placeholders = discardedIds.map(() => "?").join(",");
			const repointSlots = db
				.prepare(
					`UPDATE combo_slots SET account_id = ? WHERE account_id IN (${placeholders})`,
				)
				.run(survivor.survivor_id, ...discardedIds);
			const repointRequests = db
				.prepare(
					`UPDATE requests SET account_used = ? WHERE account_used IN (${placeholders})`,
				)
				.run(survivor.survivor_id, ...discardedIds);
			const repointSnapshots = db
				.prepare(
					`UPDATE usage_snapshots SET account_id = ? WHERE account_id IN (${placeholders})`,
				)
				.run(survivor.survivor_id, ...discardedIds);

			const deleted = db
				.prepare(`DELETE FROM accounts WHERE id IN (${placeholders})`)
				.run(...discardedIds).changes;

			totalDeleted += deleted;
			totalRepointedSlots += Number(repointSlots.changes ?? 0);
			totalRepointedRequests += Number(repointRequests.changes ?? 0);
			totalRepointedSnapshots += Number(repointSnapshots.changes ?? 0);
		}
	}

	if (totalDeleted > 0) {
		log.warn(
			`Collapsed ${totalDeleted} duplicate account row(s) across ${dupGroups.length} ` +
				`(name, provider, COALESCE(custom_endpoint,'')) tuple group(s) before creating ` +
				`UNIQUE index. Each group kept the row with the freshest credentials (most ` +
				`recent last_used → refresh_token_issued_at → created_at → smallest rowid) ` +
				`and merged request counts / priority / paused state from the rest. ` +
				`Repointed ${totalRepointedSlots} combo slot(s), ${totalRepointedRequests} ` +
				`request-history row(s), and ${totalRepointedSnapshots} usage-snapshot row(s) ` +
				`to the surviving account ids.`,
		);
	}
}

/**
 * Create the UNIQUE index on `(name, provider, COALESCE(custom_endpoint,''))`
 * that enforces atomic account uniqueness, collapsing existing duplicates
 * first.
 *
 * Why the DB constraint: the previous SELECT-then-INSERT pre-check in
 * `assertAccountNameAvailable` is non-atomic and lets concurrent adds (or any
 * path that bypasses the pre-check — e.g. cli-commands, oauth-flow,
 * dashboard-web direct inserts) persist duplicate rows. The constraint closes
 * the race; the pre-check remains as a friendly fast-path that returns a clean
 * 400 without a wasted INSERT round-trip.
 *
 * The index cannot be created while duplicates exist — `CREATE UNIQUE INDEX`
 * fails with "UNIQUE constraint failed" on the first colliding row — so
 * duplicates are collapsed per tuple BEFORE creating it, **without destroying
 * account state**: keep the row most likely to still hold working
 * credentials, merge the others' state into it, and repoint every dependent
 * row (combo_slots, requests, usage_snapshots) at the surviving id. An earlier
 * implementation kept the arbitrary minimum-rowid row and DELETED the rest;
 * that silently dropped live OAuth refresh tokens, cascade-removed combo
 * slots, and orphaned request history rows whose `account_used` pointed at the
 * deleted id.
 *
 * Idempotent: if the index already exists, skip both the dedup and the
 * CREATE. Callers rely on that — it runs once on the normal path and again
 * after the accounts rebuilds, which `DROP TABLE` the index.
 */
function ensureUniqueAccountsIndex(db: Database): void {
	const alreadyExists = db
		.prepare(
			`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_accounts_unique_name_provider_endpoint'`,
		)
		.get();
	if (alreadyExists) return;

	collapseAccountDuplicatesPreservingState(db);
	db.prepare(
		`CREATE UNIQUE INDEX idx_accounts_unique_name_provider_endpoint
		 ON accounts(name, provider, COALESCE(custom_endpoint, ''))`,
	).run();
	log.info(
		"Created UNIQUE index idx_accounts_unique_name_provider_endpoint on accounts",
	);
}

/**
 * The exact key `idx_accounts_priority` must have. Both leading columns are
 * DESC so the dashboard list (`ORDER BY priority DESC, request_count DESC`)
 * is served by a plain index scan rather than an index scan plus a sort.
 * Mirrors performance-indexes.ts and migrations-pg.ts — all three change
 * together.
 */
const ACCOUNTS_PRIORITY_INDEX_SHAPE = [
	{ name: "priority", desc: 1 },
	{ name: "request_count", desc: 1 },
	{ name: "last_used", desc: 0 },
] as const;

/**
 * True when `idx_accounts_priority` exists AND has the key in
 * `ACCOUNTS_PRIORITY_INDEX_SHAPE`. Reads the actual key columns rather than
 * the stored `CREATE INDEX` text, so it is insensitive to formatting, and it
 * reports false when the index is missing (nothing to drop) or carries an
 * older definition (the legacy single-column `(priority)`, or the
 * mixed-direction composite).
 */
function accountsPriorityIndexHasExpectedShape(db: Database): boolean {
	const exists = db
		.prepare(
			`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_accounts_priority'`,
		)
		.get();
	if (!exists) return false;

	const keyColumns = (
		db.prepare("PRAGMA index_xinfo(idx_accounts_priority)").all() as Array<{
			seqno: number;
			name: string | null;
			key: number;
			desc: number;
		}>
	)
		.filter((c) => c.key === 1 && c.name !== null)
		.sort((a, b) => a.seqno - b.seqno)
		.map((c) => ({ name: c.name, desc: c.desc }));

	return (
		keyColumns.length === ACCOUNTS_PRIORITY_INDEX_SHAPE.length &&
		keyColumns.every(
			(c, i) =>
				c.name === ACCOUNTS_PRIORITY_INDEX_SHAPE[i]?.name &&
				c.desc === ACCOUNTS_PRIORITY_INDEX_SHAPE[i]?.desc,
		)
	);
}

export function runMigrations(db: Database, dbPath?: string): void {
	// Ensure base schema exists first (outside transaction as it creates tables)
	ensureSchema(db);

	// Check if columns exist before adding them
	const accountsInfo = db
		.prepare("PRAGMA table_info(accounts)")
		.all() as Array<{
		cid: number;
		name: string;
		type: string;
		notnull: number;
		// biome-ignore lint/suspicious/noExplicitAny: SQLite pragma can return various default value types
		dflt_value: any;
		pk: number;
	}>;

	const initialAccountsColumnNames = accountsInfo.map((col) => col.name);

	// Check final column structure to determine if backup is needed
	const finalAccountsColumns = db
		.prepare("PRAGMA table_info(accounts)")
		.all() as Array<{
		cid: number;
		name: string;
		type: string;
		notnull: number;
		// biome-ignore lint/suspicious/noExplicitAny: SQLite pragma can return various default value types
		dflt_value: any;
		pk: number;
	}>;

	const finalAccountsColumnNames = finalAccountsColumns.map((col) => col.name);

	// Check oauth_sessions table as well
	const finalOAuthColumns = db
		.prepare("PRAGMA table_info(oauth_sessions)")
		.all() as Array<{
		cid: number;
		name: string;
		type: string;
		notnull: number;
		// biome-ignore lint/suspicious/noExplicitAny: SQLite pragma can return various default value types
		dflt_value: any;
		pk: number;
	}>;

	const finalOAuthColumnNames = finalOAuthColumns.map((col) => col.name);

	// Query remaining tables for the per-column ALTER TABLE checks below.
	// (Backup gating, `willMutate`, only consults the accounts/oauth_sessions
	// table info already read above; these reads feed the additive migrations.)
	const requestsInfo = db
		.prepare("PRAGMA table_info(requests)")
		.all() as Array<{ name: string }>;
	const requestsColumnNames = requestsInfo.map((col) => col.name);

	const requestPayloadsInfo = db
		.prepare("PRAGMA table_info(request_payloads)")
		.all() as Array<{ name: string }>;
	const requestPayloadsColumnNames = requestPayloadsInfo.map((col) => col.name);

	const apiKeysInfo = db.prepare("PRAGMA table_info(api_keys)").all() as Array<{
		name: string;
	}>;
	const apiKeysColumnNames = apiKeysInfo.map((col) => col.name);

	const oauthSessionsInfo = db
		.prepare("PRAGMA table_info(oauth_sessions)")
		.all() as Array<{ name: string }>;
	const initialOauthSessionsColumnNames = oauthSessionsInfo.map(
		(col) => col.name,
	);

	const refreshTokenCol = accountsInfo.find(
		(col) => col.name === "refresh_token",
	);

	// A migration mutates the DB irreversibly when it drops a column, rebuilds a
	// table, or relaxes a NOT NULL constraint (SQLite does table rebuilds for
	// these). If those fail mid-flight, restoring from the pre-migration backup
	// is the only way to recover the dropped data.
	//
	// Plain `ALTER TABLE ADD COLUMN` is reversible (just drop the column or
	// re-run the migration on a fresh DB) and rolls back cleanly inside the
	// migration transaction, so it doesn't need a multi-GB file copy of the
	// live DB ahead of every restart.
	const willMutate =
		(refreshTokenCol && refreshTokenCol.notnull === 1) ||
		finalAccountsColumnNames.includes("account_tier") ||
		finalOAuthColumnNames.includes("tier");

	// Create backup before *destructive* schema modifications only.
	if (willMutate && dbPath && dbPath !== "") {
		try {
			const absoluteSourcePath = path.resolve(dbPath);

			if (
				absoluteSourcePath.includes("../") ||
				absoluteSourcePath.includes("..\\") ||
				absoluteSourcePath.endsWith("..") ||
				absoluteSourcePath.startsWith("..")
			) {
				log.warn(`Unsafe path detected: ${dbPath}. Skipping backup.`);
			} else if (fs.existsSync(absoluteSourcePath)) {
				const stats = fs.statSync(absoluteSourcePath);
				if (!stats.isFile()) {
					log.warn(
						`Database path is not a file: ${absoluteSourcePath}. Skipping backup.`,
					);
				} else if (stats.size === 0) {
					log.debug("Database file is empty, skipping backup.");
				} else {
					const backupPath = `${absoluteSourcePath}.backup.${Date.now()}`;
					// VACUUM INTO writes a defragmented copy via SQLite's pager.
					// vs fs.copyFileSync: atomic page-by-page (no torn output mid-write
					// across a checkpoint), produces a smaller file, and doesn't race
					// the migration's own writes. Two-phase rename avoids leaving a
					// half-written `.backup.<ts>` if SIGTERM hits mid-VACUUM.
					const tempBackupPath = `${backupPath}.partial`;
					// SQLite string literals only need single-quote doubling for
					// escaping — backslash is not special. Embedding the path as a
					// quoted literal is required because VACUUM INTO does not
					// support host parameter binding for the destination path.
					const escapedTempPath = tempBackupPath.replace(/'/g, "''");
					try {
						// VACUUM INTO refuses if the target exists, and a SIGTERM during
						// a previous attempt may have left one behind. Unlink directly
						// and swallow ENOENT (no exists+unlink TOCTOU window — a parallel
						// cleanup between the two calls would otherwise misreport the
						// race as a backup failure).
						try {
							fs.unlinkSync(tempBackupPath);
						} catch (e) {
							if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
						}
						db.exec(`VACUUM INTO '${escapedTempPath}'`);
						fs.renameSync(tempBackupPath, backupPath);
						// The backup is a full copy of the DB, tokens included, and
						// VACUUM INTO creates it 0644 under the default umask.
						chmodOwnerOnly(backupPath, 0o600);
						log.info(`Database backup created at: ${backupPath}`);
						pruneOldBackups(absoluteSourcePath);
					} catch (vacuumError) {
						try {
							fs.unlinkSync(tempBackupPath);
						} catch {
							// Best-effort cleanup; ENOENT here is the normal case
							// (VACUUM never created the file).
						}
						throw vacuumError;
					}
				}
			} else {
				log.warn(
					`Database file does not exist at path: ${absoluteSourcePath}. Skipping backup.`,
				);
			}
		} catch (error) {
			log.warn(
				`Error during database backup: ${(error as Error).message}. Skipping backup.`,
			);
		}
	}

	// Wrap database operations in a transaction for atomicity
	const migrationTx = db.transaction(() => {
		// Add rate_limited_until column if it doesn't exist
		if (!initialAccountsColumnNames.includes("rate_limited_until")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN rate_limited_until INTEGER",
			).run();
			log.info("Added rate_limited_until column to accounts table");
		}

		// Add session_start column if it doesn't exist
		if (!initialAccountsColumnNames.includes("session_start")) {
			db.prepare("ALTER TABLE accounts ADD COLUMN session_start INTEGER").run();
			log.info("Added session_start column to accounts table");
		}

		// Add session_request_count column if it doesn't exist
		if (!initialAccountsColumnNames.includes("session_request_count")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN session_request_count INTEGER DEFAULT 0",
			).run();
			log.info("Added session_request_count column to accounts table");
		}

		// Add paused column if it doesn't exist
		if (!initialAccountsColumnNames.includes("paused")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN paused INTEGER DEFAULT 0",
			).run();
			log.info("Added paused column to accounts table");
		}

		// Add rate_limit_reset column if it doesn't exist
		if (!initialAccountsColumnNames.includes("rate_limit_reset")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN rate_limit_reset INTEGER",
			).run();
			log.info("Added rate_limit_reset column to accounts table");
		}

		// Add rate_limit_reset_at column if it doesn't exist
		if (!initialAccountsColumnNames.includes("rate_limit_reset_at")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN rate_limit_reset_at INTEGER",
			).run();
			log.info("Added rate_limit_reset_at column to accounts table");
		}

		// Add rate_limit_status column if it doesn't exist
		if (!initialAccountsColumnNames.includes("rate_limit_status")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN rate_limit_status TEXT",
			).run();
			log.info("Added rate_limit_status column to accounts table");
		}

		// Add rate_limit_remaining column if it doesn't exist
		if (!initialAccountsColumnNames.includes("rate_limit_remaining")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN rate_limit_remaining INTEGER",
			).run();
			log.info("Added rate_limit_remaining column to accounts table");
		}

		// Add priority column if it doesn't exist
		if (!initialAccountsColumnNames.includes("priority")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN priority INTEGER DEFAULT 0",
			).run();
			log.info("Added priority column to accounts table");
		}

		// Add auto_fallback_enabled column if it doesn't exist
		if (!initialAccountsColumnNames.includes("auto_fallback_enabled")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN auto_fallback_enabled INTEGER DEFAULT 0",
			).run();
			log.info("Added auto_fallback_enabled column to accounts table");
		}

		// Add custom_endpoint column if it doesn't exist
		if (!initialAccountsColumnNames.includes("custom_endpoint")) {
			db.prepare("ALTER TABLE accounts ADD COLUMN custom_endpoint TEXT").run();
			log.info("Added custom_endpoint column to accounts table");
		}

		// Add auto_refresh_enabled column if it doesn't exist
		if (!initialAccountsColumnNames.includes("auto_refresh_enabled")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN auto_refresh_enabled INTEGER DEFAULT 0",
			).run();
			log.info("Added auto_refresh_enabled column to accounts table");
		}

		// Add model_mappings column for OpenAI-compatible providers
		if (!initialAccountsColumnNames.includes("model_mappings")) {
			db.prepare("ALTER TABLE accounts ADD COLUMN model_mappings TEXT").run();
			log.info("Added model_mappings column to accounts table");
		}

		if (!initialAccountsColumnNames.includes("request_transformer")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN request_transformer TEXT",
			).run();
			log.info("Added request_transformer column to accounts table");
		}

		// Add cross_region_mode column for Bedrock cross-region inference configuration
		if (!initialAccountsColumnNames.includes("cross_region_mode")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN cross_region_mode TEXT DEFAULT 'geographic'",
			).run();
			log.info("Added cross_region_mode column to accounts table");
		}

		// Add model_fallbacks column for automatic model fallback on unavailable models
		if (!initialAccountsColumnNames.includes("model_fallbacks")) {
			db.prepare("ALTER TABLE accounts ADD COLUMN model_fallbacks TEXT").run();
			log.info("Added model_fallbacks column to accounts table");
		}

		// Add billing_type column for per-account billing classification
		if (!initialAccountsColumnNames.includes("billing_type")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN billing_type TEXT DEFAULT NULL",
			).run();
			log.info("Added billing_type column to accounts table");
		}

		// Add refresh_token_issued_at column to track when the current refresh token was last issued
		// This fixes false "token expired" reports on accounts older than 90 days (created_at is not updated on refresh)
		if (!initialAccountsColumnNames.includes("refresh_token_issued_at")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN refresh_token_issued_at INTEGER",
			).run();
			log.info("Added refresh_token_issued_at column to accounts table");
		}

		// Add last_manual_reauth_at column to track when a human last manually reauthenticated
		// (distinct from refresh_token_issued_at, which is also bumped by silent auto-refresh —
		// see reauthenticateAccount() and OAuthFlow.completeReauth())
		if (!initialAccountsColumnNames.includes("last_manual_reauth_at")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN last_manual_reauth_at INTEGER",
			).run();
			log.info("Added last_manual_reauth_at column to accounts table");
		}

		// Add auto_pause_on_overage_enabled column for Anthropic accounts
		if (!initialAccountsColumnNames.includes("auto_pause_on_overage_enabled")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN auto_pause_on_overage_enabled INTEGER DEFAULT 0",
			).run();
			log.info("Added auto_pause_on_overage_enabled column to accounts table");
		}

		// Add peak_hours_pause_enabled column for per-account Zai peak hours auto-pause
		if (!initialAccountsColumnNames.includes("peak_hours_pause_enabled")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN peak_hours_pause_enabled INTEGER NOT NULL DEFAULT 0",
			).run();
			log.info("Added peak_hours_pause_enabled column to accounts table");
		}

		// Add night_window_enabled column for per-account Sail completion tier
		if (!initialAccountsColumnNames.includes("night_window_enabled")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN night_window_enabled INTEGER NOT NULL DEFAULT 0",
			).run();
			log.info("Added night_window_enabled column to accounts table");
		}

		// Add pause_reason column to track why an account is paused (issue #139)
		// Possible values: null (not paused), 'manual' (user paused via CLI/API),
		// 'failure_threshold' (auto-refresh failures), 'overage' (billing overage)
		if (!initialAccountsColumnNames.includes("pause_reason")) {
			db.prepare("ALTER TABLE accounts ADD COLUMN pause_reason TEXT").run();
			log.info("Added pause_reason column to accounts table");

			// Backfill existing paused accounts conservatively as manual.
			// We cannot reliably distinguish historical overage pauses from other pauses.
			db.prepare(`
				UPDATE accounts
				SET pause_reason = 'manual'
				WHERE COALESCE(paused, 0) = 1
			`).run();
			log.info("Backfilled pause_reason for existing paused accounts");
		}

		if (!initialAccountsColumnNames.includes("requires_reauth")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN requires_reauth INTEGER DEFAULT 0",
			).run();
			log.info("Added requires_reauth column to accounts table");
		}

		if (!initialAccountsColumnNames.includes("rate_limited_reason")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN rate_limited_reason TEXT",
			).run();
			log.info("Added rate_limited_reason column to accounts table");
		}

		if (!initialAccountsColumnNames.includes("rate_limited_at")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN rate_limited_at INTEGER",
			).run();
			log.info("Added rate_limited_at column to accounts table");
		}

		if (!initialAccountsColumnNames.includes("consecutive_rate_limits")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN consecutive_rate_limits INTEGER NOT NULL DEFAULT 0",
			).run();
			log.info("Added consecutive_rate_limits column to accounts table");
		}

		// Make refresh_token nullable (was NOT NULL, causing API-key providers to need workarounds)
		const refreshTokenCol = accountsInfo.find(
			(col) => col.name === "refresh_token",
		);
		if (refreshTokenCol && refreshTokenCol.notnull === 1) {
			// Table rebuild required — SQLite doesn't support ALTER COLUMN.
			//
			// Built dynamically on purpose. A fixed column list silently drops
			// the VALUES of every column added to `accounts` since that list was
			// written (billing_type, refresh_token_issued_at, the usage-pause
			// settings, …) — the migration still succeeds, and the data is gone.
			// The rebuild takes the table's current columns, with refresh_token
			// made nullable, and copies every one of them.
			const rebuildColumns = (
				db.prepare("PRAGMA table_info(accounts)").all() as Array<{
					name: string;
					type: string;
					notnull: number;
					dflt_value: string | null;
					pk: number;
				}>
			).map((col) => {
				// Every other constraint is preserved verbatim; refresh_token is
				// the single one being relaxed.
				const notNull = col.notnull === 1 && col.name !== "refresh_token";
				const parts = [`"${col.name}"`, col.type || "TEXT"];
				if (col.pk > 0) parts.push("PRIMARY KEY");
				if (notNull) parts.push("NOT NULL");
				if (col.dflt_value !== null) parts.push(`DEFAULT ${col.dflt_value}`);
				return parts.join(" ");
			});
			db.prepare(
				`CREATE TABLE accounts_new (${rebuildColumns.join(", ")})`,
			).run();

			// Copy data — convert empty-string sentinels back to NULL for API-key
			// providers. Every column is copied by name from the closed-over list;
			// a future column is carried automatically.
			const copyExpr = (name: string): string => {
				if (name === "refresh_token") {
					return `CASE WHEN refresh_token = '' THEN NULL ELSE refresh_token END`;
				}
				if (name === "access_token") return `NULLIF(access_token, '')`;
				return `"${name}"`;
			};
			const copyList = (
				db.prepare("PRAGMA table_info(accounts)").all() as Array<{
					name: string;
				}>
			)
				.map((col) => copyExpr(col.name))
				.join(", ");
			db.prepare(
				`INSERT INTO accounts_new SELECT ${copyList} FROM accounts`,
			).run();

			db.prepare(`DROP TABLE accounts`).run();
			db.prepare(`ALTER TABLE accounts_new RENAME TO accounts`).run();

			// Recreate indexes. This rebuild is now an explicit CREATE TABLE, so
			// the PRIMARY KEY survives and `idx_accounts_id` is strictly
			// redundant here; it is kept because the account_tier rebuild (a
			// CREATE TABLE AS SELECT) still drops the PK, and a database can run
			// both. `idx_accounts_name` and the composite `idx_accounts_priority`
			// are owned by addPerformanceIndexes(), which runs after the rebuilds.
			db.prepare(
				`CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_id ON accounts(id)`,
			).run();
			db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_accounts_provider ON accounts(provider)`,
			).run();
			db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_accounts_last_used ON accounts(last_used)`,
			).run();

			log.info("Made refresh_token nullable in accounts table");
		}

		// Add per-account usage-window pause thresholds. NULL = no threshold, so
		// every existing account keeps its current behaviour until someone sets one.
		//
		// Deliberately placed AFTER the refresh_token rebuild above and read from
		// a fresh PRAGMA rather than `initialAccountsColumnNames`: that rebuild
		// copies a fixed column list into `accounts_new`, so any column added
		// before it is dropped when the new table replaces the old one.
		const accountsColumnsBeforeThresholds = db
			.prepare("PRAGMA table_info(accounts)")
			.all() as Array<{ name: string }>;
		const thresholdColumnNames = accountsColumnsBeforeThresholds.map(
			(col) => col.name,
		);

		if (!thresholdColumnNames.includes("usage_pause_five_hour_threshold")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN usage_pause_five_hour_threshold INTEGER",
			).run();
			log.info(
				"Added usage_pause_five_hour_threshold column to accounts table",
			);
		}

		if (!thresholdColumnNames.includes("usage_pause_weekly_threshold")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN usage_pause_weekly_threshold INTEGER",
			).run();
			log.info("Added usage_pause_weekly_threshold column to accounts table");
		}

		// The percentage and whether it is in force are stored separately, so
		// switching a window off keeps the number the owner chose instead of
		// making them type it again when they switch it back on.
		if (!thresholdColumnNames.includes("usage_pause_five_hour_enabled")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN usage_pause_five_hour_enabled INTEGER NOT NULL DEFAULT 0",
			).run();
			log.info("Added usage_pause_five_hour_enabled column to accounts table");
		}

		if (!thresholdColumnNames.includes("usage_pause_weekly_enabled")) {
			db.prepare(
				"ALTER TABLE accounts ADD COLUMN usage_pause_weekly_enabled INTEGER NOT NULL DEFAULT 0",
			).run();
			log.info("Added usage_pause_weekly_enabled column to accounts table");
		}

		// A threshold written before this pair existed was in force by virtue of
		// being set at all; keep it that way rather than silently switching it
		// off. Each flag is backfilled only on the run that adds it: afterwards,
		// `enabled = 0` with a percentage still stored is a deliberate "off",
		// and rewriting it would switch a window back on behind its owner.
		if (!thresholdColumnNames.includes("usage_pause_five_hour_enabled")) {
			db.prepare(
				`UPDATE accounts
				 SET usage_pause_five_hour_enabled = 1
				 WHERE usage_pause_five_hour_threshold IS NOT NULL`,
			).run();
		}

		if (!thresholdColumnNames.includes("usage_pause_weekly_enabled")) {
			db.prepare(
				`UPDATE accounts
				 SET usage_pause_weekly_enabled = 1
				 WHERE usage_pause_weekly_threshold IS NOT NULL`,
			).run();
		}

		// Add UNIQUE index on (name, provider, COALESCE(custom_endpoint,'')).
		// See `ensureUniqueAccountsIndex` for the reasoning. It is a named,
		// re-runnable step because the accounts rebuilds later in this
		// migration drop the index.
		ensureUniqueAccountsIndex(db);

		// Run API key storage migration to move API keys from refresh_token to api_key field
		// This is a data migration that should happen after all schema changes
		try {
			runApiKeyStorageMigration(db);
		} catch (error) {
			log.error(
				`API key storage migration failed: ${(error as Error).message}`,
			);
			throw error;
		}

		// Add custom_endpoint column to oauth_sessions if it doesn't exist
		if (!initialOauthSessionsColumnNames.includes("custom_endpoint")) {
			db.prepare(
				"ALTER TABLE oauth_sessions ADD COLUMN custom_endpoint TEXT",
			).run();
			log.info("Added custom_endpoint column to oauth_sessions table");
		}

		// Add priority column to oauth_sessions if it doesn't exist
		if (!initialOauthSessionsColumnNames.includes("priority")) {
			db.prepare(
				"ALTER TABLE oauth_sessions ADD COLUMN priority INTEGER NOT NULL DEFAULT 0",
			).run();
			log.info("Added priority column to oauth_sessions table");
		}

		// Add account_id column to oauth_sessions if it doesn't exist
		if (!initialOauthSessionsColumnNames.includes("account_id")) {
			db.prepare("ALTER TABLE oauth_sessions ADD COLUMN account_id TEXT").run();
			log.info("Added account_id column to oauth_sessions table");
		}

		// Add model column if it doesn't exist
		if (!requestsColumnNames.includes("model")) {
			db.prepare("ALTER TABLE requests ADD COLUMN model TEXT").run();
			log.info("Added model column to requests table");
		}

		// Add prompt_tokens column if it doesn't exist
		if (!requestsColumnNames.includes("prompt_tokens")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN prompt_tokens INTEGER DEFAULT 0",
			).run();
			log.info("Added prompt_tokens column to requests table");
		}

		// Add completion_tokens column if it doesn't exist
		if (!requestsColumnNames.includes("completion_tokens")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN completion_tokens INTEGER DEFAULT 0",
			).run();
			log.info("Added completion_tokens column to requests table");
		}

		// Add total_tokens column if it doesn't exist
		if (!requestsColumnNames.includes("total_tokens")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN total_tokens INTEGER DEFAULT 0",
			).run();
			log.info("Added total_tokens column to requests table");
		}

		// Add cost_usd column if it doesn't exist
		if (!requestsColumnNames.includes("cost_usd")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN cost_usd REAL DEFAULT 0",
			).run();
			log.info("Added cost_usd column to requests table");
		}

		// Add input_tokens column if it doesn't exist
		if (!requestsColumnNames.includes("input_tokens")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN input_tokens INTEGER DEFAULT 0",
			).run();
			log.info("Added input_tokens column to requests table");
		}

		// Add cache_read_input_tokens column if it doesn't exist
		if (!requestsColumnNames.includes("cache_read_input_tokens")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN cache_read_input_tokens INTEGER DEFAULT 0",
			).run();
			log.info("Added cache_read_input_tokens column to requests table");
		}

		// Add cache_creation_input_tokens column if it doesn't exist
		if (!requestsColumnNames.includes("cache_creation_input_tokens")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN cache_creation_input_tokens INTEGER DEFAULT 0",
			).run();
			log.info("Added cache_creation_input_tokens column to requests table");
		}

		// Add output_tokens column if it doesn't exist
		if (!requestsColumnNames.includes("output_tokens")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN output_tokens INTEGER DEFAULT 0",
			).run();
			log.info("Added output_tokens column to requests table");
		}

		// Add agent_used column if it doesn't exist
		if (!requestsColumnNames.includes("agent_used")) {
			db.prepare("ALTER TABLE requests ADD COLUMN agent_used TEXT").run();
			log.info("Added agent_used column to requests table");
		}

		// Add output_tokens_per_second column if it doesn't exist
		if (!requestsColumnNames.includes("output_tokens_per_second")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN output_tokens_per_second REAL",
			).run();
			log.info("Added output_tokens_per_second column to requests table");
		}

		// Add api_key_id column if it doesn't exist
		if (!requestsColumnNames.includes("api_key_id")) {
			db.prepare("ALTER TABLE requests ADD COLUMN api_key_id TEXT").run();
			log.info("Added api_key_id column to requests table");
		}

		// Add api_key_name column if it doesn't exist
		if (!requestsColumnNames.includes("api_key_name")) {
			db.prepare("ALTER TABLE requests ADD COLUMN api_key_name TEXT").run();
			log.info("Added api_key_name column to requests table");
		}

		// Add project column if it doesn't exist
		if (!requestsColumnNames.includes("project")) {
			db.prepare("ALTER TABLE requests ADD COLUMN project TEXT").run();
			log.info("Added project column to requests table");
		}

		// Add billing_type column if it doesn't exist
		if (!requestsColumnNames.includes("billing_type")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN billing_type TEXT DEFAULT 'api'",
			).run();
			log.info("Added billing_type column to requests table");
		}

		// Add combo_name column if it doesn't exist
		if (!requestsColumnNames.includes("combo_name")) {
			db.prepare("ALTER TABLE requests ADD COLUMN combo_name TEXT").run();
			log.info("Added combo_name column to requests table");
		}

		// Add original_model / applied_model columns if they don't exist
		// (observability for agent-preference model rewrites — issue C5b)
		if (!requestsColumnNames.includes("original_model")) {
			db.prepare("ALTER TABLE requests ADD COLUMN original_model TEXT").run();
			log.info("Added original_model column to requests table");
		}
		if (!requestsColumnNames.includes("applied_model")) {
			db.prepare("ALTER TABLE requests ADD COLUMN applied_model TEXT").run();
			log.info("Added applied_model column to requests table");
		}

		// Add project_attribution_source column if it doesn't exist
		if (!requestsColumnNames.includes("project_attribution_source")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN project_attribution_source TEXT",
			).run();
			log.info("Added project_attribution_source column to requests table");
		}

		// Add client_session_id column if it doesn't exist
		if (!requestsColumnNames.includes("client_session_id")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN client_session_id TEXT",
			).run();
			log.info("Added client_session_id column to requests table");
		}

		// Add agent_attribution_source column if it doesn't exist
		if (!requestsColumnNames.includes("agent_attribution_source")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN agent_attribution_source TEXT",
			).run();
			log.info("Added agent_attribution_source column to requests table");
		}

		// Add stream_terminal_state column if it doesn't exist
		// Real SSE termination state for Anthropic-Messages-shaped streaming
		// responses — distinct from the header-only `success` bit. One of
		// "complete" | "recovered" | "error" | "truncated" | NULL. Persisted
		// so operators can distinguish a synthetically-terminated stream
		// (recovered) or a TCP-close mid-content (truncated) from a clean
		// completion (complete). NULL for non-streaming responses or streams
		// that were not wrapped by the terminal-recovery observer.
		if (!requestsColumnNames.includes("stream_terminal_state")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN stream_terminal_state TEXT",
			).run();
			log.info("Added stream_terminal_state column to requests table");
		}

		// Add gateway_hint_* columns if they don't exist. These persist Claude
		// Code's opt-in "gateway hint" request headers (CLI >= 2.1.273,
		// CLAUDE_CODE_GATEWAY_HINT_HEADERS=1): x-claude-code-request-class,
		// x-claude-code-agent-type, x-claude-code-prev-tool-durations,
		// x-claude-code-compaction, x-claude-code-context-compacted. Pure
		// observability metadata — NULL for the overwhelming majority of
		// clients/versions that never send them.
		if (!requestsColumnNames.includes("gateway_hint_request_class")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN gateway_hint_request_class TEXT",
			).run();
			log.info("Added gateway_hint_request_class column to requests table");
		}
		if (!requestsColumnNames.includes("gateway_hint_agent_type")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN gateway_hint_agent_type TEXT",
			).run();
			log.info("Added gateway_hint_agent_type column to requests table");
		}
		if (!requestsColumnNames.includes("gateway_hint_prev_tool_durations")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN gateway_hint_prev_tool_durations TEXT",
			).run();
			log.info(
				"Added gateway_hint_prev_tool_durations column to requests table",
			);
		}
		if (!requestsColumnNames.includes("gateway_hint_compaction")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN gateway_hint_compaction TEXT",
			).run();
			log.info("Added gateway_hint_compaction column to requests table");
		}
		if (!requestsColumnNames.includes("gateway_hint_context_compacted")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN gateway_hint_context_compacted TEXT",
			).run();
			log.info("Added gateway_hint_context_compacted column to requests table");
		}

		// Add provider_served if it doesn't exist. The backend an OpenRouter
		// response body names as having served the request (e.g. "Morph"). NULL
		// for every provider that does not state it — most of them, and every
		// streaming response. Written after the fact by updateRequestUsage.
		if (!requestsColumnNames.includes("provider_served")) {
			db.prepare("ALTER TABLE requests ADD COLUMN provider_served TEXT").run();
			log.info("Added provider_served column to requests table");
		}

		// Add completion_tier if it doesn't exist. The tier the provider reports
		// it actually ran the request on (response usage.service_tier). NULL when
		// the provider reports no tier — never a fallback to the requested tier.
		if (!requestsColumnNames.includes("completion_tier")) {
			db.prepare("ALTER TABLE requests ADD COLUMN completion_tier TEXT").run();
			log.info("Added completion_tier column to requests table");
		}

		// NOTE: no DEFAULT, unlike the other token columns: NULL means the TTL
		// breakdown is unknown, while 0 is a reported value.
		if (!requestsColumnNames.includes("cache_creation_1h_input_tokens")) {
			db.prepare(
				"ALTER TABLE requests ADD COLUMN cache_creation_1h_input_tokens INTEGER",
			).run();
			log.info("Added cache_creation_1h_input_tokens column to requests table");
		}

		// Add the binary payload column to request_payloads if it doesn't exist.
		// Existing rows keep their legacy text envelope in `json` until the
		// payload retention sweep prunes them; no data migration is needed.
		if (!requestPayloadsColumnNames.includes("payload")) {
			db.prepare("ALTER TABLE request_payloads ADD COLUMN payload BLOB").run();
			log.info("Added payload column to request_payloads table");
		}

		// Add timestamp column to request_payloads if it doesn't exist
		if (!requestPayloadsColumnNames.includes("timestamp")) {
			db.prepare(
				"ALTER TABLE request_payloads ADD COLUMN timestamp INTEGER",
			).run();
			// Backfill timestamps from the requests table for existing rows
			db.prepare(`
				UPDATE request_payloads
				SET timestamp = (SELECT timestamp FROM requests WHERE requests.id = request_payloads.id)
				WHERE timestamp IS NULL
			`).run();
			// Create index for efficient age-based cleanup
			db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_request_payloads_timestamp ON request_payloads(timestamp)`,
			).run();
			log.info(
				"Added timestamp column to request_payloads table and backfilled from requests",
			);
		}

		// Add role column to api_keys if it doesn't exist (Migration v4)
		if (!apiKeysColumnNames.includes("role")) {
			// Add column with default value
			db.prepare(
				"ALTER TABLE api_keys ADD COLUMN role TEXT NOT NULL DEFAULT 'api-only'",
			).run();
			log.info("Added role column to api_keys table");

			// Update existing keys to 'admin' for backwards compatibility
			const updateResult = db
				.prepare("UPDATE api_keys SET role = 'admin' WHERE role = 'api-only'")
				.run();
			const updatedCount = (updateResult.changes as number) || 0;
			if (updatedCount > 0) {
				log.info(
					`Updated ${updatedCount} existing API key(s) to 'admin' role for backwards compatibility`,
				);
			}

			// Create index on role column
			db.prepare(
				"CREATE INDEX IF NOT EXISTS idx_api_keys_role ON api_keys(role)",
			).run();
			log.info("Created index on api_keys role column");
		}

		// Ensure search_providers exists (for upgrades from pre-web-search
		// installs). Idempotent, so fresh DBs — where ensureSchema() already
		// created it — pay nothing.
		createSearchProvidersTable(db);

		// Additive column upgrades for search_providers. CREATE TABLE IF NOT
		// EXISTS above is a no-op on an existing table, so columns introduced
		// later are added here.
		const searchProviderColumns = new Set(
			(
				db.prepare("PRAGMA table_info(search_providers)").all() as Array<{
					name: string;
				}>
			).map((c) => c.name),
		);
		if (!searchProviderColumns.has("tier")) {
			db.run(
				"ALTER TABLE search_providers ADD COLUMN tier TEXT NOT NULL DEFAULT 'paid'",
			);
		}
		// Backfill EVERY row from its key (including databases that briefly
		// carried the pre-release `free_tier` column): a row's tier is simply
		// what its stored key says, so recomputing unconditionally is always
		// correct and can never leave a keyless row marked paid.
		db.run(
			"UPDATE search_providers SET tier = CASE WHEN api_key IS NULL OR api_key = '' THEN 'free' ELSE 'paid' END",
		);

		// Ensure web_tool_calls exists (for upgrades from pre-web-tools
		// installs). Idempotent, same rationale as above.
		createWebToolCallsTable(db);

		// Add the per-key restriction columns to api_keys if they don't exist.
		//
		// Three nullable TEXT columns, each holding a JSON array, rather than a
		// join table with ON DELETE CASCADE: with a join table, deleting the
		// last allowed account would empty the list and silently turn a
		// restricted key back into an unrestricted one. NULL means
		// "unrestricted" and '[]' means "deny all", a distinction a cascade
		// cannot express. Same TEXT-JSON shape the accounts table already uses
		// for model_mappings / model_fallbacks.
		//
		// No DEFAULT and no NOT NULL on purpose: every existing key must come
		// out of this migration unrestricted, which is exactly NULL.
		const apiKeysColumnsNow = (
			db.prepare("PRAGMA table_info(api_keys)").all() as Array<{
				name: string;
			}>
		).map((col) => col.name);
		for (const column of [
			"allowed_accounts",
			"allowed_models",
			"allowed_providers",
		]) {
			if (!apiKeysColumnsNow.includes(column)) {
				db.prepare(`ALTER TABLE api_keys ADD COLUMN ${column} TEXT`).run();
				log.info(`Added ${column} column to api_keys table`);
			}
		}

		// Add the per-key spend-limit columns to api_keys if they don't exist.
		//
		// All three nullable with no DEFAULT, for the same reason the
		// restriction columns above are: NULL on limit_usd is what "no limit"
		// means, and every key that predates this migration must come out of it
		// with no limit. A DEFAULT of any kind would give every existing key a
		// budget it never asked for.
		//
		// limit_window and limit_enforce are ALSO nullable rather than
		// NOT NULL DEFAULT: they are only meaningful alongside a limit, and the
		// defaults ('rolling_30d' / 'block') are applied on READ in
		// packages/types/src/api-key.ts so the two backends cannot drift on
		// what a NULL there means.
		//
		// Note for future readers: the table-rebuild paths in this function
		// rebuild `accounts` and `oauth_sessions`; none touches `api_keys`, so
		// placement here — beside the restriction columns, against the same
		// fresh PRAGMA read — is safe and idempotent.
		//
		// No new index. The counter's rollup query
		// (SUM(cost_usd) WHERE api_key_id = ? AND timestamp > ?) is already
		// served by idx_requests_api_key_timestamp, and it runs once per limited
		// key at startup plus once per resync TTL — not per request — so a
		// covering index on the largest table in the schema would buy a rare
		// query a little latency at the cost of write amplification on every
		// request.
		const SPEND_LIMIT_COLUMNS: Array<[string, string]> = [
			["limit_usd", "REAL"],
			["limit_window", "TEXT"],
			["limit_enforce", "TEXT"],
		];
		for (const [column, type] of SPEND_LIMIT_COLUMNS) {
			if (!apiKeysColumnsNow.includes(column)) {
				db.prepare(`ALTER TABLE api_keys ADD COLUMN ${column} ${type}`).run();
				log.info(`Added ${column} column to api_keys table`);
			}
		}

		// Add performance indexes
		addPerformanceIndexes(db);
		// Then drop indexes that are redundant or unusable (create-before-drop)
		dropRedundantRequestIndexes(db);

		// Remove tier columns if they exist (cleanup migration)
		// Use the column names we already defined above
		// Drop account_tier column from accounts table if it exists
		if (finalAccountsColumnNames.includes("account_tier")) {
			// SQLite doesn't support DROP COLUMN directly, so we need to recreate
			// the table.
			//
			// The column list carries everything the table needs. It is the
			// current columns, plus `finalAccountsColumnNames` — the column set
			// this same migration establishes via ADD COLUMN. That snapshot is
			// taken before those ALTERs run, so a bare PRAGMA list here would
			// drop them all. A fixed list is equally wrong in the other
			// direction: it silently drops any column later read by this
			// migration (the dedup merge orders by refresh_token_issued_at, so
			// truncating it made the migration throw "no such column").
			//
			// Only columns the table actually has may be selected: a missing
			// name is a string literal to SQLite, so Bun creates a column
			// literally called `"foo"` and the real one is lost. That is what
			// `finalAccountsColumnNames` (a pre-migration snapshot) produces
			// whenever an earlier rebuild already dropped some of its names.
			//
			// Columns added by this migration are not in the PRAGMA yet, so
			// they are added back explicitly from the same guards that ALTER
			// them.
			const actualColumns = (
				db.prepare("PRAGMA table_info(accounts)").all() as Array<{
					name: string;
				}>
			).map((c) => c.name);
			// Guard twice: only columns the migration actually adds, and only
			// ones the established schema declares. A stray entry can then
			// never reach the SELECT and become a literal.
			const declaredColumns = new Set(finalAccountsColumnNames);
			const addedThisMigration = ACCOUNT_ADDITIVE_COLUMNS.filter(
				(name) =>
					declaredColumns.has(name) &&
					!initialAccountsColumnNames.includes(name),
			);
			const carriedColumns = [
				...new Set([...actualColumns, ...addedThisMigration]),
			]
				.filter((name) => name !== "account_tier")
				.map((name) => `"${name}"`)
				.join(", ");
			db.prepare(`
			CREATE TABLE accounts_new AS
			SELECT ${carriedColumns}
			FROM accounts
		`).run();

			db.prepare(`DROP TABLE accounts`).run();
			db.prepare(`ALTER TABLE accounts_new RENAME TO accounts`).run();

			// Recreate indexes. DROP TABLE took every index on accounts with it
			// (including the UNIQUE index below and the ones addPerformanceIndexes
			// created earlier in this migration), and the `AS SELECT` rebuild
			// drops the PRIMARY KEY, so `idx_accounts_id` is load-bearing here.
			// The performance indexes are re-created by the final
			// addPerformanceIndexes() call at the end of this migration.
			db.prepare(
				`CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_id ON accounts(id)`,
			).run();
			db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_accounts_provider ON accounts(provider)`,
			).run();
			db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_accounts_last_used ON accounts(last_used)`,
			).run();

			log.info("Removed account_tier column from accounts table");
		}

		// Add plan_monthly_usd: the real dollar price of the account's monthly
		// subscription (NULL = unknown / not a paid plan). Distinct from
		// plan_cost_usd on requests, which is a counterfactual "what this plan
		// traffic would have cost at API rates".
		//
		// This block sits AFTER both accounts-table rebuilds on purpose (the
		// "make refresh_token nullable" rebuild and the account_tier removal
		// directly above), and re-reads PRAGMA table_info instead of using
		// initialAccountsColumnNames, which was captured before any DDL ran.
		// Both rebuilds now carry the live column list, but adding the column
		// last, against the live schema, keeps it immune to any rebuild that
		// regresses to a fixed list — and keeps the check idempotent.
		const accountsColumnsAfterRebuilds = (
			db.prepare("PRAGMA table_info(accounts)").all() as Array<{
				name: string;
			}>
		).map((col) => col.name);
		if (!accountsColumnsAfterRebuilds.includes("plan_monthly_usd")) {
			db.prepare("ALTER TABLE accounts ADD COLUMN plan_monthly_usd REAL").run();
			log.info("Added plan_monthly_usd column to accounts table");
		}

		// Drop tier column from oauth_sessions table if it exists
		if (finalOAuthColumnNames.includes("tier")) {
			// Relies on the priority ADD COLUMN above having run earlier in this
			// same transaction; do not reorder these blocks.
			//
			// IMPORTANT: explicitly recreate the target schema with all constraints
			// (PRIMARY KEY, NOT NULL, DEFAULT) — `CREATE TABLE ... AS SELECT ...`
			// only copies column types, dropping every constraint. Keep this in
			// sync with the oauth_sessions definition in ensureSchema().
			db.prepare(`
				CREATE TABLE oauth_sessions_new (
					id TEXT PRIMARY KEY,
					account_name TEXT NOT NULL,
					account_id TEXT,
					verifier TEXT NOT NULL,
					mode TEXT NOT NULL,
					custom_endpoint TEXT,
					priority INTEGER NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL,
					expires_at INTEGER NOT NULL
				)
			`).run();

			db.prepare(`
				INSERT INTO oauth_sessions_new (id, account_name, account_id, verifier, mode, custom_endpoint, priority, created_at, expires_at)
				SELECT id, account_name, account_id, verifier, mode, custom_endpoint, priority, created_at, expires_at
				FROM oauth_sessions
			`).run();

			db.prepare(`DROP TABLE oauth_sessions`).run();
			db.prepare(
				`ALTER TABLE oauth_sessions_new RENAME TO oauth_sessions`,
			).run();

			// Recreate indexes
			db.prepare(
				`CREATE UNIQUE INDEX IF NOT EXISTS idx_oauth_sessions_id ON oauth_sessions(id)`,
			).run();
			db.prepare(
				`CREATE INDEX IF NOT EXISTS idx_oauth_sessions_expires ON oauth_sessions(expires_at)`,
			).run();

			log.info("Removed tier column from oauth_sessions table");
		}

		// Update existing "max" mode values to "claude-oauth" in oauth_sessions table
		try {
			const updateCount = db
				.prepare(
					`UPDATE oauth_sessions SET mode = 'claude-oauth' WHERE mode = 'max'`,
				)
				.run().changes;
			if (updateCount > 0) {
				log.info(
					`Updated ${updateCount} oauth_sessions records from 'max' to 'claude-oauth'`,
				);
			}
		} catch (error) {
			log.warn(
				`Error updating oauth_sessions mode values: ${(error as Error).message}`,
			);
		}

		// Migrate existing Claude console accounts from 'anthropic' to 'claude-console-api' provider
		// Console accounts are identified by having an api_key (as opposed to OAuth accounts which have access_token/refresh_token)
		try {
			const updateCount = db
				.prepare(
					`UPDATE accounts SET provider = 'claude-console-api' WHERE provider = 'anthropic' AND api_key IS NOT NULL AND api_key != ''`,
				)
				.run().changes;
			if (updateCount > 0) {
				log.info(
					`Updated ${updateCount} accounts from 'anthropic' to 'claude-console-api' provider (console accounts)`,
				);
			}
		} catch (error) {
			log.warn(
				`Error updating account provider values: ${(error as Error).message}`,
			);
		}

		// Sanitize existing account names to prevent command injection
		// Replace any characters not matching /^[a-zA-Z0-9\-_]+$/ with underscores
		try {
			const accounts = db
				.prepare(`SELECT id, name FROM accounts`)
				.all() as Array<{ id: string; name: string }>;

			let sanitizedCount = 0;
			for (const account of accounts) {
				// Check if name contains any forbidden characters
				if (!/^[a-zA-Z0-9\-_]+$/.test(account.name)) {
					// Sanitize by replacing forbidden chars with underscores
					const sanitizedName = account.name.replace(/[^a-zA-Z0-9\-_]/g, "_");

					// Ensure name doesn't become duplicate
					let finalName = sanitizedName;
					let suffix = 1;
					while (
						accounts.some((a) => a.id !== account.id && a.name === finalName) ||
						(
							db
								.prepare(
									`SELECT COUNT(*) as count FROM accounts WHERE name = ?`,
								)
								.get(finalName) as { count: number }
						).count > 0
					) {
						finalName = `${sanitizedName}_${suffix}`;
						suffix++;
					}

					db.prepare(`UPDATE accounts SET name = ? WHERE id = ?`).run(
						finalName,
						account.id,
					);
					sanitizedCount++;
					log.info(
						`Sanitized account name: "${account.name}" -> "${finalName}"`,
					);
				}
			}

			if (sanitizedCount > 0) {
				log.info(
					`Sanitized ${sanitizedCount} account name(s) to prevent command injection`,
				);
			}
		} catch (error) {
			log.warn(`Error sanitizing account names: ${(error as Error).message}`);
		}

		// Populate default Claude model translations for Bedrock
		// Use INSERT OR IGNORE to allow safe re-runs
		const now = Date.now();
		const defaultMappings = [
			// Dated models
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
			// Convenience aliases (point to latest versions)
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
			db.prepare(
				`INSERT OR IGNORE INTO model_translations (id, client_name, bedrock_model_id, is_default, auto_discovered, created_at, updated_at)
				 VALUES (?, ?, ?, 1, 0, ?, ?)`,
			).run(mapping.id, mapping.client, mapping.bedrock, now, now);
		}

		const insertedCount = defaultMappings.length;
		log.info(
			`Populated ${insertedCount} default Claude model translations for Bedrock`,
		);

		// Migrate existing Muse Spark accounts to the corrected 'meta' provider key
		try {
			const updateCount = db
				.prepare(
					`UPDATE accounts SET provider = 'meta' WHERE provider = 'muse-spark'`,
				)
				.run().changes;
			if (updateCount > 0) {
				log.info(
					`Updated ${updateCount} accounts from 'muse-spark' to 'meta' provider`,
				);
			}
		} catch (error) {
			log.warn(
				`Error updating muse-spark provider values: ${(error as Error).message}`,
			);
		}

		// Re-apply the accounts indexes LAST. The accounts table rebuilds
		// above (DROP TABLE + CREATE TABLE AS SELECT + RENAME) drop every
		// accounts index — including the UNIQUE name/provider/endpoint index and
		// the ones created earlier in this function — so without this pass an
		// upgraded database would run for a whole startup cycle without them.
		// Both calls are idempotent, and inside this transaction they cost
		// nothing when nothing was dropped.
		//
		// `idx_accounts_priority` may still carry an older definition:
		// `IF NOT EXISTS` alone never replaces it, and a database only
		// re-creates its accounts table once. So its shape is checked and it
		// is dropped only when it differs — on an already-correct database
		// this pass issues no writes at all. Scoped to this one name; if it is
		// dropped, addPerformanceIndexes() re-creates it on the next line.
		if (!accountsPriorityIndexHasExpectedShape(db)) {
			db.run("DROP INDEX IF EXISTS idx_accounts_priority");
		}
		addPerformanceIndexes(db);
		ensureUniqueAccountsIndex(db);
		dropRedundantRequestIndexes(db);
		// v2 key budgets. A first-run guard prevents a cleared child budget
		// from being resurrected from the retained legacy columns on restart.
		const limitV2Columns = (
			db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>
		).map((c) => c.name);
		const migrateLegacyLimits = !limitV2Columns.includes("limit_window_mode");
		const requestLimitColumns = (
			db.prepare("PRAGMA table_info(requests)").all() as Array<{ name: string }>
		).map((c) => c.name);
		if (!requestLimitColumns.includes("limit_model"))
			db.run("ALTER TABLE requests ADD COLUMN limit_model TEXT");
		if (migrateLegacyLimits)
			db.run(
				"ALTER TABLE api_keys ADD COLUMN limit_window_mode TEXT NOT NULL DEFAULT 'calendar' CHECK (limit_window_mode IN ('calendar', 'rolling'))",
			);
		if (!limitV2Columns.includes("family_combo_overrides"))
			db.run("ALTER TABLE api_keys ADD COLUMN family_combo_overrides TEXT");
		db.run(`CREATE TABLE IF NOT EXISTS api_key_limits (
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
		db.run(
			"CREATE UNIQUE INDEX IF NOT EXISTS idx_api_key_limits_scope ON api_key_limits(api_key_id, (COALESCE(scope_model, '')), \"window\")",
		);
		if (migrateLegacyLimits) {
			db.run(
				"UPDATE api_keys SET limit_window_mode = CASE WHEN limit_window = 'calendar_month' THEN 'calendar' ELSE 'rolling' END WHERE limit_usd > 0",
			);
			db.run(`INSERT OR IGNORE INTO api_key_limits (id, api_key_id, scope_model, "window", limit_usd, enforce, created_at, updated_at)
            SELECT 'legacy-' || id, id, NULL, CASE WHEN limit_window = 'rolling_7d' THEN 'week' ELSE 'month' END, limit_usd,
              CASE WHEN limit_enforce = 'warn' THEN 'warn' ELSE 'block' END, created_at, created_at
            FROM api_keys WHERE limit_usd > 0`);
		}
		if (!requestLimitColumns.includes("spend_recorded_at"))
			db.run("ALTER TABLE requests ADD COLUMN spend_recorded_at INTEGER");
		// Reset only the budget accounting boundary; request history stays intact.
		for (const [column, type] of [
			["spend_reset_at", "INTEGER"],
			["spend_reset_by", "TEXT"],
		])
			if (!limitV2Columns.includes(column))
				db.run(`ALTER TABLE api_keys ADD COLUMN ${column} ${type}`);

		// TokenHarbor is now a first-class provider. Promote only rows whose
		// endpoint is TokenHarbor's; other anthropic-compatible accounts are
		// untouched, and the custom_endpoint is kept as-is. The host is checked
		// in JS because a LIKE cannot normalise case, ports or JSON endpoints.
		const tokenHarborCandidates = db
			.prepare(
				`SELECT id, custom_endpoint FROM accounts
				 WHERE provider = 'anthropic-compatible' AND custom_endpoint IS NOT NULL`,
			)
			.all() as Array<{ id: string; custom_endpoint: string }>;
		const promoteTokenHarbor = db.prepare(
			"UPDATE accounts SET provider = 'tokenharbor' WHERE id = ?",
		);
		const promotedIds = tokenHarborCandidates
			.filter((row) => isTokenHarborCustomEndpoint(row.custom_endpoint))
			.map((row) => row.id);

		// Keys that allowlisted the shared `anthropic-compatible` string would
		// otherwise lose the accounts just promoted. NULL and [] keep their
		// meaning (unrestricted / deny-all). Only a real promotion backfills, so
		// an admin's later removal of "tokenharbor" survives the next boot.
		// Backfill first: if the process dies in between, the next boot still
		// sees the candidates and finishes the job.
		if (promotedIds.length > 0) {
			const apiKeys = db
				.prepare(
					"SELECT id, allowed_providers FROM api_keys WHERE allowed_providers IS NOT NULL",
				)
				.all() as Array<{ id: string; allowed_providers: string }>;
			const updateAllowedProviders = db.prepare(
				"UPDATE api_keys SET allowed_providers = ? WHERE id = ?",
			);
			for (const key of apiKeys) {
				const updated = addTokenHarborToAllowedProviders(key.allowed_providers);
				if (updated !== null) updateAllowedProviders.run(updated, key.id);
			}
		}

		for (const id of promotedIds) promoteTokenHarbor.run(id);
		if (promotedIds.length > 0) {
			log.info(
				`Promoted ${promotedIds.length} TokenHarbor account(s) to the tokenharbor provider`,
			);
		}

		// `updateAccountUsage` ran twice per proxied request until commit
		// 753fba613, so existing counters are inflated. Correct them once,
		// guarded by a marker row. This runs inside migrationTx, so a failure
		// rolls the marker back too and the next boot retries.
		//
		// Complete-rows accounts (oldest retained row at/near creation) get the
		// exact retained count. Older accounts only lose the one increment's worth
		// of provable double counting; pre-retention history is unknowable and is
		// left intact. `session_request_count` self-heals within a 5h session and
		// is deliberately untouched. `--reset-stats` zeroes `request_count` but
		// keeps `total_requests` as the lifetime value; a `request_count` below
		// `total_requests` is therefore a reset marker and is preserved.
		const recountClaim = db
			.prepare(
				"INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)",
			)
			.run(RECOUNT_ACCOUNT_REQUESTS_V1, Date.now());
		if (recountClaim.changes > 0) {
			const corrected = db
				.prepare(`
					UPDATE accounts
					SET request_count = CASE
							WHEN accounts.request_count < accounts.total_requests THEN accounts.request_count
							WHEN c.oldest_row <= accounts.created_at + 86400000 THEN c.retained
							ELSE MAX(accounts.request_count - c.retained, 0)
						END,
						total_requests = CASE
							WHEN c.oldest_row <= accounts.created_at + 86400000 THEN c.retained
							ELSE MAX(accounts.total_requests - c.retained, 0)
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
						AND (accounts.request_count >= 1.5 * c.retained
							OR accounts.total_requests >= 1.5 * c.retained)
				`)
				.run();
			log.info(
				`Applied ${RECOUNT_ACCOUNT_REQUESTS_V1}: corrected ${corrected.changes} account request counter(s)`,
			);
		}
	});

	// SQLite's documented table-rebuild procedure. The accounts rebuilds DROP
	// the table, and with FK enforcement on that implicit DELETE cascades into
	// combo_slots (account_id ON DELETE CASCADE), wiping every slot.
	// `PRAGMA foreign_keys` is a no-op inside a transaction, so it must be
	// toggled outside the one migrationTx opens. Enforcement is restored in
	// `finally` even when the migration throws.
	const foreignKeysEnabled =
		(db.query("PRAGMA foreign_keys").get() as { foreign_keys: number })
			.foreign_keys === 1;
	if (foreignKeysEnabled) db.run("PRAGMA foreign_keys = OFF");
	try {
		migrationTx();
		log.info("All database migrations completed successfully");
		if (foreignKeysEnabled) {
			const violations = db.query("PRAGMA foreign_key_check").all() as Array<
				Record<string, unknown>
			>;
			if (violations.length > 0) {
				log.error(
					`Database migration left ${violations.length} foreign key violation(s): ${JSON.stringify(violations.slice(0, 5))}`,
				);
			}
		}
	} catch (error) {
		log.error(`Database migration failed: ${(error as Error).message}`);
		throw error; // Re-throw to allow calling code to handle the failure
	} finally {
		if (foreignKeysEnabled) db.run("PRAGMA foreign_keys = ON");
	}
}

/**
 * Run API key storage migration to move API keys from refresh_token to api_key field
 * This ensures API keys are stored in the correct field while preserving OAuth tokens
 *
 * Migration approach: Using separate focused queries instead of a single consolidated query
 * for better maintainability, clearer logic separation, and easier debugging. Each migration
 * type (API key providers, duplicate cleanup, console accounts) has distinct criteria and purpose.
 */
export function runApiKeyStorageMigration(db: Database): void {
	try {
		// Update API-key providers to move API key from refresh_token to api_key field
		// Only if api_key is null/undefined and refresh_token contains a value
		// This handles zai, openai-compatible, minimax, and anthropic-compatible providers
		const updateSql = `
			UPDATE accounts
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
				AND LENGTH(refresh_token) > 0
		`;

		const result = db.prepare(updateSql).run();
		const updatedCount = (result.changes as number) || 0;
		log.debug(
			`API Key Migration: Updated ${updatedCount} API-key provider accounts from refresh_token to api_key field`,
		);

		// Also handle accounts where both api_key and refresh_token have the same value (duplicate storage)
		const cleanupSql = `
			UPDATE accounts
			SET
				refresh_token = NULL,
				access_token = NULL,
				expires_at = NULL
			WHERE
				provider IN ('zai', 'openai-compatible', 'minimax', 'anthropic-compatible')
				AND api_key IS NOT NULL
				AND refresh_token = api_key
		`;

		const cleanupResult = db.prepare(cleanupSql).run();
		const cleanupCount = (cleanupResult.changes as number) || 0;

		// Handle console accounts separately - these are anthropic provider accounts that use API keys
		// Console accounts have api_key but no access_token/refresh_token normally, but older ones might have been stored in refresh_token
		// Note: Using separate focused queries instead of a single consolidated query for better maintainability,
		// clearer logic separation, and easier debugging. Each migration type has distinct criteria and purpose.
		const consoleUpdateSql = `
			UPDATE accounts
			SET
				api_key = refresh_token,
				refresh_token = NULL,
				access_token = NULL,
				expires_at = NULL
			WHERE
				provider = 'anthropic'
				AND api_key IS NULL  -- Console accounts should have api_key, but if missing and refresh_token has value, it's likely a console account
				AND refresh_token IS NOT NULL
				AND refresh_token != ''
				AND access_token IS NULL  -- OAuth accounts have access_token, console accounts don't
				AND (
					expires_at IS NULL  -- Console accounts don't have token expiration
					OR expires_at = 0   -- Or have invalid/zero expiration
					OR expires_at < ?   -- Or expired more than 24h ago (likely not a valid OAuth token)
				)
				AND refresh_token NOT LIKE 'sk-ant-api03-%'  -- Exclude actual Anthropic OAuth refresh tokens
				AND refresh_token NOT LIKE 'sk-ant-%'        -- Exclude newer Anthropic token formats
		`;

		const cutoffTime = Date.now() - 24 * 60 * 60 * 1000;
		const consoleResult = db.prepare(consoleUpdateSql).run(cutoffTime);
		const consoleCount = (consoleResult.changes as number) || 0;

		const totalCount = updatedCount + cleanupCount + consoleCount;
		if (totalCount > 0) {
			log.info(
				`Migrated ${totalCount} accounts to API key storage v2 (moved from refresh_token to api_key)`,
				{
					migrationVersion: 2,
					timestamp: new Date().toISOString(),
					updatedAccounts: updatedCount,
					cleanupAccounts: cleanupCount,
					consoleAccounts: consoleCount,
				},
			);
			if (updatedCount > 0) {
				log.debug(
					`  - ${updatedCount} accounts had API key moved from refresh_token to api_key`,
				);
			}
			if (cleanupCount > 0) {
				log.debug(
					`  - ${cleanupCount} accounts had duplicate API key storage cleaned up`,
				);
			}
			if (consoleCount > 0) {
				log.debug(
					`  - ${consoleCount} console accounts had API key moved from refresh_token to api_key (using enhanced detection)`,
				);
			}
		}
	} catch (error) {
		log.warn(
			`Error during API key storage migration: ${(error as Error).message}`,
		);
		// Continue with other migrations even if this one fails
	}
}
