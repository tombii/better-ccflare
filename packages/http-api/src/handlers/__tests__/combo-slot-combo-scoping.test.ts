import { describe, expect, it } from "bun:test";
import { createSlotRemoveHandler, createSlotUpdateHandler } from "../combos";

/**
 * PUT/DELETE /api/combos/:id/slots/:slotId route on both ids, but the database
 * mutates by slot id alone. Without an ownership check a slot id belonging to
 * another combo is accepted, so a request addressed through the wrong combo
 * still changes or deletes that slot.
 */

type Slot = {
	id: string;
	combo_id: string;
	account_id: string;
	model: string;
	priority: number;
	enabled: boolean;
};

function slot(id: string, comboId: string): Slot {
	return {
		id,
		combo_id: comboId,
		account_id: `acc-${id}`,
		model: `model-${id}`,
		priority: 0,
		enabled: true,
	};
}

function makeDbOps() {
	const slotsByCombo: Record<string, Slot[]> = {
		"combo-a": [slot("slot-a", "combo-a")],
		"combo-b": [slot("slot-b", "combo-b")],
	};
	const updated: string[] = [];
	const removed: string[] = [];
	return {
		slotsByCombo,
		updated,
		removed,
		ops: {
			getComboSlots: async (comboId: string) => slotsByCombo[comboId] ?? [],
			getAccount: async (id: string) => ({
				id,
				name: "acc",
				provider: "anthropic",
			}),
			updateComboSlot: async (
				slotId: string,
				fields: Partial<Pick<Slot, "model" | "enabled">>,
			) => {
				const found = Object.values(slotsByCombo)
					.flat()
					.find((s) => s.id === slotId);
				if (!found) throw new Error("slot not found");
				updated.push(slotId);
				Object.assign(found, fields);
				return found;
			},
			removeComboSlot: async (slotId: string) => {
				for (const slots of Object.values(slotsByCombo)) {
					const index = slots.findIndex((s) => s.id === slotId);
					if (index !== -1) {
						removed.push(slotId);
						const [gone] = slots.splice(index, 1);
						return gone!.account_id;
					}
				}
				return null;
			},
		},
	};
}

// biome-ignore lint/suspicious/noExplicitAny: minimal DatabaseOperations mock
const asOps = (o: unknown) => o as any;

function putSlot(comboId: string, slotId: string, body: unknown) {
	return new Request(`http://local/api/combos/${comboId}/slots/${slotId}`, {
		method: "PUT",
		body: JSON.stringify(body),
	});
}

describe("combo slot mutations are scoped to the combo in the URL", () => {
	it("rejects a PUT addressed through another combo and leaves the slot unchanged", async () => {
		const db = makeDbOps();
		const res = await createSlotUpdateHandler(asOps(db.ops))(
			putSlot("combo-a", "slot-b", { model: "changed" }),
			"combo-a",
			"slot-b",
		);

		expect(res.status).toBe(404);
		expect(db.updated).toEqual([]);
		expect(db.slotsByCombo["combo-b"]![0]!.model).toBe("model-slot-b");
	});

	it("rejects a DELETE addressed through another combo and leaves the slot in place", async () => {
		const db = makeDbOps();
		const res = await createSlotRemoveHandler(asOps(db.ops))(
			"combo-a",
			"slot-b",
		);

		expect(res.status).toBe(404);
		expect(db.removed).toEqual([]);
		expect(db.slotsByCombo["combo-b"]!.map((s) => s.id)).toEqual(["slot-b"]);
	});

	it("still updates a slot addressed through its own combo", async () => {
		const db = makeDbOps();
		const res = await createSlotUpdateHandler(asOps(db.ops))(
			putSlot("combo-b", "slot-b", { model: "changed" }),
			"combo-b",
			"slot-b",
		);

		expect(res.status).toBe(200);
		expect(db.updated).toEqual(["slot-b"]);
		expect(db.slotsByCombo["combo-b"]![0]!.model).toBe("changed");
	});

	it("still removes a slot addressed through its own combo", async () => {
		const db = makeDbOps();
		const res = await createSlotRemoveHandler(asOps(db.ops))(
			"combo-b",
			"slot-b",
		);

		expect(res.status).toBe(200);
		expect(db.removed).toEqual(["slot-b"]);
		expect(db.slotsByCombo["combo-b"]).toEqual([]);
	});
});
