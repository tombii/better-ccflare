# Database Documentation

## Overview

better-ccflare supports two database backends:

- **SQLite** (default) — zero-configuration, embedded, great for single-node deployments
- **PostgreSQL** — set `DATABASE_URL` to a `postgresql://` connection string; required for Kubernetes / multi-pod deployments where pods cannot safely share a SQLite file

Both backends use [Bun's built-in SQL client (`Bun.SQL`)](https://bun.sh/docs/api/sql) — a zero-dependency, first-party unified API that covers SQLite and PostgreSQL with the same interface. No external npm database drivers are required.

### Backend Selection

| Backend | Trigger | Notes |
|---------|---------|-------|
| SQLite | `DATABASE_URL` not set (or starts with `sqlite://`) | Default; database file at `~/.config/better-ccflare/better-ccflare.db` or `BETTER_CCFLARE_DB_PATH` |
| PostgreSQL | `DATABASE_URL` starts with `postgres://` or `postgresql://` | Shared database for multi-pod; full schema created on first start |

### Key Features
- **Zero-configuration** deployment with SQLite
- **PostgreSQL support** for Kubernetes multi-pod deployments
- **Automatic migrations** to handle schema evolution on both backends
- **Unified async API** using `Bun.SQL` — same code path for SQLite and PostgreSQL
- **Comprehensive indexing** for fast query performance
- **Foreign key constraints** for data integrity
- **Asynchronous write operations** for improved performance
- **Singleton pattern** with dependency injection support

## Database Schema

### Entity Relationship Diagram

```mermaid
erDiagram
    accounts {
        TEXT id PK "UUID primary key"
        TEXT name "Display name for the account"
        TEXT provider "OAuth provider (default: anthropic)"
        TEXT api_key "API key (optional)"
        TEXT refresh_token "OAuth refresh token"
        TEXT access_token "OAuth access token"
        INTEGER expires_at "Token expiration timestamp"
        INTEGER created_at "Account creation timestamp"
        INTEGER last_used "Last request timestamp"
        INTEGER request_count "Total requests in current period"
        INTEGER total_requests "All-time request count"
        INTEGER rate_limited_until "Rate limit expiration timestamp"
        INTEGER session_start "Current session start timestamp"
        INTEGER session_request_count "Requests in current session"
        INTEGER paused "Account pause status (0 or 1)"
        INTEGER rate_limit_reset "Next rate limit reset timestamp"
        INTEGER rate_limit_reset_at "Write time of rate_limit_reset (CAS guard)"
        TEXT rate_limit_status "Current rate limit status"
        INTEGER rate_limit_remaining "Remaining requests before limit"
    }
    
    requests {
        TEXT id PK "UUID primary key"
        INTEGER timestamp "Request timestamp"
        TEXT method "HTTP method"
        TEXT path "Request path"
        TEXT account_used FK "Account ID used (nullable)"
        INTEGER status_code "HTTP response status"
        BOOLEAN success "Request success flag"
        TEXT error_message "Error details if failed"
        INTEGER response_time_ms "Response latency"
        INTEGER failover_attempts "Number of retry attempts"
        TEXT model "AI model used"
        INTEGER prompt_tokens "Input token count"
        INTEGER completion_tokens "Output token count"
        INTEGER total_tokens "Total token count"
        REAL cost_usd "Estimated cost in USD"
        REAL output_tokens_per_second "Output generation speed"
        INTEGER input_tokens "Detailed input tokens"
        INTEGER cache_read_input_tokens "Cached input tokens read"
        INTEGER cache_creation_input_tokens "Cached input tokens created"
        INTEGER cache_creation_1h_input_tokens "1h-TTL subset of cache creation"
        INTEGER output_tokens "Detailed output tokens"
        TEXT agent_used "Agent ID if request used an agent"
        TEXT api_key_id "API key ID used for the request"
        TEXT api_key_name "API key name used for the request"
    }
    
    request_payloads {
        TEXT id PK "Request ID (foreign key)"
        TEXT json "Legacy request/response payload (pre-blob rows only)"
        BLOB payload "Full request/response payload (binary envelope)"
    }
    
    oauth_sessions {
        TEXT id PK "Session ID"
        TEXT account_name "Account name for OAuth flow"
        TEXT verifier "PKCE verifier for security"
        TEXT mode "OAuth mode (console or max)"
        INTEGER created_at "Session creation timestamp"
        INTEGER expires_at "Session expiration timestamp"
    }
    
    agent_preferences {
        TEXT agent_id PK "Agent identifier"
        TEXT model "Preferred model for the agent"
        INTEGER updated_at "Last update timestamp"
    }
    
    accounts ||--o{ requests : "handles"
    requests ||--|| request_payloads : "has payload"
```

## Table Documentation

### accounts Table

The `accounts` table stores OAuth account information and usage statistics for load balancing.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY | UUID identifier for the account |
| `name` | TEXT | NOT NULL | Human-readable name for the account |
| `provider` | TEXT | DEFAULT 'anthropic' | OAuth provider identifier |
| `api_key` | TEXT | NULL | Optional API key for non-OAuth providers |
| `refresh_token` | TEXT | NOT NULL | OAuth refresh token for token renewal |
| `access_token` | TEXT | NULL | Current OAuth access token |
| `expires_at` | INTEGER | NULL | Unix timestamp when access token expires |
| `created_at` | INTEGER | NOT NULL | Unix timestamp when account was added |
| `last_used` | INTEGER | NULL | Unix timestamp of last request |
| `request_count` | INTEGER | DEFAULT 0 | Rolling window request count |
| `total_requests` | INTEGER | DEFAULT 0 | All-time request count |
| `rate_limited_until` | INTEGER | NULL* | Unix timestamp when rate limit expires |
| `session_start` | INTEGER | NULL* | Start of current usage session |
| `session_request_count` | INTEGER | DEFAULT 0* | Requests in current session |
| `paused` | INTEGER | DEFAULT 0* | 1 if account is paused, 0 if active |
| `rate_limit_reset` | INTEGER | NULL* | Next rate limit window reset time |
| `rate_limit_reset_at` | INTEGER | NULL* | Unix timestamp when `rate_limit_reset` was last written; used as a compare-and-swap guard so an out-of-band weekly-reset detection only clears a genuinely stale `rate_limit_reset`, never a concurrent real one |
| `rate_limit_status` | TEXT | NULL* | Current rate limit status message |
| `rate_limit_remaining` | INTEGER | NULL* | Remaining requests in current window |

*Note: Columns marked with * are added via migrations and may not exist in databases created before the migration was introduced.

### requests Table

The `requests` table logs all proxied requests for analytics and debugging.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY | UUID identifier for the request |
| `timestamp` | INTEGER | NOT NULL | Unix timestamp when request was made |
| `method` | TEXT | NOT NULL | HTTP method (GET, POST, etc.) |
| `path` | TEXT | NOT NULL | Request path/endpoint |
| `account_used` | TEXT | NULL | Account ID that handled the request |
| `status_code` | INTEGER | NULL | HTTP response status code |
| `success` | BOOLEAN | NULL | 1 for success, 0 for failure |
| `error_message` | TEXT | NULL | Error details if request failed |
| `response_time_ms` | INTEGER | NULL | Total response time in milliseconds |
| `failover_attempts` | INTEGER | DEFAULT 0 | Number of retry attempts |
| `model` | TEXT | NULL* | AI model used (e.g., claude-3-sonnet) |
| `prompt_tokens` | INTEGER | DEFAULT 0* | Legacy: Input token count |
| `completion_tokens` | INTEGER | DEFAULT 0* | Legacy: Output token count |
| `total_tokens` | INTEGER | DEFAULT 0* | Legacy: Total token count |
| `cost_usd` | REAL | DEFAULT 0* | Estimated cost in USD |
| `input_tokens` | INTEGER | DEFAULT 0* | Detailed input token count |
| `cache_read_input_tokens` | INTEGER | DEFAULT 0* | Tokens read from cache |
| `cache_creation_input_tokens` | INTEGER | DEFAULT 0* | Tokens written to cache |
| `cache_creation_1h_input_tokens` | INTEGER | | 1h-TTL subset of `cache_creation_input_tokens`; NULL when the upstream reports no TTL breakdown |
| `output_tokens` | INTEGER | DEFAULT 0* | Detailed output token count |
| `output_tokens_per_second` | REAL | NULL* | Output generation speed (tokens/sec) |
| `agent_used` | TEXT | NULL* | Agent ID if request used an agent |
| `api_key_id` | TEXT | NULL* | API key ID used for the request |
| `api_key_name` | TEXT | NULL* | API key name used for the request |
| `project` | TEXT | NULL* | Project name resolved at request time (header / system-prompt path / Markdown H1) |

*Note: Columns marked with * are added via migrations and may not exist in databases created before the migration was introduced.

**Indexes** (the complete set; every other `requests` index from earlier versions is dropped at startup):
- `idx_requests_account_timestamp` on `account_used, timestamp DESC` for per-account lookups and session stats
- `idx_requests_model_timestamp` on `model, timestamp DESC` WHERE `model IS NOT NULL` for model analytics and top-models
- `idx_requests_api_key_timestamp` on `api_key_id, timestamp DESC` WHERE `api_key_id IS NOT NULL` for API key analytics
- `idx_requests_analytics_covering` on `timestamp, success, total_tokens, cost_usd, ...` (13 columns) for index-only analytics and stats aggregates over a time range
- `idx_requests_summary_covering` on `timestamp DESC, id, account_used, status_code, ...` (14 columns), the timestamp-ordered scan behind the requests list, the retention `DELETE` batches and the alert sums
- `idx_requests_err_ts_cov` on `timestamp DESC, account_used, error_message` WHERE `error_message IS NOT NULL` for the grouped error list. On PostgreSQL the index is `timestamp DESC, account_used` only (same partial predicate): btree entries, including `INCLUDE` columns, are limited to about 2.7KB, so an oversized `error_message` in the key would make inserts into `requests` fail
- `idx_requests_client_session` on `client_session_id, timestamp DESC` WHERE `client_session_id IS NOT NULL` for the session-to-account lookup (SQLite only). It is deliberately not created on PostgreSQL, so the PostgreSQL schema has 6 `requests` indexes and SQLite has 7: `client_session_id` is client-controlled, uncapped TEXT, and a value over about 2.7KB would make inserts fail as a btree key. Any leftover copy is dropped on PostgreSQL

Each index is rewritten on every insert, usage update and retention delete, so the set is kept deliberately small. Twelve earlier indexes (`idx_requests_timestamp`, `idx_requests_account_used`, `idx_requests_timestamp_account`, `idx_requests_success_timestamp`, `idx_requests_cost_model`, `idx_requests_response_time`, `idx_requests_tokens`, `idx_requests_api_key`, `idx_requests_project_timestamp`, `idx_requests_cleanup`, `idx_requests_billing_type_timestamp`, plus `idx_requests_account`, which older deployment instructions told operators to create by hand) were redundant or unusable and are removed with `DROP INDEX IF EXISTS` in both the SQLite and PostgreSQL migrations.

### request_payloads Table

The `request_payloads` table stores full request and response bodies for detailed analysis.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY, FOREIGN KEY | References requests.id |
| `json` | TEXT | NOT NULL | Legacy request/response payload. Only holds rows written before the binary format existed; new rows leave it empty |
| `payload` | BLOB (`BYTEA` on PostgreSQL) | NULL* | Complete request/response payload as a binary envelope (see below) |
| `timestamp` | INTEGER | NULL* | Unix timestamp for retention queries (added via migration) |

**Foreign Key Constraints:**
- `id` references `requests(id)` with `ON DELETE CASCADE`

**Binary payload envelope**: the `payload` column holds a flags byte followed by the payload body — bit 0 means the body is a zstd frame of the UTF-8 JSON, bit 1 means the body is AES-256-GCM ciphertext (`iv ‖ ciphertext ‖ authTag`) whose plaintext is the JSON (zstd-framed when bit 0 is also set). The body is stored as raw bytes: unlike the previous text encoding, nothing is base64-expanded, so a stored payload is ~25% smaller than it used to be. See `docs/security.md` → Payload Encryption at Rest for the encryption details.

**Why the compression is done in the application, on both backends.** PostgreSQL has native compression (TOAST, `pglz` or `lz4`) and SQLite has none, so it is reasonable to ask whether PostgreSQL should just be left to compress its own `TEXT` columns. Measured on real production payloads against PostgreSQL 18.6, it should not be:

| stored form | size (200 real payloads) |
|---|---|
| `zst:` + base64 `TEXT` (the old format) | 148.7 MB |
| raw zstd frame in `BYTEA` (the current format) | **111.5 MB** |
| raw JSON `TEXT`, compressed by TOAST (`lz4`) | 212.2 MB |
| raw JSON `TEXT`, compressed by TOAST (`pglz`) | 218.6 MB |

TOAST lands at roughly **1.9×** on the raw JSON where application-level zstd reaches **3.6×**, so leaning on the database would cost about twice the space. The cause is the algorithm, not PostgreSQL's storage layout: TOAST compresses a value *whole* and only then splits the compressed output into chunks for out-of-line storage, so those chunks never limit how far back the compressor can reach. Storing the same JSON pre-split into 1 MB or 64 KB pieces gives the same ratio (1.72× and 1.74× against 1.72× for the single value) — it is `pglz` and `lz4` that are weaker than zstd on this data, not the chunking. On top of that, TOAST is worthless once `PAYLOAD_ENCRYPTION_KEY` is set: ciphertext is incompressible, so compressing before encrypting is the only way to shrink an encrypted payload. Keeping the codec in the application also means one implementation covers both backends and rows stay portable between them.



**Legacy rows**: rows written before this format are still stored in the `json` column as `zst:`/`enc:` + base64 text and remain readable — the reader falls back to them automatically. They age out through the normal payload retention sweep, so no data migration is required.

**Optional encryption at rest**: when `PAYLOAD_ENCRYPTION_KEY` is set, the `payload` column stores AES-256-GCM ciphertext (see `docs/security.md` → Payload Encryption at Rest). Plaintext rows from before encryption was enabled remain readable.

### oauth_sessions Table

The `oauth_sessions` table stores temporary OAuth PKCE (Proof Key for Code Exchange) data for secure authentication flows.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY | Session identifier (UUID) |
| `account_name` | TEXT | NOT NULL | Name for the account being created |
| `verifier` | TEXT | NOT NULL | PKCE code verifier for security |
| `mode` | TEXT | NOT NULL | OAuth mode ('console' or 'claude-oauth') |
| `created_at` | INTEGER | NOT NULL | Unix timestamp when session was created |
| `expires_at` | INTEGER | NOT NULL | Unix timestamp when session expires |

**Indexes:**
- `idx_oauth_sessions_expires` on `expires_at` for efficient cleanup of expired sessions

### agent_preferences Table

The `agent_preferences` table stores user-defined model preferences for specific agents. This is a runtime-only override — it never modifies the agent's `.md` file — and a row is deleted automatically whenever a default model is saved for that agent via `PATCH /api/agents/:id`.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `agent_id` | TEXT | PRIMARY KEY | Unique identifier for the agent |
| `model` | TEXT | NOT NULL | Preferred model for this agent |
| `updated_at` | INTEGER | NOT NULL | Unix timestamp of last update |

### search_providers Table

Third-party web-search APIs (Tavily, Exa, Brave, …) the proxy uses to serve
Claude Code's `web_search` helper request locally. Unlike `accounts` these are
label-addressed rows with no OAuth or request-accounting state. See
[Web Search](./web-search.md).

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY | Unique provider row id |
| `provider` | TEXT | NOT NULL | Catalog kind: `tavily`, `exa`, `parallel`, `deepseek`, `serper`, `brave`, `tinyfish`, `firecrawl`, `keenable`, `nimble`, `linkup`, `searchapi`, `perplexity` |
| `label` | TEXT | NOT NULL, UNIQUE | Operator-facing name |
| `api_key` | TEXT | nullable | API key (plaintext, like account API keys) |
| `priority` | INTEGER | NOT NULL, DEFAULT 0 | Fallback order; lower is tried first |
| `enabled` | INTEGER | NOT NULL, DEFAULT 1 | 0 or 1 |
| `max_results` | INTEGER | NOT NULL, DEFAULT 10 | Results per search (1–50) |
| `extra_config` | TEXT | nullable | JSON object of provider-specific options |
| `status` | TEXT | NOT NULL, DEFAULT `'unknown'` | Health: `unknown`, `ok`, `error`, `cooldown` |
| `status_message` | TEXT | nullable | Last failure message, API key redacted and capped at 200 chars |
| `status_checked_at` | INTEGER | nullable | Unix ms of the last health write |
| `cooldown_until` | INTEGER | nullable | Unix ms; the row is skipped until then |
| `created_at` | INTEGER | NOT NULL | Unix timestamp |
| `updated_at` | INTEGER | NOT NULL | Unix timestamp |

**Indexes:**
- `idx_search_providers_priority` on `priority` for chain ordering
- `idx_search_providers_label` (unique) on `label`

### web_tool_calls Table

One row per intercepted `web_search` helper request, regardless of outcome.
This is the **only** trace of a locally served search: no `requests` row is
written and no account is selected, because nothing goes upstream.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY | Trace id |
| `timestamp` | INTEGER | NOT NULL | Unix ms |
| `tool` | TEXT | NOT NULL | `web_search` |
| `provider_id` | TEXT | nullable | `search_providers.id` that served (or last failed) |
| `provider_kind` | TEXT | nullable | Provider kind, e.g. `tavily` |
| `account_id` | TEXT | nullable | Always null — no account is selected for an intercepted request |
| `project` | TEXT | nullable | Request attribution |
| `query_text` | TEXT | nullable | The search query |
| `query_chars` | INTEGER | NOT NULL | Query length |
| `result_count` | INTEGER | nullable | Hits returned (`ok` only; 0 = no results) |
| `latency_ms` | INTEGER | NOT NULL | Chain latency |
| `status` | TEXT | NOT NULL | `ok`, `error` (all providers failed → forwarded upstream), or `fallthrough` (nothing eligible / interceptor error → forwarded upstream) |
| `error_code` | TEXT | nullable | Short code such as `tavily_429`; never a provider message |
| `estimated_cost_usd` | REAL | nullable | Reserved; always NULL today |

**Indexes:**
- `idx_web_tool_calls_timestamp` on `timestamp DESC`
- `idx_web_tool_calls_kind_timestamp` on `(provider_kind, timestamp DESC)`

`web_tool_calls` is pruned by the same retention pass as `requests`, on the
**request-metadata** window (`REQUEST_RETENTION_DAYS`, default 90 days), not
the shorter payload window. `query_text` is the one place this table stores
prompt content; lower `REQUEST_RETENTION_DAYS` if that is unacceptable. In
PostgreSQL the numeric columns are `BIGINT`, which the driver returns as
strings — reads coerce them.

### strategies Table (Not Yet Implemented)

**Note**: The codebase references a `strategies` table through the `StrategyRepository`, but this table is not currently created in the schema. When implemented, it would store:

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `name` | TEXT | PRIMARY KEY | Strategy identifier |
| `config` | TEXT | NOT NULL | JSON configuration for the strategy |
| `updated_at` | INTEGER | NOT NULL | Unix timestamp of last update |

This table would be used for storing custom load balancing strategies and routing configurations.

## Migration System

The database uses an incremental migration system that:

1. **Ensures Base Schema**: Creates core tables if they don't exist
2. **Applies Migrations**: Checks for missing columns and adds them incrementally
3. **Preserves Data**: All migrations are additive, never destructive
4. **Logs Changes**: Outputs migration progress to console

### Migration Process

**SQLite:**
```typescript
// Migration execution order (sync, at startup):
1. ensureSchema(adapter)      // Creates base tables via bun:sqlite
2. runMigrations(adapter)     // Applies incremental column additions
```

**PostgreSQL:**
```typescript
// Migration execution order (async, at startup via getInstanceAsync()):
1. ensureSchemaPg(adapter)    // CREATE TABLE IF NOT EXISTS for all tables
2. runMigrationsPg(adapter)   // information_schema column checks + ALTER TABLE
```

Schema inspection for PostgreSQL uses `information_schema.columns` (ANSI standard) rather than SQLite's `PRAGMA table_info`, so the migration code is completely separate and portable.

Key migrations include:
- Rate limiting columns (`rate_limited_until`, `rate_limit_status`, etc.)
- Session tracking (`session_start`, `session_request_count`)
- Account priorities and pausing
- Token usage tracking for cost analysis
- Output tokens per second tracking
- Agent usage tracking
- Performance indexes for common query patterns

## Database Architecture

### Core Components

#### BunSqlAdapter
Thin wrapper around `Bun.SQL` (for PostgreSQL) and `bun:sqlite` (for SQLite) that provides a unified async interface:
- `query<R>(sql, params)` — SELECT returning multiple rows
- `get<R>(sql, params)` — SELECT returning one row or `null`
- `run(sql, params)` — INSERT/UPDATE/DELETE with no return value
- `runWithChanges(sql, params)` — INSERT/UPDATE/DELETE returning affected-row count
- `transaction(fn)` — wraps `fn` in a database transaction (async for both backends)
- `unsafe(sql)` — raw DDL / PRAGMA execution
- `isSQLite: boolean` — flag for backend-specific conditional logic

#### DatabaseOperations
The main database access layer that implements both `StrategyStore` and `Disposable` interfaces:
- Uses Repository Pattern for clean separation of concerns
- All public methods are `async` and return Promises
- `getAdapter()` — returns the `BunSqlAdapter` for direct SQL access
- Supports runtime configuration injection for session management
- Works with both SQLite and PostgreSQL via `BunSqlAdapter`

#### DatabaseFactory
Singleton pattern implementation for global database instance management:
- `getInstance()` — synchronous (SQLite only, for CLI usage)
- `getInstanceAsync()` — async factory that also runs PostgreSQL schema initialization
- Detects `DATABASE_URL` env var to select backend
- Integrates with the dependency injection container

#### AsyncDbWriter
Asynchronous write queue for non-blocking database operations:
- Batches write operations to improve performance
- Processes queue every 100ms or immediately when jobs are added
- Gracefully flushes pending operations on shutdown
- Prevents blocking the main thread during heavy write loads

#### Repository Pattern Architecture
The database uses a clean Repository Pattern with the following repositories:
- **AccountRepository**: Manages all account-related operations
- **RequestRepository**: Handles request logging and analytics queries
- **OAuthRepository**: Manages OAuth session storage and cleanup
- **StrategyRepository**: Handles strategy configuration storage (pending table implementation)
- **StatsRepository**: Provides consolidated statistics and analytics
- **AgentPreferenceRepository**: Manages agent-specific model preferences

Each repository:
- Extends a common `BaseRepository` class for shared functionality
- Encapsulates SQL queries and data transformations
- Provides type-safe interfaces for database operations
- Handles data mapping between database rows and application models

### Dependency Injection Integration
The database integrates with the DI container:
```typescript
// Registration in container
container.registerInstance(SERVICE_KEYS.Database, dbOps);

// Resolution from container
const db = container.resolve<DatabaseOperations>(SERVICE_KEYS.Database);
```

## Database Location and Configuration

### SQLite (default)

The database file is stored in a platform-specific configuration directory:

- **macOS**: `~/Library/Application Support/better-ccflare/better-ccflare.db`
- **Linux**: `~/.config/better-ccflare/better-ccflare.db`
- **Windows**: `%APPDATA%\better-ccflare\better-ccflare.db`

You can override the default location using the `BETTER_CCFLARE_DB_PATH` environment variable:

```bash
export BETTER_CCFLARE_DB_PATH=/custom/path/to/database.db
```

### PostgreSQL

Set `DATABASE_URL` to use PostgreSQL instead of SQLite:

```bash
export DATABASE_URL=postgresql://ccflare_user:secret@localhost:5432/ccflare
```

The full schema is created automatically on first startup (`CREATE TABLE IF NOT EXISTS ...`). Column migrations are applied automatically using `information_schema` checks, so upgrading an existing deployment is seamless.

**When to use PostgreSQL:**
- Kubernetes deployments with multiple replicas (pods cannot share a SQLite file)
- Environments where you already operate a PostgreSQL cluster
- High-write-concurrency scenarios benefiting from PostgreSQL connection pooling

#### PostgreSQL Connection Tuning

These environment variables only apply when `DATABASE_URL` points to PostgreSQL:

| Variable | Default | Description |
|----------|---------|--------------|
| `BETTER_CCFLARE_DB_POOL_MAX` | `10` | Maximum number of pooled connections |
| `BETTER_CCFLARE_DB_IDLE_TIMEOUT` | `0` (disabled) | Seconds before an idle pooled connection is closed |
| `BETTER_CCFLARE_DB_STATEMENT_TIMEOUT` | `7000` | Server-side `statement_timeout` in milliseconds. Clamped to stay below the client-side query timeout (see `BETTER_CCFLARE_DB_CLIENT_TIMEOUT`, default 8000ms) so PostgreSQL cancels and frees the connection before the client gives up; invalid or out-of-range values fall back to the default |
| `BETTER_CCFLARE_DB_CLIENT_TIMEOUT` | `8000` | Client-side query timeout in milliseconds for PostgreSQL — the `statement_timeout` ceiling above is derived from this value minus 1000ms. Raising this also raises that ceiling (#412) |
| `BETTER_CCFLARE_DB_CLEANUP_BATCH_SIZE` | `200` | Row batch size per DELETE statement during retention cleanup — lower this if rows are large (e.g. big JSON payloads) and cleanup batches are timing out (#412) |
| `BETTER_CCFLARE_DB_PG_PREPARE` | `false` | Set to `true` to enable named prepared statement caching. Left disabled by default to avoid a known class of bugs in Bun's native PostgreSQL driver ([oven-sh/bun#16774](https://github.com/oven-sh/bun/issues/16774)) where concurrent queries sharing a pooled connection can corrupt binary integer decoding under load |

```bash
export BETTER_CCFLARE_DB_POOL_MAX=20
export BETTER_CCFLARE_DB_IDLE_TIMEOUT=30
export BETTER_CCFLARE_DB_STATEMENT_TIMEOUT=5000
export BETTER_CCFLARE_DB_CLIENT_TIMEOUT=8000
export BETTER_CCFLARE_DB_CLEANUP_BATCH_SIZE=200
```

### Runtime Configuration

The database supports runtime configuration for dynamic behavior:
```typescript
interface RuntimeConfig {
  sessionDurationMs?: number; // Default: 5 hours (5 * 60 * 60 * 1000)
}
```

### Database Initialization

The database is automatically initialized with:
- Directory creation if needed
- Schema creation on first use
- Migration application on startup
- Foreign key constraint enforcement

## Query Patterns and Indexes

### Common Query Patterns

1. **Account Selection for Load Balancing**
```sql
SELECT * FROM accounts 
WHERE paused = 0 
  AND (rate_limited_until IS NULL OR rate_limited_until < ?)
ORDER BY session_request_count ASC
```

2. **Request History Analysis**
```sql
SELECT * FROM requests 
WHERE timestamp >= ? 
ORDER BY timestamp DESC
LIMIT ?
```

3. **Usage Statistics by Account**
```sql
SELECT 
  account_used,
  COUNT(*) as request_count,
  AVG(response_time_ms) as avg_response_time,
  SUM(cost_usd) as total_cost
FROM requests
WHERE timestamp >= ?
GROUP BY account_used
```

4. **Request Payloads with Account Names**
```sql
SELECT rp.id, rp.json, a.name as account_name
FROM request_payloads rp
JOIN requests r ON rp.id = r.id
LEFT JOIN accounts a ON r.account_used = a.id
ORDER BY r.timestamp DESC
LIMIT ?
```

### Index Strategy

Current indexes optimize for:
- **Time-series queries**: the timestamp-leading covering indexes (`idx_requests_analytics_covering`, `idx_requests_summary_covering`) enable fast filtering and sorting by time
- **Primary key lookups**: Automatic indexes on all primary keys
- **Foreign key joins**: Automatic indexes for referential integrity

### Performance Indexes

The database includes comprehensive performance indexes that are automatically added during initialization:

**Account Table Indexes:**
- `idx_accounts_paused` on `paused` WHERE `paused = 0` - For quickly finding active accounts
- `idx_accounts_name` on `name` - For account name lookups in analytics joins
- `idx_accounts_rate_limited` on `rate_limited_until` WHERE `rate_limited_until IS NOT NULL` - For rate limit checks
- `idx_accounts_session` on `session_start, session_request_count` WHERE `session_start IS NOT NULL` - For session management
- `idx_accounts_request_count` on `request_count DESC, last_used` - For account ordering in load balancer

**Request Table Indexes:** see the index list under the `requests` table above.

**OAuth Sessions Table Indexes:**
- `idx_oauth_sessions_expires` on `expires_at` - For efficient cleanup of expired sessions

## Performance Considerations

### PostgreSQL

When using `DATABASE_URL`, Bun.SQL manages a built-in connection pool automatically. No additional configuration is required. PostgreSQL is well-suited for high-concurrency write loads and Kubernetes deployments where multiple pods share a single database.

### SQLite Optimization

The database is automatically configured with the following optimizations:

1. **WAL Mode**: Write-Ahead Logging is enabled by default for better concurrency:
```sql
PRAGMA journal_mode = WAL;
```

2. **Busy Timeout**: Set to 5 seconds to handle concurrent access:
```sql
PRAGMA busy_timeout = 5000;
```

3. **Synchronous Mode**: Set to NORMAL for better performance while maintaining safety:
```sql
PRAGMA synchronous = NORMAL;
```

4. **Query Optimization**:
   - Prepared statements are used throughout via Bun's query API
   - Comprehensive indexing strategy based on actual query patterns
   - Partial indexes with WHERE clauses for efficient filtering

5. **Periodic Optimization**: The database supports an `optimize()` method that runs:
```sql
PRAGMA optimize;
PRAGMA wal_checkpoint(PASSIVE);
```

### Data Growth Management

Default data retention:
- Payloads: 3 days (configurable via `DATA_RETENTION_DAYS` / `data_retention_days`)
- Request metadata: 90 days (configurable via `REQUEST_RETENTION_DAYS` / `request_retention_days`)
- Usage history snapshots: 90 days (configurable via `USAGE_HISTORY_RETENTION_DAYS` / `usage_history_retention_days`)

The server performs automatic cleanup once at startup, then hourly for the lifetime of the process, removing payloads older than the payload retention window, any orphaned payloads, request rows older than the request metadata retention window, and usage-history snapshots older than the usage-history retention window. Startup and periodic runs share a single concurrency guard (`IntervalManager.runNow`), so a slow startup cleanup can never overlap the first hourly tick.

You can change retention windows via environment variables, the config file, or the dashboard (Overview → Data Retention). A manual "Clean up now" action is also available for use between the hourly ticks.

Deletes are batched (200 rows per statement by default, looped until exhausted) rather than issued as one unbounded `DELETE`, so cleanup keeps working on tables large enough to exceed PostgreSQL's `statement_timeout` (see `BETTER_CCFLARE_DB_STATEMENT_TIMEOUT` above) instead of failing permanently. The batch size is configurable via `BETTER_CCFLARE_DB_CLEANUP_BATCH_SIZE` — lower it further if rows are large (e.g. TOASTed JSON payloads) and batches are still timing out (#412). Batches on `usage_snapshots` — which has no unique surrogate key — bound each statement by physical row identity (SQLite `rowid` / PostgreSQL `ctid`) rather than by its natural key, so a batch of duplicate-keyed rows can't expand into an unbounded delete.

1. **Payload Storage**: Batched cleanup of old payloads, plus orphaned payloads left behind by deleted requests:
```sql
DELETE FROM request_payloads WHERE id IN (
  SELECT id FROM request_payloads WHERE timestamp IS NOT NULL AND timestamp < ? LIMIT 200
);
-- looped until a batch returns fewer rows than the configured batch size, then:
DELETE FROM request_payloads WHERE id IN (
  SELECT rp.id FROM request_payloads rp
  LEFT JOIN requests r ON r.id = rp.id
  WHERE r.id IS NULL
  LIMIT 200
);
```

2. **Request Metadata**: Batched cleanup of old request records:
```sql
DELETE FROM requests WHERE id IN (
  SELECT id FROM requests WHERE timestamp < ? LIMIT 200
);
```

3. **Usage History**: Batched cleanup of old usage snapshots, bounded by physical row identity:
```sql
-- SQLite
DELETE FROM usage_snapshots WHERE rowid IN (
  SELECT rowid FROM usage_snapshots WHERE timestamp < ? LIMIT 200
);
-- PostgreSQL
DELETE FROM usage_snapshots WHERE ctid IN (
  SELECT ctid FROM usage_snapshots WHERE timestamp < ? LIMIT 200
);
```

4. **Retention health**: `/health` reports `runtime.storage.retention` (`lastSuccessAt`/`lastError`/`lastErrorAt`) so a stalled or failing cleanup job is visible without tailing logs — see [api-http.md](./api-http.md#get-health).

5. **Compaction**: After cleanup, SQLite doesn't shrink the main DB file automatically. To reclaim disk space:
```sql
PRAGMA wal_checkpoint(TRUNCATE);
VACUUM;
```
The dashboard exposes a "Compact database" button that runs these for you. Expect a brief pause during compaction.

6. **Statistics Aggregation**: Pre-aggregate statistics for common time windows to reduce query complexity.

## API Methods

### Core Database Operations

#### Account Management
- `getAllAccounts()`: Retrieve all accounts with computed fields
- `getAccount(accountId: string)`: Get a specific account by ID
- `updateAccountTokens(accountId, accessToken, expiresAt)`: Update OAuth tokens
- `updateAccountUsage(accountId)`: Increment usage counters and manage sessions
- `pauseAccount(accountId)` / `resumeAccount(accountId)`: Toggle account availability

#### Rate Limiting
- `markAccountRateLimited(accountId, until)`: Set rate limit expiration
- `updateAccountRateLimitMeta(accountId, status, reset, remaining?)`: Update rate limit metadata
- `resetAccountSession(accountId, timestamp)`: Reset session counters

#### Request Tracking
- `saveRequestMeta(id, method, path, accountUsed, statusCode, timestamp?)`: Save basic request metadata
- `saveRequest(id, method, path, ...)`: Log request with full metadata including usage and agent info
- `updateRequestUsage(requestId, usage)`: Update token usage after request completion
- `saveRequestPayload(id, data)`: Store request/response JSON
- `getRequestPayload(id)`: Retrieve specific payload
- `listRequestPayloads(limit?)`: List recent payloads
- `listRequestPayloadsWithAccountNames(limit?)`: List payloads with account names

#### OAuth Session Management
- `createOAuthSession(sessionId, accountName, verifier, mode, ttlMinutes?)`: Create OAuth session
- `getOAuthSession(sessionId)`: Retrieve session data
- `deleteOAuthSession(sessionId)`: Delete specific session
- `cleanupExpiredOAuthSessions()`: Remove expired sessions

#### Agent Preferences
- `getAgentPreference(agentId)`: Get model preference for an agent
- `getAllAgentPreferences()`: List all agent preferences
- `setAgentPreference(agentId, model)`: Set model preference
- `deleteAgentPreference(agentId)`: Remove agent preference

#### Analytics and Reporting
- `getRecentRequests(limit?)`: Get recent request history
- `getRequestStats(since?)`: Get aggregate request statistics
- `aggregateStats(rangeMs?)`: Get comprehensive analytics data
- `getRecentErrors(limit?)`: List recent error messages
- `getTopModels(limit?)`: Get most used models
- `getRequestsByAccount(since?)`: Get per-account request breakdown

## CLI Commands

The database can be managed through CLI commands:

### Account Management
```bash
# Add a new account
bun cli add <name> [--mode <max|console>] [--priority <0-100>]

# List all accounts with status
bun cli list

# Remove an account
bun cli remove <name>

# Pause/resume an account
bun cli pause <name>
bun cli resume <name>
```

### Database Maintenance
```bash
# Reset all usage statistics
bun cli reset-stats

# Clear all request history
bun cli clear-history
```

These commands directly interact with the database through the `DatabaseOperations` class.

## Backup and Maintenance

### Backup Strategies

1. **File-based Backup**: Simple copy of the SQLite file when the application is stopped:
```bash
cp better-ccflare.db better-ccflare.db.backup
```

2. **Online Backup**: Use SQLite's backup API for hot backups:
```sql
VACUUM INTO 'backup.db';
```

3. **Automated Backups**: Schedule regular backups using cron or system schedulers:
```bash
# Daily backup with rotation
0 2 * * * cp /path/to/better-ccflare.db /backups/better-ccflare-$(date +\%Y\%m\%d).db
```

### Maintenance Operations

The following maintenance operations are available through the CLI:

1. **Reset Statistics**:
```bash
# Resets request_count, session_start, and session_request_count for all accounts
bun cli reset-stats
```

2. **Clear History**:
```bash
# Removes all entries from the requests table
bun cli clear-history
```

3. **Manual Cleanup** (via SQL):
```sql
-- Clean up old requests (keep last 30 days)
DELETE FROM requests WHERE timestamp < strftime('%s', 'now') * 1000 - 30 * 24 * 60 * 60 * 1000;

-- Clean up orphaned payloads
DELETE FROM request_payloads WHERE id NOT IN (SELECT id FROM requests);
```

### Integrity Checks

Regular integrity checks should be performed:
```sql
-- Check database integrity
PRAGMA integrity_check;

-- Check foreign key constraints
PRAGMA foreign_key_check;

-- Analyze and optimize
ANALYZE;
VACUUM;
```

### Monitoring

Key metrics to monitor:
- Database file size growth
- Query performance (especially account selection)
- Request table row count
- Failed request rate
- Rate limit violations per account

## Security Considerations

1. **Token Storage**: OAuth tokens are stored in plaintext. In production environments, consider:
   - Encrypting sensitive columns
   - Using OS-level file encryption
   - Restricting file permissions

2. **Access Control**: Ensure proper file permissions:
```bash
chmod 600 better-ccflare.db
```

3. **SQL Injection**: The codebase uses parameterized queries throughout, providing protection against SQL injection.

## Future Enhancements

1. **Partitioning**: Consider partitioning the requests table by timestamp for better performance with large datasets.

2. **Replication**: Add read replicas for analytics queries without impacting operational performance.

3. **Migration Versioning**: Implement a formal migration version tracking system with a `migrations` table to track applied migrations.

4. **Audit Logging**: Add a separate audit table for security-sensitive operations like account modifications and token refreshes.

5. **Performance Metrics**: Store query performance metrics for optimization.

6. **Encryption**: Implement column-level encryption for sensitive data (tokens, API keys).

7. **Compression**: Enable compression for the `request_payloads` table to reduce storage requirements.

8. **Analytics Tables**: Create pre-aggregated tables for common analytics queries.

9. **Strategies Table**: Implement the `strategies` table that is referenced in the codebase but not yet created in the schema. This table would store:
   - Strategy configurations for load balancing algorithms
   - Custom routing rules
   - Performance tuning parameters

10. **Connection Pooling**: Built-in for PostgreSQL via `Bun.SQL`; not applicable for SQLite.

11. **Streaming Backups**: Implement streaming backups to cloud storage providers.

12. **Request Archival**: Implement automatic archival of old request data to separate tables or external storage.
