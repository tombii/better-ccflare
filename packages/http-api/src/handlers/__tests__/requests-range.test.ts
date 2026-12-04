/**
 * Tests for the from/to/offset window on GET /api/requests.
 *
 * The dashboard used to filter the newest 50 rows client-side, so an older
 * date range showed nothing. These tests pin the server-side range selection.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	BunSqlAdapter,
	ensureSchema,
	runMigrations,
} from "@better-ccflare/database";
import { createRequestsSummaryHandler } from "../requests";

function makeDb(): Database {
	const db = new Database(":memory:");
	ensureSchema(db);
	runMigrations(db);
	return db;
}

function insertRequest(db: Database, id: string, ts: number) {
	db.run(
		`INSERT INTO requests (id, timestamp, method, path, success)
		 VALUES (?, ?, 'POST', '/v1/messages', 1)`,
		[id, ts],
	);
}

describe("createRequestsSummaryHandler — from/to/offset", () => {
	let db: Database;
	let handler: (
		limit?: number,
		from?: number,
		to?: number,
		offset?: number,
	) => Promise<Response>;

	const ids = async (res: Response): Promise<string[]> =>
		((await res.json()) as Array<{ id: string }>).map((r) => r.id);

	beforeEach(() => {
		db = makeDb();
		for (let i = 1; i <= 6; i++) {
			insertRequest(db, `r${i}`, i * 1000);
		}
		handler = createRequestsSummaryHandler(
			new BunSqlAdapter(db),
			() => null,
		) as typeof handler;
	});
	afterEach(() => db.close());

	it("keeps default behaviour: newest-first, limit only", async () => {
		expect(await ids(await handler())).toEqual([
			"r6",
			"r5",
			"r4",
			"r3",
			"r2",
			"r1",
		]);
		expect(await ids(await handler(2))).toEqual(["r6", "r5"]);
	});

	it("filters from (inclusive) and to (inclusive)", async () => {
		expect(await ids(await handler(50, 3000))).toEqual([
			"r6",
			"r5",
			"r4",
			"r3",
		]);
		expect(await ids(await handler(50, undefined, 3000))).toEqual([
			"r3",
			"r2",
			"r1",
		]);
		expect(await ids(await handler(50, 2000, 4000))).toEqual([
			"r4",
			"r3",
			"r2",
		]);
	});

	it("applies offset after ordering", async () => {
		expect(await ids(await handler(2, undefined, undefined, 2))).toEqual([
			"r4",
			"r3",
		]);
		expect(await ids(await handler(2, 2000, 5000, 1))).toEqual(["r4", "r3"]);
	});

	it("ignores invalid from/to and negative offset", async () => {
		expect(
			await ids(await handler(50, Number.NaN, Number.POSITIVE_INFINITY)),
		).toEqual(["r6", "r5", "r4", "r3", "r2", "r1"]);
		expect(await ids(await handler(50, undefined, undefined, -5))).toEqual([
			"r6",
			"r5",
			"r4",
			"r3",
			"r2",
			"r1",
		]);
	});
});
