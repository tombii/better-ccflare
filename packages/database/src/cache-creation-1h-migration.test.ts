import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BunSqlAdapter } from "./adapters/bun-sql-adapter";
import { ensureSchema, runMigrations } from "./migrations";
import { RequestRepository } from "./repositories/request.repository";

describe("requests.cache_creation_1h_input_tokens (SQLite)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
	});

	afterEach(() => {
		db.close();
	});

	it("runMigrations adds it to a legacy table without backfilling", () => {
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
		db.prepare(
			"INSERT INTO requests (id, timestamp, method, path) VALUES (?, ?, ?, ?)",
		).run("legacy", Date.now(), "POST", "/v1/messages");

		runMigrations(db);
		runMigrations(db);

		expect(
			db.prepare("SELECT cache_creation_1h_input_tokens FROM requests").get(),
		).toEqual({ cache_creation_1h_input_tokens: null });
	});

	it("keeps the stored count across a partial update and takes a new one", async () => {
		ensureSchema(db);
		runMigrations(db);
		const repo = new RequestRepository(new BunSqlAdapter(db));
		const stored = () =>
			db.prepare("SELECT cache_creation_1h_input_tokens FROM requests").get();

		await repo.save({
			id: "zero",
			method: "POST",
			path: "/v1/messages",
			accountUsed: null,
			statusCode: 200,
			success: true,
			errorMessage: null,
			responseTime: 12,
			failoverAttempts: 0,
			usage: { cacheCreation1hInputTokens: 0 },
		});

		await repo.updateUsage("zero", { promptTokens: 3 });
		expect(stored()).toEqual({ cache_creation_1h_input_tokens: 0 });

		await repo.updateUsage("zero", { cacheCreation1hInputTokens: 7 });
		expect(stored()).toEqual({ cache_creation_1h_input_tokens: 7 });
	});
});
