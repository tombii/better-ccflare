import {
	authFailureEvents,
	CLAUDE_MODEL_IDS,
	clearProbeBackoff,
	getClientVersion,
	isUsageExhausted,
	PROBE_BACKOFF_PENALTY_THRESHOLD_MS,
	registerHeartbeat,
	requestEvents,
	setProbeBackoff,
} from "@better-ccflare/core";
import type { BunSqlAdapter } from "@better-ccflare/database";
import { Logger } from "@better-ccflare/logger";
import {
	fetchUsageData,
	getProvider,
	getRepresentativeUsageSnapshotForProvider,
	usageCache,
} from "@better-ccflare/providers";
import type { Account } from "@better-ccflare/types";
import {
	AUTO_REFRESH_PROMPTS,
	claimAutoRefreshPrompt,
	releaseAutoRefreshPrompt,
} from "./auto-refresh-prompt-pool";
import {
	hasChineseHolidayCalendar,
	refreshChineseHolidays,
} from "./chinese-holidays";
import { TOKEN_SAFETY_WINDOW_MS } from "./constants";
import {
	extractAuthFailureReason,
	getValidAccessToken,
	INTERNAL_PROBE_SECRET_HEADER,
	LOCAL_REFUSAL_ERROR_TYPES,
} from "./handlers";
import {
	flushPendingRotation,
	getPendingRotation,
	recordPendingRotation,
} from "./handlers/pending-rotation-registry";
import { PEAK_HOUR_CHECKS } from "./peak-hours";
import type { ProxyContext } from "./proxy";
import {
	getTokenHarborPeakListing,
	isTokenHarborAccount,
	LEGACY_TOKENHARBOR_PROVIDER,
	TOKENHARBOR_PROVIDER,
} from "./tokenharbor-peak";

const log = new Logger("AutoRefreshScheduler");

/**
 * Stands in for "this window's reset is unknown" as a key in
 * {@link AutoRefreshScheduler.usageExhaustedAnnouncedFor}. Epoch zero can never
 * be a real key there: isUsageExhausted only treats a window as exhausted when
 * its reset is unknown or still in the future.
 */
const UNKNOWN_USAGE_RESET = 0;

/**
 * Whether a failed probe's response is better-ccflare's own refusal rather
 * than something an upstream provider sent. Only our refusal may be exempted
 * from the consecutive-failure accounting, so both the status and the body
 * shape have to match: we refuse with 503, plus an opt-in 429 for genuine pool
 * exhaustion (CCFLARE_POOL_EXHAUSTED_STATUS=429). A 503 is ours only when its
 * `error.type` is in {@link LOCAL_REFUSAL_ERROR_TYPES}; a 429 is ours only when
 * its `error.code` is `pool_exhausted`, because upstream also sends
 * `rate_limit_error` and the type alone cannot tell them apart. A body we
 * cannot parse is treated as upstream's — failing closed costs at most one
 * counted failure, while failing open would let a genuinely broken endpoint on
 * a benched account escape the pause threshold forever.
 */
function isLocalRefusal(status: number, body: string | null): boolean {
	if ((status !== 503 && status !== 429) || !body) return false;
	try {
		const parsed = JSON.parse(body) as {
			type?: unknown;
			error?: { type?: unknown; code?: unknown };
		};
		if (parsed?.type !== "error") return false;
		if (status === 429) return parsed.error?.code === "pool_exhausted";
		return (
			typeof parsed.error?.type === "string" &&
			LOCAL_REFUSAL_ERROR_TYPES.has(parsed.error.type)
		);
	} catch {
		return false;
	}
}

const HOLIDAY_REFRESH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const HOLIDAY_RETRY_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Auto-refresh scheduler that monitors accounts with auto-refresh enabled
 * and sends dummy messages when their usage window resets
 */
export class AutoRefreshScheduler {
	private db: BunSqlAdapter;
	private proxyContext: ProxyContext;
	private unregisterInterval: (() => void) | null = null;
	private checkInterval = 60000; // Check every minute
	// Last Chinese holiday feed refresh attempt (DeepSeek peak-hours exemption)
	private lastHolidayRefreshAt = 0;
	private holidayRefresh: Promise<unknown> | null = null;
	// In-flight TokenHarbor listing refresh, so ticks don't stack them
	private tokenHarborPeakRefresh: Promise<void> | null = null;
	// Track the rate_limit_reset timestamp for each account when we last refreshed it
	// This allows us to detect when a new window has started (different rate_limit_reset)
	private lastRefreshResetTime: Map<string, number> = new Map();
	// For probes that came back without a reset header: the rate_limit_reset the
	// account had at probe time, and when the probe ran. Lets shouldRefreshAccount
	// suppress re-probes while that value is unchanged, which the reset-window
	// checks below cannot do on their own.
	private lastRefreshWithoutReset: Map<
		string,
		{ resetAt: number | null; at: number }
	> = new Map();
	// Prevent concurrent refresh operations using a Promise-based mutex
	private refreshMutex: Promise<void> | null = null;
	private refreshMutexResolver: (() => void) | null = null;
	// Track consecutive failure counts for accounts to identify consistently failing ones
	private consecutiveFailures: Map<string, number> = new Map();
	// Threshold for marking an account as needing re-authentication
	private readonly FAILURE_THRESHOLD = 5;
	// Timestamp (ms) of the last probe sent to a failure_threshold-paused account.
	// Re-probing is throttled to once per FAILURE_PROBE_COOLDOWN_MS so a genuinely
	// dead endpoint isn't hit every 60s (#199), while still letting the account
	// self-recover automatically instead of getting stuck in API ERROR (#262).
	private lastFailureProbeAt: Map<string, number> = new Map();
	private readonly FAILURE_PROBE_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
	// Escalating backoff for a probe that failed in a way this scheduler
	// deliberately does not count toward FAILURE_THRESHOLD: a 529 overload, or a
	// network error that never produced a response. Those outcomes never pause
	// the account, so on their own they leave it eligible again on the very next
	// 60s tick, for as long as the condition lasts. That matters beyond the
	// wasted request: every probe spends a prompt from the pool shared by all
	// accounts, and a prompt that has been sent cannot be handed back — so an
	// account stuck in a 529 loop would drain the whole pool in a little over
	// eight hours and stop every other account from refreshing.
	//
	// A ladder rather than one flat wait, because the two ends want opposite
	// things. A single blip should cost a minute, not ten — the account is
	// probably fine and the next window rollover should be caught quickly. An
	// account that has been failing all day should be asked twice a day, not six
	// times an hour. Consecutive failures climb one rung and then stay on the
	// last one; the first successful probe drops back to the bottom.
	private readonly UNCOUNTED_FAILURE_BACKOFF_MS: readonly number[] = [
		60 * 1000, // 1 minute
		5 * 60 * 1000, // 5 minutes
		10 * 60 * 1000, // 10 minutes
		30 * 60 * 1000, // 30 minutes
		60 * 60 * 1000, // 1 hour
		6 * 60 * 60 * 1000, // 6 hours
		12 * 60 * 60 * 1000, // 12 hours
	];
	// When the last uncounted failure happened, and how many in a row. Separate
	// from lastFailureProbeAt on purpose: that map answers "when did we last poke
	// this dead-paused account", this one answers "how long has this account been
	// failing in a way nothing else reacts to", which applies to healthy,
	// unpaused accounts too.
	private uncountedProbeFailures: Map<string, { at: number; streak: number }> =
		new Map();
	// The release time already reported for an exhausted prompt pool. While the
	// pool stays dry that time does not move, so comparing against it turns the
	// per-minute retry into one log line per episode.
	private promptPoolExhaustedReportedFor: number | null = null;
	// accountId -> the usage-window reset already announced as exhausted. A spent
	// weekly window lasts up to seven days, which is ten thousand ticks; without
	// this the skip would print the same line for every one of them. Keyed by the
	// reset so a NEW exhausted window is still announced. A reset that is not
	// known reads as UNKNOWN_USAGE_RESET, which cannot collide with a real one:
	// isUsageExhausted only passes a reset that is still in the future.
	private usageExhaustedAnnouncedFor: Map<string, number> = new Map();

	constructor(db: BunSqlAdapter, proxyContext: ProxyContext) {
		this.db = db;
		this.proxyContext = proxyContext;
	}

	/**
	 * Start the auto-refresh scheduler
	 */
	start(): void {
		if (this.unregisterInterval) {
			log.warn("Auto-refresh scheduler already running");
			return;
		}

		log.info("Starting auto-refresh scheduler");
		this.unregisterInterval = registerHeartbeat({
			id: "auto-refresh-scheduler",
			callback: () => this.checkAndRefresh(),
			seconds: Math.floor(this.checkInterval / 1000),
			description: "Auto-refresh scheduler for account usage windows",
		});

		// Run immediately on start
		this.checkAndRefresh();
	}

	/**
	 * Stop the auto-refresh scheduler
	 */
	stop(): void {
		if (this.unregisterInterval) {
			this.unregisterInterval();
			this.unregisterInterval = null;
			log.info("Auto-refresh scheduler stopped");
		}
		// Clear the tracking maps to free memory
		this.lastRefreshResetTime.clear();
		this.consecutiveFailures.clear();
		this.lastFailureProbeAt.clear();
		for (const accountId of this.uncountedProbeFailures.keys()) {
			clearProbeBackoff(accountId);
		}
		this.uncountedProbeFailures.clear();
		this.usageExhaustedAnnouncedFor.clear();
		this.promptPoolExhaustedReportedFor = null;
	}

