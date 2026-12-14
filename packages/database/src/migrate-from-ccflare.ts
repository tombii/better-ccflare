import { Database } from "bun:sqlite";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	renameSync,
	unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import { getLegacyDbPath, resolveDbPath } from "./paths";

/**
 * Restrict a SQLite database file and its WAL/SHM siblings to owner-only.
 * The copied DB holds OAuth tokens and provider keys, but VACUUM INTO creates
 * it 0644 under a default umask. Best-effort: chmod is unsupported on Windows
 * and some filesystems.
 */
function restrictDbFilePermissions(dbPath: string): void {
	if (process.platform === "win32") return;
	for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
		try {
			chmodSync(file, 0o600);
		} catch {
			// Sibling absent or filesystem doesn't support permissions.
		}
	}
}

/**
 * Whether the operator chose the database path explicitly, rather than the
 * path being derived from the platform config directory.
 */
function hasExplicitDbPath(): boolean {
	return Boolean(
		process.env.BETTER_CCFLARE_DB_PATH || process.env.ccflare_DB_PATH,
	);
}

/**
 * Migrate from legacy ccflare database to better-ccflare
 * This function:
 * 1. Skips entirely when a database path is set explicitly
 * 2. Checks if better-ccflare.db exists (if yes, no migration needed)
 * 3. Checks if legacy ccflare.db exists
 * 4. Copies ccflare.db and related files to better-ccflare.db location
 *
 * @returns true if migration was performed, false otherwise
 */
export function migrateFromCcflare(): boolean {
	// An explicit `BETTER_CCFLARE_DB_PATH` is a deliberate choice of database
	// — an isolated test instance, a container, a new deployment. Copying a
	// legacy database (accounts and their stored tokens included) into it is
	// never what the caller asked for, so honour the choice and do nothing.
	// The absence of the target file is the *trigger* for a default install,
	// not a licence to import into any path.
	if (hasExplicitDbPath()) {
		return false;
	}

	const newDbPath = resolveDbPath();
	const legacyDbPath = getLegacyDbPath();

	// If new DB already exists, no migration needed
	if (existsSync(newDbPath)) {
		return false;
	}

	// If legacy DB doesn't exist, no migration possible
	if (!existsSync(legacyDbPath)) {
		return false;
	}

	try {
		// Ensure target directory exists
		const newDbDir = dirname(newDbPath);
		if (!existsSync(newDbDir)) {
			mkdirSync(newDbDir, { recursive: true, mode: 0o700 });
		}

		// VACUUM INTO takes a consistent snapshot through SQLite's pager, so a
		// live legacy app (or a checkpoint mid-copy) can't leave the copied main
		// file paired with a stale -wal. The snapshot is self-contained, so the
		// legacy -wal/-shm are deliberately NOT copied afterwards.
		// Two-phase rename: VACUUM writes `<target>.partial` then the rename
		// makes the real path appear atomically, so a crash can't leave a
		// half-written database behind.
		const partialPath = `${newDbPath}.partial`;
		// Single-quote doubling is SQLite's literal escaping (backslash is not
		// special). VACUUM INTO does not accept host parameter binding for the
		// destination path.
		const escapedPartialPath = partialPath.replace(/'/g, "''");
		let legacyDb: Database | undefined;
		try {
			// An options object needs an explicit flag or bun:sqlite throws
			// SQLITE_MISUSE. VACUUM INTO only reads the source, so a read-only
			// handle suffices even while the legacy app holds the WAL open.
			legacyDb = new Database(legacyDbPath, {
				readonly: true,
				create: false,
			});
			// VACUUM INTO refuses if the target exists, and a crash during an
			// earlier attempt may have left one behind. Unlink directly and
			// swallow ENOENT (no exists+unlink TOCTOU window).
			try {
				unlinkSync(partialPath);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
			}
			legacyDb.exec(`VACUUM INTO '${escapedPartialPath}'`);
		} finally {
			legacyDb?.close();
		}

		renameSync(partialPath, newDbPath);
		restrictDbFilePermissions(newDbPath);
		console.log(`✅ Migrated database from ${legacyDbPath} to ${newDbPath}`);

		console.log(`
⚠️  Migration complete! Your ccflare data has been copied to better-ccflare.
   The original ccflare files have been left intact for safety.
   You can delete them manually if desired: ${dirname(legacyDbPath)}/
`);

		return true;
	} catch (error) {
		// Best-effort cleanup of a half-written snapshot.
		try {
			unlinkSync(`${newDbPath}.partial`);
		} catch {
			// ENOENT is the normal case (VACUUM never created it).
		}
		console.error(`❌ Failed to migrate database: ${error}`);
		return false;
	}
}
