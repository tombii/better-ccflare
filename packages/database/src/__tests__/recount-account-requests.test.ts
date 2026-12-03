/**
 * Tests for the one-time `recount_account_requests_v1` migration.
 *
 * `updateAccountUsage` used to be called twice per proxied request, so
 * `accounts.request_count` / `total_requests` are inflated on older DBs.
 * The migration corrects the counters once, guarded by a schema_migrations
 * marker; these tests pin the correction rule and the run-once behaviour.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runMigrations } from "../migrations";

const MIGRATION_ID = "recount_account_requests_v1";
const DAY = 86_400_000;

/**
 * A fully migrated DB with the recount marker removed, i.e. what an existing
 * installation looks like just before this migration ships.
 */
function makeDbBeforeRecount(): Database {
	const db = new Database(":memory:");
	runMigrations(db);
	db.run("DELETE FROM schema_migrations WHERE id = ?", [MIGRATION_ID]);
	return db;
}

function insertAccount(
	db: Database,
	account: {
		id: string;
		createdAt: number;
		requestCount: number;
		totalRequests: number;
		sessionRequestCount: number;
	},
): void {
	db.run(
		`INSERT INTO accounts
			(id, name, created_at, request_count, total_requests, session_request_count)
		 VALUES (?, ?, ?, ?, ?, ?)`,
		[
			account.id,
			account.id,
			account.createdAt,
			account.requestCount,
			account.totalRequests,
			account.sessionRequestCount,
		],
	);
}

function insertRequests(
	db: Database,
	accountId: string,
	oldestTimestamp: number,
	count: number,
): void {
	const insert = db.prepare(
		`INSERT INTO requests
			(id, timestamp, method, path, account_used, status_code, success)
		 VALUES (?, ?, 'POST', '/v1/messages', ?, 200, 1)`,
	);
	for (let i = 0; i < count; i++) {
		insert.run(`${accountId}-${i}`, oldestTimestamp + i, accountId);
	}
}

function counters(db: Database) {
	return db
		.query(
			`SELECT id, request_count, total_requests, session_request_count
			 FROM accounts ORDER BY id`,
		)
		.all();
}

describe("recount_account_requests_v1", () => {
	let db: Database;

	beforeEach(() => {
		db = makeDbBeforeRecount();
		const now = Date.now();

		// (a) Complete-rows account: oldest retained row is at creation, stored
		// counters inflated ~2.2x by the duplicate update. Exact retained count.
		insertAccount(db, {
			id: "complete",
			createdAt: now - 10 * DAY,
			requestCount: 11,
			totalRequests: 11,
			sessionRequestCount: 77,
		});
		insertRequests(db, "complete", now - 9 * DAY, 5);

		// (b) Older account: retained rows start long after creation, so history
		// before retention is unknowable. Drop one increment's worth of provable
		// double counting only.
		insertAccount(db, {
			id: "older",
			createdAt: now - 100 * DAY,
			requestCount: 300,
			totalRequests: 300,
			sessionRequestCount: 77,
		});
		insertRequests(db, "older", now - 30 * DAY, 40);

		// (c) Only 1.1x retained rows: not clearly off, leave untouched.
		insertAccount(db, {
			id: "within-noise",
			createdAt: now - 10 * DAY,
			requestCount: 110,
			totalRequests: 110,
			sessionRequestCount: 77,
		});
		insertRequests(db, "within-noise", now - 5 * DAY, 100);

		// (d) No retained request rows: nothing provable, leave untouched.
		insertAccount(db, {
			id: "no-rows",
			createdAt: now - 10 * DAY,
			requestCount: 500,
			totalRequests: 500,
			sessionRequestCount: 77,
		});

		// (e) Stats were reset (`request_count` zeroed, `total_requests` kept as
		// the lifetime value), then 10 requests landed. The recount must keep
		// the post-reset count of 10, not restore the lifetime total.
		insertAccount(db, {
			id: "reset",
			createdAt: now - 10 * DAY,
			requestCount: 10,
			totalRequests: 200,
			sessionRequestCount: 77,
		});
		insertRequests(db, "reset", now - 9 * DAY, 100);
	});

	afterEach(() => {
		db.close();
	});

	it("corrects clearly inflated counters and leaves the rest alone", () => {
		runMigrations(db);

		expect(counters(db)).toEqual([
			{
				id: "complete",
				request_count: 5,
				total_requests: 5,
				session_request_count: 77,
			},
			{
				id: "no-rows",
				request_count: 500,
				total_requests: 500,
				session_request_count: 77,
			},
			{
				id: "older",
				request_count: 260,
				total_requests: 260,
				session_request_count: 77,
			},
			{
				id: "reset",
				request_count: 10,
				total_requests: 100,
				session_request_count: 77,
			},
			{
				id: "within-noise",
				request_count: 110,
				total_requests: 110,
				session_request_count: 77,
			},
		]);
	});

	it("records the marker so a second run changes nothing", () => {
		runMigrations(db);
		const afterFirst = counters(db);

		const marker = db
			.query("SELECT id, applied_at FROM schema_migrations WHERE id = ?")
			.get(MIGRATION_ID) as { id: string; applied_at: number } | null;
		expect(marker?.id).toBe(MIGRATION_ID);
		expect(marker?.applied_at).toBeGreaterThan(0);

		runMigrations(db);

		expect(counters(db)).toEqual(afterFirst);
	});
});
