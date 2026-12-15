import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureSchema, runMigrations } from "../src/migrations";

describe("Database Migrations - Tier Column Removal", () => {
	let db: Database;

	beforeEach(() => {
		// Create an in-memory database for testing
		db = new Database(":memory:");
	});

	afterEach(() => {
		db.close();
	});

	it("should handle migration when tier columns do not exist", () => {
		// Initialize the schema without tier columns
		ensureSchema(db);

		// Run migrations (should complete without errors even without tier columns)
		expect(() => {
			runMigrations(db);
		}).not.toThrow();

		// Verify that the basic schema is still intact
		const accountsColumns = db
			.prepare("PRAGMA table_info(accounts)")
			.all() as Array<{ name: string }>;
		const columnNames = accountsColumns.map((col) => col.name);

		// Verify that essential columns still exist after migration
		expect(columnNames).toContain("id");
		expect(columnNames).toContain("name");
		expect(columnNames).toContain("provider");
		expect(columnNames).toContain("priority");
		expect(columnNames).toContain("request_transformer");
		expect(columnNames).not.toContain("account_tier"); // Should not exist initially
	});

	it("adds a nullable request_transformer column for existing accounts", () => {
		ensureSchema(db);
		db.prepare("ALTER TABLE accounts DROP COLUMN request_transformer").run();
		db.prepare(
			`INSERT INTO accounts (id, name, provider, refresh_token, created_at) VALUES (?, ?, ?, ?, ?)`,
		).run(
			"transformer-existing",
			"transformer",
			"openai-compatible",
			"",
			Date.now(),
		);

		runMigrations(db);

		const column = (
			db.prepare("PRAGMA table_info(accounts)").all() as Array<{
				name: string;
				type: string;
				notnull: number;
				dflt_value: string | null;
			}>
		).find((entry) => entry.name === "request_transformer");
		expect(column?.type.toUpperCase()).toBe("TEXT");
		expect(column?.notnull).toBe(0);
		expect(column?.dflt_value).toBeNull();
		expect(
			db
				.prepare("SELECT request_transformer FROM accounts WHERE id = ?")
				.get("transformer-existing"),
		).toEqual({ request_transformer: null });
	});

	it("should remove account_tier column from accounts table if it exists", () => {
		// Create schema with tier column (simulate old schema)
		db.exec(`
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider TEXT DEFAULT 'anthropic',
        api_key TEXT,
        refresh_token TEXT,
        access_token TEXT,
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        last_used INTEGER,
        request_count INTEGER DEFAULT 0,
        total_requests INTEGER DEFAULT 0,
        priority INTEGER DEFAULT 0,
        billing_type TEXT DEFAULT NULL,
		request_transformer TEXT,
        account_tier TEXT DEFAULT 'free'  -- This is the column we want to remove
      )
    `);

		// Insert test data with tier
		db.prepare(`
		INSERT INTO accounts (id, name, provider, refresh_token, created_at, request_transformer, account_tier)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`).run(
			"test-id",
			"test-account",
			"anthropic",
			"",
			Date.now(),
			"max-tokens-to-max-completion-tokens",
			"pro",
		);

		// Run migrations (should remove the tier column)
		runMigrations(db);

		// Check that the tier column was removed
		const accountsColumns = db
			.prepare("PRAGMA table_info(accounts)")
			.all() as Array<{ name: string }>;
		const columnNames = accountsColumns.map((col) => col.name);

		expect(columnNames).not.toContain("account_tier");
		expect(columnNames).toContain("id");
		expect(columnNames).toContain("name");
		expect(columnNames).toContain("priority");

		// Verify that data was preserved (except the removed column)
		const account = db
			.prepare(
				"SELECT id, name, provider, request_transformer FROM accounts WHERE id = ?",
			)
			.get("test-id") as {
			id: string;
			name: string;
			provider: string;
			request_transformer: string | null;
		};
		expect(account.id).toBe("test-id");
		expect(account.name).toBe("test-account");
		expect(account.provider).toBe("anthropic");
		expect(account.request_transformer).toBe(
			"max-tokens-to-max-completion-tokens",
		);
	});

	it("should remove tier column from oauth_sessions table if it exists", () => {
		// Create schema with tier column in oauth_sessions (simulate old schema)
		db.exec(`
      CREATE TABLE oauth_sessions (
        id TEXT PRIMARY KEY,
        account_name TEXT NOT NULL,
        account_id TEXT,
        verifier TEXT NOT NULL,
        mode TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        tier TEXT DEFAULT 'free'  -- This is the column we want to remove
      )
    `);

		// Insert test data with tier
		db.prepare(`
      INSERT INTO oauth_sessions (id, account_name, account_id, verifier, mode, created_at, expires_at, tier)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
			"session-id",
			"test-account",
			"test-account-id",
			"test-verifier",
			"claude-oauth",
			Date.now(),
			Date.now() + 3600000,
			"pro",
		);

		// Run migrations (should remove the tier column)
		runMigrations(db);

		// Check that the tier column was removed
		const oauthColumns = db
			.prepare("PRAGMA table_info(oauth_sessions)")
			.all() as Array<{ name: string }>;
		const columnNames = oauthColumns.map((col) => col.name);

		expect(columnNames).not.toContain("tier");
		expect(columnNames).toContain("id");
		expect(columnNames).toContain("account_name");
		expect(columnNames).toContain("verifier");

		// Verify that data was preserved (except the removed column)
		const session = db
			.prepare(
				"SELECT id, account_name, account_id, verifier, mode FROM oauth_sessions WHERE id = ?",
			)
			.get("session-id") as {
			id: string;
			account_name: string;
			account_id: string | null;
			verifier: string;
			mode: string;
		};
		expect(session.id).toBe("session-id");
		expect(session.account_name).toBe("test-account");
		expect(session.account_id).toBe("test-account-id");
		expect(session.verifier).toBe("test-verifier");
		expect(session.mode).toBe("claude-oauth");
	});

	it("should preserve data integrity during tier column removal", () => {
		// Create schema with tier columns (simulate old schema with all current columns plus tier)
		db.exec(`
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider TEXT DEFAULT 'anthropic',
        api_key TEXT,
        refresh_token TEXT,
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
        billing_type TEXT DEFAULT NULL,
        account_tier TEXT DEFAULT 'free'  -- This is the column we want to remove
      )
    `);

		// Insert multiple test records
		const stmt = db.prepare(`
      INSERT INTO accounts (id, name, provider, refresh_token, created_at, last_used, priority, account_tier)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

		stmt.run("id1", "account1", "anthropic", "", 1000, 2000, 0, "free");
		stmt.run("id2", "account2", "anthropic", "", 1001, 2001, 10, "pro");
		stmt.run("id3", "account3", "zai", "", 1002, 2002, 20, "enterprise");

		// Run migrations
		runMigrations(db);

		// Verify all accounts are preserved with correct data
		const accounts = db
			.prepare(
				"SELECT id, name, provider, refresh_token, priority FROM accounts ORDER BY priority",
			)
			.all() as Array<{
			id: string;
			name: string;
			provider: string;
			refresh_token: string;
			priority: number;
		}>;

		expect(accounts).toHaveLength(3);
		expect(accounts[0].id).toBe("id1");
		expect(accounts[0].name).toBe("account1");
		expect(accounts[0].provider).toBe("anthropic");
		expect(accounts[0].priority).toBe(0);

		expect(accounts[1].id).toBe("id2");
		expect(accounts[1].name).toBe("account2");
		expect(accounts[1].priority).toBe(10);

		expect(accounts[2].id).toBe("id3");
		expect(accounts[2].name).toBe("account3");
		expect(accounts[2].provider).toBe("zai");
		expect(accounts[2].priority).toBe(20);
	});

	it("should migrate existing 'max' mode values to 'claude-oauth' in oauth_sessions table", () => {
		// Create schema with mode column (simulate old schema)
		db.exec(`
      CREATE TABLE oauth_sessions (
        id TEXT PRIMARY KEY,
        account_name TEXT NOT NULL,
        verifier TEXT NOT NULL,
        mode TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);

		// Insert test data with 'max' mode (legacy)
		db.prepare(`
      INSERT INTO oauth_sessions (id, account_name, verifier, mode, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
			"session-max",
			"test-account-max",
			"test-verifier-max",
			"max", // This is the legacy value that should be converted
			Date.now(),
			Date.now() + 3600000,
		);

		// Insert another record with 'console' mode (should remain unchanged)
		db.prepare(`
      INSERT INTO oauth_sessions (id, account_name, verifier, mode, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
			"session-console",
			"test-account-console",
			"test-verifier-console",
			"console", // This should remain unchanged
			Date.now(),
			Date.now() + 3600000,
		);

		// Insert another record with 'claude-oauth' mode (should remain unchanged)
		db.prepare(`
      INSERT INTO oauth_sessions (id, account_name, verifier, mode, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
			"session-claude",
			"test-account-claude",
			"test-verifier-claude",
			"claude-oauth", // This should remain unchanged
			Date.now(),
			Date.now() + 3600000,
		);

		// Run migrations (should convert 'max' to 'claude-oauth')
		runMigrations(db);

		// Verify that 'max' was converted to 'claude-oauth' while others remain unchanged
		const sessions = db
			.prepare(
				"SELECT id, account_name, mode FROM oauth_sessions ORDER BY account_name",
			)
			.all() as Array<{
			id: string;
			account_name: string;
			mode: string;
		}>;

		expect(sessions).toHaveLength(3);

		// Find the specific session that had 'max' mode
		const maxSession = sessions.find((s) => s.id === "session-max");
		expect(maxSession).toBeDefined();
		expect(maxSession?.mode).toBe("claude-oauth"); // Should be converted

		// Find the console session (should be unchanged)
		const consoleSession = sessions.find((s) => s.id === "session-console");
		expect(consoleSession).toBeDefined();
		expect(consoleSession?.mode).toBe("console"); // Should remain unchanged

		// Find the claude-oauth session (should be unchanged)
		const claudeSession = sessions.find((s) => s.id === "session-claude");
		expect(claudeSession).toBeDefined();
		expect(claudeSession?.mode).toBe("claude-oauth"); // Should remain unchanged
	});

	describe("Rate Limit Audit Trail Migration (issue #178)", () => {
		it("adds rate_limited_reason TEXT column to accounts table", () => {
			ensureSchema(db);
			runMigrations(db);

			const columns = db.prepare("PRAGMA table_info(accounts)").all() as Array<{
				name: string;
				type: string;
			}>;
			const col = columns.find((c) => c.name === "rate_limited_reason");

			expect(col).toBeDefined();
			expect(col?.type.toUpperCase()).toBe("TEXT");
		});

		it("adds rate_limited_at INTEGER column to accounts table", () => {
			ensureSchema(db);
			runMigrations(db);

			const columns = db.prepare("PRAGMA table_info(accounts)").all() as Array<{
				name: string;
				type: string;
			}>;
			const col = columns.find((c) => c.name === "rate_limited_at");

			expect(col).toBeDefined();
			expect(col?.type.toUpperCase()).toBe("INTEGER");
		});

		it("new columns default to NULL for existing rows", () => {
			ensureSchema(db);
			db.prepare(
				`INSERT INTO accounts (id, name, provider, refresh_token, created_at) VALUES (?, ?, ?, ?, ?)`,
			).run("existing-id", "existing-account", "anthropic", "", Date.now());

			runMigrations(db);

			const row = db
				.prepare(
					"SELECT rate_limited_reason, rate_limited_at FROM accounts WHERE id = ?",
				)
				.get("existing-id") as {
				rate_limited_reason: string | null;
				rate_limited_at: number | null;
			};

			expect(row.rate_limited_reason).toBeNull();
			expect(row.rate_limited_at).toBeNull();
		});
	});

	describe("Agent Model Rewrite Observability (original_model/applied_model)", () => {
		it("ensureSchema creates original_model and applied_model TEXT columns on requests", () => {
			ensureSchema(db);

			const columns = db.prepare("PRAGMA table_info(requests)").all() as Array<{
				name: string;
				type: string;
			}>;
			const original = columns.find((c) => c.name === "original_model");
			const applied = columns.find((c) => c.name === "applied_model");

			expect(original).toBeDefined();
			expect(original?.type.toUpperCase()).toBe("TEXT");
			expect(applied).toBeDefined();
			expect(applied?.type.toUpperCase()).toBe("TEXT");
		});

		it("runMigrations adds original_model/applied_model columns idempotently to a pre-existing requests table", () => {
			// Simulate a legacy DB without the new columns by building the requests
			// table manually (mirrors ensureSchema's pre-migration shape) instead of
			// calling ensureSchema, which already includes the columns under test.
			db.run(`
				CREATE TABLE requests (
					id TEXT PRIMARY KEY,
					timestamp INTEGER NOT NULL,
					method TEXT NOT NULL,
					path TEXT NOT NULL,
					account_used TEXT,
					status_code INTEGER,
					success BOOLEAN,
					error_message TEXT,
					response_time_ms INTEGER,
					failover_attempts INTEGER DEFAULT 0
				)
			`);

			expect(() => {
				runMigrations(db);
			}).not.toThrow();

			const columns = db.prepare("PRAGMA table_info(requests)").all() as Array<{
				name: string;
			}>;
			const columnNames = columns.map((c) => c.name);
			expect(columnNames).toContain("original_model");
			expect(columnNames).toContain("applied_model");

			// Re-running migrations must not throw or duplicate the column.
			expect(() => {
				runMigrations(db);
			}).not.toThrow();
		});

		it("new columns default to NULL for existing rows", () => {
			ensureSchema(db);
			db.prepare(
				`INSERT INTO requests (id, timestamp, method, path) VALUES (?, ?, ?, ?)`,
			).run("existing-request", Date.now(), "POST", "/v1/messages");

			runMigrations(db);

			const row = db
				.prepare(
					"SELECT original_model, applied_model FROM requests WHERE id = ?",
				)
				.get("existing-request") as {
				original_model: string | null;
				applied_model: string | null;
			};

			expect(row.original_model).toBeNull();
			expect(row.applied_model).toBeNull();
		});
	});

	describe("API Key Storage Migration", () => {
		it("should migrate API keys from refresh_token to api_key field for API-key providers", () => {
			// Initialize the schema
			ensureSchema(db);

			// Insert test data with API keys stored in refresh_token field (old pattern)
			const stmt = db.prepare(`
				INSERT INTO accounts (id, name, provider, refresh_token, created_at, priority)
				VALUES (?, ?, ?, ?, ?, ?)
			`);

			// Insert API-key providers with keys in refresh_token field
			stmt.run(
				"zai-account",
				"zai-account",
				"zai",
				"sk-zai-key-12345",
				Date.now(),
				10,
			);
			stmt.run(
				"minimax-account",
				"minimax-account",
				"minimax",
				"sk-minimax-key-67890",
				Date.now(),
				20,
			);
			stmt.run(
				"openai-account",
				"openai-account",
				"openai-compatible",
				"sk-openai-key-abcde",
				Date.now(),
				30,
			);
			stmt.run(
				"anthropic-compatible-account",
				"anthropic-compatible-account",
				"anthropic-compatible",
				"sk-anthropic-key-fghij",
				Date.now(),
				40,
			);

			// Debug: Check initial state
			const initialZaiAccount = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token FROM accounts WHERE id = ?",
				)
				.get("zai-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
			};
			console.log("Initial zai account:", initialZaiAccount);

			// Run migrations
			runMigrations(db);

			// Debug: Check final state
			const finalZaiAccount = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token FROM accounts WHERE id = ?",
				)
				.get("zai-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
			};
			console.log("Final zai account:", finalZaiAccount);

			// Verify that API keys were moved from refresh_token to api_key field
			const zaiAccount = finalZaiAccount;

			expect(zaiAccount.api_key).toBe("sk-zai-key-12345");
			expect(zaiAccount.refresh_token).toBeNull();

			const minimaxAccount = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token FROM accounts WHERE id = ?",
				)
				.get("minimax-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
			};

			expect(minimaxAccount.api_key).toBe("sk-minimax-key-67890");
			expect(minimaxAccount.refresh_token).toBeNull();

			const openaiAccount = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token FROM accounts WHERE id = ?",
				)
				.get("openai-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
			};

			expect(openaiAccount.api_key).toBe("sk-openai-key-abcde");
			expect(openaiAccount.refresh_token).toBeNull();

			const anthropicCompatibleAccount = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token FROM accounts WHERE id = ?",
				)
				.get("anthropic-compatible-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
			};

			expect(anthropicCompatibleAccount.api_key).toBe("sk-anthropic-key-fghij");
			expect(anthropicCompatibleAccount.refresh_token).toBeNull();
		});

		it("should clean up duplicate API key storage", () => {
			// Initialize the schema
			ensureSchema(db);

			// Insert test data with duplicate API key storage
			db.prepare(`
				INSERT INTO accounts (id, name, provider, api_key, refresh_token, access_token, created_at, priority)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				"duplicate-account",
				"duplicate-account",
				"zai",
				"sk-duplicate-key", // api_key field
				"sk-duplicate-key", // refresh_token field (duplicate)
				"sk-duplicate-key", // access_token field (duplicate)
				Date.now(),
				10,
			);

			// Run migrations
			runMigrations(db);

			// Verify that duplicates were cleaned up
			const account = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token, access_token FROM accounts WHERE id = ?",
				)
				.get("duplicate-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
				access_token: string | null;
			};

			expect(account.api_key).toBe("sk-duplicate-key"); // Should remain
			expect(account.refresh_token).toBeNull(); // Should be cleared to null
			expect(account.access_token).toBeNull(); // Should be cleared to null
		});

		it("should detect and migrate console accounts with enhanced logic", () => {
			// Initialize the schema
			ensureSchema(db);

			// Insert test data for console account detection
			db.prepare(`
				INSERT INTO accounts (id, name, provider, refresh_token, access_token, expires_at, created_at, priority)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				"console-account",
				"console-account",
				"anthropic",
				"sk-console-api-key-12345", // API key in refresh_token field
				null, // No access token
				null, // No expiration
				Date.now(),
				10,
			);

			// Run migrations
			runMigrations(db);

			// Verify that console account was detected and migrated
			const account = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token, access_token FROM accounts WHERE id = ?",
				)
				.get("console-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
				access_token: string | null;
			};

			expect(account.api_key).toBe("sk-console-api-key-12345");
			expect(account.refresh_token).toBeNull();
			expect(account.access_token).toBeNull();
		});

		it("should not migrate OAuth accounts that match console detection patterns", () => {
			// Initialize the schema
			ensureSchema(db);

			const futureTime = Date.now() + 24 * 60 * 60 * 1000; // 24 hours from now

			// Insert OAuth account that might match some patterns but has valid OAuth characteristics
			db.prepare(`
				INSERT INTO accounts (id, name, provider, refresh_token, access_token, expires_at, created_at, priority)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				"oauth-account",
				"oauth-account",
				"anthropic",
				"sk-ant-api03-12345", // OAuth refresh token pattern
				"sk-ant-api03-67890", // Has access token
				futureTime, // Valid future expiration
				Date.now(),
				10,
			);

			// Run migrations
			runMigrations(db);

			// Verify that OAuth account was NOT migrated (should keep refresh_token)
			const account = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token, access_token FROM accounts WHERE id = ?",
				)
				.get("oauth-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
				access_token: string | null;
			};

			expect(account.api_key).toBeNull(); // Should not have api_key
			expect(account.refresh_token).toBe("sk-ant-api03-12345"); // Should keep refresh_token
			expect(account.access_token).toBe("sk-ant-api03-67890"); // Should keep access_token
		});

		it("should handle expired OAuth tokens correctly", () => {
			// Initialize the schema
			ensureSchema(db);

			const now = Date.now();
			const pastTime = now - 48 * 60 * 60 * 1000; // 48 hours ago (expired - more than 24h)

			// Insert expired OAuth account
			db.prepare(`
				INSERT INTO accounts (id, name, provider, refresh_token, access_token, expires_at, created_at, priority)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				"expired-oauth-account",
				"expired-oauth-account",
				"anthropic",
				"sk-custom-token-12345", // Non-OAuth pattern
				null, // No access token
				pastTime, // Expired timestamp (more than 24h ago)
				now,
				10,
			);

			// Run migrations
			runMigrations(db);

			// Verify that expired OAuth account was migrated to console
			const account = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token, access_token FROM accounts WHERE id = ?",
				)
				.get("expired-oauth-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
				access_token: string | null;
			};

			expect(account.api_key).toBe("sk-custom-token-12345");
			expect(account.refresh_token).toBeNull();
			expect(account.access_token).toBeNull();
		});

		it("should not affect OAuth accounts with valid characteristics", () => {
			// Initialize the schema
			ensureSchema(db);

			// Insert valid OAuth account
			db.prepare(`
				INSERT INTO accounts (id, name, provider, refresh_token, access_token, expires_at, created_at, priority)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				"valid-oauth-account",
				"valid-oauth-account",
				"anthropic",
				"sk-ant-api03-oauth-refresh",
				"sk-ant-api03-oauth-access",
				Date.now() + 3600000, // Valid expiration (1 hour from now)
				Date.now(),
				10,
			);

			// Run migrations
			runMigrations(db);

			// Verify that valid OAuth account was NOT migrated
			const account = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token, access_token FROM accounts WHERE id = ?",
				)
				.get("valid-oauth-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
				access_token: string | null;
			};

			expect(account.api_key).toBeNull();
			expect(account.refresh_token).toBe("sk-ant-api03-oauth-refresh");
			expect(account.access_token).toBe("sk-ant-api03-oauth-access");
		});

		it("should preserve OAuth accounts with claude-oauth provider", () => {
			// Initialize the schema
			ensureSchema(db);

			// Insert valid OAuth account with claude-oauth provider
			db.prepare(`
				INSERT INTO accounts (id, name, provider, refresh_token, access_token, expires_at, created_at, priority)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				"claude-oauth-account",
				"claude-oauth-account",
				"anthropic",
				"sk-ant-api03-claude-refresh",
				"sk-ant-api03-claude-access",
				Date.now() + 3600000,
				Date.now(),
				10,
			);

			// Run migrations
			runMigrations(db);

			// Verify that claude-oauth account was NOT migrated
			const account = db
				.prepare(
					"SELECT id, name, provider, api_key, refresh_token, access_token FROM accounts WHERE id = ?",
				)
				.get("claude-oauth-account") as {
				id: string;
				name: string;
				provider: string;
				api_key: string | null;
				refresh_token: string | null;
				access_token: string | null;
			};

			expect(account.api_key).toBeNull();
			expect(account.refresh_token).toBe("sk-ant-api03-claude-refresh");
			expect(account.access_token).toBe("sk-ant-api03-claude-access");
		});
	});
});

