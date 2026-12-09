import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "./index";

describe("credential masking configuration", () => {
	it("defaults off and persists an explicit on and off across reloads", () => {
		const dir = mkdtempSync(join(tmpdir(), "bcc-mask-config-"));
		try {
			const path = join(dir, "config.json");
			const config = new Config(path);
			expect(config.getCredentialMaskingEnabled()).toBe(false);
			expect(config.getCredentialMaskingEnabledSource()).toBe("default");
			config.setCredentialMaskingEnabled(true);
			expect(new Config(path).getCredentialMaskingEnabled()).toBe(true);
			expect(config.getCredentialMaskingEnabledSource()).toBe("file");
			config.setCredentialMaskingEnabled(false);
			expect(new Config(path).getCredentialMaskingEnabled()).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
