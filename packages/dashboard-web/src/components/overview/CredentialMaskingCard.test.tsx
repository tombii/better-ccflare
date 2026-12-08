import { describe, expect, it, spyOn } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { api } from "../../api";
import {
	CREDENTIAL_MASKING_QUERY_KEY,
	saveCredentialMasking,
} from "../../hooks/useCredentialMasking";
import { fetchConfigFlag } from "../../lib/config-flag-api";
import { CredentialMaskingCard } from "./CredentialMaskingCard";

// No DOM environment is configured for dashboard-web (no happy-dom/jsdom, no
// @testing-library), so the card is rendered to static markup and the toggle's
// mutation target is exercised directly through saveCredentialMasking.
function render(enabled?: boolean): string {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	if (enabled !== undefined) {
		client.setQueryData(CREDENTIAL_MASKING_QUERY_KEY, {
			enabled,
			source: "file",
		});
	}
	try {
		return renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<CredentialMaskingCard />
			</QueryClientProvider>,
		);
	} finally {
		client.clear();
	}
}

describe("CredentialMaskingCard", () => {
	it("renders the switch off by default", () => {
		const html = render();
		expect(html).toContain('id="credential-masking"');
		expect(html).toContain('aria-checked="false"');
		expect(html).toContain("Credential masking");
		expect(html).toContain("[REDACTED]");
	});

	it("renders the switch on when the GET returns enabled true", () => {
		expect(render(true)).toContain('aria-checked="true"');
	});

	it("reads the flag from the credential-masking endpoint", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const get = spyOn(api, "get").mockResolvedValueOnce({
			enabled: true,
			source: "file",
		});
		try {
			const flag = await client.fetchQuery({
				queryKey: CREDENTIAL_MASKING_QUERY_KEY,
				queryFn: () => fetchConfigFlag("/api/config/credential-masking"),
			});
			expect(flag.enabled).toBe(true);
			expect(get).toHaveBeenCalledWith("/api/config/credential-masking");
		} finally {
			get.mockRestore();
			client.clear();
		}
	});

	it("toggling on POSTs { enabled: true } and applies the server's effective value", async () => {
		const post = spyOn(api, "post").mockResolvedValueOnce({
			success: true,
			enabled: true,
			effective: true,
			source: "file",
		});
		try {
			await expect(saveCredentialMasking(true)).resolves.toEqual({
				enabled: true,
				source: "file",
			});
			expect(post).toHaveBeenCalledWith("/api/config/credential-masking", {
				enabled: true,
			});
		} finally {
			post.mockRestore();
		}
	});
});
