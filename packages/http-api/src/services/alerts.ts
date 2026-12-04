import type { Config } from "@better-ccflare/config";
import {
	type AlertEvt,
	type AuthFailureEvt,
	alertEvents,
	authFailureEvents,
	getModelRates,
	type RequestEvt,
	requestEvents,
	type SpendLimitExceededEvt,
	spendLimitEvents,
	zoneDayBounds,
} from "@better-ccflare/core";
import type { BunSqlAdapter } from "@better-ccflare/database";
import { Logger } from "@better-ccflare/logger";
import { checkReauthDeadline } from "@better-ccflare/proxy";
import type {
	Account,
	AlertEvent,
	AlertsConfigPayload,
	AlertType,
	RequestResponse,
	RunawayLoopGroup,
} from "@better-ccflare/types";
import {
	type AnomalyRequestRow,
	buildAnomalyInsightsResponse,
	GROUP_KEY_SEPARATOR,
	sanitizeProjectForDisplay,
} from "./anomaly-insights";

const log = new Logger("AlertsService");
const HOUR_MS = 60 * 60 * 1000;
const MAX_ANOMALY_ALERTS_PER_RUN = 25;
// A 45 s delay on a daily threshold is acceptable; this keeps the day-wide
// SUM off the per-request path.
const DAILY_SPEND_CACHE_MS = 45_000;

interface AlertRow {
	id: string;
	timestamp: number;
	type: AlertType;
	severity: AlertEvent["severity"];
	title: string;
	message: string;
	value: number | null;
	threshold: number | null;
	account: string | null;
	model: string | null;
	project: string | null;
	request_id: string | null;
	acknowledged: number;
}

interface DailySpendRow {
	total: number | null;
}

interface TokensPerHourRow {
	total: number | null;
}

interface AnomalySqlRow {
	id: string;
	timestamp: number;
	account: string | null;
	model: string | null;
	project: string | null;
	agent_used: string | null;
	gateway_hint_agent_type: string | null;
	input_tokens: number;
	cache_read_input_tokens: number;
	cache_creation_input_tokens: number;
	output_tokens: number;
	cost_usd: number;
}

export function getAlertsConfig(config: Config): AlertsConfigPayload {
	return {
		dailySpendUsd: config.getAlertDailySpendUsd(),
		tokensPerHour: config.getAlertTokensPerHour(),
		requestTokens: config.getAlertRequestTokens(),
		anomalyEnabled: config.getAlertAnomalyEnabled(),
		anomalyIntervalMinutes: config.getAlertAnomalyIntervalMinutes(),
		anomalyBaselineWindowMinutes: config.getAlertAnomalyBaselineWindowMinutes(),
		loopMinRequests: config.getAlertAnomalyLoopMinRequests(),
		cooldownMinutes: config.getAlertCooldownMinutes(),
		webhookUrl: config.getAlertWebhookUrl(),
	};
}

export function setAlertsConfig(
	config: Config,
	payload: AlertsConfigPayload,
): void {
	// Validate webhookUrl before mutating any fields to avoid partial config state.
	// setAlertWebhookUrl throws ValidationError for non-http(s) URLs; all other
	// setters only clamp/coerce and never throw.
	config.setAlertWebhookUrl(payload.webhookUrl);
	config.setAlertDailySpendUsd(payload.dailySpendUsd);
	config.setAlertTokensPerHour(payload.tokensPerHour);
	config.setAlertRequestTokens(payload.requestTokens);
	config.setAlertAnomalyEnabled(payload.anomalyEnabled);
	config.setAlertAnomalyIntervalMinutes(payload.anomalyIntervalMinutes);
	config.setAlertAnomalyBaselineWindowMinutes(
		payload.anomalyBaselineWindowMinutes,
	);
	config.setAlertAnomalyLoopMinRequests(payload.loopMinRequests);
	config.setAlertCooldownMinutes(payload.cooldownMinutes);
}

export function shouldFireAlert(threshold: number, value: number): boolean {
	return threshold > 0 && value >= threshold;
}

export function buildThresholdAlertId(
	type: AlertType,
	scope: string,
	timestamp: number,
	cooldownMinutes: number,
): string {
	const bucketMs = Math.max(1, cooldownMinutes) * 60 * 1000;
	return `${type}:${scope}:${Math.floor(timestamp / bucketMs)}`;
}

