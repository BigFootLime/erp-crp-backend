import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import type { MaterialBarInventory } from "./material-bar-inventory.repository";
import { applyMaterialBarReceiptTx, lockMaterialBarReceiptLotTx } from "./material-bar-receipt.repository";

const inventory = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("./material-bar-inventory.repository", () => ({ readMaterialBarInventoryTx: inventory.read }));

function example(lotCode: string, missing = false) {
  const prior: MaterialBarInventory = {
    batch: { id: "batch", lotId: "lot", lotCode, articleId: "article", articleCode: "ROND", levelId: "level",
      unit: "mm", physicalMm: 3000, reservedMm: 500, movementCount: "1", designation: "Barre test" },
    bars: [{ id: "old", batchId: "batch", code: lotCode + "-1", initialLengthMm: 3000, lengthMm: 3000, version: 3, createdAt: "2026-01-01" }],
    holds: [{ barId: "old", reservationId: "allocation", remainingMm: 500 }],
    reservations: [{ id: "allocation", batchId: "batch", remainingMm: 500, version: 3, ofId: 7, ofNumber: "OF-7" }],
    revision: 1, version: "before", status: "CONFIRMED", warning: null,
  };
  const existing = JSON.stringify(prior);
  const added: MaterialBarInventory["bars"] = [];
  const query = vi.fn(async (sql: string, values: [string, string, number, number, string | null]) => {
    if (sql.includes("FROM public.lots")) return { rows: [{ lot_status: "LIBERE" }] };
    if (sql.includes("FROM public.stock_movements")) return { rows: [{ valid: true }] };
    if (sql.includes("public.reserve_material_bar_range")) return { rows: [{ prefix: lotCode === "CUSTOM" ? "MP-8016" : lotCode, last_number: "3" }] };
    if (sql.includes("INSERT INTO public.stock_material_bars(")) {
      const [id, batchId, lengthMm, , code] = values;
      added.push({ id, batchId, code: code!, lengthMm, initialLengthMm: lengthMm,
        version: 1, createdAt: "2026-01-02" });
    }
    return { rows: [] };
  });
  const posted = { ...prior, batch: { ...prior.batch, physicalMm: 9000.5, movementCount: "2" } };
  inventory.read.mockResolvedValueOnce(posted).mockImplementationOnce(async () => ({
    ...posted, revision: 2, version: "after",
    bars: [...added.slice(missing ? 1 : 0).reverse(), ...prior.bars],
  }));
  const tx = { query } as unknown as Pick<PoolClient, "query">;
  return { prior, existing, added, tx, query, run: () => applyMaterialBarReceiptTx(tx, {
    current: prior, quantityMm: 6000.5, movementId: "movement", lengths: [3000, 3000.5], postingOwner: { kind: "RECEIPT" },
  }, 42) };
}

describe("the bars physically created by one receipt", () => {
  it.each([["MP-8001", "MP-8001-2", "MP-8001-3"], ["CUSTOM", "MP-8016-2", "MP-8016-3"]])(
    "uses persisted codes in insertion order, without the prior bar for %s", async (lot, first, second) => {
      const fixture = example(lot);
      expect(await lockMaterialBarReceiptLotTx(fixture.tx, "lot")).toBe("LIBERE");
      const response = await fixture.run();
      expect(response.createdBars).toEqual([
        { id: fixture.added[0].id, code: first, lengthMm: 3000 },
        { id: fixture.added[1].id, code: second, lengthMm: 3000.5 },
      ]);
      expect(new Set(response.createdBars.map(bar => bar.id)).size).toBe(2);
      expect(JSON.stringify(fixture.prior)).toBe(fixture.existing);
      expect(response.holds).toEqual(fixture.prior.holds);
      expect(response.reservations).toEqual(fixture.prior.reservations);
      expect(fixture.query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO public.stock_material_bar_events"))).toHaveLength(2);
    },
  );

  it("never substitutes a prior identical length for an unverified new identity", async () => {
    await expect(example("MP-8001", true).run()).rejects.toMatchObject({ code: "MATERIAL_BAR_RECEIPT_CHANGED" });
  });
});