	/**
	 * Report a dry prompt pool once per episode rather than once per minute.
	 *
	 * Reaching this means 500 probes went out inside 24 hours, which no healthy
	 * install does — so it is written as the alarm it is, and it names the moment
	 * the first prompt is free again so the wait is a fact rather than a guess.
	 */
	private notePromptPoolExhausted(retryAt: number, accountName: string): void {
		const at = new Date(retryAt).toISOString();
		if (this.promptPoolExhaustedReportedFor === retryAt) {
			log.debug(
				`Auto-refresh still holding off on ${accountName} until ${at} — every probe prompt is on cooldown`,
			);
			return;
		}
		this.promptPoolExhaustedReportedFor = retryAt;
		log.warn(
			`Auto-refresh is sending nothing for ${accountName}: all ${AUTO_REFRESH_PROMPTS.length} probe prompts are inside their 24h cooldown, which takes ${AUTO_REFRESH_PROMPTS.length} refreshes in a day and should not happen. The first prompt frees up at ${at}.`,
		);
	}

	/**
	 * Check for accounts that need auto-refresh and send dummy messages
	 */
	private async checkAndRefresh(): Promise<void> {
		// Use a mutex to prevent concurrent refresh operations
		if (this.refreshMutex) {
			log.debug(
				"Auto-refresh check skipped - previous check still in progress",
			);
			return;
		}

		// Create a new mutex promise to indicate we're currently refreshing
		const mutexPromise = new Promise<void>((resolve) => {
			this.refreshMutexResolver = resolve;
		});
		this.refreshMutex = mutexPromise;

		try {
			// Check if database is available
			if (!this.db) {
				log.warn("Database not available for auto-refresh check");
				return;
			}

			const now = Date.now();

			// Periodically clean up the tracking map - remove entries for accounts that no longer exist
			// or have auto-refresh disabled
			await this.cleanupTracking();

			await this.checkPeakHoursPause();

			// Get all accounts with auto-refresh enabled that have reset windows OR need immediate refresh
			const accounts = await this.db.query<{
				id: string;
				name: string;
				provider: string;
				refresh_token: string;
				access_token: string | null;
				expires_at: number | null;
				rate_limit_reset: number | null;
				custom_endpoint: string | null;
				paused: number;
				auto_pause_on_overage_enabled: number;
				pause_reason: string | null;
			}>(
				`
				SELECT
					id, name, provider, refresh_token, access_token,
					expires_at, rate_limit_reset, custom_endpoint,
					COALESCE(paused, 0) as paused,
					COALESCE(auto_pause_on_overage_enabled, 0) as auto_pause_on_overage_enabled,
					pause_reason
				FROM accounts
				WHERE
					auto_refresh_enabled = 1
					AND provider IN ('anthropic', 'codex', 'zai')
					AND COALESCE(requires_reauth, 0) = 0
					AND (
						(rate_limit_reset IS NOT NULL AND rate_limit_reset <= ?)
						OR rate_limit_reset IS NULL
						OR rate_limit_reset < (? - 24 * 60 * 60 * 1000)
					)
					-- Skip accounts that are still inside an active per-account cooldown.
					-- ccflare already knows upstream will reject us until rate_limited_until,
					-- so probing during that window is a guaranteed-fail call that wastes
					-- quota, re-applies the same cooldown, and pollutes the request log
					-- with synthetic 503s (issue #199, bug 1).
					AND (
						rate_limited_until IS NULL OR rate_limited_until <= ?
					)
					-- Probe a paused account only if it can be auto-resumed. Overage pauses
					-- (auto_pause_on_overage_enabled=1) resume on window reset. failure_threshold
					-- pauses (set by this scheduler after FAILURE_THRESHOLD consecutive refresh
					-- failures) MUST be re-probed on a cooldown so they can self-recover —
					-- otherwise they're stuck in API ERROR until a human clicks Force Refresh
					-- (issue #262). The per-account re-probe cooldown is enforced in
					-- shouldRefreshAccount. Manual and peak_hours pauses are left alone.
					-- These criteria MUST stay in sync with the resume guard in sendDummyMessage.
					AND (
						COALESCE(paused, 0) = 0
						OR (
							COALESCE(auto_pause_on_overage_enabled, 0) = 1
							AND (pause_reason IS NULL OR pause_reason = 'overage')
						)
						OR pause_reason = 'failure_threshold'
					)
			`,
				[now, now, now],
			);

			log.debug(
				`Auto-refresh check found ${accounts.length} account(s) to consider`,
			);

			if (accounts.length === 0) {
				return;
			}

			// Log accounts being considered
			accounts.forEach((account) => {
				log.debug(
					`Considering account: ${account.name}, reset_time: ${account.rate_limit_reset ? new Date(Number(account.rate_limit_reset)).toISOString() : "null"}`,
				);
			});

			// Filter accounts: only refresh if this is a NEW window
			// We detect a new window by comparing the current rate_limit_reset with the one we stored when we last refreshed
			const accountsToRefresh = accounts.filter((account) =>
				this.shouldRefreshAccount(account, now),
			);

			if (accountsToRefresh.length === 0) {
				return;
			}

			log.info(
				`Found ${accountsToRefresh.length} account(s) with new windows for auto-refresh`,
			);

			// Send dummy message to each account
			// The sendDummyMessage method will update lastRefreshResetTime with the NEW rate_limit_reset from the API
			for (const accountRow of accountsToRefresh) {
				await this.sendDummyMessage(accountRow);
			}

			// Proactively refresh OpenAI-compatible OAuth tokens expiring within the safety window
			await this.checkAndRefreshOpenAICompatibleOAuthTokens();

			// Proactively refresh Codex OAuth tokens expiring within the safety window
			await this.checkAndRefreshCodexTokens();
		} catch (error) {
			if (error instanceof Error) {
				const errorMessage = `Error in auto-refresh check: ${error.name}: ${error.message}`;
				log.error(errorMessage);
				if (error.stack) {
					// Log the stack trace separately to ensure it's visible
					log.error(`Auto-refresh stack trace: ${error.stack}`);
				}
			} else if (error !== undefined && error !== null) {
				log.error(`Error in auto-refresh check: ${JSON.stringify(error)}`);
			} else {
				log.error(
					"Error in auto-refresh check: Unknown error (possibly undefined or null)",
				);
			}
		} finally {
			// Resolve the mutex to indicate the refresh operation is complete
			if (this.refreshMutexResolver) {
				this.refreshMutexResolver();
				this.refreshMutexResolver = null;
			}
			this.refreshMutex = null;
		}
	}

