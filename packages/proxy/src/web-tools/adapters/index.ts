/**
 * Adapter registry for local `web_search` interception.
 *
 * Only providers with a working adapter live here — currently `tavily`,
 * `exa`, `parallel`, `deepseek`, `serper`, `brave`, `tinyfish`, `firecrawl`,
 * `keenable`, `nimble`, `linkup` and `searchapi`. The dashboard marks the rest of
 * {@link SEARCH_PROVIDER_CATALOG} as `implemented: false`, so a missing entry
 * is the expected state, not an error.
 */

import type { SearchProviderId } from "@better-ccflare/types";
import type { WebToolAdapterRegistry, WebToolSearchAdapter } from "../types";
import { createBraveAdapter } from "./brave";
import { createDeepSeekAdapter } from "./deepseek";
import { createExaAdapter } from "./exa";
import { createFirecrawlAdapter } from "./firecrawl";
import { createKeenableAdapter } from "./keenable";
import { createLinkupAdapter } from "./linkup";
import { createNimbleAdapter } from "./nimble";
import { createParallelAdapter } from "./parallel";
import { createSearchApiAdapter } from "./searchapi";
import { createSerperAdapter } from "./serper";
import { createTavilyAdapter } from "./tavily";
import { createTinyfishAdapter } from "./tinyfish";

const adapters: WebToolAdapterRegistry = {
	tavily: createTavilyAdapter(),
	exa: createExaAdapter(),
	parallel: createParallelAdapter(),
	deepseek: createDeepSeekAdapter(),
	serper: createSerperAdapter(),
	brave: createBraveAdapter(),
	tinyfish: createTinyfishAdapter(),
	firecrawl: createFirecrawlAdapter(),
	keenable: createKeenableAdapter(),
	nimble: createNimbleAdapter(),
	linkup: createLinkupAdapter(),
	searchapi: createSearchApiAdapter(),
};

/**
 * Look up the adapter for a catalog provider id.
 *
 * Returns `undefined` for every id without an implementation (currently only
 * `perplexity`); callers must treat that as "skip this provider".
 */
export function getWebToolAdapter(
	id: SearchProviderId,
): WebToolSearchAdapter | undefined {
	return adapters[id];
}

export { adapters as webToolAdapterRegistry };
