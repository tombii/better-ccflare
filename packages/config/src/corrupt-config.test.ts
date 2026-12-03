import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "./index";

/**
 * A config file that fails to parse must not be silently replaced. The next
 * write (any set(), or a get() that falls back to a default) serialises the
 * whole in-memory object, so starting from {} would erase every setting on
 * disk. The bad file is preserved and the app boots on defaults.
 */
describe("corrupt config file", () => {
	let dir: string;
	let configPath: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "better-ccflare-config-corrupt-"));
		configPath = join(dir, "config.json");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("preserves the unparseable file when the next access writes", () => {
		const corruptContent = '{"lb_strategy": "cost", "broken":';
		writeFileSync(configPath, corruptContent, "utf8");

		const config = new Config(configPath);
		// Boot survives on defaults rather than throwing.
		expect(config.get("lb_strategy")).toBeUndefined();

		config.set("lb_strategy", "round-robin");

		const preserved = readdirSync(dir).filter((name) =>
			name.startsWith("config.json.corrupt-"),
		);
		expect(preserved).toHaveLength(1);
		expect(readFileSync(join(dir, preserved[0]!), "utf8")).toBe(corruptContent);

		// The new file holds only the state written after the failure.
		expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
			lb_strategy: "round-robin",
		});
	});

	it("refuses to overwrite the original when preservation fails", () => {
		const corruptContent = '{"lb_strategy": "cost", "broken":';
		writeFileSync(configPath, corruptContent, "utf8");

		// Simulates a writable single-file bind mount, where renameSync fails.
		class UnpreservableConfig extends Config {
			protected override preserveCorruptConfigFile(
				_content: string | null,
			): boolean {
				return false;
			}
		}

		const config = new UnpreservableConfig(configPath);
		expect(config.get("lb_strategy")).toBeUndefined();

		// In-memory state still works, but the file on disk is left untouched.
		config.set("lb_strategy", "round-robin");
		expect(config.get("lb_strategy")).toBe("round-robin");
		expect(readFileSync(configPath, "utf8")).toBe(corruptContent);
	});

	it("preserves it when the first access is a get() with a default", () => {
		const corruptContent = "not json at all";
		writeFileSync(configPath, corruptContent, "utf8");

		const config = new Config(configPath);
		expect(config.get("lb_strategy", "round-robin")).toBe("round-robin");

		const preserved = readdirSync(dir).filter((name) =>
			name.startsWith("config.json.corrupt-"),
		);
		expect(preserved).toHaveLength(1);
		expect(readFileSync(join(dir, preserved[0]!), "utf8")).toBe(corruptContent);
		expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
			lb_strategy: "round-robin",
		});
	});
});