	/**
	 * Send a dummy message to refresh the usage window for an account
	 * @returns true if the refresh was successful, false otherwise
	 */
	private async sendDummyMessage(accountRow: {
		id: string;
		name: string;
		provider: string;
		refresh_token: string;
		access_token: string | null;
		expires_at: number | null;
		rate_limit_reset: number | null;
		custom_endpoint: string | null;
		paused: number;
		auto_pause_on_overage_enabled: number;
		pause_reason: string | null;
	}): Promise<boolean> {
		// Hoisted out of the try so the catch below can hand the prompt back when
		// the throw happened before the request was ever issued.
		let claimIndex: number | null = null;
		let probeSent = false;

		try {
			// Claim a prompt before anything else happens. Each prompt is locked for
			// 24 hours once it is sent, so this is the one step that can call the
			// whole refresh off — and it has to do that before the method announces
			// a request, emits an analytics event or spends a token.
			const claim = claimAutoRefreshPrompt();
			if (!claim.ok) {
				this.notePromptPoolExhausted(claim.retryAt, accountRow.name);
				return false;
			}

			log.info(
				`Sending auto-refresh message to account: ${accountRow.name} (prompt #${claim.index})`,
			);
			claimIndex = claim.index;

			// Record the probe timestamp for failure_threshold accounts so the
			// cooldown in shouldRefreshAccount suppresses re-probes for the next
			// FAILURE_PROBE_COOLDOWN_MS (#262).
			if (accountRow.pause_reason === "failure_threshold") {
				this.lastFailureProbeAt.set(accountRow.id, Date.now());
			}

			const provider = getProvider(accountRow.provider);
			if (!provider) {
				log.error(
					`No provider found for ${accountRow.provider} (account: ${accountRow.name})`,
				);
				// Nothing was sent, so the prompt was never spoken. Give it back
				// instead of locking it out of the pool for a day.
				releaseAutoRefreshPrompt(claim.index);
				return false;
			}

			log.info(
				`Current token expires at: ${accountRow.expires_at ? new Date(Number(accountRow.expires_at)).toISOString() : "null"}`,
			);
			log.info(`Current time: ${new Date().toISOString()}`);
			log.info(`Access token available: ${!!accountRow.access_token}`);
			log.info(`Refresh token available: ${!!accountRow.refresh_token}`);

			// Create a minimal account object
			const account: Account = {
				id: accountRow.id,
				name: accountRow.name,
				provider: accountRow.provider,
				api_key: null,
				refresh_token: accountRow.refresh_token,
				access_token: accountRow.access_token,
				expires_at: accountRow.expires_at
					? Number(accountRow.expires_at)
					: null,
				request_count: 0,
				total_requests: 0,
				last_used: null,
				created_at: 0,
				rate_limited_until: null,
				rate_limited_reason: null,
				rate_limited_at: null,
				session_start: null,
				session_request_count: 0,
				paused: false,
				requires_reauth: false,
				rate_limit_reset: accountRow.rate_limit_reset
					? Number(accountRow.rate_limit_reset)
					: null,
				rate_limit_status: null,
				rate_limit_remaining: null,
				priority: 0,
				auto_fallback_enabled: false,
				auto_refresh_enabled: true,
				auto_pause_on_overage_enabled: false,
				peak_hours_pause_enabled: false,
				usage_pause_five_hour_threshold: null,
				usage_pause_weekly_threshold: null,
				usage_pause_five_hour_enabled: false,
				usage_pause_weekly_enabled: false,
				custom_endpoint: accountRow.custom_endpoint,
				model_mappings: null,
				request_transformer: null,
				cross_region_mode: null,
				model_fallbacks: null,
				billing_type: null,
				plan_monthly_usd: null,
				pause_reason: null,
				refresh_token_issued_at: null,
				consecutive_rate_limits: 0,
				last_manual_reauth_at: null,
				night_window_enabled: false,
			};

			// Emit request start event for analytics
			const requestId = crypto.randomUUID();
			const timestamp = Date.now();
			requestEvents.emit("event", {
				type: "start",
				id: requestId,
				timestamp,
				method: "POST",
				path: "/v1/messages",
				accountId: account.id,
				statusCode: 0, // Will be updated later
				agentUsed: null,
			});

			// Send request through proxy with special header to force specific account usage
			// This ensures proper request handling and analytics while using the correct account
			const proxyPort = this.proxyContext.runtime.port;
			// Determine protocol based on SSL configuration
			const protocol =
				process.env.SSL_KEY_PATH && process.env.SSL_CERT_PATH
					? "https"
					: "http";
			const endpoint = `${protocol}://localhost:${proxyPort}/v1/messages`;

			// Use same headers as normal Claude Code CLI requests, plus the special account ID header
			const headers = new Headers({
				accept: "application/json",
				"accept-language": "*",
				"anthropic-beta":
					"oauth-2025-04-20,fine-grained-tool-streaming-2025-05-14",
				"anthropic-dangerous-direct-browser-access": "true",
				"anthropic-version": "2023-06-01",
				connection: "keep-alive",
				"content-type": "application/json",
				"sec-fetch-mode": "cors",
				"user-agent": `claude-cli/${getClientVersion()} (external, cli)`,
				"x-app": "cli",
				"x-stainless-arch": "x64",
				"x-stainless-helper-method": "stream",
				"x-stainless-lang": "js",
				"x-stainless-os": "Linux",
				"x-stainless-package-version": "0.60.0",
				"x-stainless-retry-count": "0",
				"x-stainless-runtime": "node",
				"x-stainless-runtime-version": "v24.9.0",
				"x-stainless-timeout": "600",
				// CRITICAL: Force the proxy to use this specific account
				"x-better-ccflare-account-id": account.id,
				// CRITICAL: Bypass session tracking for auto-refresh messages
				"x-better-ccflare-bypass-session": "true",
				// Tag the request as a synthetic auto-refresh probe so downstream
				// pipeline layers can distinguish it from real user traffic
				// (cache-body-store skips staging for these, request logging
				// and pool-exhausted 503 metrics filter them out — issue #199,
				// bug 2). Mirrors the existing x-better-ccflare-keepalive
				// pattern used by cache-keepalive-scheduler.ts.
				"x-better-ccflare-auto-refresh": "true",
				[INTERNAL_PROBE_SECRET_HEADER]:
					this.proxyContext.internalProbeSecret ?? "",
			});

			// Try sending with multiple models if needed
			let response: Response | null = null;
			let lastError: Error | null = null;
			let modelToTry: string = CLAUDE_MODEL_IDS.HAIKU_4_5; // Default model
			const models = [
				CLAUDE_MODEL_IDS.HAIKU_4_5,
				CLAUDE_MODEL_IDS.SONNET_4_5,
				CLAUDE_MODEL_IDS.SONNET_4,
			];

			for (const model of models) {
				try {
					modelToTry = model; // Update the model being tried
					log.info(
						`Attempting auto-refresh for ${accountRow.name} with model: ${modelToTry} to endpoint: ${endpoint}`,
					);

					const requestBody = {
						model: modelToTry,
						max_tokens: 10,
						messages: [
							{
								role: "user",
								content: claim.prompt,
							},
						],
					};

					log.debug(
						`Auto-refresh request payload: ${JSON.stringify(requestBody, null, 2)}`,
					);
					log.debug(
						`Auto-refresh headers: ${JSON.stringify(Object.fromEntries(headers.entries()), null, 2)}`,
					);

					// Past this line the text may already be on the wire, so the
					// prompt stays claimed however the request ends.
					probeSent = true;
					response = await fetch(endpoint, {
						method: "POST",
						headers,
						body: JSON.stringify(requestBody),
						signal: AbortSignal.timeout(30000),
					});

					log.debug(
						`Auto-refresh response status: ${response.status} ${response.statusText}`,
					);

					// If we get a successful response, break out of the loop
					if (response.ok || response.status !== 404) {
						break;
					}

					// If model not found (404), try next model
					if (response.status === 404) {
						log.debug(
							`Model ${modelToTry} not found for ${accountRow.name}, trying next model`,
						);
					}
				} catch (fetchError) {
					lastError = fetchError as Error;
					log.debug(
						`Network error with model ${modelToTry} for ${accountRow.name}:`,
						fetchError,
					);
				}
			}

			// If we couldn't get any successful response
			if (!response) {
				const errorMsg = lastError?.message || "All models failed";
				log.error(
					`Failed to send auto-refresh message to ${accountRow.name} with any model: ${errorMsg}`,
				);
				// Nothing here counts toward FAILURE_THRESHOLD, so nothing here
				// pauses the account. Hold it off for a cooldown anyway: a request
				// went out for every model tried, and each one spent a prompt.
				this.recordUncountedProbeFailure(accountRow.id, accountRow.name);
				return false;
			}

			// Handle authentication errors specifically
			if (response.status === 401) {
				log.error(
					`❌ AUTHENTICATION FAILED: Account "${accountRow.name}" needs manual reauthentication`,
				);

				log.error(
					`⚠️  Token refresh failed for account "${accountRow.name}" - both access token and refresh token are invalid`,
				);

				log.error(
					`🔧 MANUAL ACTION REQUIRED: Please run the following command to reauthenticate:`,
				);
				log.error(`   bun run cli --reauthenticate "${accountRow.name}"`);

				log.error(
					`📋 Alternative: You can also reauthenticate through the web dashboard at http://localhost:${this.proxyContext.runtime.port}/`,
				);

				// Mark account as needing attention in database (disable auto-refresh to prevent repeated failures)
				await this.db.run(
					`UPDATE accounts SET auto_refresh_enabled = 0, expires_at = 0 WHERE id = ?`,
					[accountRow.id],
				);

				log.error(
					`🚫 Auto-refresh has been DISABLED for account "${accountRow.name}" until reauthentication is completed`,
				);
				log.error(
					`💡 Re-enable auto-refresh after reauthentication with: bun run cli --auto-refresh "${accountRow.name}"`,
				);

				return false;
			}

			if (response.ok) {
				log.info(
					`Auto-refresh message sent successfully for account: ${accountRow.name}`,
				);

				// Whatever held this account off, it answers now: the next window
				// rollover should be picked up on the tick it happens, and a later
				// blip should cost a minute again rather than resuming the climb
				// from wherever the last bad spell ended. The queue penalty goes
				// with it: one good probe is enough to stop deprioritising it.
				this.uncountedProbeFailures.delete(accountRow.id);
				clearProbeBackoff(accountRow.id);

				// Log the response for debugging
				let responseText = "";
				try {
					responseText = await response.text();
					log.info(
						`Auto-refresh response for ${accountRow.name}: ${responseText}`,
					);
				} catch (e) {
					log.warn(`Could not read response body for ${accountRow.name}: ${e}`);
				}

				// Use the provider's parseRateLimit method to get unified rate limit info
				const rateLimitInfo = provider.parseRateLimit(response);

				// Update rate limit fields from unified headers
				if (rateLimitInfo.resetTime) {
					await this.db.run(
						"UPDATE accounts SET rate_limit_reset = ?, rate_limit_reset_at = ?, rate_limited_until = NULL WHERE id = ?",
						[rateLimitInfo.resetTime, Date.now(), accountRow.id],
					);

					// Update our tracking with the NEW rate_limit_reset from the API
					this.lastRefreshResetTime.set(accountRow.id, rateLimitInfo.resetTime);
					// A reported reset supersedes any no-header marker for this account.
					this.lastRefreshWithoutReset.delete(accountRow.id);

					log.info(
						`Updated rate_limit_reset for ${accountRow.name} to ${new Date(rateLimitInfo.resetTime).toISOString()}`,
					);
					log.info(
						`Cleared rate_limited_until for ${accountRow.name} as account has been refreshed`,
					);
				} else {
					// Even if no reset time is provided, clear rate_limited_until as the refresh was successful
					// Also make sure to clear any existing rate_limited_until value to ensure the account is not stuck
					await this.db.run(
						"UPDATE accounts SET rate_limited_until = NULL WHERE id = ?",
						[accountRow.id],
					);
					// Providers that only put a reset time on a 429 (zai) answer a
					// successful probe with no reset header. Without this marker the
					// account stays "never refreshed" in memory and is re-selected on
					// every tick, spending one of the 24-hour-locked prompts each time.
					const refreshedAt = Date.now();
					this.lastRefreshResetTime.set(accountRow.id, refreshedAt);
					this.lastRefreshWithoutReset.set(accountRow.id, {
						resetAt: accountRow.rate_limit_reset ?? null,
						at: refreshedAt,
					});
					log.info(
						`Cleared rate_limited_until for ${accountRow.name} as account has been refreshed (no new reset time)`,
					);
				}

				if (rateLimitInfo.statusHeader) {
					await this.db.run(
						"UPDATE accounts SET rate_limit_status = ? WHERE id = ?",
						[rateLimitInfo.statusHeader, accountRow.id],
					);
					log.info(
						`Updated rate_limit_status for ${accountRow.name} to ${rateLimitInfo.statusHeader}`,
					);
				}

				if (rateLimitInfo.remaining !== undefined) {
					await this.db.run(
						"UPDATE accounts SET rate_limit_remaining = ? WHERE id = ?",
						[rateLimitInfo.remaining, accountRow.id],
					);
					log.info(
						`Updated rate_limit_remaining for ${accountRow.name} to ${rateLimitInfo.remaining}`,
					);
				}

				// Auto-resume on a successful probe. failure_threshold-paused accounts
				// (set by this scheduler after repeated refresh failures) resume as soon
				// as a probe succeeds — the endpoint works again (#262). Overage-paused
				// accounts resume when the window resets. Manual and peak_hours pauses are
				// never auto-resumed.
				if (
					accountRow.paused === 1 &&
					accountRow.pause_reason === "failure_threshold"
				) {
					log.info(
						`Auto-resuming account '${accountRow.name}' — failure_threshold cleared after successful probe`,
					);
					await this.db.run(
						"UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ?",
						[accountRow.id],
					);
					this.lastFailureProbeAt.delete(accountRow.id);
				} else if (
					accountRow.auto_pause_on_overage_enabled === 1 &&
					accountRow.paused === 1 &&
					(!accountRow.pause_reason || accountRow.pause_reason === "overage")
				) {
					log.debug(
						`Auto-resuming account '${accountRow.name}' after window reset (auto-pause-on-overage enabled)`,
					);
					await this.db.run(
						"UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ?",
						[accountRow.id],
					);
				}

				if (accountRow.provider === "anthropic") {
					// Fetch usage data from the OAuth usage endpoint to get 5h window info
					// Get the access token for this account
					const accessToken = await getValidAccessToken(
						account,
						this.proxyContext,
					);
					if (accessToken) {
						const { data: usageData } = await fetchUsageData(accessToken);
						if (usageData) {
							log.info(
								`Fetched usage data for ${accountRow.name}: 5h=${usageData.five_hour?.utilization ?? "?"}%, 7d=${usageData.seven_day?.utilization ?? "?"}%`,
							);
							this.proxyContext.dbOps
								.recordUsageSnapshot(accountRow.id, usageData, Date.now())
								.catch((err) =>
									log.warn(
										`Failed to record usage snapshot for ${accountRow.name}: ${err}`,
									),
								);
						} else {
							log.warn(
								`Failed to fetch usage data for ${accountRow.name} after auto-refresh`,
							);
						}
					}
				}

				// Reset consecutive failure counter on successful refresh
				if (this.consecutiveFailures.has(accountRow.id)) {
					this.consecutiveFailures.delete(accountRow.id);
					log.debug(
						`Reset consecutive failure counter for account ${accountRow.name} after successful auto-refresh`,
					);
				}

				return true;
			}

			log.error(
				`Auto-refresh message failed for account ${accountRow.name}: ${response.status} ${response.statusText}`,
			);

			// Log response body for debugging. Kept in scope: the refusal check
			// below reads the same text rather than draining the stream twice.
			let errorBody: string | null = null;
			try {
				errorBody = await response.text();
				log.error(`Response body: ${errorBody}`);
			} catch {
				// Ignore error reading body
			}

			// A 529 (overloaded_error) is a deliberate throttle/overload signal —
			// either better-ccflare's own usage-throttling (should no longer reach
			// here now that the probe is exempted in applyUsageThrottling, but kept
			// as defense in depth) or a transient upstream overload from the
			// provider itself. Neither indicates the endpoint is broken, so it must
			// NOT count toward the consecutive-failure pause threshold: doing so
			// previously auto-paused a healthy-but-throttled account the instant
			// its usage window reset and the scheduler re-probed it.
			if (response.status === 529) {
				log.warn(
					`Auto-refresh probe for ${accountRow.name} received 529 (overloaded/throttled) — not counting toward the ${this.FAILURE_THRESHOLD}-failure pause threshold`,
				);
				// Not counted means never paused, which means eligible again on the
				// next 60s tick. Record the failure so shouldRefreshAccount waits a
				// cooldown instead: the prompt this probe just spent is locked for
				// 24 hours whether the account was overloaded or not.
				this.recordUncountedProbeFailure(accountRow.id, accountRow.name);
				return false;
			}

			// An account the proxy refused because it is benched is not a broken
			// endpoint, and counting it as one is how the 2026-09-15 probe loop
			// started: a Codex account with an exhausted weekly window answered
			// every probe with our own 503 ("All accounts failed"), five of those
			// paused it with pause_reason='failure_threshold', the 10-minute
			// liveness re-probe was then served by a DIFFERENT account, read as a
			// success and auto-resumed it — ten hours and 329 probes of that cycle.
			//
			// The exemption is for the proxy's OWN refusal only, which takes all
			// three of:
			//   (a) status 503 (or the opt-in 429 pool refusal);
			//   (b) a body naming one of LOCAL_REFUSAL_ERROR_TYPES — or, for a 429,
			//       `code: pool_exhausted` — so an upstream 5xx/429 that merely
			//       arrives while the account is benched still counts. A forced
			//       probe does reach a rate-limited account (the
			//       selector's bypass exists for that) and the transient-5xx retry
			//       is disabled for internal probes, so a genuine upstream failure
			//       is forwarded here as-is;
			//   (c) the account really is benched right now. The row this method
			//       was handed is a snapshot from the top of the tick, so ask the
			//       database what the bench says now.
			if (!isLocalRefusal(response.status, errorBody)) {
				log.debug(
					`Auto-refresh probe for ${accountRow.name} got ${response.status} with a non-local body — counting it as an endpoint failure`,
				);
				await this.recordRefreshFailure(
					accountRow.id,
					accountRow.name,
					"(non-401 error)",
				);
				return false;
			}

			let benchedUntil: number | null = null;
			let benchedReason: string | null = null;
			try {
				const rows = await this.db.query<{
					rate_limited_until: number | null;
					rate_limited_reason: string | null;
				}>(
					"SELECT rate_limited_until, rate_limited_reason FROM accounts WHERE id = ?",
					[accountRow.id],
				);
				const until = Number(rows[0]?.rate_limited_until);
				if (Number.isFinite(until) && until > Date.now()) {
					benchedUntil = until;
					benchedReason = rows[0]?.rate_limited_reason ?? null;
				}
			} catch (dbErr) {
				// A database hiccup must never buy the account a free pass out of
				// the failure accounting — fall through to the counting path.
				log.debug(
					`Could not re-read the rate-limit state for ${accountRow.name} after a failed probe:`,
					dbErr,
				);
			}

			if (benchedUntil !== null) {
				log.warn(
					`Auto-refresh probe for ${accountRow.name} was refused while the account is rate-limited (${benchedReason ?? "unknown reason"}) until ${new Date(benchedUntil).toISOString()} — the endpoint is not broken, so not counting toward the ${this.FAILURE_THRESHOLD}-failure pause threshold`,
				);
				// Same reasoning as the 529 branch: an uncounted failure never
				// pauses the account, so without a hold-off it is eligible again on
				// the next 60s tick — and every probe spends a prompt for good.
				this.recordUncountedProbeFailure(accountRow.id, accountRow.name);
				return false;
			}

			// Track consecutive failures for this account (for non-401 errors too)
			await this.recordRefreshFailure(
				accountRow.id,
				accountRow.name,
				"(non-401 error)",
			);

			return false;
		} catch (error) {
			if (error instanceof Error) {
				const errorMessage = `Error sending auto-refresh message to account ${accountRow.name}: ${error.name}: ${error.message}`;
				log.error(errorMessage);
				if (error.stack) {
					// Log the stack trace separately to ensure it's visible
					log.error(
						`Auto-refresh stack trace for ${accountRow.name}: ${error.stack}`,
					);
				}
			} else if (error !== undefined && error !== null) {
				log.error(
					`Error sending auto-refresh message to account ${accountRow.name}: ${JSON.stringify(error)}`,
				);
			} else {
				log.error(
					`Error sending auto-refresh message to account ${accountRow.name}: Unknown error (possibly undefined or null)`,
				);
			}

			// A throw before the request was issued means the prompt was never
			// spoken — hand it back instead of locking it out for a day.
			if (!probeSent && claimIndex !== null) {
				releaseAutoRefreshPrompt(claimIndex);
			}

			// Track consecutive failures for this account (for exceptions too)
			await this.recordRefreshFailure(
				accountRow.id,
				accountRow.name,
				"(exception)",
			);

			return false;
		}
	}

