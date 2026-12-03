import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "./index";

/**
 * The config file holds local_control_secret and provider credentials, so it
 * must not be world-readable. The directory is created 0700 and the file 0600;
 * a pre-existing file with looser permissions is tightened on load.
 */
describe("config file permissions", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "better-ccflare-config-perms-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function modeOf(path: string): number {
		return statSync(path).mode & 0o777;
	}

	it("creates the config directory 0700 and the config file 0600", () => {
		const configDir = join(dir, "nested");
		const configPath = join(configDir, "config.json");

		new Config(configPath);

		expect(modeOf(configDir)).toBe(0o700);
		expect(modeOf(configPath)).toBe(0o600);
	});

	it("tightens an existing world-readable config file to 0600 on load", () => {
		const configPath = join(dir, "config.json");
		writeFileSync(configPath, JSON.stringify({ lb_strategy: "cost" }), "utf8");
		chmodSync(configPath, 0o644);
		expect(modeOf(configPath)).toBe(0o644);

		const config = new Config(configPath);

		expect(config.get("lb_strategy")).toBe("cost");
		expect(modeOf(configPath)).toBe(0o600);
	});
});
