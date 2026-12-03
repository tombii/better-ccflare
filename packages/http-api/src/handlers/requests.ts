import type {
	BunSqlAdapter,
	DatabaseOperations,
} from "@better-ccflare/database";
import { jsonResponse } from "@better-ccflare/http-common";
// Subpath, not the package barrel: these are RUNTIME imports, and evaluating
// the barrel first trips the documented types↔core cycle (see the header of
// packages/types/src/request.ts). `types/request` imports nothing.
import {
	toAgentAttributionSource,
	toProjectAttributionSource,
	toStreamTerminalState,
} from "@better-ccflare/types/request";
import type { RequestResponse } from "../types";

const MAX_BODY_PREVIEW_BYTES = 256 * 1024; // 256KB - match response body cap to preserve full conversation history
const MAX_REQUEST_DETAILS_LIMIT = 50;

function truncateBase64(body: unknown): {
	body: string | null;
	truncated: boolean;
} {
	if (!body || typeof body !== "string") {
		return { body: body as string | null, truncated: false };
	}

	try {
		const decoded = Buffer.from(body, "base64");
		if (decoded.length <= MAX_BODY_PREVIEW_BYTES) {
			return { body, truncated: false };
		}

		const sliced = decoded.subarray(0, MAX_BODY_PREVIEW_BYTES);
		return { body: sliced.toString("base64"), truncated: true };
	} catch {
		// If the payload is not valid base64, return null to avoid blowing up the response
		return { body: null, truncated: true };
	}
}

/**
 * Resolves a provider's peak-hours state at a given timestamp. Injected
 * rather than imported: `@better-ccflare/proxy` cannot enter this module's
 * import graph, because requests.ts must load as the first module in a fresh
 * process (see requests-cold-import.test.ts) and the proxy barrel does not.
 */
export type PeakHoursLookup = (
	provider: string | null | undefined,
	ts?: number,
	accountId?: string | null,
	model?: string | null,
) => { active: boolean } | null;

/**
 * Create a requests summary handler (existing functionality)
 */
export function createRequestsSummaryHandler(
	db: BunSqlAdapter,
	peakHoursState: PeakHoursLookup,
) {
	return async (
		limit: number = 50,
		from?: number,
		to?: number,
		offset = 0,
	): Promise<Response> => {
		// Invalid bounds are ignored rather than rejected: the dashboard sends
		// them straight from date inputs, and a bad range must not 400 the list.
		const conditions: string[] = [];
		const params: number[] = [];
		if (Number.isFinite(from)) {
			conditions.push("r.timestamp >= ?");
			params.push(from as number);
		}
		if (Number.isFinite(to)) {
			conditions.push("r.timestamp <= ?");
			params.push(to as number);
		}
		const safeOffset = Number.isInteger(offset) && offset > 0 ? offset : 0;
		const where =
			conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

		const requests = await db.query<{
			id: string;
			timestamp: number;
			method: string;
			path: string;
			account_used: string | null;
			account_name: string | null;
			account_provider: string | null;
			status_code: number | null;
			success: unknown;
			error_message: string | null;
			response_time_ms: number | null;
			failover_attempts: number;
			model: string | null;
			prompt_tokens: number | null;
			completion_tokens: number | null;
			total_tokens: number | null;
			input_tokens: number | null;
			cache_read_input_tokens: number | null;
			cache_creation_input_tokens: number | null;
			output_tokens: number | null;
			cost_usd: number | null;
			agent_used: string | null;
			output_tokens_per_second: number | null;
			api_key_id: string | null;
			api_key_name: string | null;
			billing_type: string | null;
			combo_name: string | null;
			original_model: string | null;
			applied_model: string | null;
			project: string | null;
			project_attribution_source: string | null;
			agent_attribution_source: string | null;
			client_session_id: string | null;
			stream_terminal_state: string | null;
			gateway_hint_request_class: string | null;
			gateway_hint_agent_type: string | null;
			gateway_hint_prev_tool_durations: string | null;
			gateway_hint_compaction: string | null;
			gateway_hint_context_compacted: string | null;
			provider_served: string | null;
			completion_tier: string | null;
		}>(
			`
			SELECT r.*, a.name as account_name, a.provider as account_provider
			FROM requests r
			LEFT JOIN accounts a ON r.account_used = a.id
			${where}
			ORDER BY r.timestamp DESC
			LIMIT ? OFFSET ?
		`,
			[...params, limit, safeOffset],
		);

		const response: RequestResponse[] = requests.map((request) => ({
			id: request.id,
			timestamp: new Date(Number(request.timestamp)).toISOString(),
			method: request.method,
			path: request.path,
			accountUsed: request.account_name || request.account_used,
			statusCode: request.status_code,
			success: !!request.success,
			errorMessage: request.error_message,
			responseTimeMs: request.response_time_ms,
			failoverAttempts: request.failover_attempts,
			model: request.model || undefined,
			promptTokens: request.prompt_tokens || undefined,
			completionTokens: request.completion_tokens || undefined,
			totalTokens: request.total_tokens || undefined,
			inputTokens: request.input_tokens || undefined,
			cacheReadInputTokens: request.cache_read_input_tokens || undefined,
			cacheCreationInputTokens:
				request.cache_creation_input_tokens || undefined,
			outputTokens: request.output_tokens || undefined,
			costUsd: request.cost_usd || undefined,
			agentUsed: request.agent_used || undefined,
			tokensPerSecond: request.output_tokens_per_second || undefined,
			apiKeyId: request.api_key_id || undefined,
			apiKeyName: request.api_key_name || undefined,
			billingType: request.billing_type || undefined,
			comboName: request.combo_name || undefined,
			originalModel: request.original_model || undefined,
			appliedModel: request.applied_model || undefined,
			project: request.project || undefined,
			// All three provenance columns are unconstrained TEXT, so each is
			// narrowed rather than cast — a value the database happens to hold
			// must not reach consumers under a type claiming it cannot exist.
			projectAttributionSource: toProjectAttributionSource(
				request.project_attribution_source,
			),
			agentAttributionSource: toAgentAttributionSource(
				request.agent_attribution_source,
			),
			// The real SSE outcome. A truncated or client-cancelled stream still
			// carries statusCode 200, so this is the only field that tells an
			// operator the response never actually completed — which is why an
			// unrecognized value surfaces as "unknown" here instead of vanishing
			// into the same `undefined` a non-streaming request produces.
			streamTerminalState: toStreamTerminalState(request.stream_terminal_state),
			clientSessionId: request.client_session_id || undefined,
			rateLimited: request.status_code === 429,
			// See the matching field on `Request`/`RequestRow` in
			// @better-ccflare/types/request — pure observability metadata, absent
			// for every client that doesn't opt in.
			gatewayHintRequestClass: request.gateway_hint_request_class || undefined,
			gatewayHintAgentType: request.gateway_hint_agent_type || undefined,
			gatewayHintPrevToolDurations:
				request.gateway_hint_prev_tool_durations || undefined,
			gatewayHintCompaction: request.gateway_hint_compaction || undefined,
			gatewayHintContextCompacted:
				request.gateway_hint_context_compacted || undefined,
			// The backend the provider's own response body named — a fact from
			// the upstream response, absent when the provider does not say.
			providerServed: request.provider_served || undefined,
			// The tier the provider reported it actually ran the request on,
			// absent when it reports none.
			completionTier: request.completion_tier || undefined,
			// Peak state at the request's own timestamp. The provider comes from
			// the account join, not from the request row, so the same rule that
			// drives the auto-pause decides the badge. Mirrors the live SSE
			// summary built in UsageCollector.handleEnd.
			peakHours: peakHoursState(
				request.account_provider,
				Number(request.timestamp),
				request.account_used,
				request.model,
			),
		}));

		return jsonResponse(response);
	};
}