	/**
	 * Records a consecutive auto-refresh failure for an account. When the
	 * FAILURE_THRESHOLD is reached the account is paused in the database so
	 * that the request router skips it until an operator resumes it.
	 */
	private async recordRefreshFailure(
		accountId: string,
		accountName: string,
		context: string,
	): Promise<void> {
		const currentFailures = this.consecutiveFailures.get(accountId) || 0;
		const newFailures = currentFailures + 1;
		this.consecutiveFailures.set(accountId, newFailures);

		log.warn(
			`Account ${accountName} has failed ${newFailures} consecutive auto-refresh attempts ${context}. Threshold is ${this.FAILURE_THRESHOLD}.`,
		);

		if (newFailures >= this.FAILURE_THRESHOLD) {
			log.error(
				`Account ${accountName} has failed ${newFailures} consecutive auto-refresh attempts — pausing account to prevent routing to a broken endpoint.`,
			);
			try {
				await this.db.run(
					`UPDATE accounts SET paused = 1, pause_reason = 'failure_threshold' WHERE id = ?`,
					[accountId],
				);
				// Clear the counter so subsequent scheduler cycles don't fire redundant DB
				// writes and log entries — the account is already paused.
				this.consecutiveFailures.delete(accountId);
				log.error(
					`Account "${accountName}" has been PAUSED. Resume with: bun run cli --resume "${accountName}"`,
				);
			} catch (dbErr) {
				log.error(`Failed to pause account ${accountName} in database:`, dbErr);
			}
		}
	}

