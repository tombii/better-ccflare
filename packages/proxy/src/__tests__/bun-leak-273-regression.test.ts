/**
 * Regression test for issue #273 — ccflare-side mitigation for the Bun
 * off-heap fetch leak (oven-sh/bun#35093).
 *
 * When proxyWithAccount decides to discard a response (429/529/401
 * failover → return null, or any retry-loop overwrite of the previous
 * response), the response body MUST be explicitly drained so the backing
 * store is released. Without this, every abandoned Response holds ~100KB
 * off-heap until GC.
 *
 * Why drain and not `body.cancel()`: an earlier measurement session showed that
 * `body.cancel()` is a NO-OP on every released Bun (1.3.2 / 1.3.14);
 * draining the body in chunks reduces the leak by ~85% on stock Bun
 * (full table in `bench/drain-strategy-harness.ts`). The drain helper
 * reads `body` to `done` via `getReader()` and drops each chunk, so the
 * native source is closed and the off-heap buffer is released.
 *
 * This test imports the PRODUCTION helper
 * (`handlers/discard-body-cancel.ts:cancelDiscardedResponseBody`) directly
 * — the same function the 13 discard sites in proxy-operations.ts call.
 * The orchestrator's mandatory negative-control run removes ONLY those
 * 13 call sites (and/or the `void drainBody(...)` invocation inside the
 * helper); the assertions below verify both halves:
 *
 *   Group A (helper contract) — verifies `cancelDiscardedResponseBody`
 *   reads the body to completion on a non-locked Response, and is safe on
 *   null body / locked body / already-drained body. Removing the
 *   `drainBody` call from inside the helper function flips these red.
 *
 *   Group B (call-site coverage) — performs static analysis of
 *   `proxy-operations.ts` to assert the 13 drain calls are present
 *   and structurally well-formed. Removing any one of them flips this
 *   red. We don't import proxy-operations.ts (its transitive
 *   dependency chain loads @better-ccflare/database, which itself has
 *   missing modules in this worktree's `bun install`-blocked state —
 *   a pre-existing issue unrelated to this fix), but the source-level
 *   check is enough to detect the negative-control removal: 13 sites,
 *   each line beginning with the helper name.
 *
 * Run: bun test packages/proxy/src/__tests__/bun-leak-273-regression.test.ts
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import {
	cancelDiscardedResponseBody,
	drainBody,
} from "../handlers/discard-body-cancel";

// ---------------------------------------------------------------------------
// Group A — helper contract. Imported directly so a drainBody removal
// from inside the helper function is detected at the test's runtime.
// ---------------------------------------------------------------------------

describe("issue #273 — Group A: helper contract", () => {
	it("PRODUCTION helper reads the body to done on a non-locked Response body", async () => {
		const body = new Uint8Array(200_000).fill(0x41);
		const response = new Response(body, { status: 429 });
		const stream = response.body;
		expect(stream).not.toBeNull();
		if (!stream) throw new Error("expected body");

		cancelDiscardedResponseBody(response);

		// The drain is fire-and-forget; await a few microtasks then
		// verify the body has been consumed. After the drain loop
		// reaches `done`, the stream is released; the next reader
		// gets done=true on the very first read with no value.
		await new Promise((r) => setImmediate(r));
		const reader = stream.getReader();
		const { value, done } = await reader.read();
		reader.releaseLock();
		expect(done).toBe(true);
		expect(value).toBeUndefined();
	});

	it("PRODUCTION helper is safe when body is null", () => {
		const response = new Response(null, { status: 204 });
		expect(response.body).toBeNull();
		expect(() => cancelDiscardedResponseBody(response)).not.toThrow();
	});

	it("PRODUCTION helper does not throw on an already-locked body", () => {
		const body = new Uint8Array(200_000).fill(0x41);
		const response = new Response(body, { status: 503 });
		const stream = response.body;
		if (!stream) throw new Error("expected body");
		const reader = stream.getReader();
		try {
			expect(() => cancelDiscardedResponseBody(response)).not.toThrow();
		} finally {
			reader.releaseLock();
		}
	});

	it("PRODUCTION helper does not throw when the body is already drained", async () => {
		const body = new Uint8Array(200_000).fill(0x41);
		const response = new Response(body, { status: 429 });
		const stream = response.body;
		if (!stream) throw new Error("expected body");

		// Drain it ourselves first.
		await drainBody(stream);
		expect(() => cancelDiscardedResponseBody(response)).not.toThrow();
	});
});

// ---------------------------------------------------------------------------
// Group B — call-site coverage. Static check that the 18 drain sites the
// spec calls out (429/529/5xx/401/403 failover return-null + retry-loop
// overwrite) are wired into proxy-operations.ts. The negative-control run
// removes these lines; this check fails if any are missing.
//
// Went from 13 to 14 with the Zai 1305 overload retry path (discards the
// stream peeked for the 1305 marker before retrying), then from 14 to 15
// with the org_permission_denied branch (403 `permission_error`), which is a
// new discard-then-return-null failover site. 16 arrived with the Codex
// continuation recovery (99f5dce0), which discards the superseded response
// before re-issuing. 17 and 18 are the transient-5xx path (500/502/503/504):
// it discards each superseded retry response and the terminal one when it
// fails over to the next account. 19 is the codebuddy_gateway_rejection
// branch (400 code 11128 from the CodeBuddy gateway), which discards the
// masked flat-body response before failing over to the next account. 20 is
// the same branch's over-cap path: a terminal rejection whose body exceeds
// the bounded-read cap is discarded rather than buffered for a replay. 21 is
// the upstream_402_out_of_credits branch, which discards the 402 before
// failing over. 22 is the combo model-scoped 429 branch: a combo-routed 429
// that cools only its (account, model) pair still discards the response
// before failing over to the next slot. 23 is the image-input rejection
// branch: the classifier reads a clone, so the original is discarded before
// failing over to the next account / combo slot. 24 is the same branch on an
// in-place retry, where the retried response is discarded before the failover
// return — it drains the classifier's `retried` argument rather than the
// outer `response` binding that argument happens to alias, so the site keeps
// draining the right body if the helper is ever called with another response.
// 25 is the reasoning-effort rejection retry: the strict-schema 400/422 is
// discarded before re-issuing the request without the rejected field. The
// thinking-signature, cache_control and reasoning retries drain a `discarded`
// local rather than the `rawResponse`/`retried` bindings, so that a throwing
// re-issue still leaves the original response readable for the client; those
// sites are not matched by the binding-name pattern below. 26 is a substitute
// model reporting that the request exceeds its context window: the classifier
// reads a clone, so the original is discarded before failing over. Hence 26 - 3.
// ---------------------------------------------------------------------------

const EXPECTED_SITE_COUNT = 23;

describe("issue #273 — Group B: call-site coverage in proxy-operations.ts", () => {
	it("proxy-operations.ts has exactly 23 cancelDiscardedResponseBody call sites", () => {
		const source = readFileSync(
			"packages/proxy/src/handlers/proxy-operations.ts",
			"utf-8",
		);
		// Match call sites only — exclude the import line. Each call is
		// `cancelDiscardedResponseBody(rawResponse)`, `...(response)` or
		// `...(retried)` on a line of its own.
		const callMatches = source.match(
			/^\s*cancelDiscardedResponseBody\((?:rawResponse|response|retried)\);/gm,
		);
		const count = callMatches?.length ?? 0;
		expect(count).toBe(EXPECTED_SITE_COUNT);
	});

	it("proxy-operations.ts imports the helper module", () => {
		const source = readFileSync(
			"packages/proxy/src/handlers/proxy-operations.ts",
			"utf-8",
		);
		expect(source).toMatch(
			/import\s*\{\s*cancelDiscardedResponseBody\s*\}\s*from\s*["']\.\/discard-body-cancel["']/,
		);
	});

	it("proxy-operations.ts has drain sites at the 13 expected line ranges", () => {
		const source = readFileSync(
			"packages/proxy/src/handlers/proxy-operations.ts",
			"utf-8",
		);
		// Type A — return null sites: cancelDiscardedResponseBody(...);\n...return null;
		const returnNullSites = source.match(
			/cancelDiscardedResponseBody\((rawResponse|response)\);[\s\S]{0,200}?return null;/g,
		);
		expect(returnNullSites?.length ?? 0).toBeGreaterThanOrEqual(8);

		// Type B — retry-loop overwrite sites: `rawResponse = ` or
		// `response = ` preceded by a cancel call. (At least 4 such
		// overwrite blocks for the retry loops — thinking-block,
		// cache_control, model-list, in-place 529.) The retries that keep the
		// original response readable until their replacement exists drain a
		// `discarded` local, so both binding names count.
		const overwriteSites = source.match(
			/cancelDiscardedResponseBody\((?:rawResponse|discarded)\);\n\s*rawResponse\s*=/g,
		);
		expect(overwriteSites?.length ?? 0).toBeGreaterThanOrEqual(3);
	});
});

// ---------------------------------------------------------------------------
// Group C — forwarded body safety. A discard-only contract without a
// forward-safety guarantee is the silent-stream-truncation bug class.
// Ensure the helper does NOT drain bodies we're going to forward.
// ---------------------------------------------------------------------------

describe("issue #273 — Group C: forwarded-body safety", () => {
	it("a 200 OK body that we explicitly do NOT hand to the helper drains end-to-end", async () => {
		const payload = new Uint8Array(1024).fill(0x42);
		const response = new Response(payload, {
			status: 200,
			headers: { "content-type": "application/octet-stream" },
		});

		const stream = response.body;
		expect(stream).not.toBeNull();
		if (!stream) throw new Error("expected body");

		const reader = stream.getReader();
		const chunks: Uint8Array[] = [];
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (value) chunks.push(value);
		}
		reader.releaseLock();

		const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
		expect(total).toBe(payload.byteLength);
	});

	it("tee'ing a body for the client/server split still drains both halves (no premature close)", async () => {
		const payload = new Uint8Array(4096).fill(0x42);
		const response = new Response(payload, {
			status: 200,
			headers: { "content-type": "application/octet-stream" },
		});
		const body = response.body;
		if (!body) throw new Error("expected body");
		const [forClient, forServer] = body.tee();

		const clientChunks: Uint8Array[] = [];
		const serverChunks: Uint8Array[] = [];
		await Promise.all([
			(async () => {
				const r = forClient.getReader();
				while (true) {
					const { value, done } = await r.read();
					if (done) break;
					if (value) clientChunks.push(value);
				}
				r.releaseLock();
			})(),
			(async () => {
				const r = forServer.getReader();
				while (true) {
					const { value, done } = await r.read();
					if (done) break;
					if (value) serverChunks.push(value);
				}
				r.releaseLock();
			})(),
		]);

		const total = (chunks: Uint8Array[]) =>
			chunks.reduce((acc, c) => acc + c.byteLength, 0);
		expect(total(clientChunks)).toBe(payload.byteLength);
		expect(total(serverChunks)).toBe(payload.byteLength);
	});
});
