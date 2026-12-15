import { chmodSync } from "node:fs";
import { Logger } from "@better-ccflare/logger";

const log = new Logger("FilePermissions");

/**
 * Paths already warned about. A persistent failure (EPERM/EACCES/read-only
 * FS) would otherwise re-log on every open; one warning per path is enough
 * for the operator to notice.
 */
const warnedPaths = new Set<string>();

/**
 * Best-effort owner-only chmod. `chmod` is unsupported on Windows (no-op).
 * ENOENT is expected — a `-wal`/`-shm` sibling may not exist yet — but any
 * other failure means credentials may still be group/other-readable, so it
 * is logged once per path. Never throws: startup and migrations continue.
 */
export function chmodOwnerOnly(
	filePath: string,
	mode: 0o600 | 0o700,
	// Injectable for tests; production always uses the real chmodSync.
	chmod: typeof chmodSync = chmodSync,
): void {
	if (process.platform === "win32") return;
	try {
		chmod(filePath, mode);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return;
		if (warnedPaths.has(filePath)) return;
		warnedPaths.add(filePath);
		log.warn(
			`Could not restrict permissions on ${filePath} (${code ?? "unknown error"}): ${(err as Error).message}. It may be readable by other users.`,
		);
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