/**
 * Create a detailed requests handler with full payload data
 */
export function createRequestsDetailHandler(dbOps: DatabaseOperations) {
	return async (limit = 100): Promise<Response> => {
		const safeLimit = Math.min(
			Math.max(Number.isFinite(limit) ? limit : 1, 1),
			MAX_REQUEST_DETAILS_LIMIT,
		);
		const rows = await dbOps.listRequestPayloadsWithAccountNames(safeLimit);
		const parsed = rows.map((r) => {
			try {
				const data = (r.json ? JSON.parse(r.json) : {}) as Record<
					string,
					unknown
				>;

				const request = data.request as
					| { body?: string | null; truncated?: boolean }
					| undefined;
				const response = data.response as
					| { body?: string | null; truncated?: boolean }
					| undefined;
				let meta = data.meta as Record<string, unknown> | undefined;
				if (!meta) {
					meta = {};
				}
				meta.limitApplied = safeLimit;
				// Ensure timestamp is always present for UI date rendering,
				// even when no payload json was stored.
				if (meta.timestamp === undefined) {
					meta.timestamp = r.timestamp;
				}

				if (request?.body) {
					const { body, truncated } = truncateBase64(request.body);
					request.body = body;
					if (truncated) {
						request.truncated = true;
						meta.requestBodyTruncated = true;
					}
				}

				if (response?.body) {
					const { body, truncated } = truncateBase64(response.body);
					response.body = body;
					if (truncated) {
						response.truncated = true;
						meta.responseBodyTruncated = true;
					}
				}

				data.request = request;
				data.response = response;

				if (r.account_name) {
					meta.accountName = r.account_name;
				}
				data.meta = meta;

				return { id: r.id, ...data };
			} catch {
				return { id: r.id, error: "Failed to parse payload" };
			}
		});

		return jsonResponse(parsed);
	};
}

/**
 * Create a handler for lazy loading individual request payloads
 * This endpoint supports the performance optimization that eliminates JSON parsing bottleneck
 */
export function createRequestPayloadHandler(dbOps: DatabaseOperations) {
	return async (requestId: string): Promise<Response> => {
		const payload = await dbOps.getRequestPayload(requestId);

		if (!payload) {
			// A missing payload does not mean the request is unknown. Capture is
			// optional, and payloads of requests still active after
			// REQUEST_PAYLOAD_RETENTION_MS are deliberately released to bound
			// memory — so long-running requests routinely have none while their
			// row exists. "Request not found" sends people hunting for a request
			// that is right there.
			return new Response(
				JSON.stringify({
					error: "No payload stored for this request",
					detail:
						"The request itself may exist. Payload capture can be disabled, and payloads of long-running requests are released while the request is still active to bound memory.",
				}),
				{
					status: 404,
					headers: { "Content-Type": "application/json" },
				},
			);
		}

		return jsonResponse(payload);
	};
}
