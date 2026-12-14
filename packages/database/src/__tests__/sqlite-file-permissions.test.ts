/**
 * The SQLite database stores OAuth refresh/access tokens and plaintext
 * search-provider keys. With a default umask the file was created 0644 and
 * its parent directory 0755 — world-readable. Both must be owner-only.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseOperations } from "../database-operations";

/** True when any group/other access bit is set. */
function hasGroupOrOtherAccess(path: string): boolean {
	return (statSync(path).mode & 0o077) !== 0;
}

describe("SQLite file permissions", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "ccflare-perms-"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it.skipIf(process.platform === "win32")(
		"creates the database directory and file owner-only",
		async () => {
			// The DB lives in a directory the constructor must create, so this
			// actually exercises mkdirSync's mode rather than mkdtemp's.
			const dbPath = join(root, "nested", "better-ccflare.db");
			const db = new DatabaseOperations(dbPath);
			try {
				expect(hasGroupOrOtherAccess(join(root, "nested"))).toBe(false);
				expect(hasGroupOrOtherAccess(dbPath)).toBe(false);
				for (const suffix of ["-wal", "-shm"]) {
					if (existsSync(`${dbPath}${suffix}`)) {
						expect(hasGroupOrOtherAccess(`${dbPath}${suffix}`)).toBe(false);
					}
				}
			} finally {
				await db.dispose();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"tightens an existing group/other-readable directory on open",
		async () => {
			// Upgraded installs already have the directory, so mkdirSync's mode
			// never applies. Opening the DB must tighten it.
			const dbDir = join(root, "existing");
			mkdirSync(dbDir);
			chmodSync(dbDir, 0o755);
			expect(hasGroupOrOtherAccess(dbDir)).toBe(true); // precondition

			const db = new DatabaseOperations(join(dbDir, "better-ccflare.db"));
			try {
				expect(hasGroupOrOtherAccess(dbDir)).toBe(false);
			} finally {
				await db.dispose();
			}
		},
	);
});
