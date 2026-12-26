import type { AllowedModel } from "./agent";
import type {
	AgentAttributionSource,
	ProjectAttributionSource,
} from "./request";

/** Combo slot routing info — maps each returned account to its slot's model override */
export interface ComboSlotInfo {
	/** The combo name (null when not using combo routing) */
	comboName: string | null;
	/** Ordered list of { accountId, modelOverride } for combo slots, indexed by position in the returned accounts array */
	slots: Array<{ accountId: string; modelOverride: string }>;
	/**
	 * Every ENABLED slot in the combo definition, independent of this request's
	 * availability filtering. `slots` above is the per-request routable subset
	 * (index-aligned with the returned accounts); this is the stable definition
	 * for decisions that must not change as slots cool down — e.g. whether an
	 * account has another model slot (comboHasSiblingModel in proxy-operations).
	 */
	definitionSlots?: Array<{ accountId: string; modelOverride: string }>;
}

export interface RequestMeta {
	/** Cost-tracking generation at ingress; null means this request is unpriced. */
	costTrackingEpoch?: number | null;
	id: string;
	method: string;
	path: string;
	timestamp: number;
	agentUsed?: string | null;
	project?: string | null;
	projectAttributionSource?: ProjectAttributionSource | null;
	agentAttributionSource?: AgentAttributionSource | null;
	headers?: Headers;
	/** Active combo name (set when combo routing is used) */
	comboName?: string | null;
	/** Combo slot index being attempted (set per-iteration in proxy loop) */
	comboSlotIndex?: number | null;
	/**
	 * Set by `proxyWithAccount` when this attempt failed because the upstream
	 * rejected the request's image input. Reset before each attempt by the caller
	 * loop, which reads it back afterwards and counts the trues: an attempt that
	 * refused the image is one of the two ways a route becomes *known* blind for
	 * the terminal `vision_unsupported` verdict (the other is the capability
	 * cache). A refusal the model-cycling fallback suppressed does NOT set it —
	 * that response belongs to a fallback alias, so it is not evidence about the
	 * (account, model) pair the verdict is asking about.
	 */
	visionRejected?: boolean;
	/**
	 * The upstream's message when this attempt failed because the request is
	 * larger than a substitute model's context window. Reset before each attempt.
	 */
	contextOverflow?: string;
	/** Per-client session id (from request body metadata.user_id) for session-affinity routing. */
	clientSessionId?: string | null;
	/** Model the client originally requested, before any agent-preference rewrite. */
	originalModel?: string | null;
	/** Client model used for per-model budgets, preserved across combo routing. */
	limitModel?: string | null;
	/** Model actually forwarded upstream after an agent-preference rewrite (equal to originalModel when none occurred). */
	appliedModel?: string | null;
}

export interface AgentUpdatePayload {
	description?: string;
	/** `null` (or the string "inherit") reverts the agent to inheriting the session model. */
	model?: AllowedModel | null;
	tools?: string[];
	color?: string;
	systemPrompt?: string;
	mode?: "all" | "edit" | "read-only" | "execution" | "custom";
}

// Retention and maintenance API shapes
export interface RetentionGetResponse {
	payloadDays: number;
	requestDays: number;
	storePayloads: boolean;
}

export interface RetentionSetRequest {
	payloadDays?: number;
	requestDays?: number;
	storePayloads?: boolean;
}

export interface CleanupResponse {
	removedRequests: number;
	removedPayloads: number;
	payloadCutoffIso: string | null;
	requestCutoffIso: string;
	dbSizeBytes: number;
	tableRowCounts: Array<{ name: string; rowCount: number; dataBytes?: number }>;
}