/**
 * Encodes a possibly-null raw value for use inside a cooldown scope key,
 * distinguishing "no value" from a real value that happens to equal the
 * display fallback ("Unknown"). `event.account`/`event.model` on anomaly
 * events are already normalized (null -> "Unknown") for display purposes,
 * so a scope built directly from those two fields cannot tell an account
 * literally named "Unknown" apart from a request with no account at all —
 * this must be built from the raw (pre-normalization) field instead.
 *
 * `model` is attacker-controlled (taken verbatim from the inbound request's
 * JSON `model` field, with no charset restriction — unlike account names,
 * which are validated against patterns.accountName), so no fixed sentinel
 * string is safe: a client could always send a model value equal to
 * whatever sentinel was chosen. Instead, length-prefix the value
 * (`${length}:${value}`) and use a length of 0 for null. Two distinct
 * inputs can never produce the same encoding this way, regardless of what
 * characters either one contains — the length prefix is unambiguous.
 */
function encodeScopePart(raw: string | null): string {
	if (raw === null) return "0:";
	return `${raw.length}:${raw}`;
}

/**
 * The legacy scope joined raw, unencoded segments with ':' — account, model,
 * project, agentUsed — and appended a length-prefixed hint segment only when
 * gatewayHintAgentType was present. Because agentUsed, model and project are
 * client-supplied and colon-legal (agentUsed comes straight from the
 * x-better-ccflare-agent-id / x-anthropic-agent-id / x-claude-code-session-id
 * headers, only length-capped to 256 chars — see agent-interceptor.ts), a
 * loop with agentUsed "x:7:explore" and no hint produced the exact same
 * scope string as a loop with agentUsed "x" and hint "explore":
 * persistAndEmit's cooldown check then silently dropped whichever of the two
 * CRITICAL alerts arrived second.
 *
 * Every segment now goes through encodeScopePart (length-prefix, null ->
 * "0:") and all five segments are joined with GROUP_KEY_SEPARATOR, matching
 * the anomaly_token_outlier/anomaly_output_blowup builders below. The fifth
 * (hint) segment is now always present — no more conditional suffix — so a
 * present vs. absent hint can never shift where a segment boundary falls,
 * making the encoding injective regardless of what characters any segment
 * contains.
 *
 * This changes the id format for every runaway-loop alert, including loops
 * with no hint at all: a loop already sitting in an active cooldown bucket
 * at deploy time will not match its old id and may alert once more before
 * falling back into cooldown under the new id — the same one-time trade-off
 * fc985f77 already accepted when it fixed the sibling builders' scope keys.
 */
export function buildRunawayLoopAlertId(
	loop: RunawayLoopGroup,
	cooldownMinutes: number,
): string {
	const scope = [
		encodeScopePart(loop.account),
		encodeScopePart(loop.model),
		encodeScopePart(loop.project),
		encodeScopePart(loop.agentUsed),
		encodeScopePart(loop.gatewayHintAgentType),
	].join(GROUP_KEY_SEPARATOR);
	return buildThresholdAlertId(
		"anomaly_runaway_loop",
		scope,
		loop.windowEndMs,
		cooldownMinutes,
	);
}

function parseTimestamp(timestamp: string | number): number {
	if (typeof timestamp === "number") return timestamp;
	const parsed = Date.parse(timestamp);
	return Number.isFinite(parsed) ? parsed : Date.now();
}

function requestTokenTotal(request: RequestResponse): number {
	return (
		request.totalTokens ??
		(request.inputTokens ?? 0) +
			(request.cacheReadInputTokens ?? 0) +
			(request.cacheCreationInputTokens ?? 0) +
			(request.outputTokens ?? 0)
	);
}

export function buildRequestTokenAlert(
	request: RequestResponse,
	config: AlertsConfigPayload,
): AlertEvent | null {
	const totalTokens = requestTokenTotal(request);
	if (!shouldFireAlert(config.requestTokens, totalTokens)) return null;
	const timestamp = parseTimestamp(request.timestamp);
	return {
		id: buildThresholdAlertId(
			"request_tokens",
			request.id,
			timestamp,
			config.cooldownMinutes,
		),
		timestamp,
		type: "request_tokens",
		severity: "critical",
		title: "Single request token threshold exceeded",
		message: `Request ${request.id} used ${totalTokens.toLocaleString()} tokens, meeting the configured ${config.requestTokens.toLocaleString()} token threshold.`,
		value: totalTokens,
		threshold: config.requestTokens,
		account: request.accountUsed,
		model: request.model ?? null,
		project: request.project ?? null,
		requestId: request.id,
		acknowledged: false,
	};
}