	/**
	 * Proactively refresh OpenAI-compatible OAuth access tokens that are expiring within the safety window.
	 * Unlike Anthropic accounts (which use dummy messages to reset rate-limit windows),
	 * these providers only need the OAuth token refreshed — no dummy message required.
	 */
	private async checkAndRefreshOpenAICompatibleOAuthTokens(): Promise<void> {
		if (!this.db) return;

		const now = Date.now();
		const expiryThreshold = now + TOKEN_SAFETY_WINDOW_MS;

		const accounts = await this.db.query<{
			id: string;
			name: string;
			provider: string;
			refresh_token: string;
			access_token: string | null;
			expires_at: number | null;
			custom_endpoint: string | null;
		}>(
			`
			SELECT id, name, provider, refresh_token, access_token, expires_at, custom_endpoint
			FROM accounts
			WHERE
				provider IN ('qwen', 'xai')
				AND refresh_token IS NOT NULL
				-- Never probe an account already flagged for manual re-auth: its
				-- refresh token is known dead, so the probe is a guaranteed fail and
				-- recovery is only the manual re-auth clear-site.
				AND COALESCE(requires_reauth, 0) = 0
				AND (
					access_token IS NULL
					OR expires_at IS NULL
					OR expires_at <= ?
				)
		`,
			[expiryThreshold],
		);

		if (accounts.length === 0) return;

		log.info(
			`Proactive OpenAI-compatible OAuth token refresh: ${accounts.length} account(s) need refresh`,
		);

		for (const row of accounts) {
			// (round-3 item 2; hardened in round-3 final review, I1) Flush any
			// rotation from an earlier cycle before touching this row again. Any
			// outcome other than "none" means this row's snapshot predates that
			// flush: "failed" means the registry's unpersisted rotation is still
			// the account's live credentials; "persisted"/"superseded" both mean
			// the refresh_token this row shows was just consumed (by the flush
			// itself or by whatever superseded it) — refreshing with it now
			// would replay an already-consumed token. Skip this row for this
			// cycle either way; the next cycle re-reads it fresh.
			const flush = await flushPendingRotation(row.id, this.proxyContext.dbOps);
			if (flush !== "none") {
				log.warn(
					`Skipping proactive ${row.provider} refresh for ${row.name} this cycle: row snapshot predates a pending-rotation flush (${flush})`,
				);
				continue;
			}

			// Skip if a refresh is already in-flight for this account (deduplication)
			if (this.proxyContext.refreshInFlight.has(row.id)) {
				log.debug(
					`Skipping proactive ${row.provider} refresh for ${row.name} — refresh already in-flight`,
				);
				continue;
			}

			try {
				log.info(`Refreshing ${row.provider} token for account: ${row.name}`);

				const provider = getProvider(row.provider);
				if (!provider) {
					log.error(
						`No provider found for ${row.provider} (account: ${row.name})`,
					);
					continue;
				}

				const account: Account = {
					id: row.id,
					name: row.name,
					provider: row.provider,
					api_key: null,
					refresh_token: row.refresh_token,
					access_token: row.access_token,
					expires_at: row.expires_at,
					request_count: 0,
					total_requests: 0,
					last_used: null,
					created_at: 0,
					rate_limited_until: null,
					rate_limited_reason: null,
					rate_limited_at: null,
					session_start: null,
					session_request_count: 0,
					paused: false,
					requires_reauth: false,
					rate_limit_reset: null,
					rate_limit_status: null,
					rate_limit_remaining: null,
					priority: 0,
					auto_fallback_enabled: false,
					auto_refresh_enabled: true,
					auto_pause_on_overage_enabled: false,
					peak_hours_pause_enabled: false,
					usage_pause_five_hour_threshold: null,
					usage_pause_weekly_threshold: null,
					usage_pause_five_hour_enabled: false,
					usage_pause_weekly_enabled: false,
					custom_endpoint: row.custom_endpoint,
					model_mappings: null,
					request_transformer: null,
					cross_region_mode: null,
					model_fallbacks: null,
					billing_type: null,
					plan_monthly_usd: null,
					pause_reason: null,
					refresh_token_issued_at: null,
					consecutive_rate_limits: 0,
					last_manual_reauth_at: null,
					night_window_enabled: false,
				};

				// Use refreshAccessTokenSafe to get deduplication and backoff handling
				const refreshPromise = provider
					.refreshToken(account, this.proxyContext.runtime.clientId)
					.then(async (result) => {
						const newRefreshToken = result.refreshToken ?? row.refresh_token;
						// CAS: only persist if the row still holds the refresh token this
						// attempt used — a rotation that landed underneath (manual re-auth,
						// or a request-triggered refresh joining the same account) must not
						// be overwritten with the tokens from this now-superseded attempt.
						// Routed through the retry-wrapped dbOps helper instead of raw SQL
						// so this write benefits from the same transient-failure retries on
						// Postgres as the token-manager funnel.
						try {
							const persisted =
								await this.proxyContext.dbOps.updateAccountTokensIfRefreshTokenMatches(
									row.id,
									row.refresh_token,
									result.accessToken,
									result.expiresAt,
									newRefreshToken,
								);
							if (!persisted) {
								log.warn(
									`Skipped persisting refreshed ${row.provider} token for ${row.name}: refresh token changed underneath (superseded by a newer rotation or manual re-auth)`,
								);
							} else {
								log.info(
									`${row.provider} token refreshed for ${row.name}, expires at ${new Date(result.expiresAt).toISOString()}`,
								);
							}
						} catch (persistError) {
							// (round-3 item 2) A rotation the provider has already
							// committed must never be silently dropped: the DB still
							// holds the consumed token, and a later stale consumer would
							// replay it, get invalid_grant, and CAS-flag a healthy
							// account. Record it so every subsequent touchpoint retries
							// the persist and suppresses flagging meanwhile.
							recordPendingRotation(row.id, {
								accessToken: result.accessToken,
								expiresAt: result.expiresAt,
								refreshToken: newRefreshToken,
								attemptedRefreshToken: row.refresh_token,
							});
							log.error(
								`Failed to persist refreshed ${row.provider} token for ${row.name} — rotation queued for re-persist`,
								persistError,
							);
						}
						return result.accessToken;
					})
					.finally(() => {
						// Identity-safe: never delete a newer entry installed by a manual
						// reauth or a concurrent request-triggered refresh that ran while
						// this promise was still settling.
						if (
							this.proxyContext.refreshInFlight.get(row.id) === refreshPromise
						) {
							this.proxyContext.refreshInFlight.delete(row.id);
						}
					});

				this.proxyContext.refreshInFlight.set(row.id, refreshPromise);
				await refreshPromise;
			} catch (error) {
				log.error(
					`Failed to proactively refresh ${row.provider} token for ${row.name}:`,
					error,
				);
				await this.flagIfDefinitiveAuthFailure(error, row);
			}
		}
	}

