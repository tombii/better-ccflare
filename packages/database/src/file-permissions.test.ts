/**
 * chmod of the DB (and its siblings/backups) is best-effort, but a real
 * failure (EPERM/EACCES/read-only FS) must not be silent: it leaves
 * credentials at their original mode. ENOENT is the expected "sibling not
 * created yet" case and stays quiet.
 */
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Logger } from "@better-ccflare/logger";
import { chmodOwnerOnly } from "./file-permissions";

afterEach(() => {
	mock.restore();
});

function errnoError(code: string): NodeJS.ErrnoException {
	const err = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
	err.code = code;
	return err;
}

describe("chmodOwnerOnly", () => {
	it.skipIf(process.platform === "win32")(
		"logs one warning per path and does not throw on EPERM",
		() => {
			const warn = spyOn(Logger.prototype, "warn").mockImplementation(() => {});
			const chmod = mock((_path: string, _mode: number): void => {
				throw errnoError("EPERM");
			});

			const target = `/fake/db-${Math.random()}.sqlite`;
			expect(() => chmodOwnerOnly(target, 0o600, chmod)).not.toThrow();
			expect(() => chmodOwnerOnly(target, 0o600, chmod)).not.toThrow();

			expect(chmod).toHaveBeenCalledTimes(2);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0]?.[0]).toContain(target);
			expect(warn.mock.calls[0]?.[0]).toContain("EPERM");
		},
	);

	it.skipIf(process.platform === "win32")(
		"stays quiet on ENOENT (sibling not created yet)",
		() => {
			const warn = spyOn(Logger.prototype, "warn").mockImplementation(() => {});
			const chmod = mock((_path: string, _mode: number): void => {
				throw errnoError("ENOENT");
			});

			expect(() =>
				chmodOwnerOnly(
					`/fake/missing-${Math.random()}.sqlite-wal`,
					0o600,
					chmod,
				),
			).not.toThrow();
			expect(chmod).toHaveBeenCalledTimes(1);
			expect(warn).not.toHaveBeenCalled();
		},
	);
});