function toAlertEvent(row: AlertRow): AlertEvent {
	return {
		id: row.id,
		timestamp: Number(row.timestamp),
		type: row.type,
		severity: row.severity,
		title: row.title,
		message: row.message,
		value: row.value == null ? null : Number(row.value),
		threshold: row.threshold == null ? null : Number(row.threshold),
		account: row.account,
		model: row.model,
		// Defence in depth: sanitise at the read boundary so historical
		// alert rows that pre-date the project-extraction fix cannot leak
		// prompt content through the alerts UI. Stored DB data is not
		// modified; only what the dashboard sees is clamped.
		project: sanitizeProjectForDisplay(row.project),
		requestId: row.request_id,
		acknowledged: Boolean(row.acknowledged),
	};
}

function toAnomalyRow(row: AnomalySqlRow): AnomalyRequestRow {
	return {
		id: row.id,
		timestamp: Number(row.timestamp) || 0,
		account: row.account,
		model: row.model,
		// Preserve the original project so the runaway-loop grouping key
		// (account, model, project) sees distinct values for two projects
		// that share a 63-char prefix but differ at the last char. The
		// DB-side project is already sanitised at write time by
		// sanitizeProjectName in proxy/src/project-attribution.ts
		// (PROJECT_NAME_MAX_LEN=64, C0 control chars stripped). Display
		// truncation for the API response below lives in the response
		// builder, not here — truncation before detection makes the
		// detector itself collapse distinct projects into one loop.
		project: row.project,
		agentUsed: row.agent_used,
		gatewayHintAgentType: row.gateway_hint_agent_type,
		inputTokens: Number(row.input_tokens) || 0,
		cacheReadInputTokens: Number(row.cache_read_input_tokens) || 0,
		cacheCreationInputTokens: Number(row.cache_creation_input_tokens) || 0,
		outputTokens: Number(row.output_tokens) || 0,
		costUsd: Number(row.cost_usd) || 0,
	};
}

export class AlertService {
	private readonly db: BunSqlAdapter;
	private readonly config: Config;
	private readonly requestListener: (event: RequestEvt) => void;
	private readonly authFailureListener: (event: AuthFailureEvt) => void;
	private readonly spendLimitListener: (event: SpendLimitExceededEvt) => void;
	private readonly configChangeListener: ({ key }: { key: string }) => void;
	private readonly getAccounts: () => Promise<Account[]>;
	private anomalyTimer: ReturnType<typeof setInterval> | null = null;
	private reauthDeadlineTimer: ReturnType<typeof setInterval> | null = null;
	private stopped = false;
	private dailySpendCache: {
		dayStartMs: number;
		total: number;
		expiresAt: number;
	} | null = null;

	constructor(
		db: BunSqlAdapter,
		config: Config,
		// Defaults to an empty accessor so existing call sites (and tests) that
		// construct AlertService without a third argument keep compiling; the
		// reauth-deadline timer below then simply has nothing to check.
		getAccounts: () => Promise<Account[]> = () => Promise.resolve([]),
	) {
		this.db = db;
		this.config = config;
		this.getAccounts = getAccounts;
		this.requestListener = (event) => {
			if (event.type === "summary") {
				// Alert evaluation runs the aggregate-threshold queries below,
				// which can reject (e.g. a PG statement-timeout during a DB
				// slowdown, #451). This listener is invoked from an async event
				// handler, so an unhandled rejection here would crash the proxy
				// with exit code 1 — catch and log instead.
				this.evaluateRequest(event.payload).catch((error) => {
					log.error(
						`Alert evaluation failed for request ${event.payload.id}: ${(error as Error).message}`,
					);
				});
			}
		};
		this.authFailureListener = (event) => {
			// Same rationale as the requestListener above: handleAuthFailure
			// calls persistAndEmit, whose cooldown pre-check (`SELECT id FROM
			// alerts`) runs outside persistAndEmit's own try/catch and can
			// reject on a PG timeout (#451). This listener is invoked from an
			// async event handler, so an unhandled rejection here would crash
			// the proxy with exit code 1 — catch and log instead.
			this.handleAuthFailure(event).catch((error) => {
				log.error(
					`Auth-failure alert evaluation failed for account ${event.accountId}: ${(error as Error).message}`,
				);
			});
		};
		// Same catch-and-log rationale as the two listeners above: this is
		// invoked from an async event handler, so an unhandled rejection would
		// take the proxy down with exit code 1.
		this.spendLimitListener = (event) => {
			this.handleSpendLimitExceeded(event).catch((error) => {
				log.error(
					`Spend-limit alert evaluation failed for key ${event.apiKeyId}: ${(error as Error).message}`,
				);
			});
		};
		this.configChangeListener = ({ key }: { key: string }) => {
			if (
				key === "alert_anomaly_enabled" ||
				key === "alert_anomaly_interval_minutes"
			) {
				this.restartAnomalyTimer();
			}
		};
	}