	/**
	 * Proactively refresh Codex OAuth access tokens that are expiring within the safety window.
	 * Codex uses rotating refresh tokens, so each refresh returns a new refresh token.
	 */
	private async checkAndRefreshCodexTokens(): Promise<void> {
		if (!this.db) return;

		const now = Date.now();
		const expiryThreshold = now + TOKEN_SAFETY_WINDOW_MS;

		const accounts = await this.db.query<{
			id: string;
			name: string;
			provider: string;
			refresh_token: string;
			access_token: string | null;
			expires_at: number | null;
			custom_endpoint: string | null;
		}>(
			`
			SELECT id, name, provider, refresh_token, access_token, expires_at, custom_endpoint
			FROM accounts
			WHERE
				provider = 'codex'
				AND refresh_token IS NOT NULL
				-- Never probe an account already flagged for manual re-auth: its
				-- refresh token is known dead, so the probe is a guaranteed fail and
				-- recovery is only the manual re-auth clear-site.
				AND COALESCE(requires_reauth, 0) = 0
				AND (
					access_token IS NULL
					OR expires_at IS NULL
					OR expires_at <= ?
				)
		`,
			[expiryThreshold],
		);

		if (accounts.length === 0) return;

		log.info(
			`Proactive Codex token refresh: ${accounts.length} account(s) need refresh`,
		);

		for (const row of accounts) {
			// (round-3 item 2; hardened in round-3 final review, I1) Flush any
			// rotation from an earlier cycle before touching this row again. Any
			// outcome other than "none" means this row's snapshot predates that
			// flush: "failed" means the registry's unpersisted rotation is still
			// the account's live credentials; "persisted"/"superseded" both mean
			// the refresh_token this row shows was just consumed (by the flush
			// itself or by whatever superseded it) — refreshing with it now
			// would replay an already-consumed token, and on Codex specifically
			// reuse-detection can invalidate the whole token family. Skip this
			// row for this cycle either way; the next cycle re-reads it fresh.
			const flush = await flushPendingRotation(row.id, this.proxyContext.dbOps);
			if (flush !== "none") {
				log.warn(
					`Skipping proactive Codex refresh for ${row.name} this cycle: row snapshot predates a pending-rotation flush (${flush})`,
				);
				continue;
			}

			// Skip if a refresh is already in-flight for this account (deduplication)
			if (this.proxyContext.refreshInFlight.has(row.id)) {
				log.debug(
					`Skipping proactive Codex refresh for ${row.name} — refresh already in-flight`,
				);
				continue;
			}

			try {
				log.info(`Refreshing Codex token for account: ${row.name}`);

				const provider = getProvider(row.provider);
				if (!provider) {
					log.error(`No provider found for codex (account: ${row.name})`);
					continue;
				}

				const account: Account = {
					id: row.id,
					name: row.name,
					provider: row.provider,
					api_key: null,
					refresh_token: row.refresh_token,
					access_token: row.access_token,
					expires_at: row.expires_at,
					request_count: 0,
					total_requests: 0,
					last_used: null,
					created_at: 0,
					rate_limited_until: null,
					rate_limited_reason: null,
					rate_limited_at: null,
					session_start: null,
					session_request_count: 0,
					paused: false,
					requires_reauth: false,
					rate_limit_reset: null,
					rate_limit_status: null,
					rate_limit_remaining: null,
					priority: 0,
					auto_fallback_enabled: false,
					auto_refresh_enabled: true,
					auto_pause_on_overage_enabled: false,
					peak_hours_pause_enabled: false,
					usage_pause_five_hour_threshold: null,
					usage_pause_weekly_threshold: null,
					usage_pause_five_hour_enabled: false,
					usage_pause_weekly_enabled: false,
					custom_endpoint: row.custom_endpoint,
					model_mappings: null,
					request_transformer: null,
					cross_region_mode: null,
					model_fallbacks: null,
					billing_type: null,
					plan_monthly_usd: null,
					pause_reason: null,
					refresh_token_issued_at: null,
					consecutive_rate_limits: 0,
					last_manual_reauth_at: null,
					night_window_enabled: false,
				};

				// Register in refreshInFlight so concurrent request-triggered refreshes join this one
				const refreshPromise = provider
					.refreshToken(account, this.proxyContext.runtime.clientId)
					.then(async (result) => {
						const newRefreshToken = result.refreshToken ?? row.refresh_token;
						// CAS: only persist if the row still holds the refresh token this
						// attempt used — a rotation that landed underneath (manual re-auth,
						// or a request-triggered refresh joining the same account) must not
						// be overwritten with the tokens from this now-superseded attempt.
						// Routed through the retry-wrapped dbOps helper instead of raw SQL
						// so this write benefits from the same transient-failure retries on
						// Postgres as the token-manager funnel.
						try {
							const persisted =
								await this.proxyContext.dbOps.updateAccountTokensIfRefreshTokenMatches(
									row.id,
									row.refresh_token,
									result.accessToken,
									result.expiresAt,
									newRefreshToken,
								);
							if (!persisted) {
								log.warn(
									`Skipped persisting refreshed Codex token for ${row.name}: refresh token changed underneath (superseded by a newer rotation or manual re-auth)`,
								);
							} else {
								log.info(
									`Codex token refreshed for ${row.name}, expires at ${new Date(result.expiresAt).toISOString()}`,
								);
							}
						} catch (persistError) {
							// (round-3 item 2) A rotation the provider has already
							// committed must never be silently dropped: the DB still
							// holds the consumed token, and a later stale consumer would
							// replay it, get invalid_grant, and CAS-flag a healthy
							// account. Record it so every subsequent touchpoint retries
							// the persist and suppresses flagging meanwhile.
							recordPendingRotation(row.id, {
								accessToken: result.accessToken,
								expiresAt: result.expiresAt,
								refreshToken: newRefreshToken,
								attemptedRefreshToken: row.refresh_token,
							});
							log.error(
								`Failed to persist refreshed Codex token for ${row.name} — rotation queued for re-persist`,
								persistError,
							);
						}
						return result.accessToken;
					})
					.finally(() => {
						// Identity-safe: never delete a newer entry installed by a manual
						// reauth or a concurrent request-triggered refresh that ran while
						// this promise was still settling.
						if (
							this.proxyContext.refreshInFlight.get(row.id) === refreshPromise
						) {
							this.proxyContext.refreshInFlight.delete(row.id);
						}
					});

				this.proxyContext.refreshInFlight.set(row.id, refreshPromise);
				await refreshPromise;
			} catch (error) {
				log.error(
					`Failed to proactively refresh Codex token for ${row.name}:`,
					error,
				);
				await this.flagIfDefinitiveAuthFailure(error, row);
			}
		}
	}

	/**
	 * Persist requires_reauth and emit an auth-failure alert when a proactive
	 * refresh fails with a DEFINITIVE dead-refresh-token signal (invalid_grant /
	 * invalid_refresh_token / refresh_token_reused).
	 *
	 * These proactive paths refresh via provider.refreshToken() directly, bypassing
	 * the token-manager funnel, so without this a qwen/xai/codex token that dies
	 * while only the scheduler touches it would evaporate silently — logged but
	 * never flagged, never pulled from routing, never alerted. Transient failures
	 * (network / 5xx / timeout) do not carry these codes and are left untouched so
	 * the account keeps retrying.
	 */
	private async flagIfDefinitiveAuthFailure(
		error: unknown,
		row: { id: string; name: string; provider: string; refresh_token: string },
	): Promise<void> {
		const message = error instanceof Error ? error.message : String(error);
		const reason = extractAuthFailureReason(message, row.name);
		if (!reason) return;

		// (round-3 item 2) A pending unpersisted rotation means WE rotated
		// successfully moments ago — this failure is a replay of the consumed
		// token, not a dead account.
		if (getPendingRotation(row.id)) {
			log.warn(
				`Skipping requires_reauth for ${row.name}: a successful rotation is awaiting persist (replayed a consumed token)`,
			);
			return;
		}

		// Atomic rotation-race guard (CAS): condemn the account only if it still
		// holds the exact refresh token this attempt used. A rotation that landed
		// after our snapshot makes the write a no-op — no flag, no alert. A DB
		// error leaves the flag unset: "unable to verify" is not evidence of a
		// dead token; the next scheduler pass retries with the live row. Routed
		// through the retry-wrapped dbOps helper (shared with the token-manager
		// funnel) instead of raw SQL so this write benefits from the same
		// transient-failure retries on Postgres.
		let flagged = false;
		try {
			flagged = await this.proxyContext.dbOps.flagRequiresReauthIfTokenMatches(
				row.id,
				row.refresh_token,
			);
		} catch (writeError) {
			log.warn(
				`Could not verify-and-flag requires_reauth for ${row.name} — leaving unset (unverified ${reason})`,
				writeError,
			);
			return;
		}
		if (!flagged) {
			log.warn(
				`Skipping requires_reauth for ${row.name}: the failed ${row.provider} refresh used a superseded refresh token (rotation race)`,
			);
			return;
		}
		log.error(
			`Account ${row.name} requires re-authentication — proactive ${row.provider} refresh returned ${reason}`,
		);
		authFailureEvents.emit("event", {
			accountId: row.id,
			accountName: row.name,
			provider: row.provider,
			reason,
		});
	}

	/**
	 * Remove all tracking state for a single account. Used when an account is
	 * deleted so its entries don't linger until the next `cleanupTracking()`
	 * sweep (up to 60s later) or server shutdown.
	 */
	clearAccountTracking(accountId: string): void {
		this.lastRefreshResetTime.delete(accountId);
		this.lastRefreshWithoutReset.delete(accountId);
		this.consecutiveFailures.delete(accountId);
		this.lastFailureProbeAt.delete(accountId);
		if (this.uncountedProbeFailures.delete(accountId)) {
			clearProbeBackoff(accountId);
		}
		this.usageExhaustedAnnouncedFor.delete(accountId);
	}