describe("Database Backup Behavior", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "migrations-backup-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("should not create backup when dbPath is undefined", () => {
		const db = new Database(":memory:");
		ensureSchema(db);
		runMigrations(db);
		expect(fs.readdirSync(tmpDir)).toHaveLength(0);
		db.close();
	});

	it("should not create backup when dbPath is empty string", () => {
		const dbPath = path.join(tmpDir, "test.db");
		const db = new Database(dbPath);
		ensureSchema(db);
		runMigrations(db, "");
		const backups = fs
			.readdirSync(tmpDir)
			.filter((f) => f.startsWith("test.db.backup"));
		expect(backups).toHaveLength(0);
		db.close();
	});

	it("should create backup when schema modifications are needed", () => {
		const dbPath = path.join(tmpDir, "migrate.db");
		const db = new Database(dbPath);
		ensureSchema(db);
		db.prepare(
			`INSERT INTO accounts (id, name, provider, refresh_token, created_at) VALUES (?, ?, ?, ?, ?)`,
		).run("mig-test-id", "mig-test", "anthropic", "some-token", Date.now());

		// Simulate legacy schema that requires migration work
		db.prepare("ALTER TABLE accounts ADD COLUMN account_tier TEXT").run();
		db.close();

		const db2 = new Database(dbPath);
		runMigrations(db2, dbPath);
		db2.close();

		const backups = fs
			.readdirSync(tmpDir)
			.filter((f) => f.startsWith("migrate.db.backup"));
		expect(backups.length).toBeGreaterThanOrEqual(1);
		const backupPath = path.join(tmpDir, backups[0]);
		const backupSize = fs.statSync(backupPath).size;
		expect(backupSize).toBeGreaterThan(0);
		if (process.platform !== "win32") {
			// The backup is a full copy of the DB, tokens included, under the
			// same default umask. It must not be group/other-readable.
			expect(fs.statSync(backupPath).mode & 0o077).toBe(0);
		}
	});

	it("should prune older backups to BETTER_CCFLARE_MIGRATION_BACKUP_KEEP", () => {
		const dbPath = path.join(tmpDir, "prune.db");
		const db = new Database(dbPath);
		ensureSchema(db);
		db.close();

		// Drop 5 pre-existing backups with monotonically increasing timestamps.
		const stalePath = path.join(tmpDir, "prune.db.backup.1000");
		fs.writeFileSync(stalePath, "old-1");
		fs.writeFileSync(path.join(tmpDir, "prune.db.backup.2000"), "old-2");
		fs.writeFileSync(path.join(tmpDir, "prune.db.backup.3000"), "old-3");
		fs.writeFileSync(path.join(tmpDir, "prune.db.backup.4000"), "old-4");
		fs.writeFileSync(path.join(tmpDir, "prune.db.backup.5000"), "old-5");

		const prev = process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
		process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP = "2";
		try {
			// Trigger a migration so a new backup gets written + prune fires.
			const db2 = new Database(dbPath);
			db2.prepare("ALTER TABLE accounts ADD COLUMN account_tier TEXT").run();
			db2.close();

			const db3 = new Database(dbPath);
			runMigrations(db3, dbPath);
			db3.close();
		} finally {
			if (prev === undefined) {
				delete process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
			} else {
				process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP = prev;
			}
		}

		const backups = fs
			.readdirSync(tmpDir)
			.filter((f) => f.startsWith("prune.db.backup."))
			.sort();
		// 5 stale + 1 fresh = 6 candidates, but retention is 2.
		expect(backups).toHaveLength(2);
		// The freshest stale (5000) is older than the newly-created backup, so
		// the two kept entries are: the new one, and `prune.db.backup.5000`.
		expect(backups).toContain("prune.db.backup.5000");
		expect(fs.existsSync(stalePath)).toBe(false);

		// Explicitly verify the fresh backup survives — protects against a
		// regression where the sorter accidentally treats the new file as
		// oldest. The new file's suffix is the live `Date.now()`, which is
		// orders of magnitude larger than the seeded `5000` value.
		const freshBackup = backups.find((name) => {
			const ts = Number.parseInt(name.slice("prune.db.backup.".length), 10);
			return Number.isFinite(ts) && ts > 5000;
		});
		expect(freshBackup).toBeDefined();
	});

	it("should fall back to the default retention for garbled env values", () => {
		// Without strict integer validation, `parseInt("3abc")` quietly returns
		// 3 — keeping fewer backups than the operator expected. The check
		// should treat such values as misconfiguration and use the default.
		const dbPath = path.join(tmpDir, "garbled.db");
		const db = new Database(dbPath);
		ensureSchema(db);
		db.close();

		// 5 stale backups (more than default retention of 3).
		fs.writeFileSync(path.join(tmpDir, "garbled.db.backup.1000"), "x");
		fs.writeFileSync(path.join(tmpDir, "garbled.db.backup.2000"), "x");
		fs.writeFileSync(path.join(tmpDir, "garbled.db.backup.3000"), "x");
		fs.writeFileSync(path.join(tmpDir, "garbled.db.backup.4000"), "x");
		fs.writeFileSync(path.join(tmpDir, "garbled.db.backup.5000"), "x");

		const prev = process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
		process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP = "2abc";
		try {
			const db2 = new Database(dbPath);
			db2.prepare("ALTER TABLE accounts ADD COLUMN account_tier TEXT").run();
			db2.close();

			const db3 = new Database(dbPath);
			runMigrations(db3, dbPath);
			db3.close();
		} finally {
			if (prev === undefined) {
				delete process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
			} else {
				process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP = prev;
			}
		}

		const backups = fs
			.readdirSync(tmpDir)
			.filter((f) => f.startsWith("garbled.db.backup."));
		// Garbled value should NOT silently parse as 2 — default of 3 applies.
		// 5 stale + 1 fresh = 6 candidates, default retention 3 → 3 survive.
		expect(backups).toHaveLength(3);
	});

	it("should leave backup files with non-integer suffixes untouched", () => {
		// Operators sometimes rename a backup to a hand-picked name they want
		// to keep ("good-baseline", "before-bad-migration"). The pruner must
		// skip those rather than treating their suffix as a partial-parse
		// integer and deleting them.
		const dbPath = path.join(tmpDir, "manual.db");
		const db = new Database(dbPath);
		ensureSchema(db);
		db.close();

		// Standard backups that DO match the convention.
		fs.writeFileSync(path.join(tmpDir, "manual.db.backup.1000"), "x");
		fs.writeFileSync(path.join(tmpDir, "manual.db.backup.2000"), "x");
		fs.writeFileSync(path.join(tmpDir, "manual.db.backup.3000"), "x");
		fs.writeFileSync(path.join(tmpDir, "manual.db.backup.4000"), "x");
		fs.writeFileSync(path.join(tmpDir, "manual.db.backup.5000"), "x");
		// Hand-renamed survivors that should NEVER be pruned.
		const keepNames = [
			"manual.db.backup.good-baseline",
			"manual.db.backup.before-bad-migration",
			"manual.db.backup.3abc",
		];
		for (const name of keepNames) {
			fs.writeFileSync(path.join(tmpDir, name), "manual-keep");
		}

		const prev = process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
		process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP = "2";
		try {
			const db2 = new Database(dbPath);
			db2.prepare("ALTER TABLE accounts ADD COLUMN account_tier TEXT").run();
			db2.close();

			const db3 = new Database(dbPath);
			runMigrations(db3, dbPath);
			db3.close();
		} finally {
			if (prev === undefined) {
				delete process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
			} else {
				process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP = prev;
			}
		}

		// All three manually-named backups should still exist — they don't
		// match the convention, so the pruner has no business touching them.
		for (const name of keepNames) {
			expect(fs.existsSync(path.join(tmpDir, name))).toBe(true);
		}
	});

	it("should leave backups in place when BETTER_CCFLARE_MIGRATION_BACKUP_KEEP=0", () => {
		const dbPath = path.join(tmpDir, "nokeep.db");
		const db = new Database(dbPath);
		ensureSchema(db);
		db.close();

		fs.writeFileSync(path.join(tmpDir, "nokeep.db.backup.100"), "old-1");
		fs.writeFileSync(path.join(tmpDir, "nokeep.db.backup.200"), "old-2");
		fs.writeFileSync(path.join(tmpDir, "nokeep.db.backup.300"), "old-3");

		const prev = process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
		process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP = "0";
		try {
			const db2 = new Database(dbPath);
			db2.prepare("ALTER TABLE accounts ADD COLUMN account_tier TEXT").run();
			db2.close();

			const db3 = new Database(dbPath);
			runMigrations(db3, dbPath);
			db3.close();
		} finally {
			if (prev === undefined) {
				delete process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
			} else {
				process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP = prev;
			}
		}

		const backups = fs
			.readdirSync(tmpDir)
			.filter((f) => f.startsWith("nokeep.db.backup."));
		// All 3 pre-existing stubs + 1 fresh backup survive.
		expect(backups.length).toBe(4);
	});

	it("should fall back to the default retention for negative env values", () => {
		const dbPath = path.join(tmpDir, "negative.db");
		const db = new Database(dbPath);
		ensureSchema(db);
		db.close();

		fs.writeFileSync(path.join(tmpDir, "negative.db.backup.1000"), "x");
		fs.writeFileSync(path.join(tmpDir, "negative.db.backup.2000"), "x");
		fs.writeFileSync(path.join(tmpDir, "negative.db.backup.3000"), "x");
		fs.writeFileSync(path.join(tmpDir, "negative.db.backup.4000"), "x");
		fs.writeFileSync(path.join(tmpDir, "negative.db.backup.5000"), "x");

		const prev = process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
		process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP = "-1";
		try {
			const db2 = new Database(dbPath);
			db2.prepare("ALTER TABLE accounts ADD COLUMN account_tier TEXT").run();
			db2.close();

			const db3 = new Database(dbPath);
			runMigrations(db3, dbPath);
			db3.close();
		} finally {
			if (prev === undefined) {
				delete process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP;
			} else {
				process.env.BETTER_CCFLARE_MIGRATION_BACKUP_KEEP = prev;
			}
		}

		const backups = fs
			.readdirSync(tmpDir)
			.filter((f) => f.startsWith("negative.db.backup."));
		// "-1" is not a non-negative integer — default of 3 applies.
		// 5 stale + 1 fresh = 6 candidates, default retention 3 → 3 survive.
		expect(backups).toHaveLength(3);
	});

	it("should NOT create backup when only additive migrations are needed", () => {
		// Build a DB that's missing several add-only columns but has no
		// destructive migrations pending (no account_tier/tier/strict-notnull
		// refresh_token). Migration should run and add the columns without
		// creating a backup file.
		const dbPath = path.join(tmpDir, "addonly.db");
		const db = new Database(dbPath);
		db.exec(`
			CREATE TABLE accounts (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				provider TEXT DEFAULT 'anthropic',
				api_key TEXT,
				refresh_token TEXT,
				access_token TEXT,
				expires_at INTEGER,
				created_at INTEGER NOT NULL,
				last_used INTEGER,
				request_count INTEGER DEFAULT 0,
				total_requests INTEGER DEFAULT 0,
				priority INTEGER DEFAULT 0
			);
			CREATE TABLE requests (
				id TEXT PRIMARY KEY,
				timestamp INTEGER NOT NULL,
				method TEXT NOT NULL,
				path TEXT NOT NULL,
				account_used TEXT,
				status_code INTEGER,
				success BOOLEAN,
				error_message TEXT,
				response_time_ms INTEGER,
				failover_attempts INTEGER DEFAULT 0
			);
			CREATE TABLE request_payloads (
				id TEXT PRIMARY KEY,
				json TEXT NOT NULL
			);
			CREATE TABLE oauth_sessions (
				id TEXT PRIMARY KEY,
				account_name TEXT NOT NULL,
				verifier TEXT NOT NULL,
				mode TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL
			);
			CREATE TABLE api_keys (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL UNIQUE,
				hashed_key TEXT NOT NULL UNIQUE,
				prefix_last_8 TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				last_used INTEGER,
				usage_count INTEGER DEFAULT 0,
				is_active INTEGER DEFAULT 1
			);
		`);
		db.close();

		const db2 = new Database(dbPath);
		runMigrations(db2, dbPath);
		db2.close();

		const backups = fs
			.readdirSync(tmpDir)
			.filter((f) => f.startsWith("addonly.db.backup"));
		expect(backups).toHaveLength(0);

		// And verify the migration actually ran something — at least one of
		// the add-only columns should now be present.
		const db3 = new Database(dbPath);
		const cols = (
			db3.prepare("PRAGMA table_info(accounts)").all() as Array<{
				name: string;
			}>
		).map((c) => c.name);
		db3.close();
		expect(cols).toContain("rate_limited_until");
		expect(cols).toContain("paused");
	});
});