	start(): void {
		this.stopped = false;
		requestEvents.on("event", this.requestListener);
		this.config.on("change", this.configChangeListener);
		authFailureEvents.on("event", this.authFailureListener);
		spendLimitEvents.on("event", this.spendLimitListener);
		this.restartAnomalyTimer();
		this.restartReauthDeadlineTimer();
		// Perform an initial check immediately rather than waiting a full hour
		// for the first interval tick to fire (mirrors token-health-service's
		// startHealthChecks, which does the same for the token-health timer).
		this.handleReauthDeadlines().catch((error) => {
			log.error(
				`Initial reauth-deadline check failed: ${(error as Error).message}`,
			);
		});
	}

	stop(): void {
		this.stopped = true;
		requestEvents.off("event", this.requestListener);
		this.config.off("change", this.configChangeListener);
		authFailureEvents.off("event", this.authFailureListener);
		spendLimitEvents.off("event", this.spendLimitListener);
		if (this.anomalyTimer) {
			clearInterval(this.anomalyTimer);
			this.anomalyTimer = null;
		}
		if (this.reauthDeadlineTimer) {
			clearInterval(this.reauthDeadlineTimer);
			this.reauthDeadlineTimer = null;
		}
	}

	/**
	 * A WARN-mode API key has gone past its spend limit.
	 *
	 * Only warn-mode keys reach here: a block-mode key is refused by the proxy
	 * and the refusal is already a recorded, failed request. Warn mode refuses
	 * nothing, so without this the overage would be visible only to whoever
	 * happened to open the dashboard.
	 *
	 * "warning", not "critical": nothing is broken and nothing is being
	 * refused. The operator chose warn-only, and this reports what they asked
	 * to be told. Each limit row has its own cooldown, so an exceeded model
	 * budget does not suppress a warning for another window on the same key.
	 */
	private async handleSpendLimitExceeded(
		event: SpendLimitExceededEvt,
	): Promise<void> {
		const timestamp = Date.now();
		const config = getAlertsConfig(this.config);
		const name = event.apiKeyName ?? event.apiKeyId;
		const alert: AlertEvent = {
			id: buildThresholdAlertId(
				"api_key_spend_limit",
				event.limitId ? `${event.apiKeyId}:${event.limitId}` : event.apiKeyId,
				timestamp,
				config.cooldownMinutes,
			),
			timestamp,
			type: "api_key_spend_limit",
			severity: "warning",
			title: "API key over its spend limit",
			message: `API key ${name} has spent $${event.spentUsd.toFixed(4)} against its $${event.limitUsd} ${event.window} limit. The limit is set to warn only, so requests are still being served.`,
			value: event.spentUsd,
			threshold: event.limitUsd,
			account: null,
			model: null,
			project: null,
			requestId: null,
			acknowledged: false,
		};
		await this.persistAndEmit(alert, config.webhookUrl);
	}

	private async handleAuthFailure(event: AuthFailureEvt): Promise<void> {
		const timestamp = Date.now();
		const config = getAlertsConfig(this.config);
		const alert: AlertEvent = {
			id: buildThresholdAlertId(
				"auth_failure",
				event.accountId,
				timestamp,
				config.cooldownMinutes,
			),
			timestamp,
			type: "auth_failure",
			severity: "critical",
			title: "Account authentication failed",
			message: `Account ${event.accountName} (${event.provider}) requires re-authentication: ${event.reason}`,
			value: null,
			threshold: null,
			account: event.accountName,
			model: null,
			project: null,
			requestId: null,
			acknowledged: false,
		};
		await this.persistAndEmit(alert, config.webhookUrl);
	}

