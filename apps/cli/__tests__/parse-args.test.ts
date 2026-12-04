import { describe, expect, it } from "bun:test";
import { parseArgs } from "../src/main";

describe("parseArgs --flag=value syntax", () => {
	it("parses --priority=10 the same as --priority 10", () => {
		expect(parseArgs(["--priority=10"]).priority).toBe(10);
		expect(parseArgs(["--priority", "10"]).priority).toBe(10);
	});

	it("splits only on the first = so the value may contain =", () => {
		expect(parseArgs(["--set-model=a=b"]).setModel).toBe("a=b");
		expect(parseArgs(["--set-model", "a=b"]).setModel).toBe("a=b");
	});
});
