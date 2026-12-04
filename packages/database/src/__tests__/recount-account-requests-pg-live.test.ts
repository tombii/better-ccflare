/**
 * Live PostgreSQL parity for the `recount_account_requests_v1` migration.
 *
 * Gated on DATABASE_URL exactly like the other live-PG harnesses: plain
 * `bun test` skips this file. Everything runs in a throwaway schema on one
 * pinned connection, so production `public` is never touched.
 *
 * Run via the compose `migrate` service (see the live-PG notes in the repo):
 *   DATABASE_URL=postgres://... bun test packages/database/src/__tests__/recount-account-requests-pg-live.test.ts
 */
import "@better-ccflare/core"; // Must precede types: the existing core/types cycle needs this order.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { BunSqlAdapter } from "../adapters/bun-sql-adapter";
import type { DatabaseOperations } from "../database-operations";

const livePgAvailable = Boolean(process.env.DATABASE_URL);
const SCHEMA = `ccflare_recount_${process.pid.toString(36)}_${Date.now().toString(36)}`;
const MIGRATION_ID = "recount_account_requests_v1";
const DAY = 86_400_000;

describe.skipIf(!livePgAvailable)(
	"recount_account_requests_v1 (live PostgreSQL)",
	() => {
		let db: DatabaseOperations;
		let adapter: BunSqlAdapter;

		/** Seed an account and `rows` retained request rows starting at `oldest`. */
		async function seed(
			id: string,
			createdAt: number,
			requestCount: number,
			totalRequests: number,
			oldest: number,
			rows: number,
		): Promise<void> {
			await adapter.run(
				`INSERT INTO accounts
				 (id, name, provider, refresh_token, access_token, created_at,
				  request_count, total_requests, session_request_count)
				 VALUES (?, ?, 'anthropic', 'r', 'a', ?, ?, ?, 77)`,
				[id, id, createdAt, requestCount, totalRequests],
			);
			for (let i = 0; i < rows; i++) {
				await adapter.run(
					`INSERT INTO requests
					 (id, timestamp, method, path, account_used, status_code, success)
					 VALUES (?, ?, 'POST', '/v1/messages', ?, 200, true)`,
					[`${id}-${i}`, oldest + i, id],
				);
			}
		}

		beforeAll(async () => {
			process.env.BETTER_CCFLARE_DB_POOL_MAX = "1";
			process.env.BETTER_CCFLARE_DB_IDLE_TIMEOUT = "0";
			delete process.env.BETTER_CCFLARE_DB_PG_PREPARE;
			const { DatabaseOperations: DbOps } = await import(
				"../database-operations"
			);
			db = new DbOps();
			adapter = db.getAdapter();
			if (adapter.isSQLite) {
				throw new Error(
					"DATABASE_URL is set but the adapter selected SQLite — refusing to run a PostgreSQL harness against SQLite.",
				);
			}
			await adapter.unsafe(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
			await adapter.unsafe(`SET search_path TO "${SCHEMA}"`);
			const pinned = await adapter.get<{ s: string | null }>(
				"SELECT current_schema() AS s",
			);
			if (pinned?.s !== SCHEMA) {
				await adapter.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
				await db.close();
				throw new Error(
					`search_path pin failed: expected ${SCHEMA}, got ${pinned?.s}. Refusing to run against an unisolated schema.`,
				);
			}

			// Real boot path (ensureSchemaPg + runMigrationsPg), then rewind to
			// the state an existing installation is in just before this ships.
			await db.initializeAsync();
			await adapter.run("DELETE FROM schema_migrations WHERE id = ?", [
				MIGRATION_ID,
			]);
			await adapter.run(
				"TRUNCATE TABLE requests, accounts RESTART IDENTITY CASCADE",
			);
		}, 120_000);

		afterAll(async () => {
			try {
				await adapter?.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
			} finally {
				await db?.close();
			}
		});

		async function counters() {
			return adapter.query<{
				id: string;
				request_count: number;
				total_requests: number;
				session_request_count: number;
			}>(
				`SELECT id, request_count, total_requests, session_request_count
				 FROM accounts ORDER BY id`,
			);
		}

		it("corrects inflated counters once and preserves a reset count", async () => {
			const now = Date.now();
			// Complete rows: oldest retained row is at creation → exact count.
			await seed("complete", now - 10 * DAY, 11, 11, now - 9 * DAY, 5);
			// Older account: history before retention is unknowable → subtract
			// one increment's worth of provable double counting.
			await seed("older", now - 100 * DAY, 300, 300, now - 30 * DAY, 40);
			// Only 1.1x retained rows: not clearly off, untouched.
			await seed("within", now - 10 * DAY, 110, 110, now - 5 * DAY, 100);
			// No retained rows: nothing provable, untouched.
			await seed("norows", now - 10 * DAY, 500, 500, now, 0);
			// Stats reset: request_count zeroed then 10 more, lifetime total kept.
			await seed("reset", now - 10 * DAY, 10, 200, now - 9 * DAY, 100);

			const { runMigrationsPg } = await import("../migrations-pg");
			await runMigrationsPg(adapter);

			const rows = await counters();
			const by = Object.fromEntries(rows.map((r) => [r.id, r]));
			expect(by.complete.request_count).toBe(5);
			expect(by.complete.total_requests).toBe(5);
			expect(by.older.request_count).toBe(260);
			expect(by.older.total_requests).toBe(260);
			expect(by.within.request_count).toBe(110);
			expect(by.within.total_requests).toBe(110);
			expect(by.norows.request_count).toBe(500);
			expect(by.reset.request_count).toBe(10);
			expect(by.reset.total_requests).toBe(100);
			expect(by.complete.session_request_count).toBe(77);

			// Neither the marker nor a second run changes anything.
			await runMigrationsPg(adapter);
			expect(await counters()).toEqual(rows);
		}, 120_000);
	},
);