	private async handleReauthDeadlines(): Promise<void> {
		if (this.stopped) return;
		let accounts: Account[];
		try {
			accounts = await this.getAccounts();
		} catch (error) {
			log.error(
				`Failed to fetch accounts for reauth-deadline check: ${(error as Error).message}`,
			);
			return;
		}
		const config = getAlertsConfig(this.config);
		for (const account of accounts) {
			if (account.requires_reauth) continue; // already hard-locked; covered by the existing auth_failure alert
			try {
				const result = checkReauthDeadline(account);
				if (!result || result.status === "ok") continue;
				// "expired" (deadline already passed) is treated as equally urgent as
				// "critical" (deadline imminent) — same severity, same cooldown
				// cadence. It covers accounts with a recorded manual reauth whose
				// predicted deadline has passed. Accounts without that timestamp have
				// an unknown deadline and are already skipped above (checkReauthDeadline
				// / computeReauthDeadline return null) — there is no fallback to
				// created_at.
				const isUrgent =
					result.status === "critical" || result.status === "expired";
				if (this.stopped) return;
				const timestamp = Date.now();
				// Critical/expired-tier alerts re-fire at most once per hour (the
				// deadline is imminent or already past, so staleness matters);
				// warning-tier re-fires at most once per day, so accounts sitting in
				// "warning" for its ~2.5-day span (3 days down to 12 hours before the
				// deadline) don't spam an alert per hourly timer tick.
				const bucketMinutes = isUrgent ? 60 : 1440;
				const title =
					result.status === "expired"
						? "Reauthentication deadline passed"
						: "Reauthentication deadline approaching";
				const alert: AlertEvent = {
					id: buildThresholdAlertId(
						"reauth_deadline_warning",
						`${account.id}:${result.status}`,
						timestamp,
						bucketMinutes,
					),
					timestamp,
					type: "reauth_deadline_warning",
					severity: isUrgent ? "critical" : "warning",
					title,
					message: `Account ${account.name} (${account.provider}) ${result.message} — run: bun run cli --reauthenticate "${account.name}"`,
					value:
						result.status === "critical" || result.status === "expired"
							? result.hoursUntilDeadline
							: result.daysUntilDeadline,
					threshold: null,
					account: account.name,
					model: null,
					project: null,
					requestId: null,
					acknowledged: false,
				};
				await this.persistAndEmit(alert, config.webhookUrl);
			} catch (error) {
				// Isolate one account's failure (e.g. a PG statement timeout inside
				// persistAndEmit, #451) so it cannot abort the whole sweep — without
				// this, every account after the failing one in iteration order would
				// silently miss its reauth-deadline check for this cycle.
				log.error(
					`Reauth-deadline check failed for account ${account.name}: ${(error as Error).message}`,
				);
			}
		}
	}

	private restartReauthDeadlineTimer(): void {
		if (this.reauthDeadlineTimer) {
			clearInterval(this.reauthDeadlineTimer);
			this.reauthDeadlineTimer = null;
		}
		// No config.anomalyEnabled-style toggle here by design — this feature
		// intentionally reuses the existing alert system without adding new
		// configuration surface, so the check always runs.
		this.reauthDeadlineTimer = setInterval(
			() => {
				// Same rationale as the anomaly timer below: this callback fires an
				// async function with no caller to await it, so an unhandled
				// rejection (e.g. a PG timeout, or getAccounts() throwing) would
				// otherwise crash the proxy.
				this.handleReauthDeadlines().catch((error) => {
					log.error(
						`Reauth-deadline evaluation failed: ${(error as Error).message}`,
					);
				});
			},
			60 * 60 * 1000,
		);
	}

	private restartAnomalyTimer(): void {
		if (this.anomalyTimer) {
			clearInterval(this.anomalyTimer);
			this.anomalyTimer = null;
		}
		const config = getAlertsConfig(this.config);
		if (!config.anomalyEnabled) return;
		this.anomalyTimer = setInterval(
			() => {
				// Same rationale as evaluateRequest above: this timer callback
				// fires an async function with no caller to await it, so an
				// unhandled rejection (e.g. a PG timeout on the anomaly window
				// query, #451) would otherwise crash the proxy.
				this.evaluateAnomalies().catch((error) => {
					log.error(`Anomaly evaluation failed: ${(error as Error).message}`);
				});
			},
			config.anomalyIntervalMinutes * 60 * 1000,
		);
	}

	async evaluateRequest(request: RequestResponse): Promise<void> {
		const config = getAlertsConfig(this.config);
		const alerts: AlertEvent[] = [];
		const requestAlert = buildRequestTokenAlert(request, config);
		if (requestAlert) alerts.push(requestAlert);
		const timestamp = parseTimestamp(request.timestamp);
		alerts.push(
			...(await this.buildAggregateAlerts(timestamp, request, config)),
		);
		for (const alert of alerts) {
			await this.persistAndEmit(alert, config.webhookUrl);
		}
	}

	async listAlerts(limit = 100): Promise<AlertEvent[]> {
		const rows = await this.db.query<AlertRow>(
			`SELECT * FROM alerts ORDER BY timestamp DESC LIMIT ?`,
			[Math.max(1, Math.min(500, Math.round(limit)))],
		);
		return rows.map(toAlertEvent);
	}