	/**
	 * Clean up the tracking map by removing entries for accounts that no longer exist
	 * or have auto-refresh disabled
	 */
	private async cleanupTracking(): Promise<void> {
		try {
			// Check if database is available
			if (!this.db) {
				log.warn("Database not available for cleanup tracking");
				return;
			}

			// Get all account IDs that have auto-refresh enabled
			const rows = await this.db.query<{ id: string }>(
				`SELECT id FROM accounts WHERE auto_refresh_enabled = 1 AND provider IN ('anthropic', 'codex', 'zai')`,
			);

			const activeAccountIds = rows.map((row) => row.id);
			const activeAccountIdSet = new Set(activeAccountIds);

			// Remove entries from the maps that are not in the active set
			for (const accountId of this.lastRefreshResetTime.keys()) {
				if (!activeAccountIdSet.has(accountId)) {
					this.lastRefreshResetTime.delete(accountId);
					log.debug(
						`Removed tracking entry for account ${accountId} (no longer exists or auto-refresh disabled)`,
					);
				}
			}

			// And the no-header probe markers
			for (const accountId of this.lastRefreshWithoutReset.keys()) {
				if (!activeAccountIdSet.has(accountId)) {
					this.lastRefreshWithoutReset.delete(accountId);
					log.debug(
						`Removed no-header refresh marker for account ${accountId} (no longer exists or auto-refresh disabled)`,
					);
				}
			}

			// Also clean up consecutive failures for non-active accounts
			for (const accountId of this.consecutiveFailures.keys()) {
				if (!activeAccountIdSet.has(accountId)) {
					this.consecutiveFailures.delete(accountId);
					log.debug(
						`Removed consecutive failure tracking for account ${accountId} (no longer exists or auto-refresh disabled)`,
					);
				}
			}

			// Clean up failure-probe cooldown timestamps for non-active accounts
			for (const accountId of this.lastFailureProbeAt.keys()) {
				if (!activeAccountIdSet.has(accountId)) {
					this.lastFailureProbeAt.delete(accountId);
					log.debug(
						`Removed failure-probe cooldown tracking for account ${accountId} (no longer exists or auto-refresh disabled)`,
					);
				}
			}

			// And the uncounted-failure backoff, for the same reason
			for (const accountId of this.uncountedProbeFailures.keys()) {
				if (!activeAccountIdSet.has(accountId)) {
					this.uncountedProbeFailures.delete(accountId);
					clearProbeBackoff(accountId);
					log.debug(
						`Removed uncounted-failure cooldown tracking for account ${accountId} (no longer exists or auto-refresh disabled)`,
					);
				}
			}

			// And what has already been announced about an exhausted usage window
			for (const accountId of this.usageExhaustedAnnouncedFor.keys()) {
				if (!activeAccountIdSet.has(accountId)) {
					this.usageExhaustedAnnouncedFor.delete(accountId);
					log.debug(
						`Removed exhausted-usage announcement tracking for account ${accountId} (no longer exists or auto-refresh disabled)`,
					);
				}
			}
		} catch (error) {
			if (error instanceof Error) {
				const errorMessage = `Error cleaning up tracking map: ${error.name}: ${error.message}`;
				log.error(errorMessage);
				if (error.stack) {
					// Log the stack trace separately to ensure it's visible
					console.error(`Tracking map cleanup stack trace: ${error.stack}`);
				}
			} else if (error !== undefined && error !== null) {
				log.error(`Error cleaning up tracking map: ${JSON.stringify(error)}`);
			} else {
				log.error(
					"Error cleaning up tracking map: Unknown error (possibly undefined or null)",
				);
			}
			// Don't throw - this is a non-critical cleanup operation
		}
	}

	/**
	 * Pause or resume accounts (zai, deepseek) based on per-account peak_hours_pause_enabled flag.
	 * Only touches accounts that have opted in to peak hours auto-pause.
	 */
	private async checkPeakHoursPause(): Promise<void> {
		// DeepSeek's holiday exemption needs the current calendar. Fetched on the
		// first tick after startup, then weekly: next year's schedule is published
		// around Nov/Dec, so a weekly retry picks it up (current + next year are
		// requested each time). Failures fall back to cached/embedded data.
		// Fire-and-forget so slow feed timeouts never delay pause/resume checks;
		// stamped up front so ticks don't start overlapping refreshes. A transient
		// failure is retried after an hour instead of a week.
		const now = Date.now();
		if (now - this.lastHolidayRefreshAt >= HOLIDAY_REFRESH_INTERVAL_MS) {
			this.lastHolidayRefreshAt = now;
			this.holidayRefresh = refreshChineseHolidays()
				.then((ok) => {
					if (!ok) {
						this.lastHolidayRefreshAt =
							now - HOLIDAY_REFRESH_INTERVAL_MS + HOLIDAY_RETRY_INTERVAL_MS;
					}
				})
				.catch(() => {})
				.finally(() => {
					this.holidayRefresh = null;
				});
		}
		// TokenHarbor's listing refresh can take up to 15s per account, and it
		// feeds the selector rather than any pause decision here. Fire-and-forget
		// like the holiday feed, so a slow TokenHarbor never delays the zai and
		// deepseek checks. The listing module applies its own TTL and dedupes
		// concurrent fetches, so calling it every tick is cheap; the field only
		// stops a second pass starting while one is still running.
		if (!this.tokenHarborPeakRefresh) {
			this.tokenHarborPeakRefresh = this.refreshTokenHarborPeakListings()
				.catch(() => {})
				.finally(() => {
					this.tokenHarborPeakRefresh = null;
				});
		}
		for (const [provider, isPeak] of Object.entries(PEAK_HOUR_CHECKS)) {
			// DeepSeek's decision depends on the holiday calendar. If no calendar
			// covers this year yet (e.g. first tick after startup in 2027+), wait for
			// the in-flight refresh so a holiday isn't classified as a peak weekday.
			// Only DeepSeek waits; zai is ordered first and never blocked.
			if (
				provider === "deepseek" &&
				this.holidayRefresh &&
				!hasChineseHolidayCalendar(new Date().getUTCFullYear())
			) {
				await this.holidayRefresh;
			}
			await this.checkPeakHoursPauseForProvider(provider, isPeak());
		}
	}

	/**
	 * Keep each opted-in TokenHarbor account's model listing warm.
	 *
	 * TokenHarbor peak pricing is per model, so unlike Zai and DeepSeek there is
	 * nothing to pause: the toggle only opts the account in, and the selector
	 * skips it for the specific peak-priced models during their window (see
	 * tokenharbor-peak.ts). This tick exists so the listing is already cached
	 * when a request arrives — the request path never waits on the network. The
	 * module applies its own TTL and failure backoff, so calling it every minute
	 * costs one fetch per hour per account.
	 *
	 * Failures are logged and ignored: an account with no listing routes
	 * unconstrained, which is the safe direction.
	 */
	private async refreshTokenHarborPeakListings(): Promise<void> {
		const accounts = await this.db.query<{
			id: string;
			name: string;
			provider: string;
			custom_endpoint: string | null;
			api_key: string | null;
			peak_hours_pause_enabled: number;
			model_mappings: string | null;
			model_fallbacks: string | null;
		}>(
			// model_mappings/model_fallbacks/custom_endpoint are what
			// `mapModelName` reads: the listing keeps the account row so the
			// request summary can resolve a client model onto the upstream one.
			`SELECT id, name, provider, custom_endpoint, api_key, COALESCE(peak_hours_pause_enabled, 0) as peak_hours_pause_enabled, model_mappings, model_fallbacks
			 FROM accounts WHERE provider IN (?, ?) AND peak_hours_pause_enabled = 1`,
			[TOKENHARBOR_PROVIDER, LEGACY_TOKENHARBOR_PROVIDER],
		);

		for (const row of accounts) {
			const account = row as unknown as Account;
			if (!isTokenHarborAccount(account)) continue;
			try {
				await getTokenHarborPeakListing(account);
			} catch (error) {
				log.warn(
					`TokenHarbor peak listing refresh failed for '${row.name}': ${error}`,
				);
			}
		}
	}

	private async checkPeakHoursPauseForProvider(
		provider: string,
		inPeak: boolean,
	): Promise<void> {
		const accounts = await this.db.query<{
			id: string;
			name: string;
			paused: number;
			pause_reason: string | null;
			peak_hours_pause_enabled: number;
		}>(
			`SELECT id, name, COALESCE(paused, 0) as paused, pause_reason, COALESCE(peak_hours_pause_enabled, 0) as peak_hours_pause_enabled
			 FROM accounts WHERE provider = ? AND peak_hours_pause_enabled = 1`,
			[provider],
		);

		for (const account of accounts) {
			if (inPeak && !account.paused) {
				// Pause account during peak hours
				// SQL-level guard prevents race: if another actor paused the account
				// with a different reason between SELECT and UPDATE, skip it
				await this.db.run(
					"UPDATE accounts SET paused = 1, pause_reason = 'peak_hours' WHERE id = ? AND COALESCE(paused, 0) = 0",
					[account.id],
				);
				log.info(
					`Peak hours pause: paused ${provider} account '${account.name}'`,
				);
			} else if (
				!inPeak &&
				account.paused &&
				account.pause_reason === "peak_hours"
			) {
				// Resume account after peak hours (only if we paused it)
				// SQL-level guard prevents race condition: if manual-pause API changed pause_reason
				// between SELECT and UPDATE, this UPDATE will not affect that account
				await this.db.run(
					"UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ? AND pause_reason = 'peak_hours'",
					[account.id],
				);
				log.info(
					`Peak hours resume: resumed ${provider} account '${account.name}'`,
				);
			}
		}
	}

