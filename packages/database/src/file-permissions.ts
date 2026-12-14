import { chmodSync } from "node:fs";

/**
 * Best-effort owner-only chmod. `chmod` is unsupported on Windows and some
 * filesystems (FAT, read-only mounts) reject it; neither should fail startup
 * or a migration, so errors are swallowed.
 */
export function chmodOwnerOnly(filePath: string, mode: 0o600 | 0o700): void {
	if (process.platform === "win32") return;
	try {
		chmodSync(filePath, mode);
	} catch {
		// Missing file or filesystem without UNIX permission bits.
	}
}

/**
 * Restrict a SQLite database and its WAL/SHM siblings to owner-only. The DB
 * stores OAuth tokens and provider keys, but SQLite creates these files 0644
 * under a default umask.
 */
export function restrictDbFilePermissions(dbPath: string): void {
	for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
		chmodOwnerOnly(file, 0o600);
	}
}
