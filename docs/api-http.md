# better-ccflare HTTP API Documentation

## Quick Start

```bash
# Check health status
curl http://localhost:8080/health

# Proxy a request to Claude
curl -X POST http://localhost:8080/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-3-opus-20240229",
    "messages": [{"role": "user", "content": "Hello!"}],
    "max_tokens": 100
  }'

# List all accounts
curl http://localhost:8080/api/accounts

# View dashboard
open http://localhost:8080/dashboard
```

## Overview

better-ccflare provides a RESTful HTTP API for managing accounts, monitoring usage, and proxying requests to Claude. The API runs on port 8080 by default and requires no authentication.

### Base URL

```
http://localhost:8080
```

### Content Type

All API responses are in JSON format with `Content-Type: application/json`.

## Endpoints

### Health Check

#### GET /health

Check the health status of the better-ccflare service.

**HTTP status codes:** the code is a liveness signal. Use the JSON `status` and `pool.routable` for routing alerts.
- `200` — `status: "ok"` (routable accounts available) or `status: "degraded"` (accounts exist but none is routable right now)
- `503` — `status: "unhealthy"` only (runtime broken or no accounts configured)

**Response:**
```json
{
  "status": "ok",
  "accounts": 5,
  "timestamp": "2024-12-17T10:30:45.123Z",
  "strategy": "session",
  "pool": {
    "configured": 5,
    "routable": 3,
    "paused": 1,
    "rate_limited": 1,
    "next_available_at": "2024-12-17T11:00:00.000Z"
  }
}
```

**Status values:**
- `ok` — runtime healthy and at least one account is routable
- `degraded` — accounts exist but none is routable right now (paused, rate-limited, usage-exhausted). `next_available_at` gives the recovery time when one is known. Returns `200`, so a paused/exhausted pool does not restart a healthy container
- `unhealthy` — runtime broken (async writer or usage worker unhealthy) or no accounts configured. Returns `503`

**Optional: per-account detail**

Set `HEALTH_DETAIL_ENABLED=true` to enable the `?detail=1` parameter. When disabled (default), `?detail=1` is silently ignored — the full health response is still returned, just without `accounts_detail`:

```bash
curl http://localhost:8080/health?detail=1
```

```json
{
  "status": "ok",
  "pool": { ... },
  "accounts_detail": [
    { "name": "my-account", "status": "available", "rate_limited_until": null },
    { "name": "other", "status": "rate_limited", "rate_limited_until": 1734429600000 }
  ]
}
```

**Example:**
```bash
curl http://localhost:8080/health
```

**Retention job telemetry**

The response includes `runtime.storage.retention`, reporting the health of the hourly data-retention cleanup job (request/payload/usage-snapshot pruning). Use `lastSuccessAt` for dead-man alerting — if it stops advancing, the job has stalled or is failing silently:

```json
{
  "runtime": {
    "storage": {
      "retention": {
        "lastSuccessAt": "2024-12-17T10:30:45.123Z",
        "lastError": null,
        "lastErrorAt": null
      }
    }
  }
}
```

- `lastSuccessAt` — ISO timestamp of the last successful cleanup run (startup or hourly), or `null` if none has completed yet
- `lastError` — message from the most recent failure, or `null` if the last run succeeded (cleared on the next success)
- `lastErrorAt` — ISO timestamp of `lastError`, or `null`

---

### Claude Proxy

#### /v1/* (All Methods)

Proxy requests to Claude API. All requests to paths starting with `/v1/` are forwarded to Claude using the configured load balancing strategy. This includes POST, GET, and any other HTTP methods that Claude's API supports.

**Supported Endpoints:**
- `POST /v1/messages` - Native Anthropic messages endpoint
- `POST /v1/responses` - OpenAI Responses API compatibility endpoint (translated to `/v1/messages`)
- `POST /v1/responses/compact` - Compact Responses API compatibility endpoint (translated to `/v1/messages`)
- `POST /v1/complete` - Text completion (legacy)
- Any other Claude API v1 endpoint