	async getUnacknowledgedCount(): Promise<number> {
		const row = await this.db.get<{ count: number }>(
			`SELECT COUNT(*) as count FROM alerts WHERE acknowledged = 0`,
		);
		return Number(row?.count) || 0;
	}

	async acknowledgeAlert(id: string): Promise<boolean> {
		const row = await this.db.get<{ cnt: number }>(
			`SELECT COUNT(*) as cnt FROM alerts WHERE id = ?`,
			[id],
		);
		// Bun.SQL returns COUNT(*) on PostgreSQL as a JavaScript string (BIGINT
		// is stringified, see Bun#22188). Strict equality `row.cnt === 0` is
		// always false under that serialization, so the "missing id" branch
		// never fires on PG. Coerce to Number first — the same coercion
		// getUnacknowledgedCount() uses one method above.
		if (!row || Number(row.cnt) === 0) return false;
		await this.db.run(`UPDATE alerts SET acknowledged = 1 WHERE id = ?`, [id]);
		return true;
	}

	async acknowledgeAll(): Promise<void> {
		await this.db.run(
			`UPDATE alerts SET acknowledged = 1 WHERE acknowledged = 0`,
		);
	}

	private async buildAggregateAlerts(
		timestamp: number,
		request: RequestResponse,
		config: AlertsConfigPayload,
	): Promise<AlertEvent[]> {
		const alerts: AlertEvent[] = [];
		if (config.dailySpendUsd > 0) {
			// The daily-spend day follows NIGHT_TZ for consistency with the
			// night window (empty = UTC).
			const { startMs, endMs } = zoneDayBounds(
				timestamp,
				this.config.getNightTz?.() || "UTC",
			);
			const cached = this.dailySpendCache;
			let total: number;
			if (
				cached &&
				cached.dayStartMs === startMs &&
				cached.expiresAt > Date.now()
			) {
				total = cached.total;
			} else {
				const row = await this.db.get<DailySpendRow>(
					`SELECT SUM(COALESCE(cost_usd, 0)) as total FROM requests WHERE timestamp >= ? AND timestamp < ?`,
					[startMs, endMs],
				);
				total = Number(row?.total) || 0;
				this.dailySpendCache = {
					dayStartMs: startMs,
					total,
					expiresAt: Date.now() + DAILY_SPEND_CACHE_MS,
				};
			}
			if (shouldFireAlert(config.dailySpendUsd, total)) {
				alerts.push({
					id: buildThresholdAlertId(
						"daily_spend",
						"global",
						timestamp,
						config.cooldownMinutes,
					),
					timestamp,
					type: "daily_spend",
					severity: "warning",
					title: "Daily spend threshold exceeded",
					message: `Daily spend reached $${total.toFixed(2)}, meeting the configured $${config.dailySpendUsd.toFixed(2)} threshold.`,
					value: total,
					threshold: config.dailySpendUsd,
					account: null,
					model: null,
					project: request.project ?? null,
					requestId: request.id,
					acknowledged: false,
				});
			}
		}
		if (config.tokensPerHour > 0) {
			const row = await this.db.get<TokensPerHourRow>(
				`SELECT SUM(COALESCE(total_tokens, 0)) as total FROM requests WHERE timestamp >= ?`,
				[timestamp - HOUR_MS],
			);
			const total = Number(row?.total) || 0;
			if (shouldFireAlert(config.tokensPerHour, total)) {
				alerts.push({
					id: buildThresholdAlertId(
						"tokens_per_hour",
						"global",
						timestamp,
						config.cooldownMinutes,
					),
					timestamp,
					type: "tokens_per_hour",
					severity: "warning",
					title: "Hourly token threshold exceeded",
					message: `The last hour used ${total.toLocaleString()} tokens, meeting the configured ${config.tokensPerHour.toLocaleString()} token threshold.`,
					value: total,
					threshold: config.tokensPerHour,
					account: null,
					model: null,
					project: request.project ?? null,
					requestId: request.id,
					acknowledged: false,
				});
			}
		}
		return alerts;
	}

