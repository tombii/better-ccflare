import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { cleanupTempDbs, tempDbPath } from "../__test-utils__/temp-db";
import { DatabaseOperations } from "../database-operations";

describe("DatabaseOperations.forceResetAccountRateLimit", () => {
	let dbOps: DatabaseOperations;

	beforeEach(() => {
		dbOps = new DatabaseOperations(tempDbPath("test-force-reset-rate-limit"));
	});

	afterEach(() => {
		dbOps.dispose?.();
	});

	afterAll(cleanupTempDbs);

	it("resolves false when the UPDATE changes no rows", async () => {
		await expect(
			dbOps.forceResetAccountRateLimit("missing-account"),
		).resolves.toBe(false);
	});
});
