/**
 * OAuth loopback-callback state validation helpers.
 *
 * The callback URL is attacker-reachable (any page can navigate the browser to
 * the loopback redirect), so the `state` echoed back must match the value
 * embedded in the authorization URL before the code is exchanged.
 */

/**
 * Fail closed unless the returned state exactly matches the expected state.
 */
export function assertValidOAuthState(
	returned: string | null,
	expected: string | null,
): void {
	if (!expected || !returned || returned !== expected) {
		throw new Error(
			"OAuth state mismatch — callback rejected (possible CSRF attack).",
		);
	}
}

/**
 * Parse a loopback callback URL, validating `state` before returning the code.
 */
export function parseOAuthCallback(
	rawUrl: string,
	expectedState: string | null,
): { code: string; state: string } {
	const url = new URL(rawUrl, "http://localhost:1455");
	const state = url.searchParams.get("state");
	assertValidOAuthState(state, expectedState);

	const code = url.searchParams.get("code");
	if (!code) {
		throw new Error("No authorization code received in callback.");
	}

	return { code, state: state as string };
}

interface CallbackResponse {
	writeHead(status: number, headers: Record<string, string>): void;
	end(body: string): void;
}

const SUCCESS_PAGE =
	"<html><body><h2>Authentication successful!</h2><p>You can close this tab and return to the terminal.</p></body></html>";
const FAILURE_PAGE =
	"<html><body><h2>Authentication failed.</h2><p>Invalid OAuth callback. You can close this tab and return to the terminal.</p></body></html>";

/**
 * Build the loopback callback handler. `onResult` receives an error for a
 * rejected callback and is never given a code for one, so the caller cannot
 * exchange an injected code by mistake.
 */
export function createOAuthCallbackHandler(
	expectedState: string | null,
	onResult: (
		error: Error | null,
		result?: { code: string; state: string },
	) => void,
): (req: { url?: string }, res: CallbackResponse) => void {
	return (req, res) => {
		if (!req.url?.startsWith("/auth/callback")) return;

		try {
			const result = parseOAuthCallback(req.url, expectedState);
			res.writeHead(200, { "Content-Type": "text/html" });
			res.end(SUCCESS_PAGE);
			onResult(null, result);
		} catch (error) {
			res.writeHead(400, { "Content-Type": "text/html" });
			res.end(FAILURE_PAGE);
			onResult(error instanceof Error ? error : new Error(String(error)));
		}
	};
}