	async evaluateAnomalies(): Promise<void> {
		const config = getAlertsConfig(this.config);
		if (!config.anomalyEnabled) return;
		const baselineWindowMinutes = config.anomalyBaselineWindowMinutes;
		const intervalMinutes = config.anomalyIntervalMinutes;
		// Query one wider window spanning both the baseline history and the
		// scoring interval, then partition client-side below into two
		// GENUINELY DISJOINT sets: rows strictly before scoringSince feed the
		// baseline, rows at/after scoringSince are what gets scored. This
		// keeps the DB hit to a single query instead of two, while still
		// upholding the leave-one-out contract documented on
		// detectTokenOutliers (issue #410) — a scored row must never also be
		// a member of its own baseline population.
		//
		// The query window must be ADDITIVE (baselineWindowMinutes +
		// intervalMinutes), not Math.max(...). Math.max collapses to just
		// intervalMinutes whenever baselineWindowMinutes <= intervalMinutes
		// (a valid config — nothing prevents anomalyBaselineWindowMinutes
		// from being set lower than anomalyIntervalMinutes), which would
		// fetch ONLY the scoring interval's worth of history. Every fetched
		// row would then have timestamp >= scoringSince, so baselineRows
		// would come up empty and every anomaly would silently go
		// undetected. The additive formula guarantees the fetch always
		// extends a full baselineWindowMinutes further back than
		// scoringSince, regardless of how intervalMinutes compares to it.
		const scoringSince = Date.now() - intervalMinutes * 60 * 1000;
		const baselineSince = scoringSince - baselineWindowMinutes * 60 * 1000;
		const allRows = (
			await this.db.query<AnomalySqlRow>(
				`
				SELECT
					r.id as id,
					r.timestamp as timestamp,
					a.name as account,
					r.model as model,
					r.project as project,
					r.agent_used as agent_used,
					r.gateway_hint_agent_type as gateway_hint_agent_type,
					COALESCE(r.input_tokens, 0) as input_tokens,
					COALESCE(r.cache_read_input_tokens, 0) as cache_read_input_tokens,
					COALESCE(r.cache_creation_input_tokens, 0) as cache_creation_input_tokens,
					COALESCE(r.output_tokens, 0) as output_tokens,
					COALESCE(r.cost_usd, 0) as cost_usd
				FROM requests r
				LEFT JOIN accounts a ON a.id = r.account_used
				WHERE r.timestamp >= ?
				ORDER BY r.timestamp DESC
				-- Truncation keeps the newest rows, which are the ones scored.
				LIMIT 100000
			`,
				[baselineSince],
			)
		).map(toAnomalyRow);
		if (allRows.length === 0) return;
		// Partition by timestamp so the two sets never share a row: baseline is
		// strictly OLDER history (up to a full baselineWindowMinutes wide),
		// scoring is the recent slice.
		const baselineRows = allRows.filter((row) => row.timestamp < scoringSince);
		const scoringRows = allRows.filter((row) => row.timestamp >= scoringSince);
		if (scoringRows.length === 0) return;
		const modelIds = [
			...new Set(
				scoringRows
					.map((row) => row.model)
					.filter((model): model is string => model != null && model !== ""),
			),
		];
		const rateList = await Promise.all(
			modelIds.map((modelId) => getModelRates(modelId)),
		);
		const rates = new Map(
			modelIds.map((modelId, index) => [modelId, rateList[index]]),
		);
		const response = buildAnomalyInsightsResponse({
			baselineRows,
			scoringRows,
			rates,
			options: {
				range: `${intervalMinutes}m`,
				baselineWindowMinutes,
				truncated: false,
				loopMinRequests: config.loopMinRequests,
			},
		});
		const alerts: AlertEvent[] = [];
		for (const event of response.tokenOutliers.slice(
			0,
			MAX_ANOMALY_ALERTS_PER_RUN,
		)) {
			alerts.push({
				id: buildThresholdAlertId(
					"anomaly_token_outlier",
					`${encodeScopePart(event.accountRaw)}${GROUP_KEY_SEPARATOR}${encodeScopePart(event.modelRaw)}`,
					event.timestamp,
					config.cooldownMinutes,
				),
				timestamp: event.timestamp,
				type: "anomaly_token_outlier",
				severity: "warning",
				title: "Token usage anomaly detected",
				message: `Request ${event.requestId} used ${event.value.toLocaleString()} tokens (${(event.value / event.approxBaselineMedian).toFixed(1)}x the account/model baseline of ~${Math.round(event.approxBaselineMedian).toLocaleString()}; anomaly score ${event.zScore.toFixed(1)}).`,
				value: event.value,
				threshold: null,
				account: event.account,
				model: event.model,
				project: event.project,
				requestId: event.requestId,
				acknowledged: false,
			});
		}
		for (const event of response.outputBlowups.slice(
			0,
			MAX_ANOMALY_ALERTS_PER_RUN,
		)) {
			alerts.push({
				id: buildThresholdAlertId(
					"anomaly_output_blowup",
					`${encodeScopePart(event.accountRaw)}${GROUP_KEY_SEPARATOR}${encodeScopePart(event.modelRaw)}`,
					event.timestamp,
					config.cooldownMinutes,
				),
				timestamp: event.timestamp,
				type: "anomaly_output_blowup",
				severity: "warning",
				title: "Output token blowup detected",
				message: `Request ${event.requestId} returned ${event.value.toLocaleString()} output tokens (${(event.value / event.approxBaselineMedian).toFixed(1)}x the account/model baseline of ~${Math.round(event.approxBaselineMedian).toLocaleString()} output tokens; anomaly score ${event.zScore.toFixed(1)}).`,
				value: event.value,
				threshold: null,
				account: event.account,
				model: event.model,
				project: event.project,
				requestId: event.requestId,
				acknowledged: false,
			});
		}
		for (const loop of response.runawayLoops.slice(
			0,
			MAX_ANOMALY_ALERTS_PER_RUN,
		)) {
			alerts.push({
				id: buildRunawayLoopAlertId(loop, config.cooldownMinutes),
				timestamp: loop.windowEndMs,
				type: "anomaly_runaway_loop",
				severity: "critical",
				title: "Runaway loop detected",
				message: `${loop.requests} near-identical requests were sent in a short window by ${loop.agentUsed ?? "an unattributed agent"}${loop.gatewayHintAgentType ? ` (agent type ${loop.gatewayHintAgentType})` : ""} for ${loop.model}.`,
				value: loop.requests,
				threshold: null,
				account: loop.account,
				model: loop.model,
				project: loop.project,
				requestId: null,
				acknowledged: false,
			});
		}
		for (const group of response.misrouting.slice(
			0,
			MAX_ANOMALY_ALERTS_PER_RUN,
		)) {
			alerts.push({
				id: buildThresholdAlertId(
					"anomaly_model_misrouting",
					`${group.account}:${group.model}`,
					Date.now(),
					config.cooldownMinutes,
				),
				timestamp: Date.now(),
				type: "anomaly_model_misrouting",
				severity: "info",
				title: "Potential model misrouting detected",
				message: `${group.requests} short requests used expensive model ${group.model}.`,
				value: group.requests,
				threshold: null,
				account: group.account,
				model: group.model,
				project: null,
				requestId: group.exampleRequestIds[0] ?? null,
				acknowledged: false,
			});
		}
		for (const alert of alerts) {
			await this.persistAndEmit(alert, config.webhookUrl);
		}
	}

