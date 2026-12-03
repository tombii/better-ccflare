import { describe, expect, it } from "bun:test";
import { isDebugAccessAllowed } from "../debug-access";

describe("isDebugAccessAllowed", () => {
	describe("loopback is always allowed", () => {
		for (const address of [
			"127.0.0.1",
			"127.1.2.3",
			"::1",
			"::ffff:127.0.0.1",
			"::ffff:7f00:1",
			"0:0:0:0:0:0:0:1",
		]) {
			it(`allows ${address} in both modes`, () => {
				expect(isDebugAccessAllowed(address, false)).toBe(true);
				expect(isDebugAccessAllowed(address, true)).toBe(true);
			});
		}
	});

	describe("private ranges are allowed only with allowLan", () => {
		for (const address of [
			"10.1.2.3",
			"172.16.0.1",
			"172.31.255.254",
			"192.168.1.5",
			"100.64.0.1",
			"fc00::1",
			"fd12:3456::1",
			"fe80::1",
			"febf::1",
			"::ffff:192.168.1.5",
		]) {
			it(`${address}: rejected by default, allowed with allowLan`, () => {
				expect(isDebugAccessAllowed(address, false)).toBe(false);
				expect(isDebugAccessAllowed(address, true)).toBe(true);
			});
		}
	});

	describe("everything else is rejected in both modes", () => {
		for (const address of [
			"8.8.8.8",
			"169.254.169.254",
			"0.0.0.0",
			"172.32.0.1",
			"172.15.255.255",
			"2001:4860:4860::8888",
			"::ffff:8.8.8.8",
			"::ffff:808:808",
			"::ffff:0.0.0.0",
			"fec0::1",
		]) {
			it(`rejects ${address}`, () => {
				expect(isDebugAccessAllowed(address, false)).toBe(false);
				expect(isDebugAccessAllowed(address, true)).toBe(false);
			});
		}
	});

	describe("fails closed on missing or malformed input", () => {
		for (const address of [
			null,
			undefined,
			"",
			"   ",
			"localhost",
			"127.0.0.1.evil",
		]) {
			it(`rejects ${JSON.stringify(address)}`, () => {
				expect(isDebugAccessAllowed(address, false)).toBe(false);
				expect(isDebugAccessAllowed(address, true)).toBe(false);
			});
		}
	});
});
