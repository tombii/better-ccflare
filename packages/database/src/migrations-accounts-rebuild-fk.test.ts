/**
 * The legacy accounts-table rebuilds (refresh_token NOT NULL, account_tier
 * removal) DROP the accounts table. With foreign-key enforcement on — as the
 * app sets it at connection open — SQLite's implicit DELETE cascades through
 * combo_slots.account_id (ON DELETE CASCADE) and silently removes every slot.
 * These tests run the real migration entry point with the pragma enabled.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { runMigrations } from "./migrations";

function makeLegacyAccountsDb(withAccountTier: boolean): Database {
	const db = new Database(":memory:");
	db.run(`
		CREATE TABLE accounts (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			provider TEXT DEFAULT 'anthropic',
			api_key TEXT,
			refresh_token TEXT NOT NULL DEFAULT '',
			access_token TEXT,
			expires_at INTEGER,
			created_at INTEGER NOT NULL,
			last_used INTEGER,
			request_count INTEGER DEFAULT 0,
			total_requests INTEGER DEFAULT 0,
			priority INTEGER DEFAULT 0,
			rate_limited_until INTEGER,
			session_start INTEGER,
			session_request_count INTEGER DEFAULT 0,
			paused INTEGER DEFAULT 0,
			rate_limit_reset INTEGER,
			rate_limit_status TEXT,
			rate_limit_remaining INTEGER,
			auto_fallback_enabled INTEGER DEFAULT 0,
			custom_endpoint TEXT,
			auto_refresh_enabled INTEGER DEFAULT 0,
			model_mappings TEXT,
			request_transformer TEXT,
			cross_region_mode TEXT DEFAULT 'geographic',
			model_fallbacks TEXT${withAccountTier ? ",\n\t\t\taccount_tier INTEGER DEFAULT 1" : ""}
		)
	`);
	db.run(`
		CREATE TABLE combos (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			description TEXT,
			enabled INTEGER DEFAULT 1,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`);
	db.run(`
		CREATE TABLE combo_slots (
			id TEXT PRIMARY KEY,
			combo_id TEXT NOT NULL,
			account_id TEXT NOT NULL,
			model TEXT NOT NULL,
			priority INTEGER NOT NULL,
			enabled INTEGER DEFAULT 1,
			FOREIGN KEY (combo_id) REFERENCES combos(id) ON DELETE CASCADE,
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`);
	return db;
}

function seed(db: Database): void {
	const now = Date.now();
	db.run(`
		INSERT INTO accounts (id, name, created_at) VALUES ('acct-1', 'acct-1', ${now})
	`);
	db.run(`
		INSERT INTO combos (id, name, created_at, updated_at)
		VALUES ('combo-1', 'combo-1', ${now}, ${now})
	`);
	db.run(`
		INSERT INTO combo_slots (id, combo_id, account_id, model, priority)
		VALUES ('slot-1', 'combo-1', 'acct-1', 'claude-sonnet-4-5', 0)
	`);
}

describe("runMigrations — accounts rebuilds keep foreign-key children", () => {
	let db: Database | null = null;

	afterEach(() => {
		db?.close();
		db = null;
	});

	for (const [label, withAccountTier] of [
		["refresh_token NOT NULL rebuild", false],
		["account_tier removal rebuild", true],
	] as const) {
		it(`keeps combo_slots rows through the ${label}`, () => {
			db = makeLegacyAccountsDb(withAccountTier);
			seed(db);
			db.run("PRAGMA foreign_keys = ON");

			runMigrations(db);

			const slots = db
				.prepare("SELECT id, account_id FROM combo_slots")
				.all() as Array<{ id: string; account_id: string }>;
			expect(slots).toEqual([{ id: "slot-1", account_id: "acct-1" }]);

			const violations = db.prepare("PRAGMA foreign_key_check").all();
			expect(violations).toEqual([]);

			const fk = db.query("PRAGMA foreign_keys").get() as {
				foreign_keys: number;
			};
			expect(fk.foreign_keys).toBe(1);
		});
	}
});