describe("Attribution source columns (project_attribution_source / agent_attribution_source)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
	});

	afterEach(() => {
		db.close();
	});

	it("fresh SQLite DB has both attribution source columns after schema init + migrations", () => {
		ensureSchema(db);
		runMigrations(db);

		const columns = db.prepare("PRAGMA table_info(requests)").all() as Array<{
			name: string;
			type: string;
			notnull: number;
		}>;
		const columnNames = columns.map((c) => c.name);

		expect(columnNames).toContain("project_attribution_source");
		expect(columnNames).toContain("agent_attribution_source");

		const projectSourceCol = columns.find(
			(c) => c.name === "project_attribution_source",
		);
		const agentSourceCol = columns.find(
			(c) => c.name === "agent_attribution_source",
		);
		expect(projectSourceCol?.notnull).toBe(0);
		expect(agentSourceCol?.notnull).toBe(0);
	});

	it("old SQLite DB without the columns gets them added by runMigrations, nullable, with existing rows intact", () => {
		// Simulate a pre-U5 requests table (no project_attribution_source /
		// agent_attribution_source columns), mirroring the shape ensureSchema()
		// produced before this migration was added.
		db.exec(`
			CREATE TABLE requests (
				id TEXT PRIMARY KEY,
				timestamp INTEGER NOT NULL,
				method TEXT NOT NULL,
				path TEXT NOT NULL,
				account_used TEXT,
				status_code INTEGER,
				success BOOLEAN,
				error_message TEXT,
				response_time_ms INTEGER,
				failover_attempts INTEGER DEFAULT 0,
				model TEXT,
				prompt_tokens INTEGER DEFAULT 0,
				completion_tokens INTEGER DEFAULT 0,
				total_tokens INTEGER DEFAULT 0,
				cost_usd REAL DEFAULT 0,
				output_tokens_per_second REAL,
				input_tokens INTEGER DEFAULT 0,
				cache_read_input_tokens INTEGER DEFAULT 0,
				cache_creation_input_tokens INTEGER DEFAULT 0,
				output_tokens INTEGER DEFAULT 0,
				agent_used TEXT,
				project TEXT,
				billing_type TEXT DEFAULT 'api',
				combo_name TEXT
			)
		`);
		db.exec(`
			CREATE TABLE accounts (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				provider TEXT DEFAULT 'anthropic',
				api_key TEXT,
				refresh_token TEXT,
				access_token TEXT,
				expires_at INTEGER,
				created_at INTEGER NOT NULL,
				last_used INTEGER,
				request_count INTEGER DEFAULT 0,
				total_requests INTEGER DEFAULT 0,
				priority INTEGER DEFAULT 0
			)
		`);
		db.exec(`
			CREATE TABLE request_payloads (
				id TEXT PRIMARY KEY,
				json TEXT NOT NULL
			)
		`);
		db.exec(`
			CREATE TABLE oauth_sessions (
				id TEXT PRIMARY KEY,
				account_name TEXT NOT NULL,
				verifier TEXT NOT NULL,
				mode TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL
			)
		`);
		db.exec(`
			CREATE TABLE api_keys (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL UNIQUE,
				hashed_key TEXT NOT NULL UNIQUE,
				prefix_last_8 TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				last_used INTEGER,
				usage_count INTEGER DEFAULT 0,
				is_active INTEGER DEFAULT 1
			)
		`);

		db.prepare(
			`INSERT INTO requests (id, timestamp, method, path, status_code, success, response_time_ms, failover_attempts, project, combo_name)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			"pre-existing-req",
			1_700_000_000_000,
			"POST",
			"/v1/messages",
			200,
			1,
			123,
			0,
			"legacy-project",
			"legacy-combo",
		);

		runMigrations(db);

		const columns = db.prepare("PRAGMA table_info(requests)").all() as Array<{
			name: string;
			notnull: number;
		}>;
		const columnNames = columns.map((c) => c.name);
		expect(columnNames).toContain("project_attribution_source");
		expect(columnNames).toContain("agent_attribution_source");
		expect(
			columns.find((c) => c.name === "project_attribution_source")?.notnull,
		).toBe(0);
		expect(
			columns.find((c) => c.name === "agent_attribution_source")?.notnull,
		).toBe(0);

		// Pre-existing row must survive the migration untouched, with the new
		// columns defaulting to NULL (no DEFAULT clause specified).
		const row = db
			.prepare(
				"SELECT id, project, combo_name, project_attribution_source, agent_attribution_source FROM requests WHERE id = ?",
			)
			.get("pre-existing-req") as {
			id: string;
			project: string | null;
			combo_name: string | null;
			project_attribution_source: string | null;
			agent_attribution_source: string | null;
		};
		expect(row.id).toBe("pre-existing-req");
		expect(row.project).toBe("legacy-project");
		expect(row.combo_name).toBe("legacy-combo");
		expect(row.project_attribution_source).toBeNull();
		expect(row.agent_attribution_source).toBeNull();
	});
});

describe("PostgreSQL migration parity — attribution source columns", () => {
	// A live PostgreSQL server is not available in this environment, so this
	// is a static-parity check: read migrations-pg.ts as text and assert both
	// new columns are wired into ensureSchemaPg's CREATE TABLE and into the
	// columnsToAdd list consumed by runMigrationsPg, mirroring the SQLite
	// migration added above. See repo CLAUDE.md "Database Migrations — Port
	// to PostgreSQL" checklist.
	it("ensureSchemaPg's requests CREATE TABLE includes both attribution source columns", () => {
		const source = fs.readFileSync(
			path.join(__dirname, "../src/migrations-pg.ts"),
			"utf8",
		);
		const ensureSchemaPgMatch = source.match(
			/export async function ensureSchemaPg[\s\S]*?\n}\n/,
		);
		expect(ensureSchemaPgMatch).not.toBeNull();
		const ensureSchemaPgBody = ensureSchemaPgMatch?.[0] ?? "";
		expect(ensureSchemaPgBody).toContain("project_attribution_source TEXT");
		expect(ensureSchemaPgBody).toContain("agent_attribution_source TEXT");
	});

	it("runMigrationsPg's columnsToAdd includes both attribution source columns for the requests table", () => {
		const source = fs.readFileSync(
			path.join(__dirname, "../src/migrations-pg.ts"),
			"utf8",
		);
		const columnsToAddMatch = source.match(/const columnsToAdd[\s\S]*?\n\t\];/);
		expect(columnsToAddMatch).not.toBeNull();
		const columnsToAddBody = columnsToAddMatch?.[0] ?? "";

		expect(columnsToAddBody).toContain(
			'"ALTER TABLE requests ADD COLUMN project_attribution_source TEXT"',
		);
		expect(columnsToAddBody).toContain(
			'"ALTER TABLE requests ADD COLUMN agent_attribution_source TEXT"',
		);
	});
});