	private async persistAndEmit(
		alert: AlertEvent,
		webhookUrl: string,
	): Promise<void> {
		// Check if a row with this cooldown-bucket ID already exists before inserting.
		// If it does, the alert is within its cooldown window — skip emission entirely
		// to avoid SSE storms and duplicate webhook deliveries.
		const existing = await this.db.get<{ id: string }>(
			`SELECT id FROM alerts WHERE id = ?`,
			[alert.id],
		);
		if (existing) return;

		// INSERT OR IGNORE is SQLite-only; PostgreSQL uses ON CONFLICT DO NOTHING.
		// The pre-check above makes the conflict clause functionally redundant, but
		// keeping it defends against a race between the SELECT and INSERT.
		const conflictClause = this.db.isSQLite ? "INSERT OR IGNORE" : "INSERT";
		const onConflictClause = this.db.isSQLite
			? ""
			: "ON CONFLICT (id) DO NOTHING";
		try {
			await this.db.run(
				`
				${conflictClause} INTO alerts (
					id, timestamp, type, severity, title, message, value, threshold,
					account, model, project, request_id, acknowledged
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				${onConflictClause}
			`,
				[
					alert.id,
					alert.timestamp,
					alert.type,
					alert.severity,
					alert.title,
					alert.message,
					alert.value,
					alert.threshold,
					alert.account,
					alert.model,
					alert.project,
					alert.requestId,
					alert.acknowledged ? 1 : 0,
				],
			);
		} catch (error) {
			// Alerts are best-effort telemetry — a persistence failure must not
			// terminate the proxy (the listener is invoked from an async event
			// handler, so an unhandled rejection crashes Bun with exit code 1).
			log.error(
				`Failed to persist ${alert.type} alert: ${(error as Error).message}`,
			);
			return;
		}
		const event: AlertEvt = { type: "alert", payload: alert };
		alertEvents.emit("event", event);
		if (webhookUrl) {
			void this.deliverWebhook(webhookUrl, alert);
		}
	}

	private async deliverWebhook(
		webhookUrl: string,
		alert: AlertEvent,
	): Promise<void> {
		try {
			await fetch(webhookUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ type: "alert", alert }),
			});
		} catch (error) {
			log.warn(`Alert webhook delivery failed: ${(error as Error).message}`);
		}
	}
}
