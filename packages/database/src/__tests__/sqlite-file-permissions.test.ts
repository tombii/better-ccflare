/**
 * The SQLite database stores OAuth refresh/access tokens and plaintext
 * search-provider keys. With a default umask the file was created 0644 and
 * its parent directory 0755 — world-readable. Both must be owner-only.
 *
 * Only the app's own config directory is tightened: an explicit
 * `BETTER_CCFLARE_DB_PATH` may point into a shared project directory whose
 * permissions are not ours to change. The DB file itself is always 0600.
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

const ENV_KEYS = [
	"XDG_CONFIG_HOME",
	"LOCALAPPDATA",
	"APPDATA",
	"BETTER_CCFLARE_DB_PATH",
	"ccflare_DB_PATH",
] as const;

describe("SQLite file permissions", () => {
	let root: string;
	const saved: Record<string, string | undefined> = {};

	beforeEach(() => {
		for (const key of ENV_KEYS) saved[key] = process.env[key];
		delete process.env.BETTER_CCFLARE_DB_PATH;
		delete process.env.ccflare_DB_PATH;
		root = mkdtempSync(join(tmpdir(), "ccflare-perms-"));
	});

	afterEach(() => {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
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
		"tightens an existing default config directory on open",
		async () => {
			// Upgraded installs already have the config dir, so mkdirSync's mode
			// never applies. Opening the default-path DB must tighten it.
			process.env.XDG_CONFIG_HOME = root;
			process.env.LOCALAPPDATA = root;
			process.env.APPDATA = root;
			const configDir = join(root, "better-ccflare");
			mkdirSync(configDir);
			chmodSync(configDir, 0o755);
			expect(hasGroupOrOtherAccess(configDir)).toBe(true); // precondition

			const db = new DatabaseOperations();
			try {
				expect(hasGroupOrOtherAccess(configDir)).toBe(false);
			} finally {
				await db.dispose();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"leaves an explicit DB path's directory untouched but locks the file",
		async () => {
			// A dev/test DB in a project dir must not chmod the project dir.
			const projectDir = join(root, "project");
			mkdirSync(projectDir);
			chmodSync(projectDir, 0o755);
			expect(hasGroupOrOtherAccess(projectDir)).toBe(true); // precondition

			const dbPath = join(projectDir, "dev.db");
			const db = new DatabaseOperations(dbPath);
			try {
				expect(hasGroupOrOtherAccess(projectDir)).toBe(true);
				expect(hasGroupOrOtherAccess(dbPath)).toBe(false);
			} finally {
				await db.dispose();
			}
		},
	);
});