**Codex CLI as a Client:**
Codex CLI (and other OpenAI Responses API clients) can target better-ccflare directly. Requests to `/v1/responses` and `/v1/responses/compact` are intercepted before the normal proxy and translated to Anthropic `/v1/messages` internally, then routed through the account pool like any other request. See the [README](../README.md#codex-cli-as-a-client) for configuration details.

Note: this is distinct from the `codex` *provider*, which routes requests outbound to OpenAI's Codex endpoint.

**Known Limitations (`/v1/responses`):**
- Regular HTTP does not trust an arbitrary caller-supplied `previous_response_id`. On the authenticated, native outbound Codex route, an operator-controlled gateway request can enable gateway-managed continuation. The gateway retains only the last upstream response ID and cryptographic input/configuration digests; it sends a suffix with that server-owned ID only after an exact ordered-prefix and configuration match. Mismatch, expiry, or process restart safely sends the full input without a response ID. WebSocket transport is not implemented.
- Built-in tool types (`web_search_preview`, `code_interpreter`, `file_search`) are preserved on the native outbound Codex route. Routes translated to Anthropic skip built-in tools and forward only `type: "function"` tools.
- `reasoning.effort` (on `/v1/messages`, Claude's native `output_config.effort` when `reasoning.effort` is absent) is forwarded to every account type except Bedrock, which builds its own Converse payload and drops the effort. Anthropic-shaped accounts receive it as `output_config.effort`, OpenRouter as `reasoning.effort`, and other OpenAI-compatible endpoints as `reasoning_effort`. It is moved to a level the target model supports when needed. If an OpenAI-compatible upstream's strict request schema rejects the field outright (HTTP 400 or 422 naming it as an unknown input), the request is retried once without it and that rejection is remembered for the account and model, so later requests omit it up front instead of spending a failed round trip. Omitting it leaves the provider default in place. A value outside `minimal`, `low`, `medium`, `high`, `xhigh` and `max`, in either field, returns `400 invalid_request_error` on both `/v1/messages` and `/v1/responses`. See [Reasoning Effort](configuration.md#reasoning-effort).
- Unknown top-level `/v1/responses` request fields fail closed with `400 invalid_request_error`; they are never silently discarded. An explicit `max_output_tokens` also returns 400 when the selected outbound route is the canonical ChatGPT Codex subscription endpoint. Omit it for that route; custom OpenAI-compatible endpoints may support it.

**Note:** `GET /v1/models` is proxied through to Claude like any other `/v1/*` request. A successful response (from a console/API-key account) is also passively captured into better-ccflare's own model catalog cache — see [Model Catalog](#model-catalog) below for the read endpoint (`GET /api/models`) and how the catalog is kept up to date.

**Headers:**
- All standard Claude API headers are supported
- `Authorization` header is managed by better-ccflare (no need to provide)

**Request Body:**
Same as Claude API requirements for the specific endpoint.

**Response:**
Proxied response from Claude API, including streaming responses.

**Response Headers:**
better-ccflare adds these headers to every response an account served, on `POST /v1/messages` and `POST /v1/responses`, streaming and non-streaming, and on upstream error responses passed back to the client:
- `x-better-ccflare-served-model` — the model actually sent upstream for the attempt that produced this response, after any combo slot override, provider model mapping and model-list fallback. The response body's `model` field keeps echoing the model you requested, so this header is the way to see what a combo alias resolved to.
- `x-better-ccflare-served-account` — the name of the account that served the request. Only the name is exposed, never the account id or credentials. A name with characters outside printable ASCII is percent-encoded.
- `x-better-ccflare-model-rewrite` — `<original>-><applied>`, present only when an agent model preference rewrote the requested model.

Responses better-ccflare generates itself without using an account (for example "all accounts failed" or pool-exhausted errors) carry no served headers.

**Automatic Failover:**
If a request fails or an account is rate limited, better-ccflare automatically retries with the next available account according to the configured load balancing strategy. This ensures high availability and reliability.

**Example:**
```bash
curl -X POST http://localhost:8080/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-3-opus-20240229",
    "messages": [{"role": "user", "content": "Hello!"}],
    "max_tokens": 100
  }'
```

---

### Account Management

#### GET /api/accounts

List all configured accounts with their current status.

**Response:**
```json
[
  {
    "id": "uuid-here",
    "name": "account1",
    "provider": "anthropic",
    "requestCount": 150,
    "totalRequests": 1500,
    "lastUsed": "2024-12-17T10:25:30.123Z",
    "created": "2024-12-01T08:00:00.000Z",
    "priority": 50,
    "paused": false,
    "tokenStatus": "valid",
    "rateLimitStatus": "allowed_warning (5m)",
    "rateLimitReset": "2024-12-17T10:30:00.000Z",
    "rateLimitRemaining": 100,
    "sessionInfo": "Session: 25 requests",
    "autoFallbackEnabled": false,
    "peakHoursPauseEnabled": false,
    "peakHoursPauseSupported": false,
    "nightWindowEnabled": false,
    "planMonthlyUsd": null,
    "peakHours": { "active": false }
  }
]
```

Each account also reports its per-account toggles: `peakHoursPauseEnabled` (whether the peak-hours behaviour is switched on), `peakHoursPauseSupported` (`true` for Zai, DeepSeek and TokenHarbor accounts only — see [`POST /api/accounts/:accountId/peak-hours-pause`](#post-apiaccountsaccountidpeak-hours-pause)), `nightWindowEnabled` (see [`POST /api/accounts/:accountId/night-window`](#post-apiaccountsaccountidnight-window)), and `planMonthlyUsd` (the recorded subscription price, or `null`).

`peakHours` is computed by the server on each request and is `null` for providers with no peak-hours concept. Currently `deepseek`, `zai`, `anthropic`, and TokenHarbor accounts report `{ "active": boolean }`. For DeepSeek and Zai it uses the same check as peak-hours auto-pause; Anthropic is informational only. For TokenHarbor, `active` is `true` only while a peak-priced model is actually being skipped: it is `false` inside the pre-reset grace window even if the clock is still in a peak-priced window, because routing is not skipping then.

TokenHarbor's peak pricing is per model rather than per provider, so those accounts also report `peakPricedModels` — the model ids whose `pricing.off_peak` block in the account's own `/v1/models` listing is currently set (`null` until the listing has been fetched). The window and the model set both come from that listing; no window is hardcoded. Accounts on any other `anthropic-compatible` endpoint report `null` for both fields.

TokenHarbor accounts also report `usageUtilization`, `usageWindow`, and `usageData`. `usageWindow` is `"seven_day"`. `usageUtilization` is the allowance that gates routing — `plan_used_pct` when `on_plan`, `used_pct` otherwise — clamped to 0–100. `usageData` nests both allowances over the one shared window:

```json
{
  "seven_day": { "utilization": 42, "resets_at": "2026-12-01T00:00:00.000Z" },
  "tokenharbor": {
    "plan_name": "Pass",
    "on_plan": true,
    "plan_used_pct": 42,
    "plan_exhausted": false,
    "used_pct": 10,
    "exhausted": false,
    "activated": true,
    "resets_at": "2026-12-01T00:00:00.000Z",
    "models": []
  }
}
```

`usageData.seven_day.utilization` always mirrors `plan_used_pct` (the Pass bar), while `usageUtilization` is the gating allowance. Both allowances share `resets_at`; the boolean flags decide the exhausted label rather than the percentage. Usage-pause thresholds are **not** supported for `tokenharbor` (see below).

After the boot migration, TokenHarbor rows created as `anthropic-compatible` are stored as provider `tokenharbor` with their endpoint kept; `tokenharbor` is the canonical form, and the usage fields above are reported for it. A row still marked `anthropic-compatible` whose endpoint is TokenHarbor's host is recognised for peak pricing via `isTokenHarborAccount`, but usage polling is keyed on the provider id. `POST /api/accounts` accepts `{"provider":"tokenharbor","name":"...","apiKey":"..."}` (or `{"mode":"tokenharbor",...}`), and `POST /api/accounts/:accountId/peak-hours-pause` is accepted for it.

**Example:**
```bash
curl http://localhost:8080/api/accounts
```

---

### OAuth Flow

#### POST /api/oauth/init

Initialize OAuth flow for adding a new account.

**Request:**
```json
{
  "name": "myaccount",
  "mode": "claude-oauth",  // "claude-oauth" or "console" (default: "claude-oauth")
  "priority": 50  // 0-100, lower value = higher priority (optional, defaults: 0)
}
```

**Response:**
```json
{
  "success": true,
  "authUrl": "https://console.anthropic.com/oauth/authorize?...",
  "sessionId": "uuid-here",
  "step": "authorize"
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/oauth/init \
  -H "Content-Type: application/json" \
  -d '{"name": "myaccount", "mode": "claude-oauth"}'
```

#### POST /api/oauth/callback

Complete OAuth flow after user authorization.

**Request:**
```json
{
  "sessionId": "uuid-from-init-response",
  "code": "authorization-code-from-oauth"
}
```

**Response:**
```json
{
  "success": true,
  "message": "Account 'myaccount' added successfully!",
  "mode": "Claude CLI",
  "priority": 50
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/oauth/callback \
  -H "Content-Type: application/json" \
  -d '{"sessionId": "uuid-here", "code": "auth-code"}'
```

---

### Account Management

#### DELETE /api/accounts/:accountId

Remove an account. Requires confirmation.

**Request:**
```json
{
  "confirm": "account-name"
}
```

**Response:**
```json
{
  "success": true,
  "message": "Account 'account-name' removed successfully"
}
```

**Example:**
```bash
curl -X DELETE http://localhost:8080/api/accounts/uuid-here \
  -H "Content-Type: application/json" \
  -d '{"confirm": "myaccount"}'
```


#### POST /api/accounts/:accountId/priority

Update account priority. Lower priority values increase the likelihood of the account being selected by the load balancer.

**Request:**
```json
{
  "priority": 75  // 0-100, lower value = higher priority
}
```

**Response:**
```json
{
  "success": true,
  "priority": 75
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/priority \
  -H "Content-Type: application/json" \
  -d '{"priority": 75}'
```

**How Priorities Work:**
- Priority values range from 0 to 100
- Lower values indicate higher priority in load balancing
- Priority is optional and defaults to 0 (highest priority) if not specified
- Priority affects both primary account selection and fallback order
- Changes take effect immediately without restarting the server

#### POST /api/accounts/:accountId/auto-fallback

Enable or disable auto-fallback for an account. When enabled, the system will automatically switch back to this account when its usage window resets and it has higher priority than the currently active account.

**Important**: Auto-fallback is only available for Anthropic accounts since only they provide rate limit reset information via the API. Attempts to enable auto-fallback on non-Anthropic accounts will result in an error.

**Request:**
```json
{
  "enabled": 1  // 1 to enable, 0 to disable
}
```

**Response:**
```json
{
  "success": true,
  "message": "Auto-fallback enabled for account 'myaccount'",
  "autoFallbackEnabled": true
}
```

**Example:**
```bash
# Enable auto-fallback
curl -X POST http://localhost:8080/api/accounts/uuid-here/auto-fallback \
  -H "Content-Type: application/json" \
  -d '{"enabled": 1}'

# Disable auto-fallback
curl -X POST http://localhost:8080/api/accounts/uuid-here/auto-fallback \
  -H "Content-Type: application/json" \
  -d '{"enabled": 0}'
```

**How Auto-Fallback Works:**
- Auto-fallback is a per-account setting that defaults to disabled
- When enabled, the system monitors the account's API rate limit reset time
- If the account becomes available (usage window resets) and has higher priority than the current active account, the system automatically switches to it
- The system logs when auto-fallback is triggered for transparency
- Only accounts that are not paused and not currently rate limited will be considered for auto-fallback

**Use Cases:**
- **Primary Account Recovery**: Automatically switch back to your main account as soon as its rate limit window resets
- **Cost Optimization**: Prioritize lower-cost accounts when they become available
- **Performance Management**: Automatically use higher-performance accounts when they're ready
- **Tiered Access**: Ensure priority accounts get used first when available

#### POST /api/accounts/:accountId/pause

Pause an account temporarily.

**Response:**
```json
{
  "success": true,
  "message": "Account 'myaccount' paused"
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/pause
```

#### POST /api/accounts/:accountId/usage-pause-thresholds

Set the account's usage-window pause thresholds. The account is paused once a configured window reaches its percentage, and resumed automatically once every configured window reads back below it. Supported only for providers whose usage windows ccflare can pause on (`anthropic`, `codex`, `xai`, `zai`, `nanogpt`, `minimax`, `opencode-go`); any other provider — including `tokenharbor` — gets `400`.

**Request (bare percentage):**
```json
{
  "fiveHour": 80,
  "weekly": null
}
```

Each field is a whole percentage from 1 to 100, or `null` to turn that window's threshold off and clear the stored value. Both windows are written on every call, so a field left out is disabled.

**Request (object form, used by the dashboard):**
```json
{
  "fiveHour": { "enabled": true, "percent": 80 },
  "weekly": { "enabled": false }
}
```

`enabled` says whether the window is in force. `percent` sets the stored value; omitting it (as in `weekly` above) keeps whatever percentage was already stored for that window, so a client can disable a window without having to look up and resend its number. Sending `percent: null` explicitly still clears it.

**Response:**
```json
{
  "success": true,
  "message": "Usage pause thresholds updated for account 'myaccount'",
  "usagePauseFiveHourThreshold": 80,
  "usagePauseWeeklyThreshold": null
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/usage-pause-thresholds \
  -H "Content-Type: application/json" \
  -d '{"fiveHour": 80, "weekly": null}'
```

#### POST /api/accounts/:accountId/peak-hours-pause

Turn the peak-hours behaviour on or off for an account. What it means depends on the account's provider:

- **Zai / DeepSeek** — the whole account is paused during the provider's peak pricing window and resumed when it ends.
- **TokenHarbor** — the account is never paused. Only the models the account's own `/v1/models` listing marks as peak-priced are skipped during their peak window, so flat-priced models keep routing to it. Inside the last `CCFLARE_TOKENHARBOR_PEAK_GRACE_HOURS` hours (default `24`; `0` disables) before the shared 7-day reset, those models stop being skipped (provided the gating allowance reports itself not exhausted and the reset is still ahead), and `peakHours.active` reads `false`. Accepted for provider `tokenharbor` and for legacy `anthropic-compatible` rows whose endpoint is TokenHarbor's host.

Any other account gets `400`. `enabled` is `0` or `1`; disabling also lifts any peak-hours pause immediately rather than waiting for the scheduler.

**Request:**
```json
{
  "enabled": 1
}
```

**Response:**
```json
{
  "success": true,
  "message": "Peak hours pause enabled for account 'myaccount'",
  "peakHoursPauseEnabled": true
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/peak-hours-pause \
  -H "Content-Type: application/json" \
  -d '{"enabled": 1}'
```

#### POST /api/accounts/:accountId/night-window

Turn the [night window](configuration.md#night-window) on or off for an account. Inside the configured hours an enabled account requests its provider's cheaper completion tier (Sail Research: the `balanced` tier via `X-Sail-Completion-Window`); outside them no tier header is sent. The toggle is provider-agnostic — it applies to any provider that registers a tier adapter — and is a no-op for providers that don't.

**Request:**
```json
{
  "enabled": true
}
```

`enabled` must be a strict boolean.

**Response:**
```json
{
  "success": true,
  "message": "Night window enabled for account 'myaccount'",
  "nightWindowEnabled": true,
  "account": { "id": "uuid-here", "name": "myaccount", "provider": "sailresearch" }
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/night-window \
  -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

#### POST /api/accounts/:accountId/plan-price

Record the account's actual monthly subscription price in US dollars, used by the dashboard's plan-value and per-key apportionment figures. `0` is a real price (a free plan); `null` clears the value (unknown or not a paid plan). Any account can carry a price, whatever its provider.

**Request:**
```json
{
  "planMonthlyUsd": 20
}
```

**Response:**
```json
{
  "success": true,
  "message": "Monthly plan price set to 20 for account 'myaccount'",
  "planMonthlyUsd": 20
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/plan-price \
  -H "Content-Type: application/json" \
  -d '{"planMonthlyUsd": 20}'
```

#### POST /api/accounts/:accountId/force-reset-rate-limit

Force-clear persisted rate-limit lock state for an account and trigger immediate usage polling when possible.

**What it does:**
- Clears `rate_limited_until`
- Clears `rate_limit_reset`
- Clears `rate_limit_status`
- Clears `rate_limit_remaining`
- Triggers immediate usage poll for the account (if polling is configured in-process)

**Response:**
```json
{
  "success": true,
  "message": "Rate limit state cleared for account 'myaccount'",
  "usagePollTriggered": true
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/force-reset-rate-limit
```

#### POST /api/accounts/:accountId/resume

Resume a paused account.

**Response:**
```json
{
  "success": true,
  "message": "Account 'myaccount' resumed"
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/accounts/uuid-here/resume
```

---

### Sessions

#### GET /api/sessions/:sessionId/account

Resolve the account that most recently served a given client session (the `x-claude-code-session-id` header value). Intended for local status-line integrations that want to show which account is currently serving a session.

DB-backed lookup only: the most recent `requests` row for this session id with a non-null account. There is no live/in-memory path — a session with no recorded requests, or whose serving account was since removed, resolves to `"unknown"`.

This endpoint is **exempt from API key authentication** (matches `GET /api/sessions/:id/account` exactly), since it's meant to be polled locally without credentials.

**Response (`known`):**
```json
{
  "status": "known",
  "account": {
    "id": "uuid-here",
    "name": "account1",
    "provider": "anthropic",
    "...": "same shape as GET /api/accounts"
  }
}
```

**Response (`unknown`):**
```json
{
  "status": "unknown"
}
```

**Example:**
```bash
curl http://localhost:8080/api/sessions/your-session-id/account
```

---

### Statistics

#### GET /api/stats

Get overall usage statistics.

**Response:**
```json
{
  "totalRequests": 5000,
  "successRate": 98.5,
  "activeAccounts": 4,
  "avgResponseTime": 1250.5,
  "totalTokens": 1500000,
  "totalCostUsd": 125.50,
  "avgTokensPerSecond": null,
  "topModels": [
    {"model": "claude-3-opus-20240229", "count": 3000},
    {"model": "claude-3-sonnet-20240229", "count": 2000}
  ]
}
```

**Example:**
```bash
curl http://localhost:8080/api/stats
```

#### POST /api/stats/reset

Reset all usage statistics.

**Response:**
```json
{
  "success": true,
  "message": "Statistics reset successfully"
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/stats/reset
```

---

### Request History

#### GET /api/requests

Get recent request summary.

**Query Parameters:**
- `limit` - Number of requests to return (default: 50)

**Response:**
```json
[
  {
    "id": "request-uuid",
    "timestamp": "2024-12-17T10:30:45.123Z",
    "method": "POST",
    "path": "/v1/messages",
    "accountUsed": "account1",
    "statusCode": 200,
    "success": true,
    "errorMessage": null,
    "responseTimeMs": 1234,
    "failoverAttempts": 0,
    "model": "claude-3-opus-20240229",
    "promptTokens": 50,
    "completionTokens": 100,
    "totalTokens": 150,
    "inputTokens": 50,
    "outputTokens": 100,
    "cacheReadInputTokens": 0,
    "cacheCreationInputTokens": 0,
    "costUsd": 0.0125,
    "agentUsed": null,
    "tokensPerSecond": null,
    "project": null,
    "projectAttributionSource": null,
    "agentAttributionSource": null,
    "clientSessionId": null,
    "streamTerminalState": null,
    "rateLimited": false,
    "peakHours": { "active": false }
  }
]
```

**Example:**
```bash
curl "http://localhost:8080/api/requests?limit=100"
```

**Field notes:**
- `streamTerminalState` — the real SSE outcome for a streaming `/v1/messages` request. One of `complete`, `recovered`, `error`, `truncated`, or `client_cancelled`; `undefined` for non-streaming requests. A response can carry `statusCode: 200` and still be `truncated` or `client_cancelled`, so this is the authoritative "did the stream actually finish?" signal. An unrecognized value (e.g. written by a newer build, surviving a rollback) surfaces as `"unknown"` rather than vanishing.
- `clientSessionId` — the `x-claude-code-session-id` header value when the client sent one; used to attribute requests to a Claude Code session.
- `rateLimited` — convenience flag, `true` when `statusCode === 429`.
- `peakHours` — whether this request was served during its account provider's peak pricing window, evaluated at the request's own start timestamp with the same rules the peak-hours auto-pause uses (Zai weekdays 14:00–18:00 SGT; DeepSeek weekdays 01:00–04:00 and 06:00–10:00 UTC, excluding Chinese public holidays; Anthropic weekdays 13:00–19:00 UTC, informational; TokenHarbor per model, for models its listing marks as peak-priced, reported from the price window at that timestamp only — unlike the live account badge, a stored request does not apply the pre-reset grace, so it keeps the window it was billed under). Computed server-side because DeepSeek's window needs the Chinese holiday calendar and TokenHarbor's needs the account's model listing. `null` for providers without a peak concept and for requests not attributed to an account.

#### GET /api/requests/detail

Get detailed request information including payloads. Request and response bodies are base64-encoded to handle binary data and special characters.

**Query Parameters:**
- `limit` - Number of requests to return (default: 100)

**Response:**
```json
[
  {
    "id": "request-uuid",
    "timestamp": "2024-12-17T10:30:45.123Z",
    "method": "POST",
    "path": "/v1/messages",
    "accountUsed": "account1",
    "statusCode": 200,
    "success": true,
    "payload": {
      "request": {
        "headers": {...},
        "body": "base64-encoded-body"
      },
      "response": {
        "status": 200,
        "headers": {...},
        "body": "base64-encoded-body"
      },
      "meta": {
        "accountId": "uuid",
        "accountName": "account1",
        "retry": 0,
        "timestamp": 1234567890,
        "success": true,
        "rateLimited": false,
        "accountsAttempted": 1
      }
    }
  }
]
```

**Example:**
```bash
curl "http://localhost:8080/api/requests/detail?limit=10"
```

---

### Configuration

#### GET /api/config

Get current configuration.

**Response:**
```json
{
  "lb_strategy": "session",
  "port": 8080,
  "sessionDurationMs": 18000000
}
```

**Example:**
```bash
curl http://localhost:8080/api/config
```

#### GET /api/config/strategy

Get current load balancing strategy.

**Response:**
```json
{
  "strategy": "session"
}
```

**Example:**
```bash
curl http://localhost:8080/api/config/strategy
```

#### POST /api/config/strategy

Update load balancing strategy.

**Request:**
```json
{
  "strategy": "session"
}
```

**Response:**
```json
{
  "success": true,
  "strategy": "session"
}
```

**Available Strategies:**
- `session` - Session-based routing that maintains 5-hour sessions with individual accounts to avoid rate limits and account bans

**⚠️ WARNING:** Only the session strategy is supported. Other strategies have been removed as they can trigger Claude's anti-abuse systems.

**Example:**
```bash
curl -X POST http://localhost:8080/api/config/strategy \
  -H "Content-Type: application/json" \
  -d '{"strategy": "session"}'
```

#### GET /api/strategies

List all available load balancing strategies.

**Response:**
```json
["session"]
```

**Example:**
```bash
curl http://localhost:8080/api/strategies
```

#### GET /api/config/provider-model-defaults

Get the editable override layer sitting between account model mappings and each provider's compiled default model map (see [configuration.md](configuration.md#editable-provider-model-defaults)). Only providers enabled via `CCFLARE_MODEL_DEFAULTS_PROVIDERS` (default: `codex` only) are listed.

**Response:**
```json
{
  "providers": [
    {
      "provider": "codex",
      "fields": [
        {
          "family": "opus",
          "factory": "gpt-5.3-codex",
          "override": null,
          "effective": "gpt-5.3-codex"
        }
      ]
    }
  ]
}
```

`factory` is the compiled default (`null` if nothing has been discovered yet for a provider that derives its map from a live account listing, e.g. Codex). `override` is the operator-set value, if any. `effective` is what's actually applied (`override` when set, otherwise `factory`).

**Example:**
```bash
curl http://localhost:8080/api/config/provider-model-defaults
```

#### POST /api/config/provider-model-defaults

Set or clear model-default overrides. Overrides are merged per family — updating `codex.opus` doesn't clear `codex.haiku`. Sending an empty string for `model` removes that family's override.

**Request:**
```json
{
  "overrides": [
    { "provider": "codex", "family": "opus", "model": "gpt-5.3-codex" },
    { "provider": "codex", "family": "haiku", "model": "" }
  ]
}
```

**Response:** Same shape as `GET /api/config/provider-model-defaults`, reflecting the change immediately (no restart required).

**Example:**
```bash
curl -X POST http://localhost:8080/api/config/provider-model-defaults \
  -H "Content-Type: application/json" \
  -d '{"overrides": [{"provider": "codex", "family": "opus", "model": "gpt-5.3-codex"}]}'
```

#### GET /api/config/reasoning-efforts

Get the operator reasoning-effort capability map: the levels each model is declared to support, used to clamp a client-supplied `output_config.effort` / `reasoning_effort` instead of returning `400`. See [configuration.md](configuration.md#reasoning-effort).

**Response:**
```json
{
  "success": true,
  "data": {
    "overrides": {
      "grok-4.7-build-fast": ["low", "medium", "high", "xhigh"]
    },
    "source": "file",
    "envVarSet": false
  }
}
```

`overrides` is the effective map. `source` is `"env"` when `CCFLARE_REASONING_EFFORTS` supplies it, `"file"` when the `reasoning_efforts` config field does, and `"default"` when neither does. `envVarSet` reports whether `CCFLARE_REASONING_EFFORTS` is set to a non-blank value.

**Example:**
```bash
curl http://localhost:8080/api/config/reasoning-efforts
```

#### POST /api/config/reasoning-efforts

Replace the whole map. Unlike the provider model defaults endpoint this is not a merge: models omitted from the payload lose their entry, and `{}` clears the map. Every level must be one of `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; an unknown level, a non-array entry, or a missing `overrides` object returns `400`.

**Request:**
```json
{
  "overrides": {
    "grok-4.7-build-fast": ["low", "medium", "high", "xhigh"],
    "deepseek-v4.1-flash": ["low", "high", "max"]
  }
}
```

**Response:** Same shape as `GET /api/config/reasoning-efforts`, with `source: "file"`. The change takes effect immediately — no restart required.

If `CCFLARE_REASONING_EFFORTS` is set to a non-blank value the endpoint returns `409 Conflict` and writes nothing: the env var outranks the config file, so the edit would silently have no effect. Update or unset the env var (which needs a restart) instead.

**Example:**
```bash
curl -X POST http://localhost:8080/api/config/reasoning-efforts \
  -H "Content-Type: application/json" \
  -d '{"overrides": {"grok-4.7-build-fast": ["low", "medium", "high", "xhigh"]}}'
```

#### GET /api/config/combos-enabled

Whether saved combos take part in routing. Config-file-only setting, no environment variable — see [FEATURE_COMBOS.md](../FEATURE_COMBOS.md).

**Response:**
```json
{ "enabled": false, "source": "default" }
```

`source` is `"file"` when the config file has a stored value, `"default"` otherwise.

**Example:**
```bash
curl http://localhost:8080/api/config/combos-enabled
```

#### POST /api/config/combos-enabled

Enable or disable combo routing. Saved combos are never deleted by turning this off — they just stop being consulted during account selection.

**Request:**
```json
{ "enabled": true }
```

**Response:**
```json
{ "success": true, "enabled": true, "source": "file", "effective": true }
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/config/combos-enabled \
  -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

#### GET /api/config/force-account-model

Whether the model a client asks for must be the model that is sent — no combo slot, no account model mapping, no provider default map. Config-file-only setting, no environment variable, off by default — see [Force Account Model](configuration.md#force-account-model) in configuration.md.

**Response:**
```json
{ "enabled": false, "source": "default" }
```

**Example:**
```bash
curl http://localhost:8080/api/config/force-account-model
```

#### POST /api/config/force-account-model

Enable or disable forced account model. Takes effect immediately, no restart required.

**Request:**
```json
{ "enabled": true }
```

**Response:**
```json
{ "success": true, "enabled": true, "source": "file", "effective": true }
```

With this on, a request whose model can't be served as-written by any account gets a `503`:
```json
{
  "type": "error",
  "error": {
    "type": "service_unavailable_error",
    "message": "No available account can serve \"claude-opus-4-20250514\", and forcing the account model is enabled so no substitute was used.",
    "code": "force_account_model_no_account",
    "model": "claude-opus-4-20250514"
  }
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/config/force-account-model \
  -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

#### GET /api/config/use-extra-usage

Whether an account whose plan window is spent stays in rotation while its provider reports billed capacity beyond the plan (Codex credits, Anthropic extra usage). Config-file setting, off by default; `CCFLARE_USE_EXTRA_USAGE` can only seed it once — see [Use Extra Usage](configuration.md#use-extra-usage) in configuration.md.

**Response:**
```json
{ "enabled": false, "source": "default" }
```

**Example:**
```bash
curl http://localhost:8080/api/config/use-extra-usage
```

#### POST /api/config/use-extra-usage

Enable or disable serving on extra usage. Takes effect immediately, no restart required.

**Request:**
```json
{ "enabled": true }
```

**Response:**
```json
{ "success": true, "enabled": true, "source": "file", "effective": true }
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/config/use-extra-usage \
  -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

---

### Analytics

#### GET /api/analytics

Get detailed analytics data. The same time range parameters apply to `GET /api/insights/cache`, `GET /api/insights/context`, `GET /api/insights/anomalies` and `GET /api/usage-history`. Usage history also requires an `account` ID.

**Query Parameters:**
- `range` - Choose `1h`, `6h`, `24h`, `7d`, `30d`, `this_month`, `last_month` or `custom`. Missing or unknown values default to `24h`.
  - `this_month` runs from midnight on the first of the month until now. `last_month` covers the previous full calendar month. Both use `Europe/Dublin`.
  - `custom` requires ISO 8601 timestamps `from` and `to` between `2000-01-01T00:00:00Z` and `2100-01-01T00:00:00Z`. `from` must precede `to` by at most 400 days. Invalid custom ranges return HTTP 400.
  - Calendar and custom ranges include the start and exclude the end.
- `accounts` - Filter by account names (comma-separated list)
- `models` - Filter by model names (comma-separated list)
- `apiKeys` - Filter by API key names (comma-separated list)
- `status` - Filter by request status: `all`, `success`, `error` (default: `all`)
- `mode` - Display mode: `normal`, `cumulative` (default: `normal`). Cumulative mode shows running totals over time
- `modelBreakdown` - Include per-model time series data: `true`, `false` (default: `false`)

**Response:**
```json
{
  "meta": {
    "range": "24h",
    "bucket": "1h",
    "cumulative": false
  },
  "totals": {
    "requests": 5000,
    "successRate": 98.5,
    "activeAccounts": 4,
    "avgResponseTime": 1250.5,
    "totalTokens": 1500000,
    "totalCostUsd": 125.50,
    "avgTokensPerSecond": null
  },
  "timeSeries": [
    {
      "ts": 1734430800000,
      "requests": 100,
      "tokens": 15000,
      "costUsd": 1.25,
      "successRate": 98,
      "errorRate": 2,
      "cacheHitRate": 15,
      "avgResponseTime": 1200,
      "avgTokensPerSecond": null
    }
  ],
  "tokenBreakdown": {
    "inputTokens": 500000,
    "cacheReadInputTokens": 100000,
    "cacheCreationInputTokens": 50000,
    "outputTokens": 850000
  },
  "modelDistribution": [
    {"model": "claude-3-opus-20240229", "count": 3000}
  ],
  "accountPerformance": [
    {"name": "account1", "requests": 2500, "successRate": 99}
  ],
  "apiKeyPerformance": [
    {"id": "key-123", "name": "Production App", "requests": 1500, "successRate": 99.5}
  ],
  "costByModel": [
    {"model": "claude-3-opus-20240229", "costUsd": 100.50, "requests": 3000, "totalTokens": 1200000}
  ],
  "modelPerformance": [
    {
      "model": "claude-3-opus-20240229",
      "avgResponseTime": 1300,
      "p95ResponseTime": 2500,
      "errorRate": 1.5,
      "avgTokensPerSecond": null,
      "minTokensPerSecond": null,
      "maxTokensPerSecond": null
    }
  ]
}
```

**Examples:**
```bash
# Basic analytics for last 7 days
curl "http://localhost:8080/api/analytics?range=7d"

# Analytics for one UTC day
curl "http://localhost:8080/api/analytics?range=custom&from=2026-03-01T00:00:00Z&to=2026-03-02T00:00:00Z"

# Analytics filtered by specific accounts
curl "http://localhost:8080/api/analytics?range=24h&accounts=account1,account2"

# Analytics for specific models with success status only
curl "http://localhost:8080/api/analytics?range=24h&models=claude-3-opus-20240229,claude-3-sonnet-20240229&status=success"

# Analytics filtered by API keys
curl "http://localhost:8080/api/analytics?range=24h&apiKeys=Production%20App,Development%20App"

# Combined filters (accounts, models, API keys, and status)
curl "http://localhost:8080/api/analytics?range=7d&accounts=premium1,premium2&models=claude-3-opus-20240229&apiKeys=Production%20App&status=error"
```

---

### Agent Management

#### GET /api/agents

List all available agents with their preferences.

**Response:**
```json
{
  "agents": [
    {
      "id": "agent-uuid",
      "name": "code-reviewer",
      "description": "Reviews code for quality and best practices",
      "model": "claude-3-5-sonnet-20241022",
      "source": "global",
      "workspace": null
    }
  ],
  "globalAgents": [...],
  "workspaceAgents": [...],
  "workspaces": [
    {
      "name": "my-workspace",
      "path": "/path/to/workspace"
    }
  ]
}
```

**Example:**
```bash
curl http://localhost:8080/api/agents
```

#### POST /api/agents/:agentId/preference

Update model preference for a specific agent.

**Request:**
```json
{
  "model": "claude-3-5-sonnet-20241022"
}
```

**Response:**
```json
{
  "success": true,
  "agentId": "agent-uuid",
  "model": "claude-3-5-sonnet-20241022"
}
```

**Example:**
```bash
curl -X POST http://localhost:8080/api/agents/agent-uuid/preference \
  -H "Content-Type: application/json" \
  -d '{"model": "claude-3-5-sonnet-20241022"}'
```

#### DELETE /api/agents/:agentId/preference

Remove an agent's model preference, reverting it to its default (the agent's frontmatter model, or the session model if it has none).

**Response:**
```json
{
  "success": true,
  "agentId": "agent-uuid",
  "deleted": true
}
```

**Example:**
```bash
curl -X DELETE http://localhost:8080/api/agents/agent-uuid/preference
```

#### PATCH /api/agents/:agentId

Update an agent's configuration. Changes are written to the agent's `.md` file.

**Request:** (all fields optional)
```json
{
  "description": "Reviews code for quality and best practices",
  "model": "claude-3-5-sonnet-20241022",
  "tools": ["Read", "Edit"],
  "color": "blue",
  "systemPrompt": "You are a code reviewer...",
  "mode": "edit"
}
```

`model` accepts a valid model id, `null`, or the string `"inherit"` (case-insensitive); the latter two remove the `model:` key from the agent file so it inherits the session model. **Side effect:** including `model` in the request body at all — even to set it to `null` — clears the agent's runtime model preference (see `POST`/`DELETE /api/agents/:agentId/preference` above), so the two override mechanisms don't end up conflicting.

**Response:**
```json
{
  "success": true,
  "agent": { ... }
}
```

**Example:**
```bash
curl -X PATCH http://localhost:8080/api/agents/agent-uuid \
  -H "Content-Type: application/json" \
  -d '{"model": null}'
```

#### GET /api/workspaces

List all available workspaces with agent counts.

**Response:**
```json
{
  "workspaces": [
    {
      "name": "my-workspace",
      "path": "/path/to/workspace",
      "agentCount": 5
    }
  ]
}
```

**Example:**
```bash
curl http://localhost:8080/api/workspaces
```

---

### Model Catalog

#### GET /api/models

Return the cached Anthropic model catalog used to populate model dropdowns (dashboard agent/default-model selects). Returns the live catalog if a successful fetch has occurred (scheduled refresh, manual refresh, or passive capture from a proxied `GET /v1/models`); otherwise the bundled static fallback shipped with better-ccflare.

**Response:**
```json
{
  "models": [
    { "id": "claude-sonnet-5", "displayName": "Claude Sonnet 5", "createdAt": "2026-01-15T00:00:00Z" }
  ],
  "fetchedAt": 1751270400000,
  "source": "live"
}
```

`source` is `"live"` when the catalog came from a real Anthropic response, or `"fallback"` when no live fetch has ever succeeded and the bundled model list is being served instead (`fetchedAt` is then the bundled list's snapshot date, not the current time — see [Model Catalog](configuration.md#model-catalog) in the configuration guide).

**Example:**
```bash
curl http://localhost:8080/api/models
```

**Query params (per-provider model picker):**

Pass `?provider=<name>` to list models for a non-Anthropic provider instead — this backs the combo slot and account-mapping model pickers in the dashboard. Each entry carries a `source` describing how ccflare knows about it:

| `source` | Meaning |
|----------|---------|
| `builtin` | ccflare's own provider adapter knows this model id |
| `catalog` | The live Anthropic `/v1/models` listing (Anthropic providers only) |
| `reference` | Listed in the public [models.dev](https://models.dev) catalogue — proves the model exists at the vendor, **not** that the account's plan can call it |
| `account` | Read live from this specific account's own model listing — the only source that reflects real entitlement |

Add `&accountId=<id>` for providers that support per-account live discovery — currently **Codex** (`chatgpt.com/backend-api/codex/models`) and **openai-compatible** (the account's configured endpoint). When the account can't read its own listing, Codex falls back to another account of the same provider and marks the response `"source": "shared"` with a `warning` explaining the listing may not reflect this account's plan. For every other provider, the response is the union of ccflare's builtin model list and the models.dev reference catalogue (deduplicated by id, `builtin` winning), degrading to `source: "unavailable"` with a `warning` if the catalogue can't be reached — this endpoint never fails the request outright.

**Example:**
```bash
curl "http://localhost:8080/api/models?provider=openai-compatible&accountId=acc_123"
```

#### POST /api/models/refresh

Force an immediate live model catalog refresh, bypassing the scheduled interval. Prefers a console/API-key account but falls back to an OAuth account if `BETTER_CCFLARE_MODELS_OAUTH_REFRESH` (or the equivalent config toggle) is enabled. Never throws — always returns `200` with the outcome, even on failure (e.g. no eligible account, network error).

**Response:**
```json
{
  "success": true,
  "catalog": {
    "models": [ ... ],
    "fetchedAt": 1751270400000,
    "source": "live"
  }
}
```

On failure, `success` is `false` and an `error` field describes the reason; `catalog` still reflects the current (unchanged) cached catalog.

**Example:**
```bash
curl -X POST http://localhost:8080/api/models/refresh
```

#### GET /api/model-prices

List the price catalogue requests are costed with (admin only, like `/api/models`). See [cost-tracking.md](cost-tracking.md#model-prices).

**Response:**
```json
{
  "currency": "USD",
  "unit": "per_million_tokens",
  "models": [
    {
      "id": "claude-sonnet-4-5",
      "name": "Claude Sonnet 4.5",
      "provider": "anthropic",
      "family": "sonnet",
      "rates": { "input": 3, "output": 15, "cacheRead": 0.3, "cacheWrite": 3.75 }
    }
  ]
}
```

`rates` is `null` when the price is unknown.

**Example:**
```bash
curl http://localhost:8080/api/model-prices
```

---

### Logs

#### GET /api/logs/stream

Stream real-time logs via Server-Sent Events (SSE).

**Response:** SSE stream with log events

**Example:**
```bash
curl -N http://localhost:8080/api/logs/stream
```

#### GET /api/logs/history

Get historical logs.

**Response:**
```json
[
  {
    "timestamp": "2024-12-17T10:30:45.123Z",
    "level": "info",
    "component": "proxy",
    "message": "Request completed",
    "metadata": {...}
  }
]
```

**Example:**
```bash
curl http://localhost:8080/api/logs/history
```

### Web Search

Serving Claude Code's `web_search` helper request through your own search
providers. For how detection, fallback and the synthesised response work, see
[Web Search](./web-search.md).

#### GET /api/web-search/settings

Read the web-search settings.

**Response:**
```json
{
  "success": true,
  "data": {
    "enabled": false,
    "maxResultChars": 4000,
    "bypassHeader": true
  }
}
```

- `enabled` — master switch; off forwards the helper request upstream untouched.
- `maxResultChars` — cap on the result digest returned to the model (500–100000).
- `bypassHeader` — whether `x-better-ccflare-web-tools: off` opts a request out.

**Example:**
```bash
curl http://localhost:8080/api/web-search/settings
```

#### PATCH /api/web-search/settings

Update any subset of the settings above. At least one of `enabled`,
`maxResultChars`, `bypassHeader` is required. `maxResultChars` must be a
positive integer — values outside 500–100000 are clamped. Applied at runtime;
no restart. Responds with the full settings object, same shape as `GET`.

**Example:**
```bash
curl -X PATCH http://localhost:8080/api/web-search/settings \
  -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

#### GET /api/search-providers

List configured search providers in priority order. API keys are returned
masked (`apiKeyMasked`, e.g. `****abcd`).

**Response:**
```json
{
  "success": true,
  "count": 1,
  "data": [
    {
      "id": "sp_…",
      "provider": "tavily",
      "label": "tavily-main",
      "apiKeyMasked": "****abcd",
      "priority": 0,
      "enabled": true,
      "maxResults": 10,
      "extraConfig": { "topic": "general" },
      "status": "ok",
      "statusMessage": null,
      "statusCheckedAt": 1762166400000,
      "cooldownUntil": null,
      "createdAt": 1762000000000,
      "updatedAt": 1762100000000
    }
  ]
}
```

**Example:**
```bash
curl http://localhost:8080/api/search-providers
```

#### POST /api/search-providers

Create a provider. Responds `201` with `{ "success": true, "data": <provider> }`.

**Body:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `provider` | string | yes | Catalog id: `tavily`, `exa`, `parallel`, `deepseek`, `serper`, `brave`, `tinyfish`, `firecrawl`, `keenable`, `nimble`, `linkup`, `searchapi`, `perplexity` |
| `label` | string | yes | Unique name, at most 64 characters (`409` on collision) |
| `apiKey` | string | for keyed providers | Required unless the catalog entry has `requiresKey: false` |
| `priority` | integer | no | 0–1000, lower tried first (default 0) |
| `enabled` | boolean | no | Default `true` |
| `maxResults` | integer | no | 1–50 (default 10) — caps results per search |
| `extraConfig` | object | no | Provider-specific fields; see `GET /api/search-providers/meta` |

**Example:**
```bash
curl -X POST http://localhost:8080/api/search-providers \
  -H "Content-Type: application/json" \
  -d '{"provider":"tavily","label":"tavily-main","apiKey":"tvly-…","priority":0}'
```

#### GET /api/search-providers/meta

The provider catalog the dashboard renders: for each id, its label, docs URL,
`requiresKey`, `implemented`, and the `extraConfigFields` (key, label, type,
options, placeholder, default, description).

**Example:**
```bash
curl http://localhost:8080/api/search-providers/meta
```

#### GET /api/search-providers/:id

Read one provider (masked key).

#### PATCH /api/search-providers/:id

Update a provider. `provider` cannot be changed — an unchanged value is accepted
and ignored, a different one is a `400`. Omit `apiKey` to keep the stored key;
pass an empty string to clear it (rejected while the provider requires a key).
Any other field from the create body may be patched, including `priority`.

**Example:**
```bash
curl -X PATCH http://localhost:8080/api/search-providers/sp_… \
  -H "Content-Type: application/json" \
  -d '{"enabled": false}'
```

#### DELETE /api/search-providers/:id

Delete a provider. Nothing references it: past traces keep `providerKind` but
their `providerId` no longer resolves to a row.

**Example:**
```bash
curl -X DELETE http://localhost:8080/api/search-providers/sp_…
```

#### POST /api/search-providers/:id/test

Run one real, minimal search (`better-ccflare connectivity test`) against the
stored key. Does not affect the provider's health status. Unimplemented
providers return `ok: false` with `error: "provider not implemented yet"`.

**Response:**
```json
{ "success": true, "data": { "ok": true, "latencyMs": 312 } }
```

On failure `data` carries `ok: false` and an `error` string (the request itself
is still `200`).

**Example:**
```bash
curl -X POST http://localhost:8080/api/search-providers/sp_…/test
```

#### POST /api/search-providers/:id/reorder

Set the provider's priority (position in the fallback chain).

**Body:** `{ "priority": 2 }` — integer 0–1000.

**Example:**
```bash
curl -X POST http://localhost:8080/api/search-providers/sp_…/reorder \
  -H "Content-Type: application/json" \
  -d '{"priority": 2}'
```

#### GET /api/web-tool-calls

List recent search traces, newest first.

**Query parameters:**

| Parameter | Description |
|-----------|-------------|
| `limit` | 1–200, default 50 |
| `status` | `ok`, `error`, or `fallthrough` (unknown values are a `400`) |
| `providerKind` | Filter by provider kind, e.g. `tavily` |
| `since` | Epoch ms, epoch seconds (below 1e12), or an ISO-8601 date |

**Response:**
```json
{
  "success": true,
  "count": 1,
  "data": [
    {
      "id": "wtc_…",
      "timestamp": 1762166400000,
      "tool": "web_search",
      "providerId": "sp_…",
      "providerKind": "tavily",
      "accountId": null,
      "project": "my-project",
      "queryText": "typescript 5.9 release notes",
      "queryChars": 30,
      "resultCount": 8,
      "latencyMs": 412,
      "status": "ok",
      "errorCode": null,
      "estimatedCostUsd": null
    }
  ]
}
```

**Example:**
```bash
curl "http://localhost:8080/api/web-tool-calls?status=error&limit=20"
```

#### GET /api/web-tool-calls/summary

Per-`(providerKind, status)` counts over a time window — how many searches each
provider served, failed, or missed.

**Query parameters:** `hours` — 1–8760, default 24.

**Response:**
```json
{
  "success": true,
  "data": [
    {
      "providerKind": "tavily",
      "status": "ok",
      "callCount": 42,
      "totalLatencyMs": 17304,
      "avgLatencyMs": 412,
      "totalResults": 336
    }
  ]
}
```

**Example:**
```bash
curl "http://localhost:8080/api/web-tool-calls/summary?hours=168"
```

---

## Error Handling

All API errors follow a consistent format:

```json
{
  "error": "Error message",
  "details": {
    // Optional additional error details
  }
}
```

### Common Status Codes

- **200 OK** - Request successful
- **400 Bad Request** - Invalid request parameters
- **404 Not Found** - Resource not found
- **429 Too Many Requests** - Rate limited
- **500 Internal Server Error** - Server error
- **502 Bad Gateway** - Upstream provider error
- **503 Service Unavailable** - All accounts failed

### Rate Limiting

When an account hits rate limits, better-ccflare automatically fails over to the next available account. If all accounts are rate limited, a 503 error is returned.

Rate limit information is included in account responses:
- `rateLimitStatus` - Current status (e.g., "allowed", "allowed_warning", "rate_limited")
- `rateLimitReset` - When the rate limit resets
- `rateLimitRemaining` - Remaining requests (if available)

---

## Streaming Responses

The proxy endpoints support streaming responses for compatible Claude API calls. When making a streaming request:

1. Include `"stream": true` in your request body
2. The response will be `Content-Type: text/event-stream`
3. Each chunk is delivered as a Server-Sent Event

**Streaming Response Capture:**
better-ccflare automatically captures streaming response bodies for analytics and debugging purposes:
- Captured data is limited to `CF_STREAM_BODY_MAX_BYTES` (default: 256KB)
- The capture process doesn't interfere with the client's stream
- Captured bodies are stored base64-encoded in the request history
- If the response exceeds the size limit, it's marked as truncated in metadata

**Example:**
```bash
curl -X POST http://localhost:8080/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-3-opus-20240229",
    "messages": [{"role": "user", "content": "Write a poem"}],
    "max_tokens": 100,
    "stream": true
  }'
```

---

## Dashboard

A web dashboard is available at:

```
http://localhost:8080/dashboard
http://localhost:8080/          # Redirects to /dashboard
```

The dashboard provides a visual interface for:
- Monitoring account status and usage
- Viewing real-time analytics
- Managing configuration
- Examining request history

---

## Configuration

### Environment Variables

better-ccflare can be configured using the following environment variables:

- `PORT` - Server port (default: 8080)
- `LB_STRATEGY` - Load balancing strategy (default: session)
- `SESSION_DURATION_MS` - Session duration in milliseconds (default: 18000000 / 5 hours)
- `CLIENT_ID` - OAuth client ID for Anthropic authentication (default: 9d1c250a-e61b-44d9-88ed-5944d1962f5e)
- `CF_STREAM_BODY_MAX_BYTES` - Maximum bytes to capture from streaming responses (default: 262144 / 256KB)
- `RETRY_ATTEMPTS` - Number of retry attempts for failed requests (default: 3)
- `RETRY_DELAY_MS` - Initial delay between retries in milliseconds (default: 1000)
- `RETRY_BACKOFF` - Exponential backoff multiplier for retries (default: 2)
- `BETTER_CCFLARE_MODELS_REFRESH_HOURS` - Hours between scheduled model catalog refreshes, 0 disables scheduled refresh (default: 168 / 7 days). See [Model Catalog](configuration.md#model-catalog).
- `BETTER_CCFLARE_MODELS_OFFLINE` - Disable scheduled/manual model catalog refresh and passive `/v1/models` capture (default: unset)
- `BETTER_CCFLARE_MODELS_CACHE_DIR` - Directory for the persisted model catalog cache file (default: platform config dir)
- `BETTER_CCFLARE_MODELS_OAUTH_REFRESH` - Allow OAuth accounts as a fallback source for manual model catalog refreshes (default: unset / console-only)

### Configuration File

In addition to environment variables, better-ccflare supports configuration through a JSON file. The config file location varies by platform:
- macOS: `~/Library/Application Support/better-ccflare/config.json`
- Linux: `~/.config/better-ccflare/config.json`
- Windows: `%APPDATA%\better-ccflare\config.json`

**Supported Configuration Keys:**
```json
{
  "lb_strategy": "session",
  "client_id": "your-oauth-client-id",
  "retry_attempts": 3,
  "retry_delay_ms": 1000,
  "retry_backoff": 2,
  "session_duration_ms": 18000000,
  "port": 8080,
  "stream_body_max_bytes": 262144
}
```

**Note:** Environment variables take precedence over config file settings.

### Load Balancing Strategies

The following strategy is available:
- `session` - Session-based routing that maintains 5-hour sessions with individual accounts

**⚠️ WARNING:** Only use the session strategy. Other strategies can trigger Claude's anti-abuse systems and result in account bans.

## Notes

1. **No Authentication**: The API endpoints do not require authentication. better-ccflare manages the OAuth tokens internally for proxying to Claude.

2. **Automatic Failover**: When a request fails or an account is rate limited, better-ccflare automatically tries the next available account. If no accounts are available, requests are forwarded without authentication as a fallback.

3. **Token Refresh**: Access tokens are automatically refreshed when they expire.

4. **Request Logging**: All requests are logged with detailed metrics including tokens used, cost, and response times. Database writes are performed asynchronously to avoid blocking request processing.

5. **Account Priority System**: Accounts can have different priority values (0-100) which determine their order in load balancing.

6. **Session Affinity**: The "session" strategy maintains sticky sessions for consistent routing within a time window.

7. **Rate Limit Tracking**: Rate limit information is automatically extracted from responses and stored for each account, including reset times and remaining requests.

8. **Provider Filtering**: Accounts are automatically filtered by provider when selecting for requests, ensuring compatibility.

---
