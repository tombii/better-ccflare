import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "@better-ccflare/config";
import {
	isCredentialMaskingEnabled,
	setCredentialMaskingEnabled,
} from "@better-ccflare/core";
import { createConfigHandlers } from "../config";

afterEach(() => setCredentialMaskingEnabled(false));

describe("credential masking settings API", () => {
	it("reads the default and updates persisted and runtime state", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bcc-mask-api-"));
		try {
			const config = new Config(join(dir, "config.json"));
			const handlers = createConfigHandlers(config);
			expect(await handlers.getCredentialMasking().json()).toEqual({
				enabled: false,
				source: "default",
			});
			for (const enabled of [true, false]) {
				const res = await handlers.setCredentialMasking(
					new Request("http://localhost/api/config/credential-masking", {
						method: "POST",
						body: JSON.stringify({ enabled }),
					}),
				);
				expect(res.status).toBe(200);
				expect(await res.json()).toMatchObject({
					success: true,
					enabled,
					effective: enabled,
					source: "file",
				});
				expect(isCredentialMaskingEnabled()).toBe(enabled);
				expect(
					new Config(join(dir, "config.json")).getCredentialMaskingEnabled(),
				).toBe(enabled);
			}
			const invalid = await handlers.setCredentialMasking(
				new Request("http://localhost/api/config/credential-masking", {
					method: "POST",
					body: '{"enabled":"off"}',
				}),
			);
			expect(invalid.status).toBe(400);
			expect(isCredentialMaskingEnabled()).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
