# better-ccflare Configuration Guide

This guide covers all configuration options for better-ccflare, including file-based configuration, environment variables, and runtime API updates.

## Table of Contents

- [Configuration Overview](#configuration-overview)
- [Configuration Precedence](#configuration-precedence)
- [Configuration File Format](#configuration-file-format)
- [Configuration Options](#configuration-options)
- [Environment Variables](#environment-variables)
- [Model Catalog](#model-catalog)
- [Editable Provider Model Defaults](#editable-provider-model-defaults)
- [Reasoning Effort](#reasoning-effort)
- [Web Search](#web-search)
- [Force Account Model](#force-account-model)
- [Use Extra Usage](#use-extra-usage)
- [Peak Hours Pause](#peak-hours-pause)
- [Night Window](#night-window)
- [Runtime Configuration API](#runtime-configuration-api)
- [Example Configurations](#example-configurations)
- [Auto-Fallback Setup](#auto-fallback-setup)
- [Configuration Validation](#configuration-validation)
- [Migration Guide](#migration-guide)

## Configuration Overview

better-ccflare uses a flexible configuration system that supports:

- **File-based configuration**: JSON configuration file for persistent settings
- **Environment variables**: Override configuration for deployment flexibility
- **Runtime updates**: Modify certain settings via API without restart

Configuration is managed through the `@better-ccflare/config` package, which provides automatic loading, validation, and change notifications.

## Configuration Precedence

Configuration values are resolved in the following order (highest to lowest priority):

1. **Environment variables** - Always take precedence when set
2. **Configuration file** - Values from `~/.config/better-ccflare/better-ccflare.json` (or custom path)
3. **Default values** - Built-in defaults when no other value is specified

### Special Cases

- **Load balancing strategy**: Environment variable `LB_STRATEGY` overrides file configuration
- **Runtime configuration**: Some values (like strategy) can be changed at runtime via API

## Configuration File Format

The configuration file is stored at:

- **Linux/macOS**: `~/.config/better-ccflare/better-ccflare.json` (or `$XDG_CONFIG_HOME/better-ccflare/better-ccflare.json`)
- **Windows**: `%LOCALAPPDATA%\better-ccflare\better-ccflare.json` (or `%APPDATA%\better-ccflare\better-ccflare.json`)
- **Custom path**: Set via `better-ccflare_CONFIG_PATH` environment variable

### File Structure

```json
{
  "lb_strategy": "session",
  "client_id": "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 18000000,
  "port": 8080
}
```

## Configuration Options

### Complete Options Table

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `lb_strategy` | string | `"session"` | Load balancing strategy. Recommended options: `"session"` (default), `"session-drain-soonest"` (same session semantics, prefers the soonest-resetting weekly window), `"session-drain-soonest-strict"` (drain ranking applies to every selection; an active 5h session only breaks ties), or `"session-affinity"` (per-client-session stickiness — see below for when this is a better fit than `"session"`). Per-*request* spreading strategies (e.g. `"least-used"`) risk account bans — see warning below |
| `client_id` | string | `"9d1c250a-e61b-44d9-88ed-5944d1962f5e"` | OAuth client ID for authentication |
| `retry_attempts` | number | `3` | Maximum number of retry attempts for failed requests |
| `retry_delay_ms` | number | `1000` | Initial delay in milliseconds between retry attempts |
| `retry_backoff` | number | `2` | Exponential backoff multiplier for retry delays |
| `session_duration_ms` | number | `18000000` (5 hours) | Session persistence duration in milliseconds |
| `port` | number | `8080` | HTTP server port |

### Load Balancing Strategy

⚠️ **WARNING**: Prefer session-class strategies — `session` (default), `session-drain-soonest`, `session-drain-soonest-strict`, or `session-affinity` — which all preserve session-length stickiness to an account (5-hour windows, minimal switching). Strategies that spread *individual requests* across accounts regardless of session (e.g. `least-used`) create unnatural per-message account-hopping and can trigger Claude's anti-abuse systems — avoid those unless you understand the risk.

| Strategy | Description | Use Case |
|----------|-------------|----------|
| `session` | Tracks a single global "most recently active" session and pins ALL traffic to that one account until it rate-limits or the session expires, then rotates to the next | Default and recommended for a single Claude Code project/session at a time — mimics natural usage patterns and optimizes resource utilization |
| `session-affinity` | Keys stickiness on the *client's own* session id (Claude Code's `metadata.user_id`) instead of one global session slot: each concurrent client-session is assigned its own least-loaded account and stays pinned to it for the session window, while still only switching accounts once per session (not per request) | Running multiple Claude Code projects/sessions concurrently against a multi-account pool — avoids the cache-thrash where a newer session's client displaces an older one's on the single shared `session` slot ([#240](https://github.com/tombii/better-ccflare/issues/240)). If a client never sends `metadata.user_id`, that traffic degrades to per-request least-used routing with no stickiness — confirm your client sends it before relying on this |
| `session-drain-soonest` | Same session semantics as `session` (5h windows, auto-fallback, session stickiness), but at every fresh selection (session start/expiry, account unavailable) it prefers the account whose weekly_all usage window resets soonest, so weekly capacity is drained before it expires ("use it or lose it"). Active sessions are never preempted by drain ranking mid-window; the one deliberate exception is auto-fallback reactivation (same as `session`): an eligible account whose usage window has reset takes over immediately. Accounts without weekly telemetry rank last; ties fall back to priority, then utilization. Note: with several concurrently active sessions (opened by served requests, keepalive probes, or the usage poller), the MOST RECENTLY started session holds all traffic — the drain ranking only orders the failover tail | Multi-account pools with staggered weekly resets where unused weekly capacity should be consumed before it is lost |
| `session-drain-soonest-strict` | Same strategy class in strict mode: one canonical comparator ranks every available account at every selection — earliest future weekly_all reset first, then active-session status as the tie-break (an active 5h session no longer pins the account), then priority, utilization, and account id. The drain-earliest account keeps winning even after its own 5h window ages out; with all weekly resets unknown (cold usage cache right after a restart) the incumbent active account keeps the traffic. Auto-fallback reactivation still forces position 0 | Pools where traffic must actually follow the earliest-resetting account instead of the most recently started session |

`session-affinity` is not yet the default and must be opted into via `LB_STRATEGY=session-affinity` or `"lb_strategy": "session-affinity"` — it is deliberately not exposed in the dashboard's strategy selector, which only offers pure session-class options (see the dashboard's `RoutingCard` source for the current reasoning). If you run several concurrent Claude Code sessions against one account pool, it is worth trying; if you've run it in production, real-world feedback on account-ban rates is welcome on [#240](https://github.com/tombii/better-ccflare/issues/240).

### Logging Configuration (Environment Only)

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `LOG_LEVEL` | string | `"INFO"` | Logging level: `DEBUG`, `INFO`, `WARN`, `ERROR` |
| `LOG_FORMAT` | string | `"pretty"` | Log format: `"pretty"` or `"json"` |
| `better-ccflare_DEBUG` | string | - | Set to `"1"` to enable debug mode with console output |

## Environment Variables

### Configuration Mapping

| Environment Variable | Config Field | Type | Example |
|---------------------|--------------|------|---------|
| `LB_STRATEGY` | `lb_strategy` | string | `LB_STRATEGY=session` |
| `CLIENT_ID` | `client_id` | string | `CLIENT_ID=your-client-id` |
| `RETRY_ATTEMPTS` | `retry_attempts` | number | `RETRY_ATTEMPTS=5` |
| `RETRY_DELAY_MS` | `retry_delay_ms` | number | `RETRY_DELAY_MS=2000` |
| `RETRY_BACKOFF` | `retry_backoff` | number | `RETRY_BACKOFF=1.5` |
| `SESSION_DURATION_MS` | `session_duration_ms` | number | `SESSION_DURATION_MS=3600000` |
| `PORT` | `port` | number | `PORT=3000` |
| `DATA_RETENTION_DAYS` | `data_retention_days` | number | `DATA_RETENTION_DAYS=3` (payloads) |
| `REQUEST_RETENTION_DAYS` | `request_retention_days` | number | `REQUEST_RETENTION_DAYS=90` (metadata) |
| `CCFLARE_REASONING_EFFORTS` | `reasoning_efforts` | JSON object | `CCFLARE_REASONING_EFFORTS='{"grok-4.7-build-fast":["low","medium","high","xhigh"]}'` (see [Reasoning Effort](#reasoning-effort)) |
| `CCFLARE_MODEL_CONTEXT_WINDOWS` | - | JSON object | `CCFLARE_MODEL_CONTEXT_WINDOWS='{"my-model":500000}'` (see [Model Context Windows](#model-context-windows)) |
| `CCFLARE_COMPACT_BEFORE_LARGER_FALLBACK` | - | `1` to enable | `CCFLARE_COMPACT_BEFORE_LARGER_FALLBACK=1` (see [Model Context Windows](#model-context-windows)) |
| `CCFLARE_SESSION_ID_HEADERS` | - | Comma-separated names | `CCFLARE_SESSION_ID_HEADERS=x-session-id` (see [Model Context Windows](#model-context-windows)) |
| `better-ccflare_CONFIG_PATH` | - | string | `better-ccflare_CONFIG_PATH=/etc/better-ccflare.json` |

### Additional Environment Variables

These environment variables are not stored in the configuration file and must be set via environment:

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `LOG_LEVEL` | Set logging verbosity (DEBUG, INFO, WARN, ERROR) | `INFO` | `LOG_LEVEL=DEBUG` |
| `LOG_FORMAT` | Set log output format (pretty, json) | `pretty` | `LOG_FORMAT=json` |
| `better-ccflare_DEBUG` | Enable debug mode with console output | - | `better-ccflare_DEBUG=1` |
| `better-ccflare_DB_PATH` | Custom database file path (SQLite only) | Platform-specific | `better-ccflare_DB_PATH=/var/lib/better-ccflare/db.sqlite` |
| `DATABASE_URL` | Use PostgreSQL instead of SQLite. Set to a `postgresql://` or `postgres://` connection string. When set, `better-ccflare_DB_PATH` is ignored. | - | `DATABASE_URL=postgresql://user:pass@localhost:5432/ccflare` |
| `CF_PRICING_REFRESH_HOURS` | Hours between pricing data refreshes | `24` | `CF_PRICING_REFRESH_HOURS=12` |
| `CF_PRICING_OFFLINE` | Disable online pricing updates | - | `CF_PRICING_OFFLINE=1` |
| `CF_PRICING_TIMEOUT_MS` | Pricing estimate deadline in milliseconds. Accepts integers from `1` through `60000`; unset or invalid values fall back to `5000` | `5000` | `CF_PRICING_TIMEOUT_MS=10000` |
| `BETTER_CCFLARE_MODELS_REFRESH_HOURS` | Hours between scheduled model catalog refreshes; `0` disables scheduled refresh entirely | `168` (7 days) | `BETTER_CCFLARE_MODELS_REFRESH_HOURS=48` |
| `BETTER_CCFLARE_MODELS_OFFLINE` | Disable scheduled/manual model catalog refresh **and** passive `/v1/models` capture | - | `BETTER_CCFLARE_MODELS_OFFLINE=1` |
| `BETTER_CCFLARE_MODELS_CACHE_DIR` | Directory for the persisted model catalog cache file. Use a persistent directory (not a tmpdir that's wiped on restart) to keep the refresh schedule stable across restarts | Platform tmp dir | `BETTER_CCFLARE_MODELS_CACHE_DIR=/var/lib/better-ccflare` |
| `BETTER_CCFLARE_MODELS_OAUTH_REFRESH` | Allow OAuth accounts as a fallback source for *scheduled* model catalog refreshes when no console/API-key account is eligible. Manual refreshes always allow the OAuth fallback regardless of this setting | - (console-only) | `BETTER_CCFLARE_MODELS_OAUTH_REFRESH=1` |
| `BETTER_CCFLARE_HOST` | Server binding host | `0.0.0.0` | `BETTER_CCFLARE_HOST=127.0.0.1` (localhost-only) |
| `SSL_KEY_PATH` / `SSL_CERT_PATH` | SSL private key / certificate paths for HTTPS | - | `SSL_KEY_PATH=/path/to/key.pem` |
| `CCFLARE_OVERLOAD_RETRY_ENABLED` | In-place retry of Anthropic 529 "no reset" overloads before falling back to account cooldown. Also switches off the in-place retry for transient upstream server errors (HTTP 500/502/503/504), which share this flag — those responses are then benched and failed over immediately, without a re-issue; the failover half is governed separately by `CCFLARE_SERVER_ERROR_RETRY_ENABLED` below | `true` | `CCFLARE_OVERLOAD_RETRY_ENABLED=false` |
| `CCFLARE_OVERLOAD_RETRY_MAX_ATTEMPTS` | Total attempts including the original request. Integer, clamped to 1–10; invalid or non-finite values fall back to the default | `2` | `CCFLARE_OVERLOAD_RETRY_MAX_ATTEMPTS=3` |
| `CCFLARE_OVERLOAD_RETRY_BASE_MS` | Overload retry backoff base in ms; `0` = no sleep | `750` | `CCFLARE_OVERLOAD_RETRY_BASE_MS=500` |
| `CCFLARE_OVERLOAD_RETRY_MAX_MS` | Overload retry backoff ceiling in ms | `3000` | `CCFLARE_OVERLOAD_RETRY_MAX_MS=5000` |
| `CCFLARE_OVERLOAD_COOLDOWN_MS` | Fixed per-account cooldown after a 529 (overloaded) response with no Retry-After header. Unlike 429 cooldowns it never ramps with a streak; pairs with a single-flight recovery probe that admits exactly one request once the cooldown expires, as long as another account is available to defer to — if every account in the pool is currently suppressed, the request runs ungated instead | `10000` (10s) | `CCFLARE_OVERLOAD_COOLDOWN_MS=15000` |
| `CCFLARE_OVERLOAD_WITH_RESET_MAX_MS` | Cap on a 529-with-reset cooldown duration (`min(resetTime, now + cap)`). Guards against a multi-hour quota-window reset header (`anthropic-ratelimit-unified-reset`) being mistaken for a short, real retry-after | `60000` (60s) | `CCFLARE_OVERLOAD_WITH_RESET_MAX_MS=120000` |
| `CCFLARE_SERVER_ERROR_RETRY_ENABLED` | Retry a transient upstream server error (HTTP 500/502/503/504, any provider) once in place, then bench the account briefly and fail over to the next one. Set to `false` to forward these responses straight to the client again. The attempt count and backoff are not separate knobs — they reuse `CCFLARE_OVERLOAD_RETRY_MAX_ATTEMPTS` / `_BASE_MS` / `_MAX_MS` above, since both paths are "re-issue the same request once because the upstream is transiently unwell". The retry replays the same request body (Anthropic's Messages API has no idempotency key); this matches what the official Anthropic SDKs do on 5xx by default and what the proxy already does on 529 and on account failover. To keep the bench + failover but skip the in-place replay, leave this `true` and set `CCFLARE_OVERLOAD_RETRY_ENABLED=false` instead; `false` here disables the whole 5xx path (no retry, no bench, no failover). A response carrying `x-should-retry: false` skips the retry and goes straight to the bench; synthetic keepalive/auto-refresh probes are not retried or benched at all | `true` | `CCFLARE_SERVER_ERROR_RETRY_ENABLED=false` |
| `CCFLARE_SERVER_ERROR_COOLDOWN_MS` | Bench applied after a 500/502/503/504 outlives its in-place retry. A shorter upstream `Retry-After` is honored literally; a longer one is clamped to this value. Longer than the 529 cooldown on purpose: an overload clears in seconds, whereas the 500s this exists for lasted minutes at a time on one organization while sibling accounts stayed healthy. Never ramps and never touches `consecutive_rate_limits` | `60000` (60s) | `CCFLARE_SERVER_ERROR_COOLDOWN_MS=30000` |
| `CCFLARE_STREAM_READ_TIMEOUT_MS` | **Idle** window for reading a streaming response body while extracting usage info: how long to wait for the *next* chunk before treating the stream as dead. Deliberately **not** a budget for the whole stream — an Anthropic-compatible upstream only sends the `message_delta` frame carrying the final `output_tokens` at the very end, and agentic streams routinely run 90–180s, so a whole-stream deadline silently discarded usage for perfectly healthy streams. The default is sized for the other silent stretch on this path: a large prompt can spend minutes in prefill before the first output token. Expiry never affects the proxied response — only the usage metadata for that request is skipped, with a warning | `300000` (5min) | `CCFLARE_STREAM_READ_TIMEOUT_MS=600000` |
| `CCFLARE_TOKENHARBOR_PEAK_GRACE_HOURS` | Hours before TokenHarbor's shared 7-day usage reset at which peak-priced models stop being skipped, so leftover use-it-or-lose-it allowance can be spent at peak price. `0` disables the grace and always skips at peak. Grace is withheld when the gating allowance is, or might be, exhausted, when no usage data is cached, or when the reset is absent or already past. Applies only to TokenHarbor accounts with the peak-hours toggle on; it never unpauses a manually paused account. See [Peak Hours Pause](#peak-hours-pause) | `24` | `CCFLARE_TOKENHARBOR_PEAK_GRACE_HOURS=48` |
| `CCFLARE_WINDOWLESS_429_COOLDOWN_MS` | Base per-(account, upstream model) cooldown for a user request receiving a windowless 429. Other models stay eligible. Doubles on repeats across expiry and resets on that pair’s next successful user response; synthetic keepalive probes are excluded | `60000` (60s) | `CCFLARE_WINDOWLESS_429_COOLDOWN_MS=30000` |
| `CCFLARE_WINDOWLESS_429_MAX_MS` | Maximum per-model cooldown for repeated windowless 429 responses. Positive finite durations only; account-level quota fields are untouched | `900000` (15min) | `CCFLARE_WINDOWLESS_429_MAX_MS=600000` |
| `CCFLARE_RATE_LIMIT_BACKOFF_BASE_MS` | Base delay for adaptive per-account 429 cooldown backoff | `30000` (30s) | `CCFLARE_RATE_LIMIT_BACKOFF_BASE_MS=15000` |
| `CCFLARE_RATE_LIMIT_BACKOFF_MAX_MS` | Ceiling for adaptive per-account 429 cooldown backoff | `300000` (5min) | `CCFLARE_RATE_LIMIT_BACKOFF_MAX_MS=600000` |
| `CCFLARE_RATE_LIMIT_RESET_STABILITY_MS` | Window after which a clean streak resets the consecutive-429 counter | `300000` (5min) | `CCFLARE_RATE_LIMIT_RESET_STABILITY_MS=600000` |
| `CCFLARE_RATE_LIMIT_HONOR_EXPLICIT_RESET` | Whether a 429 that names a real reset window (`retry-after` / `x-ratelimit-reset` header, or a reset parsed from the provider's error body such as CodeBuddy's `6004 … UTC+8 重置`) benches the account until that reset (capped at 8 days), instead of clamping it to the backoff ramp. Set to `false` to restore the pre-3.5.101 `min(resetTime, now + backoff)` clamp — useful when 429s are model-scoped and you don't want the exponential ramp escalating into a whole-account bench. Resets that are only ccflare's own 60s default are never honoured either way | `true` | `CCFLARE_RATE_LIMIT_HONOR_EXPLICIT_RESET=false` |
| `HEALTH_DETAIL_ENABLED` | Expose per-account status on `GET /health?detail=1` | `false` | `HEALTH_DETAIL_ENABLED=true` |
| `CCFLARE_DISABLE_COMBO_SESSION_FALLBACK` | **Legacy.** The setting now lives in Settings → Advanced → Combo Session Fallback and is read from the config file only. This variable is adopted into that setting once, at boot, when the config field is absent — so an install that was using it keeps behaving the same — and is never consulted again. It inverts on the way in: the switch says whether the fallthrough is *allowed*. Blocking the fallthrough is now the default for new installs | adopted once, then ignored | `CCFLARE_DISABLE_COMBO_SESSION_FALLBACK=true` |
| — (no env var) | Whether saved combos take part in routing at all. Config-file-only (`combos_enabled`), no environment override — the `BETTER_CCFLARE_SHOW_COMBOS` env var that used to gate the Combos tab's visibility has been removed; the tab is now always visible and this switch controls routing only. Manage via Settings → Advanced → Combos, or `GET`/`POST /api/config/combos-enabled`. See [FEATURE_COMBOS.md](../FEATURE_COMBOS.md) | `false` | n/a — config file or API only |
| — (no env var) | Whether the model a client asks for must be the model that is sent (`force_account_model`), skipping combos, agent model preferences, and provider default-model mapping. See [Force Account Model](#force-account-model) below. Deliberately ships without an env var, matching the combo switches | `false` | n/a — config file or API only |
| `CCFLARE_USE_EXTRA_USAGE` | **Seed only.** Initial value for Settings → Advanced → Use Extra Usage (`use_extra_usage`), for installs configured from the environment such as containers. Adopted into the config file once, at boot, only when the field is absent, and never consulted again — the dashboard owns the switch afterwards. Accepts `1/true/yes/on` and `0/false/no/off`; anything else is ignored. See [Use Extra Usage](#use-extra-usage) below | adopted once, then ignored | `CCFLARE_USE_EXTRA_USAGE=true` |
| `CCFLARE_ENABLE_HEADING_PROJECT_ATTRIBUTION` | When project attribution finds no `x-better-ccflare-project`/`x-project` header and no workspace path in the system prompt, it can fall back to the first eligible H1 heading (`# Heading`) in the system prompt as the project name. This heading is usually the client's own prompt boilerplate (e.g. a coding assistant's `# Harness` or `# Scratchpad Directory` section), not a real project identifier, so this fallback is off by default (#413). Enable only if your client's system prompt reliably opens with a real project-identifying H1 | `false` | `CCFLARE_ENABLE_HEADING_PROJECT_ATTRIBUTION=true` |
| `MODEL_SCOPED_CAPACITY_ROUTING` | `off` leaves account selection unchanged. `exhausted` skips an account for a request when its weekly per-model-family cap (`limits[] kind=weekly_scoped`, e.g. a Fable/Opus/Sonnet-specific quota) is at/above 100% with a future reset AND overage cannot serve the account (`spend`/`extra_usage` signal unavailable; unknown or available fails open) — both in normal and combo-slot routing. Observed `out_of_credits` 429s additionally sideline the (account, family) pair for 5 minutes to bridge telemetry lag. When every candidate account for a model family is filtered out, the request gets a `429` with `error.type: rate_limit_error` and `error.code: model_family_exhausted` (capped Retry-After) instead of exhausting the per-account failover loop against accounts already known to reject that family. Telemetry can lag up to the poll interval; with polling degraded, expect one probe 429 per family every ~5 minutes. Same as the `model_scoped_capacity_routing` config file field; env var takes precedence | `off` | `MODEL_SCOPED_CAPACITY_ROUTING=exhausted` |
| `CCFLARE_POOL_EXHAUSTED_STATUS` | Status for the pool-exhausted refusal. Default `503` (`error.type: pool_exhausted`, `Retry-After`, `x-better-ccflare-pool-status: exhausted`). `429` answers `rate_limit_error` / `code: pool_exhausted` and adds `anthropic-ratelimit-unified-status: rejected` plus `anthropic-ratelimit-unified-reset: <unix s>` when a reset time is known, so clients like Claude Code can wait for the reset and resume instead of treating the answer as an outage. Affects only genuine pool exhaustion: `circuit_open` (503), `vision_unsupported` (400) and upstream 429s are unchanged | `503` | `CCFLARE_POOL_EXHAUSTED_STATUS=429` |
| `BETTER_CCFLARE_DISCOVER_PLUGIN_AGENTS` | Discover agents distributed by Claude Code plugins (reads `~/.claude/plugins/installed_plugins.json`) | `false` | `BETTER_CCFLARE_DISCOVER_PLUGIN_AGENTS=true` |
| `STORE_PAYLOADS` | Set to `false` to stop storing request/response bodies (token counts, cost, model, status, and timing are still recorded) | `true` | `STORE_PAYLOADS=false` |
| `BETTER_CCFLARE_AUTO_VACUUM` | Set to `false` to disable the unattended `PRAGMA incremental_vacuum` reclaim backstop (both the hourly retention-driven tick and the 5-minute catch-up tick that runs when the freelist grows large — see [Database Configuration](#database-configuration)). Retention deletion and payload cleanup are unaffected; only the reclaim step is skipped. **Editing the env var or the on-disk config file has no effect on an already-running process — set it and restart *before* the window starts.** (The two periodic reclaim ticks themselves pick up an in-process change on their very next run; there is just no API route or CLI flag today that changes the switch without also restarting.) Only the literal values `false` and `0` disable it; any other value (including `off`, `no`, or `disabled`) is treated as enabled. Useful during an external backup, a manual `bun run cli --compact`, or another maintenance window where you want zero automatic writer-slot contention from reclaim. SQLite only — no-op on PostgreSQL, which has no freelist/incremental-vacuum concept. Same as the `auto_vacuum_enabled` config file field; env var takes precedence | `true` | `BETTER_CCFLARE_AUTO_VACUUM=false` |
| `PAYLOAD_ENCRYPTION_KEY` | AES-256-GCM key encrypting `request_payloads` at rest. 64-char hex (32 bytes), generate with `openssl rand -hex 32`. Unset = plaintext storage. Losing the key makes encrypted rows unreadable; read once at process start (and per Bun worker), so rotation needs a re-encrypt migration (not yet built) | - (plaintext) | `PAYLOAD_ENCRYPTION_KEY=$(openssl rand -hex 32)` |
| `CCFLARE_CODEX_PROMPT_CACHE_KEY` | Enabled by default: attach an OpenAI `prompt_cache_key` to converted Codex requests, per [OpenAI's prompt-caching guidance](https://platform.openai.com/docs/guides/prompt-caching) for GPT-5.6-family models. Only applies when the account's resolved endpoint is OpenAI's own `chatgpt.com` / `api.openai.com` — custom/self-hosted OpenAI-compatible endpoints and native Anthropic accounts are unaffected regardless of this setting. Set to `0` to opt out | `1` | `CCFLARE_CODEX_PROMPT_CACHE_KEY=0` |
| `CCFLARE_CODEX_CACHE_KEY_MODE` | Cache key granularity when the above is enabled. `conversation` keys off session id + instructions + first input item — stable per conversation turn, distinct per subagent, so concurrent subagent fan-out doesn't thrash one OpenAI cache machine (recommended for Claude Code with subagents). `session` uses one coarse key per session, shared by all subagents in it. Independent of `LB_STRATEGY`/`SESSION_DURATION_MS`, which pick the upstream *account* for a session rather than the OpenAI-side cache key | `conversation` | `CCFLARE_CODEX_CACHE_KEY_MODE=session` |
| `CCFLARE_CODEX_CACHE_DIAGNOSTICS` | Set to `1` for passive native Responses and Anthropic-to-Codex final-wire fingerprints, request/attempt lifecycle, raw terminal usage and bounded upstream diagnostic reasons. Unknown counters remain null; missing identity and size limits emit capture gaps while raw usage can still be observed. Retains at most 64 completed and 64 pending fingerprints for 30 minutes, capped at 2,048 items and 8 MiB per input. Does not change requests, routing, or cache options. Byte overlap is not token reuse | `0` | `CCFLARE_CODEX_CACHE_DIAGNOSTICS=1` |
| `CCFLARE_CODEX_CACHE_TELEMETRY_PATH` | Optional absolute path for the dedicated metadata-only diagnostic journal when diagnostics are enabled. Use a persistent private directory with one process writer. Files are private, fsynced, and rotate through four approximately 16 MiB files; startup, rotation and dropped-write counts expose capture loss. No bodies, credentials, raw IDs, or arbitrary error text are stored | - (disabled) | `CCFLARE_CODEX_CACHE_TELEMETRY_PATH=/data/cache-telemetry/events.jsonl` |
| `CCFLARE_CODEX_SYNTHETIC_COUNT_TOKENS` | Set to `0` to make Codex's synthetic `count_tokens` endpoint return a typed error instead of a character-based estimate, so gateways don't mistake the estimate for a real upstream count. Either way (estimate or typed error), the response carries `x-better-ccflare-synthetic-response: true` so a consumer can tell it didn't come from the real upstream — check this header if you'd rather detect synthetic responses generically instead of disabling the estimate outright. Default: enabled (estimate) | `1` | `CCFLARE_CODEX_SYNTHETIC_COUNT_TOKENS=0` |
| `BETTER_CCFLARE_MODELS_OAUTH_REFRESH` | Allow OAuth accounts as a fallback source for *scheduled* (automatic) model catalog refreshes when no console/API-key account is eligible. Same as the `model_catalog_oauth_refresh_enabled` config file field; env var takes precedence. Manual refreshes (`POST /api/models/refresh`) always allow the OAuth fallback regardless of this setting | - (console-only) | `BETTER_CCFLARE_MODELS_OAUTH_REFRESH=1` |
| `CF_STREAM_USAGE_BUFFER_KB` | Stream usage buffer size in KB | `64` | `CF_STREAM_USAGE_BUFFER_KB=128` |
| `CF_STREAM_TIMEOUT_MS` | Stream processing timeout in milliseconds | `600000` (10 minutes) | `CF_STREAM_TIMEOUT_MS=120000` |
| `PAYLOAD_ENCRYPTION_KEY` | Optional 64-char hex key (32 bytes / AES-256) enabling AES-256-GCM encryption-at-rest for the `request_payloads` table. See [security.md](security.md#payload-encryption-at-rest). | unset (plaintext) | `PAYLOAD_ENCRYPTION_KEY=$(openssl rand -hex 32)` |
| `BETTER_CCFLARE_OUTBOUND_PROXY` | Routes all outbound HTTP(S) traffic through a forward proxy | unset | `BETTER_CCFLARE_OUTBOUND_PROXY=http://127.0.0.1:3636` |
| `CCFLARE_MODEL_DEFAULTS_PROVIDERS` | Comma-separated list of providers whose model-default map is editable via `POST /api/config/provider-model-defaults` and the dashboard's Advanced Settings card. Gates only the override *surface* — every provider's built-in factory map keeps translating models regardless | `codex` | `CCFLARE_MODEL_DEFAULTS_PROVIDERS=codex,xai,qwen` |
| `CCFLARE_XAI_CACHE_NATIVE` | Opt-in: derive a privacy-safe conversation id from the client's Claude session id and attach it as `x-grok-conv-id` on requests to `api.x.ai`, with sticky account affinity so a conversation stays on the account owning its upstream cache partition. Byte-for-byte no-op when unset | unset (off) | `CCFLARE_XAI_CACHE_NATIVE=1` |
| `CODEX_FIVE_HOUR_WINDOW_ENABLED` | Whether Codex accounts on this install still report a 5-hour usage window alongside the weekly one. Defaults to `false`: OpenAI removed the 5-hour limit for Plus, Business and Pro on 2026-07-12 ([announcement](https://x.com/thsottiaux/status/2076365965915467978), never added to the Codex changelog; user-visible report in [openai/codex#32791](https://github.com/openai/codex/issues/32791)), so the `x-codex-*` response headers carry the weekly window alone. With the flag off, Codex session expiry follows whichever usage window the account actually reports; set it to `true` to restore the earlier behaviour, which tracks the 5-hour window specifically and treats a weekly rollover as no rollover at all. The removal was announced as temporary, which is why this is a switch rather than a new built-in assumption. Scope: the flag selects the window the rollover detector watches in the proxy; it does not reach the load-balancer's session expiry, which reads the single `rate_limit_reset` column and cannot tell which window wrote it — so with the flag on and no 5-hour window reported, a session still ends at the weekly boundary. Update 2026-08-25: OpenAI restored the 5-hour window for Plus (Pro stays weekly-only); the default `false` already follows whichever window the account actually reports, so it is right for both plans. Same as the `codex_five_hour_window_enabled` config file field; env var takes precedence | `false` | `CODEX_FIVE_HOUR_WINDOW_ENABLED=true` |
| `USAGE_POLL_INTERVAL_MS` | How often the usage poller refreshes each account's quota windows from its provider's free usage endpoint (Anthropic `/api/oauth/usage`, Codex `chatgpt.com/backend-api/wham/usage`, xAI, MiniMax, …). Clamped to 10 s – 60 min. Same as the `usage_poll_interval_ms` config file field; env var takes precedence | `90000` (90 s) | `USAGE_POLL_INTERVAL_MS=60000` |
| `CCFLARE_CODEX_MESSAGES_CONTINUATION` | Opt-in: let the Codex provider retain server-owned Responses continuation (`previous_response_id`) while serving `/v1/messages` clients, instead of replaying full translated history every turn. Requires an authenticated API key, a selected account, and a nonempty prompt cache key. State is partitioned by account, model, authenticated caller, session, and protocol; ambiguous, failed, expired, or cancelled turns never create or reuse a checkpoint, and the switch never changes model selection, fallback policy, or `store:false`. See [README](../README.md#claude-messages-continuation-on-codex-opt-in) for details | unset (off) | `CCFLARE_CODEX_MESSAGES_CONTINUATION=1` |
| `CCFLARE_CODEX_MESSAGES_CONTINUATION_MODELS` | Restricts the above bridge to an exact, comma-separated allowlist of resolved model names. Unset enables all models (when the switch above is on); an empty string enables none | unset (all models) | `CCFLARE_CODEX_MESSAGES_CONTINUATION_MODELS=gpt-6-astra,gpt-5.6-sol` |
| `NIGHT_WINDOW` | Time range (`HH:MM-HH:MM`, 24h, may wrap past midnight) in which accounts with the [night window](#night-window) enabled request their provider's cheaper completion tier. Same as the `night_window` config file field; a valid env value takes precedence, an invalid one is skipped so the file value still applies. Empty (`NIGHT_WINDOW=""`) switches the feature off for every account, whatever their toggle says | unset (off) | `NIGHT_WINDOW=22:00-08:00` |
| `NIGHT_TZ` | IANA time zone `NIGHT_WINDOW` is written in, and the zone whose midnight defines the `ALERT_DAILY_SPEND_USD` day. Resolved per request, so a DST-observing zone moves the window with the clock. The proxy never reads the ambient `TZ` for either. Same as the `night_tz` config file field; env takes precedence when valid | `UTC` | `NIGHT_TZ=Europe/Kyiv` |

## Outbound Proxy

better-ccflare can route all of its outbound HTTP(S) traffic — provider requests, OAuth flows, usage polling, and webhooks — through an explicit forward proxy using HTTP CONNECT. This is useful for enterprises that want every egress connection from better-ccflare to pass through a security/inspection proxy.

Configure it via the `BETTER_CCFLARE_OUTBOUND_PROXY` environment variable (or the equivalent `outbound_proxy` config file key); env var takes precedence over the config file value, matching the pattern used elsewhere in this doc. A dedicated variable is used instead of the conventional `HTTPS_PROXY`/`HTTP_PROXY` because those affect every process on the machine by convention — a dedicated variable lets operators scope the proxy to just this application (e.g. via MDM/provisioning) without redirecting traffic for every other tool.

Loopback destinations (`localhost`, `127.0.0.0/8` addresses, `::1`) are always exempt and never routed through the configured proxy, so local testing setups (e.g. a local Ollama or LiteLLM instance) keep working unaffected.

If the forward proxy performs TLS interception (MITM), such as an LLM security/inspection gateway, its CA certificate must be trusted by the Node/Bun process. Set `NODE_EXTRA_CA_CERTS` as a real environment variable at process launch — not inside a `.env` file loaded at runtime — since it must be present before the process starts.

This setting operates at the transport layer and is unrelated to a per-account `custom_endpoint`, which is a URL/routing-level override rather than a proxy.

Coverage spans both the running server process and CLI-only commands that never start the server (e.g. `better-ccflare --add-account`, `--reauthenticate`) — account management and OAuth flows invoked directly from the CLI are proxied the same way; the one carve-out is the embedded database-maintenance worker threads, which run in their own global scope outside this wrapper, but they make no outbound HTTP requests themselves so no traffic escapes unproxied through them.

### API key spend resets

Admins can reset a key's spend against all of its limits from the dashboard or CLI. A reset clears its in-flight reservations as well as recorded spend for limit enforcement. The actual cost of an in-flight request still counts when it is recorded after the reset. Limits and usage history are preserved; reset also resolves the key's existing limit alerts so fresh warnings can appear.

Production runs one replica. Within that server, the proxy observes the reset immediately. Other replicas observe a spend reset on their next synchronization (at most 2 minutes); this is not an immediate cross-replica broadcast. Continue to follow the [single-instance deployment requirement](deployment.md#multi-instance-deployment-single-instance-per-database).

## Alerts

better-ccflare can emit threshold and anomaly alerts and deliver them via webhook and the dashboard. Alerts are persisted to the same database as requests and deduplicated per cooldown bucket; persistence is best-effort — a database failure is logged and skipped rather than failing the request or crashing the proxy. All `ALERT_*` env vars have equivalent config-file fields (`alert_daily_spend_usd`, `alert_tokens_per_hour`, `alert_request_tokens`, `alert_anomaly_enabled`, `alert_anomaly_interval_minutes`, `alert_cooldown_minutes`, `alert_webhook_url`); env vars take precedence.

| Variable | Purpose | Default | Example |
|----------|---------|---------|---------|
| `ALERT_DAILY_SPEND_USD` | Fire a warning alert when aggregate spend since midnight **in `NIGHT_TZ`** (empty = UTC) meets or exceeds this USD amount. The day window is `[midnight, next midnight)` in that zone, so DST days are 23 or 25 hours long. The total is cached for 45 s, so an alert can fire up to 45 s after the threshold is crossed. Clamped to `[0, 1000000]`; `0` disables | `0` | `ALERT_DAILY_SPEND_USD=25` |
| `ALERT_TOKENS_PER_HOUR` | Fire a warning alert when total tokens consumed in the trailing hour meets or exceeds this count. `0` disables | `0` | `ALERT_TOKENS_PER_HOUR=500000` |
| `ALERT_REQUEST_TOKENS` | Fire a critical alert when a single request's total token count meets or exceeds this value. `0` disables | `0` | `ALERT_REQUEST_TOKENS=200000` |
| `ALERT_ANOMALY_ENABLED` | Run periodic anomaly detection over recent requests (token outliers, output blowups, runaway loops, model misrouting). Accepts `1`/`true`/`0`/`false` | `false` | `ALERT_ANOMALY_ENABLED=true` |
| `ALERT_ANOMALY_INTERVAL_MINUTES` | Cadence of anomaly-detection sweeps, in minutes. Clamped to `[5, 1440]` | `15` | `ALERT_ANOMALY_INTERVAL_MINUTES=30` |
| `ALERT_ANOMALY_LOOP_MIN_REQUESTS` | Minimum request count in the detection window before the runaway-loop detector will flag a burst, keyed per account + model + project + agent (with the `x-claude-code-session-id` header as an attribution fallback). Set above the rate a single legitimate worker reaches in the window so a true loop (50+ req/min) stands out. Clamped to `[5, 1000]` | `25` | `ALERT_ANOMALY_LOOP_MIN_REQUESTS=50` |
| `ALERT_COOLDOWN_MINUTES` | Per-alert-type-and-scope cooldown bucket size in minutes — within a bucket, only the first alert is persisted and delivered (no SSE storms or duplicate webhooks). Clamped to `[1, 1440]` | `60` | `ALERT_COOLDOWN_MINUTES=120` |
| `ALERT_WEBHOOK_URL` | `http(s)` URL to receive `POST` deliveries of `{ type: "alert", alert: { ... } }`. Unset = no webhook delivery. Must be a valid URL or the setter rejects it | unset | `ALERT_WEBHOOK_URL=https://example.com/alerts` |

In addition to threshold alerts, an `auth_failure` alert (severity `critical`) fires automatically when an OAuth account's refresh token fails definitively (e.g. `invalid_grant`) and the account is marked `requires_reauth`. It is deduplicated by the same cooldown bucket as the threshold alerts.

"Scope" for the anomaly detectors (`anomaly_token_outlier`, `anomaly_output_blowup`, `anomaly_runaway_loop`) is the account/model pairing the anomaly was detected on, not the individual request — two outlier spikes on the same account and model within one cooldown bucket collapse into a single delivered alert, while a spike on a different account or model always gets its own bucket, even within the same window.

Alerts are listed on the dashboard and via the API; unacknowledged counts surface in `/health`. Persistence uses dialect-appropriate conflict handling (`INSERT OR IGNORE` on SQLite, `ON CONFLICT (id) DO NOTHING` on PostgreSQL), so alerts work identically on both backends.

## Database Configuration

better-ccflare supports two database backends:

| Backend | When used | Environment variable |
|---------|-----------|---------------------|
| **SQLite** (default) | `DATABASE_URL` is not set, or starts with `sqlite://` | `BETTER_CCFLARE_DB_PATH` (optional path override) |
| **PostgreSQL** | `DATABASE_URL` starts with `postgres://` or `postgresql://` | `DATABASE_URL=postgresql://user:pass@host:5432/db` |

### SQLite (default)

No configuration required. The database is created automatically in the platform-specific directory (`~/.config/better-ccflare/better-ccflare.db`).

```bash
# Optional: store database at a custom path
export BETTER_CCFLARE_DB_PATH=/var/lib/better-ccflare/better-ccflare.db
```

**Freelist reclaim.** SQLite runs in `auto_vacuum=INCREMENTAL` mode: deleted rows go to an internal freelist and are reused by new inserts, but the file only shrinks back down when free pages are explicitly returned to the OS via `PRAGMA incremental_vacuum`. Two unattended background ticks drive this:

- An **hourly** tick, run right after the retention cleanup that deletes expired requests/payloads, reclaiming up to ~1 GiB of freed pages.
- A **5-minute catch-up** tick that only does anything when the freelist has grown to 10% or more of the database file's total pages — it reclaims a smaller amount per tick (~256 MiB) but, at 12 ticks/hour, adds meaningfully more throughput than the hourly tick alone can provide on a database seeing a sustained high delete rate. It also backs off for a round whenever the async DB writer hasn't finished draining its own queue — a best-effort backpressure check made once before the tick dispatches, not a running guarantee — reducing the chance of competing with in-flight request logging for SQLite's single writer slot; writes arriving after that check, while the tick's own chunked reclaim is still in progress, can still contend for it.

Both ticks are bounded, chunked, and yield between chunks so a large reclaim never holds up proxy requests for long. Set `BETTER_CCFLARE_AUTO_VACUUM=false` and restart to disable both entirely. Editing the env var or the on-disk config file has no effect on an already-running process — the on-disk file is read only once, at startup; the env var is actually re-read live on every tick, but nothing in this codebase mutates `process.env` after startup, and an external edit can't reach an already-running process's environment either way, so in practice it behaves as fixed until restart — and there is no API route or CLI flag today that flips the switch in-process, so either way it must be set (and the process restarted) *before* the maintenance window it's meant to cover, not during it (see the environment variable table above for the exact accepted values). Retention deletion and payload cleanup keep running either way, only the reclaim step is skipped; a still-`auto_vacuum=NONE` file's one-time migration VACUUM (the blocking step that runs once before the HTTP listener binds on an upgraded install) is deferred the same way while the switch is off, so it never contends with a maintenance window either. No-op on PostgreSQL, which has no freelist or incremental-vacuum concept.

### PostgreSQL

Set `DATABASE_URL` to a PostgreSQL connection string:

```bash
export DATABASE_URL=postgresql://ccflare_user:secret@localhost:5432/ccflare
```

The schema and any missing columns are created automatically on startup. No manual migration steps are required. This backend is recommended for Kubernetes or other multi-pod deployments where multiple instances need to share the same database.

**Connection tuning** (PostgreSQL only — see [database.md](database.md#postgresql-connection-tuning) for details):

| Variable | Default | Description |
|----------|---------|-------------|
| `BETTER_CCFLARE_DB_POOL_MAX` | `10` | Maximum pooled connections |
| `BETTER_CCFLARE_DB_IDLE_TIMEOUT` | `0` (disabled) | Seconds before an idle pooled connection is closed |
| `BETTER_CCFLARE_DB_STATEMENT_TIMEOUT` | `7000` | Server-side statement timeout in milliseconds (clamped below the client-side timeout — see `BETTER_CCFLARE_DB_CLIENT_TIMEOUT`) |
| `BETTER_CCFLARE_DB_CLIENT_TIMEOUT` | `8000` | Client-side query timeout in milliseconds for PostgreSQL — the `statement_timeout` ceiling is derived from this value minus 1000ms |
| `BETTER_CCFLARE_DB_CLEANUP_BATCH_SIZE` | `200` | Row batch size per DELETE statement during retention cleanup — lower this if rows are large (e.g. big JSON payloads) and cleanup batches are timing out |
| `BETTER_CCFLARE_DB_PG_PREPARE` | `false` | Set to `true` to re-enable named prepared statement caching |

```yaml
# Kubernetes Secret example
apiVersion: v1
kind: Secret
metadata:
  name: better-ccflare-secrets
type: Opaque
stringData:
  database-url: "postgresql://ccflare_user:secret@postgres-svc:5432/ccflare"
```

```yaml
# Deployment env reference
env:
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: better-ccflare-secrets
      key: database-url
```

## Model Catalog

better-ccflare maintains a cache of the Anthropic model catalog (id, display name, creation date) used to populate model dropdowns in the dashboard (agent preferences, default agent model). It's exposed read-only via `GET /api/models` and force-refreshable via `POST /api/models/refresh` — see [api-http.md](api-http.md#model-catalog) for the endpoint reference.

### Why this isn't fetched from every account

A consumer OAuth account (`claude-oauth` mode) is meant for interactive Claude Code traffic. Recurring background API calls — and the proactive OAuth token refreshes they can trigger — are an atypical automation pattern for that account type and risk a flag or ban. API-key accounts (`console`, `zai`, `minimax`, `anthropic-compatible`, `openai-compatible`) are the sanctioned surface for unattended, programmatic requests. Because of this, the model catalog refresh is deliberately restrictive by default:

- **Scheduled (automatic) refresh**: only console/API-key accounts are eligible, unless `BETTER_CCFLARE_MODELS_OAUTH_REFRESH=1` (or the `model_catalog_oauth_refresh_enabled` config field) opts in to an OAuth fallback.
- **Manual refresh** (`POST /api/models/refresh`, human-triggered from the dashboard or `curl`): always allows the OAuth fallback in addition to console accounts, since a one-off manual action doesn't carry the same recurring-automation risk.
- If no eligible account exists at all, a refresh (scheduled or manual) is a no-op — the existing cached catalog (live or bundled fallback) is left untouched; it's never emptied or errored out.

### Refresh cadence

When at least one eligible account exists, the catalog refreshes automatically on a schedule controlled by `BETTER_CCFLARE_MODELS_REFRESH_HOURS` (default **168 hours / 7 days**; `0` disables scheduled refresh). To avoid many independently-restarting instances all hitting Anthropic at the same wall-clock moment, each scheduled refresh is smeared with random jitter (up to 24 hours) on top of the configured interval. Every successful catalog write — scheduled, manual, or passive (see below) — recomputes and persists the next scheduled refresh time, so the schedule stays anchored to the most recent real data rather than drifting.

### Passive capture

Any successful `GET /v1/models` response proxied through better-ccflare from a console/API-key account (a client calling the pass-through endpoint directly) is also captured into the catalog cache opportunistically, independent of the scheduled/manual refresh paths. This never triggers extra outbound calls — it only observes traffic that was going to happen anyway.

### Bundled fallback

If no live fetch has ever succeeded (fresh install, no eligible account, or `BETTER_CCFLARE_MODELS_OFFLINE=1`), `GET /api/models` serves a static list bundled with better-ccflare (`CLAUDE_MODEL_IDS` in `packages/core/src/models.ts`). Its response reports `source: "fallback"` and a `fetchedAt` timestamp equal to the bundled list's snapshot date (`BUNDLED_MODELS_AS_OF`), not the current time — this is an intentional, honest "as of `<date>`" provenance rather than a `Date.now()` that would misleadingly imply the list was just fetched. The dashboard surfaces this distinction next to the model catalog's refresh button ("Live model list · fetched ..." vs. "Bundled model list · as of ...").

## Editable Provider Model Defaults

When a request has no combo-slot model and no account-level model mapping, better-ccflare falls back to a per-provider, per-family default model map. For most providers that map is compiled in; for Codex it's derived live from the account's own model listing (`chatgpt.com/backend-api/codex/models`), since the compiled guess (`gpt-5.3-codex` for opus/sonnet) 400s on ChatGPT-subscription accounts that don't support it.

Resolution order:

```
combo slot model -> account.model_mappings -> global override -> account listing (Codex only) -> factory map
```

The **global override** is an editable layer in between: an operator-set default per provider+family that applies when no combo slot or account mapping specifies a model. It's stored in the config file, applied via an in-memory registry populated at boot and refreshed on every `POST`, and takes effect immediately — no restart required. Overrides are merged per family, so setting `codex.opus` never clears `codex.haiku`. Setting a family to an empty string removes its override rather than mapping it to an empty model.

Only `codex` is editable by default. `xai` and `qwen` use the same mechanism but are gated behind `CCFLARE_MODEL_DEFAULTS_PROVIDERS` (see [Additional Environment Variables](#additional-environment-variables)) since they haven't been exercised against real accounts as extensively. Disabling a provider doesn't discard its stored override — it just stops applying until the provider is re-enabled.

Sail Research and OpenCode Go also register built-in maps (every Claude family → their default model). Because both upstreams serve only ids from their own listing, these providers rewrite a plain Claude model name **even when the account has no model mappings at all**. Resolution order for those two providers is, most specific first: an explicit account mapping → the operator's per-family override → what the account's own model listing implies → the provider's built-in default. With Force Account Model on, none of these apply — the requested model is sent as written.

Manage this via the dashboard (Settings → Advanced → Provider Model Defaults) or directly through the API — see [api-http.md](api-http.md#get-apiconfigprovider-model-defaults).

## Reasoning Effort

A client picks the reasoning effort per request, or omits it to get the provider's default. better-ccflare never adds an effort the client did not send. On `/v1/messages` the effort is read from `reasoning.effort` or, when that is absent, from Claude's native `output_config.effort` (what Claude Code and the Anthropic SDKs send). It carries the effort to the account that serves the request, in that upstream's own field:

| Upstream | Outbound field |
|----------|----------------|
| Anthropic and Anthropic-compatible accounts (including Vertex AI and Meta) | `output_config.effort`. A client-sent `output_config.effort` is never overridden. |
| OpenRouter (the `openrouter` provider, an `openai-compatible` account on `openrouter.ai`, and Kilo) | `reasoning: { effort }` |
| Other `openai-compatible` endpoints (OpenAI, xAI, CLIProxyAPI, ...) | `reasoning_effort` |
| Codex | `reasoning.effort`. Unchanged: Codex still applies its own `medium` default. |
| Bedrock | `(none)` — dropped; Bedrock builds its own Converse payload |

Accepted values are `minimal`, `low`, `medium`, `high`, `xhigh` and `max`. Any other value, in either field, returns `400 invalid_request_error`. When both fields are sent, `reasoning.effort` wins for the converted upstreams, and Anthropic-shaped upstreams keep the client's `output_config.effort` as sent. If the target model does not support the requested level, the effort is moved to the nearest supported level, preferring the next one down. The built-in tables cover the Claude families, some GPT-5 models and a few documented third-party models (Mistral Large 4 accepts `low`/`medium`/`high`; `zai-glm-5-3` accepts `low`/`high`/`max`). Effort is forwarded unchanged to models those tables don't know.

Claude support is generation-aware, because the accepted levels differ by release:

| Target | Levels accepted |
|--------|-----------------|
| Claude 5.x (Fable, Opus, Sonnet, Haiku), Opus 4.7 and 4.8 | all five |
| Opus 4.6, Sonnet 4.6 | `low`/`medium`/`high`/`max` (`xhigh` clamps down to `high`) |
| Opus 4.5 | `low`/`medium`/`high` |
| Haiku 4.5, Sonnet 4.5 and anything older | `(none)` — the parameter is rejected outright, so the field is dropped rather than clamped |

Both Anthropic model-id orders are understood (`claude-opus-4-7` and `claude-3-5-sonnet-20241022`), and a dated snapshot is not mistaken for a minor version. A bare alias (`haiku`, `sonnet`) is treated as the current generation. An operator entry overrides any row.

Meta accepts `low`, `medium`, `high` and `xhigh`; `minimal` is clamped to `low` and `max` to `xhigh`.

An OpenAI-compatible endpoint with a strict request schema can reject the field instead of ignoring it. When the upstream answers `400`/`422` with a strict-schema error naming `reasoning_effort` or `reasoning`, ccflare retries the request once without that field and remembers the account+model, so later requests omit it up front. Endpoints that accept the field — including Mistral's own reasoning models — keep receiving it.

`reasoning_efforts` (config file) or `CCFLARE_REASONING_EFFORTS` (env var, a JSON string) lets an operator declare which levels a model supports. Use it so an unsupported level does not return 400 and break combo failover:

```json
{
  "reasoning_efforts": {
    "grok-4.7-build-fast": ["low", "medium", "high", "xhigh"],
    "deepseek-v4.1-flash": ["low", "high", "max"]
  }
}
```

- The env var takes precedence over the config file. An env value that is not a JSON object is ignored with a warning, and the file value applies.
- An entry overrides the built-in table for that model. Models without an entry keep the built-in behaviour.
- Keys are matched against the model actually sent upstream, after model mapping. Matching ignores case, surrounding whitespace and any provider prefix up to the last `/`.
- Unknown level names are dropped with a warning. An entry with no valid levels is ignored.
- The map is loaded at startup. It can be replaced at runtime without a restart through `POST /api/config/reasoning-efforts` (see [api-http.md](api-http.md#post-apiconfigreasoning-efforts)); rejected payloads leave the map unchanged. Edits made by hand to the config file, and changes to `CCFLARE_REASONING_EFFORTS`, still need a restart.
- `CCFLARE_REASONING_EFFORTS` outranks both the config file and `POST /api/config/reasoning-efforts`: while it is set to a non-blank value the endpoint answers `409` rather than writing a file value that would never be read.

## Model Context Windows

`CCFLARE_MODEL_CONTEXT_WINDOWS` declares the context window, in tokens, of each model a combo can use:

```bash
CCFLARE_MODEL_CONTEXT_WINDOWS='{"first-fallback":500000,"larger-fallback":1000000}'
```

- A combo slot whose model is too small for the request is skipped, and the next slot is tried. The check uses an estimate (JSON bytes / 4, plus 1,600 tokens per image) that leans low, so only clearly oversized requests are skipped. It never applies to the model the client asked for.
- A model without an entry has an unknown window and is never skipped.
- By default an oversized request goes straight to the next slot that can hold it. Set `CCFLARE_COMPACT_BEFORE_LARGER_FALLBACK=1` to keep conversations on the first available fallback instead: when that fallback is too small, the client is asked to compact, so the conversation can stay on that fallback. It gets the standard overflow error described below, at most once every 10 minutes per session. Until then the session's oversized requests, normally the client's own summary request, go to the next slot that can hold them. The client is not asked when a slot ahead of that fallback returns within 10 minutes, or when the request has no session ID.
- The session ID is read from the request body (`metadata.user_id`, or `prompt_cache_key` for OpenAI Responses). For clients that send it in a header, list the header names in `CCFLARE_SESSION_ID_HEADERS`, separated by commas. There are no default headers.
- When a slot was too small and every model that could hold the request is unavailable for more than 10 minutes, the client gets the standard overflow error of the API it called: `400 invalid_request_error` with `prompt is too long: N tokens > M maximum` for Anthropic Messages, `400 context_length_exceeded` for OpenAI Chat and Responses. A shorter outage keeps the retryable `503`.
- When a substitute model's own upstream reports an overflow, the next slot is tried too. If none can hold the request, that error is returned in the same standard form.
- Keys are matched against the slot's model, ignoring case, any routing suffix and any provider prefix up to the last `/`. Changes need a restart.

## Web Search

Three config fields control [web search interception](web-search.md). They are
also editable at runtime from the dashboard (Search page) or via
`PATCH /api/web-search/settings` — no restart required. There are no
environment variables for them.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `web_search_enabled` | boolean | `false` | Master switch. Off forwards Claude Code's `web_search` helper request upstream untouched |
| `web_search_max_result_chars` | number | `4000` | Cap on the plain-text result digest returned to the model. Clamped to 500–100000 |
| `web_search_bypass_header` | boolean | `true` | Whether `x-better-ccflare-web-tools: off` opts a single request out of interception |

Search providers themselves (Tavily, Exa, Brave, …) live in the
`search_providers` table, not the config file — manage them from the dashboard
or `POST /api/search-providers`. See [web-search.md](web-search.md).

## Force Account Model

`force_account_model` (config file only — no environment variable, off by default) makes better-ccflare serve the model a client asked for, or nothing. With it on:

- **Combos are skipped** — no slot model is applied.
- **Agent model preferences are not applied** — the agent is still attributed, but the rewrite that would send a different model does not happen.
- **`mapModelName` and `CodexProvider.mapModel` return the model untouched** — the compiled per-provider default map (see [Editable Provider Model Defaults](#editable-provider-model-defaults) above) never substitutes a model, including the global override layer.
- **Account selection keeps only accounts that can serve the requested model as written.** An account's own model listing decides first, when available; otherwise the provider namespace decides, since a Claude model id can only travel untranslated to a provider that speaks Claude ids. A request with no eligible account gets a `503` with `error.code: force_account_model_no_account` instead of a substitute — this also applies to a request pinned with `x-better-ccflare-account-id`.
- **Switching accounts to serve the same model is still allowed.** The setting is about the model, not the account, so failover across accounts continues to work.

Internal probes (auto-refresh, keepalive) are exempt: they send a compiled-in model list to whatever account they're checking, independent of what any client asked for, so the switch is treated as off for the lifetime of a verified probe request.

This is off by default because it changes what a Claude family model name means for the install: with it on, asking for a Claude model no longer silently reaches an OpenAI-compatible account through a mapping.

Manage this via the dashboard (Settings → Advanced → Force Account Model) or the API — see [api-http.md](api-http.md#get-apiconfigforce-account-model).

## Use Extra Usage

`use_extra_usage` (config file, off by default) decides what a spent plan window means for an account whose provider can still bill beyond the plan.

Off, an account whose representative usage window (5-hour or weekly) reaches 100% is left out of selection until the window resets — the behavior every install had before this setting existed.

On, the same account stays in rotation while its provider reports billed capacity beyond the plan, the way the provider's own client keeps working:

- **Codex** — purchased credits or an unlimited allowance, read from the `x-codex-credits-has-credits` / `x-codex-credits-unlimited` / `x-codex-credits-balance` response headers and from the `credits` block of the usage endpoint.
- **Anthropic** — extra usage that is enabled and not yet used up: the 2026 `spend` block when present, otherwise the legacy `extra_usage` block (the same precedence the per-model capacity check uses).

Only admission changes. The window is still reported as it is; the account's rate-limit status reads `extra_usage (Nm)` instead of `usage_exhausted (Nm)`, it counts as routable rather than `usage_exhausted` on `/health`, and a pool-exhausted response does not name the window as the reason or wait on its reset. When the credits or the extra-usage budget run out, the provider refuses the request and the normal rate-limit handling takes the account out. The auto-refresh scheduler still skips probing an account whose window is spent, so probes never draw on extra usage.

That traffic is billed, which is why this is off by default. Manage it via the dashboard (Settings → Advanced → Use Extra Usage) or the API — see [api-http.md](api-http.md#get-apiconfiguse-extra-usage). `CCFLARE_USE_EXTRA_USAGE` can seed it once on first boot.

## Peak Hours Pause

A per-account toggle (`peak_hours_pause_enabled`, set from the dashboard account row or `POST /api/accounts/:id/peak-hours-pause`) that avoids paying peak pricing. Its meaning depends on the provider:

- **Zai** — pause the whole account during Zai's peak window (weekdays 14:00–18:00 SGT).
- **DeepSeek** — pause the whole account during DeepSeek's peak windows (weekdays 01:00–04:00 and 06:00–10:00 UTC), excluding Chinese public holidays.
- **TokenHarbor** — never pause the account. Only the models the account's own `GET /v1/models` listing marks as peak-priced are skipped while their window is active, so flat-priced models keep using the account. Combos reorder peak-priced slots behind flat-priced ones rather than dropping them, and the filter fails open when no listing is cached. Inside the last `CCFLARE_TOKENHARBOR_PEAK_GRACE_HOURS` hours before the shared 7-day reset (default `24`, `0` disables), those models stop being skipped so leftover allowance is not wasted — provided the gating allowance reports itself not exhausted, usage data is cached, and the reset is still ahead. The grace never unpauses a manually paused account. See [routing-architecture.md](routing-architecture.md#peak-pricing-exclusion).

Switching the toggle off lifts an existing peak-hours pause immediately instead of waiting for the scheduler. A manual pause is left alone.

## Night Window

Some providers sell a cheaper completion tier for work that can wait. Sail Research, for example, prices `balanced` well below its default `asap` tier: the same request costs less per token, at the price of a queue of roughly 5–30 seconds before the first token. The night window lets you take that trade automatically for the hours when nobody is watching, without changing what your client sends.

The window is a **per-account toggle** plus a **global time range**:

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `NIGHT_WINDOW` | Time range in which enabled accounts request the cheaper tier, `HH:MM-HH:MM` (24h). The range may wrap past midnight. Resolved **env → config file → default**: a valid value in the environment wins, otherwise a valid `night_window` in the config file is used, otherwise the feature is off. An env value that is present but invalid is skipped rather than forced off, so the config file can still win. Set it to an empty string to switch the feature off outright | unset (off) | `NIGHT_WINDOW=22:00-08:00` |
| `NIGHT_TZ` | IANA time zone the range is written in, and the zone whose midnight defines the daily-spend alert day (`ALERT_DAILY_SPEND_USD`). Same env → config file → default order (`night_tz`); an empty value means UTC | `UTC` | `NIGHT_TZ=Europe/Kyiv` |

Turn it on per account from the accounts list in the dashboard (the **Night window** switch, shown for providers that offer a cheaper tier), or with the CLI or the API:

```bash
# on an existing account
bun run cli --set-night-window <name> on

# or at creation
bun run cli --add-account <name> --mode sailresearch --night-window on
```

```http
POST /api/accounts/:id/night-window
Content-Type: application/json

{ "enabled": true }
```

### What it does

Inside the window, requests to an enabled account carry the provider's tier header — for Sail, `X-Sail-Completion-Window: balanced`. Outside it, **no header is sent at all**: an explicit default tier is rejected by some providers on certain request types (Sail returns `400` for an explicit `asap` on requests using custom tools or `background: true`), so the proxy relies on the provider's own default instead.

The window is resolved once per outgoing request, so it follows the clock rather than the session:

- **Failover to another account** rebuilds the request and re-evaluates the window. A request that starts at 07:59 and fails over at 08:01 goes out on the default tier.
- **An in-place retry** (529 overload, transient 5xx) reuses the headers already built, so it keeps the tier the request started with.

The time zone is resolved per request rather than once at startup, so a window written in a zone that observes DST moves with the clock: `22:00-08:00` in `Europe/Kyiv` is 20:00–06:00 UTC in winter and 19:00–05:00 UTC in summer. The proxy never reads the ambient `TZ` for this — the zone you name is the zone used, whatever the container or host is set to.

### Which tier actually ran

Every request record stores the tier the **provider reported** applying, shown as a `Tier` badge on the request card and stored in `requests.completion_tier`. It is read from the provider's response, never inferred from what the proxy sent, so it also shows the default tier for requests that ran outside the window — and it will show the default tier if a provider ever declines the requested one. Providers that don't report a tier leave it empty.

### Adding another provider

The mechanism is not Sail-specific. A provider opts in by registering an adapter with its own header and tier value; the shared window logic names no provider:

```ts
registerTierAdapter({
  provider: "someprovider",
  header: "x-someprovider-tier",
  tier: "eco",
});
```

Import that module from the provider so it registers when the provider loads. The account toggle and both environment variables then apply to it unchanged — no migration and no new setting.

## Runtime Configuration API

Some configuration values can be updated at runtime through the HTTP API without restarting the server.

### Available Endpoints

#### Get Current Configuration
```http
GET /api/config
```

Response:
```json
{
  "lb_strategy": "session",
  "port": 8080,
  "sessionDurationMs": 18000000
}
```

Note: The API response uses camelCase (`sessionDurationMs`) while the configuration file uses snake_case (`session_duration_ms`).

#### Get Current Strategy
```http
GET /api/config/strategy
```

Response:
```json
{
  "strategy": "session"
}
```

#### Update Strategy
```http
POST /api/config/strategy
Content-Type: application/json

{
  "strategy": "session"
}
```

Response:
```json
{
  "success": true,
  "strategy": "session"
}
```

#### Get Available Strategies
```http
GET /api/strategies
```

Response:
```json
["session"]
```

⚠️ **NOTE**: Only the `"session"` strategy is available in better-ccflare. Other strategies (round-robin, least-requests, weighted) have been removed from the codebase as they can trigger Claude's anti-abuse systems and result in account bans.

### Runtime Update Behavior

- Strategy changes take effect immediately for new requests
- Existing sessions (for session strategy) are maintained until expiration
- Configuration file is automatically updated when changed via API
- Change events are emitted for monitoring and logging

## Example Configurations

### High Throughput Setup

Optimized for maximum request throughput with minimal overhead:

```json
{
  "lb_strategy": "session",
  "retry_attempts": 2,
  "retry_delay_ms": 500,
  "retry_backoff": 1.5,
  "session_duration_ms": 300000,
  "port": 8080
}
```

Environment variables:
```bash
export LB_STRATEGY=session
export RETRY_ATTEMPTS=2
export RETRY_DELAY_MS=500
export SESSION_DURATION_MS=300000  # 5 minutes
export LOG_LEVEL=WARN  # Reduce logging overhead
```

### Session Persistence Setup

Ideal for maintaining conversation context with Claude:

```json
{
  "lb_strategy": "session",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 21600000,
  "port": 8080
}
```

Environment variables:
```bash
export LB_STRATEGY=session
export SESSION_DURATION_MS=21600000  # 6 hours
export RETRY_ATTEMPTS=3
export LOG_LEVEL=INFO
```

### Development Setup

Configuration for local development and debugging:

```json
{
  "lb_strategy": "session",
  "retry_attempts": 5,
  "retry_delay_ms": 2000,
  "retry_backoff": 2,
  "session_duration_ms": 3600000,
  "port": 3000
}
```

Environment variables:
```bash
export PORT=3000
export LOG_LEVEL=DEBUG
export LOG_FORMAT=pretty
export better-ccflare_DEBUG=1
export RETRY_ATTEMPTS=5
```

### Production Setup

Recommended configuration for production deployments:

```json
{
  "lb_strategy": "session",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 7200000,
  "port": 8080
}
```

Environment variables:
```bash
export LB_STRATEGY=session
export SESSION_DURATION_MS=7200000  # 2 hours
export LOG_LEVEL=INFO
export LOG_FORMAT=json
export CF_PRICING_OFFLINE=1  # Reduce external API calls
```

### Auto-Fallback Setup

Configuration for optimizing account usage with automatic fallback to higher priority accounts. **Note**: Auto-fallback is only available for Anthropic accounts.

```json
{
  "lb_strategy": "session",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 18000000,
  "port": 8080
}
```

**Setup Script for Auto-Fallback Configuration:**

```bash
#!/bin/bash
# Setup accounts with auto-fallback for optimal usage

# Add primary account with highest priority and auto-fallback enabled
better-ccflare --add-account primary-account --mode max --priority 0

# Add secondary accounts with lower priorities
better-ccflare --add-account secondary-1 --mode max --priority 10
better-ccflare --add-account secondary-2 --mode max --priority 20

# Add backup account with lowest priority
better-ccflare --add-account backup --mode console --priority 50

# Enable auto-fallback on primary account (API call)
ACCOUNT_ID=$(better-ccflare --list | grep "primary-account" | jq -r '.id')
curl -X POST http://localhost:8080/api/accounts/$ACCOUNT_ID/auto-fallback \
  -H "Content-Type: application/json" \
  -d '{"enabled": 1}'

echo "Auto-fallback setup complete!"
echo "Primary account (priority 0): auto-fallback enabled"
echo "Secondary accounts (priorities 10, 20): standard usage"
echo "Backup account (priority 50): emergency fallback"
```

**Use Case Scenarios:**

1. **Cost Optimization**: Configure free accounts with auto-fallback to automatically use them when available:
   ```bash
   # Free account (priority 0) - auto-fallback enabled
   # Paid accounts (priorities 10+) - used when free account is rate limited
   ```

2. **Performance Prioritization**: Configure highest-priority accounts with auto-fallback:
   ```bash
   # High priority account (priority 0) - auto-fallback enabled for best performance
   # Medium priority account (priority 10) - fallback when high priority is rate limited
   # Low priority account (priority 20) - emergency backup
   ```

3. **Mixed Priority Strategy**: Combine different account priorities for optimal performance:
   ```bash
   # High priority account (priority 0) - auto-fallback enabled for maximum performance
   # Medium priority account (priority 10) - balanced performance and cost
   # Low priority account (priority 20) - cost-effective backup
   ```

**Monitoring Auto-Fallback:**

```bash
# Monitor logs for auto-fallback events
tail -f ~/.local/share/better-ccflare/logs/better-ccflare.log | grep "Auto-fallback"

# Check account status
curl http://localhost:8080/api/accounts | jq '.[] | {name, priority, autoFallbackEnabled, rateLimitStatus}'

# Real-time monitoring
watch -n 5 'curl -s http://localhost:8080/api/accounts | jq ".[] | select(.autoFallbackEnabled == true)"'
```

## Configuration Validation

### Automatic Validation

better-ccflare performs validation on:

1. **Strategy names**: Must be one of the valid strategy options (validated by `isValidStrategy`)
2. **Numeric values**: Parsed and validated as integers/floats
3. **Port ranges**: Should be valid port numbers (1-65535)
4. **File permissions**: Config directory is created with appropriate permissions

### Validation Errors

Invalid configurations result in:

- **Strategy errors**: Throws error when setting via API, falls back to default strategy when loading
- **Parse errors**: Logged to console, uses default values
- **File errors**: Creates new config file with defaults
- **Invalid numeric values**: Falls back to default values

### Best Practices

1. **Test configuration changes**: Use the API to test strategy changes before updating files
2. **Monitor logs**: Check logs after configuration updates for validation errors
3. **Use environment variables**: For deployment-specific settings that shouldn't be committed
4. **Backup configurations**: Keep backups before major changes

## Migration Guide

### From Environment-Only Configuration

If migrating from environment variables to file-based configuration:

1. Create the configuration file:
   ```bash
   mkdir -p ~/.config/better-ccflare
   ```

2. Export current configuration:
   ```bash
   curl http://localhost:8080/api/config > ~/.config/better-ccflare/better-ccflare.json
   ```

3. Edit and format the file:
   ```bash
   jq '.' ~/.config/better-ccflare/better-ccflare.json > temp.json && mv temp.json ~/.config/better-ccflare/better-ccflare.json
   ```

### From Older Versions

#### Pre-1.0 to Current

1. **Configuration location**: Move from `~/.better-ccflare/config.json` to platform-specific paths
2. **Field naming**: Update any deprecated field names (none currently deprecated)
3. **Strategy names**: Only `"session"` strategy is available (must be lowercase)

### Configuration Backup

Always backup your configuration before upgrades:

```bash
cp ~/.config/better-ccflare/better-ccflare.json ~/.config/better-ccflare/better-ccflare.json.backup
```

### Rollback Procedure

If issues occur after configuration changes:

1. **Via API**: Revert strategy changes using the runtime API
2. **File restoration**: Restore from backup configuration file
3. **Environment override**: Use environment variables to override problematic settings

## Troubleshooting

### Common Issues

1. **Configuration not loading**:
   - Check file permissions: `ls -la ~/.config/better-ccflare/`
   - Verify JSON syntax: `jq '.' ~/.config/better-ccflare/better-ccflare.json`
   - Check logs for parse errors

2. **Environment variables not working**:
   - Ensure variables are exported: `export VAR=value`
   - Check variable names match exactly (case-sensitive)
   - Verify no typos in variable names

3. **Runtime updates not persisting**:
   - Check file write permissions
   - Ensure configuration directory exists
   - Look for save errors in logs

### Debug Mode

Enable comprehensive debugging:

```bash
export better-ccflare_DEBUG=1
export LOG_LEVEL=DEBUG
export LOG_FORMAT=json  # For structured logging
```

This provides detailed configuration loading information and operation logs.

#### Get Retention
```http
GET /api/config/retention
```

Response:
```json
{ "payloadDays": 7, "requestDays": 365 }
```

Note: Payload retention applies to request/response JSON payloads. Request metadata retention controls how long rows in the `requests` table are kept (affects analytics beyond the window).

#### Set Retention
```http
POST /api/config/retention
Content-Type: application/json

{ "payloadDays": 14, "requestDays": 180 }
```

Response: `204 No Content`

#### Manual Cleanup
```http
POST /api/maintenance/cleanup
```

Response:
```json
{ "removedRequests": 0, "removedPayloads": 123, "cutoffIso": "2025-08-20T12:34:56.000Z" }
```


### API key usage counts and failover

The API Key Usage page lives at `/api-key-usage`. Admins can switch keys and ranges in place; both selectors keep their selections in local page state, like Usage History. The optional `?key=<id-or-encoded-name>` query parameter preselects a key, and old `/api-keys/<id-or-encoded-name>` links redirect to this page with `?key=`. Changing a selector does not update the URL. The range and custom bounds are not kept in the URL, so copied links and reloads do not preserve the selected range. API-only callers see their own key without a key selector.

Request-history rows have separate IDs for failed attempts and successful failover outcomes; the session ID covers multiple concurrent requests. They cannot be joined reliably by time or session. This page therefore labels raw counts and success rates as **attempts**, and reports successful outcomes, failed attempts by account, and recovered successes separately. “Failover attempts” totals the prior-attempt count attached to successful outcomes only, so it does not double-count attempt ordinals on failure rows. Exhausted or still-in-flight failovers cannot be classified as client-visible failures from these rows. No timing-based grouping is performed.