	/**
	 * Determine if an account should be refreshed based on its reset time and tracking state
	 * @param account - The account to check
	 * @param now - The current timestamp
	 * @returns true if the account should be refreshed, false otherwise
	 */
	/**
	 * How long an account waits after its nth consecutive uncounted failure.
	 * Climbs one rung per failure and stays on the last one, so a chronic
	 * failure settles at twice a day instead of compounding forever.
	 */
	private uncountedFailureCooldownMs(streak: number): number {
		const ladder = this.UNCOUNTED_FAILURE_BACKOFF_MS;
		const rung = Math.min(Math.max(streak, 1), ladder.length) - 1;
		return ladder[rung];
	}

	/** Advance an account one rung up the uncounted-failure ladder. */
	private recordUncountedProbeFailure(
		accountId: string,
		accountName: string,
	): void {
		const streak =
			(this.uncountedProbeFailures.get(accountId)?.streak ?? 0) + 1;
		const at = Date.now();
		this.uncountedProbeFailures.set(accountId, { at, streak });

		// From the 1-hour rung up, the provider has been refusing this account for
		// a sustained stretch, which is evidence about live traffic too — so the
		// load balancer starts sorting it behind accounts with no such history.
		// The short rungs are noise and must not move anything in the queue.
		const cooldown = this.uncountedFailureCooldownMs(streak);
		const penalised = cooldown >= PROBE_BACKOFF_PENALTY_THRESHOLD_MS;
		if (penalised) {
			setProbeBackoff(accountId, at + cooldown);
		}

		log.debug(
			`Uncounted probe failure #${streak} for account ${accountName} — next probe held off for ${cooldown / 60000}m${penalised ? ", and deprioritised in the queue until then" : ""}`,
		);
	}

	/**
	 * True when the usage poller's snapshot says this account's window is spent,
	 * in which case a probe can only come back 429: there is nothing to refresh
	 * before the window resets, and the probe would spend a prompt from the
	 * shared pool to learn that.
	 *
	 * The scheduler has to ask this itself, for two reasons. `rate_limited_until`
	 * cannot carry a long exclusion — applyRateLimitCooldown deliberately clamps
	 * every ordinary 429 bench to min(resetTime, now + backoff) on a 30s→5min
	 * ramp, so even a correctly parsed four-day reset benches the account for
	 * minutes at a time. And the long exclusion that does exist, the usage-aware
	 * strategy's isUsageExhausted over the usage cache, is bypassed for this
	 * caller on purpose: the account selector opens its usage-cap gate for forced
	 * (x-better-ccflare-account-id) requests precisely so probes can get through.
	 * That left the scheduler as the one path with no long hold at all — 329
	 * probes over ten hours against a Codex account whose weekly window had four
	 * days to run (incident 2026-09-15).
	 */
	private isUsageWindowExhausted(
		account: { id: string; name: string; provider: string },
		now: number,
	): boolean {
		// Synchronous, and null both when nothing was ever polled, when the
		// cached snapshot is over ten minutes old, and when the provider has no
		// utilization surface at all. No snapshot means no opinion: the account
		// is probed exactly as it was before.
		const snapshot = getRepresentativeUsageSnapshotForProvider(
			usageCache.get(account.id),
			account.provider,
		);
		if (!snapshot) return false;

		const { utilization, resetMs } = snapshot;
		// The same predicate the selector and /health use, staleness guard
		// included: a 100% reading whose reset has already passed is the poller
		// lagging behind a rollover, not an exhausted window.
		//
		// Deliberately WITHOUT the snapshot's extraUsageAvailable: an account
		// serving on extra usage still has a spent window, and a probe sent to
		// it now would only be billed against that extra usage while learning
		// nothing the traffic path is not already reporting.
		if (!isUsageExhausted(utilization, resetMs, now)) return false;

		const until =
			resetMs === null
				? "until the provider reports a reset"
				: `until ${new Date(resetMs).toISOString()}`;
		const message = `Skipping auto-refresh probe for ${account.name}: usage window is exhausted (${utilization}%) ${until} — nothing to refresh before it resets`;
		const key = resetMs ?? UNKNOWN_USAGE_RESET;
		if (this.usageExhaustedAnnouncedFor.get(account.id) === key) {
			log.debug(message);
		} else {
			this.usageExhaustedAnnouncedFor.set(account.id, key);
			log.info(message);
		}
		return true;
	}

	private shouldRefreshAccount(
		account: {
			id: string;
			name: string;
			provider: string;
			refresh_token: string;
			access_token: string | null;
			expires_at: number | null;
			rate_limit_reset: number | null;
			custom_endpoint: string | null;
			paused: number;
			pause_reason: string | null;
		},
		now: number,
	): boolean {
		// A probe whose failure was deliberately not counted (529, or no response
		// at all) leaves the account unpaused and therefore eligible again on the
		// next tick. Hold it off for as long as its streak has earned, so a
		// provider-side overload cannot turn into one probe per minute — each of
		// which spends a prompt from the shared pool for good.
		const uncounted = this.uncountedProbeFailures.get(account.id);
		if (uncounted) {
			const cooldown = this.uncountedFailureCooldownMs(uncounted.streak);
			if (now - uncounted.at < cooldown) {
				log.debug(
					`Skipping probe for account ${account.name} — ${uncounted.streak} uncounted failure(s) in a row, last one ${Math.round((now - uncounted.at) / 1000)}s ago, backoff ${cooldown / 1000}s`,
				);
				return false;
			}
		}

		// Nothing to refresh while the usage window is spent. Checked ahead of the
		// failure_threshold branch on purpose: that branch probes unconditionally
		// for liveness, and in the 2026-09-15 incident its probe was the one that
		// got answered by a different account, read as a success, and auto-resumed
		// the exhausted one.
		if (this.isUsageWindowExhausted(account, now)) {
			return false;
		}

		// Throttle re-probes of failure_threshold-paused accounts to once per
		// cooldown — avoids burning quota on a dead endpoint every 60s (#199)
		// while still letting it recover automatically (#262).
		if (account.pause_reason === "failure_threshold") {
			const lastProbe = this.lastFailureProbeAt.get(account.id);
			if (lastProbe && now - lastProbe < this.FAILURE_PROBE_COOLDOWN_MS) {
				log.debug(
					`Skipping failure_threshold probe for account ${account.name} — last probe ${Math.round((now - lastProbe) / 1000)}s ago, cooldown ${this.FAILURE_PROBE_COOLDOWN_MS / 1000}s`,
				);
				return false;
			}
			// Cooldown elapsed (or no prior probe) — probe immediately. We're
			// checking endpoint liveness, not whether a new usage window opened,
			// so bypass the normal rate_limit_reset window logic (which would
			// suppress re-probes while a prior window is still active).
			return true;
		}

		// A probe that returned no reset header recorded the reset value it saw.
		// While that value is unchanged the reset-window checks below cannot tell
		// the account was refreshed: a past value still passes resetTimeHasPassed
		// and a future value is newer than the probe time. Suppress the repeat,
		// except for the one probe owed when a reset that was still in the future
		// at probe time has since passed.
		const noResetProbe = this.lastRefreshWithoutReset.get(account.id);
		if (
			noResetProbe &&
			noResetProbe.resetAt === (account.rate_limit_reset ?? null)
		) {
			const resetRolledOver =
				noResetProbe.resetAt !== null &&
				noResetProbe.resetAt > noResetProbe.at &&
				now >= noResetProbe.resetAt;
			if (!resetRolledOver) {
				log.debug(
					`Skipping probe for account ${account.name} — refreshed at ${new Date(noResetProbe.at).toISOString()} and no new reset time has appeared`,
				);
				return false;
			}
		}

		const lastResetTime = this.lastRefreshResetTime.get(account.id);

		// If we've never refreshed this account before, refresh it
		if (!lastResetTime) {
			log.info(`First-time refresh for account: ${account.name}`);
			return true;
		}

		// If no rate_limit_reset is available, skip
		if (!account.rate_limit_reset) {
			return false;
		}

		// Check if the reset time has passed - we need to refresh to get the next window's reset time
		const resetTimeHasPassed = account.rate_limit_reset <= now;
		if (resetTimeHasPassed) {
			log.info(
				`New window detected for account ${account.name}: reset time ${new Date(Number(account.rate_limit_reset)).toISOString()} has passed (now: ${new Date(now).toISOString()}), last refresh was at ${new Date(lastResetTime).toISOString()}`,
			);
			return true;
		}

		// Check if the database has a newer reset time than what we last refreshed
		// This handles the case where an external request updated the reset time
		const isNewerThanLastRefresh = account.rate_limit_reset > lastResetTime;
		if (isNewerThanLastRefresh) {
			log.info(
				`New window detected for account ${account.name}: current reset ${new Date(Number(account.rate_limit_reset)).toISOString()} > last refresh ${new Date(lastResetTime).toISOString()}`,
			);
			return true;
		}

		// Check if the reset time is very old (more than 24 hours) - this indicates a stale reset time that needs refresh
		const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
		if (account.rate_limit_reset < oneDayAgo) {
			log.info(
				`Stale reset time detected for account ${account.name}: ${new Date(Number(account.rate_limit_reset)).toISOString()} is more than 24h old, forcing refresh`,
			);
			return true;
		}

		// The window hasn't renewed yet - skip
		log.debug(
			`No new window for account ${account.name}: current reset ${new Date(Number(account.rate_limit_reset)).toISOString()}, last refresh ${new Date(lastResetTime).toISOString()}, now ${new Date(now).toISOString()}`,
		);
		return false;
	}
}
