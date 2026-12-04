import { describe, expect, it, mock } from "bun:test";
import type { APIContext } from "../../types";
import { createAlertAcknowledgeHandler } from "../alerts";

function makeContext(acknowledged: boolean): APIContext {
	return {
		alertService: {
			listAlerts: mock(async () => []),
			getUnacknowledgedCount: mock(async () => 0),
			acknowledgeAlert: mock(async () => acknowledged),
			acknowledgeAll: mock(async () => {}),
		},
	} as unknown as APIContext;
}

describe("createAlertAcknowledgeHandler", () => {
	it("returns ok when the alert was acknowledged", async () => {
		const handler = createAlertAcknowledgeHandler(makeContext(true));
		const response = await handler("alert-1");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
	});

	it("returns 404 when the alert does not exist", async () => {
		const handler = createAlertAcknowledgeHandler(makeContext(false));
		const response = await handler("missing-alert");

		expect(response.status).toBe(404);
	});
});
