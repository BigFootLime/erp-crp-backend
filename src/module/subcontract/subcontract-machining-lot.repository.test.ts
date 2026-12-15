import type { PoolClient } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { returnedLotForMachiningTx } from "./subcontract-machining-lot.repository";

const flow = vi.hoisted(() => ({ transfers: vi.fn(), orders: vi.fn(), previous: vi.fn() }));
vi.mock("./subcontract-flow.repository", () => ({
  readExternalTransfers: flow.transfers, readSubcontractFlows: flow.orders,
}));
vi.mock("../commande-fournisseur/repository/subcontract-purchase.repository", () => ({
  readSubcontractPredecessorsTx: flow.previous,
}));

const route = new Map([
  ["a", { kind: "SOUS_TRAITANCE" }], ["r", { kind: "REPRISE" }],
  ["c", { kind: "CONTROLE" }], ["p", { kind: "SOUS_TRAITANCE" }],
]);
const input = { ofId: 80, operationId: "p", lotId: "TR", originLotId: "MP", quantity: 3 };
const transfer = { operation_id: "a", successor_operation_id: "c", effective: 3, subcontract_origin_id: "line" };
function db(origin = "MP", issued = 3) {
  return { query: vi.fn().mockResolvedValueOnce({ rows: [{ id: "line", origin }] })
    .mockResolvedValueOnce({ rows: [{ issued }] }) } as unknown as PoolClient;
}
describe("reprise entre deux traitements", () => {
  beforeEach(() => {
    flow.transfers.mockReset().mockResolvedValue([transfer]);
    flow.orders.mockReset().mockResolvedValue([{ ofId: 80 }]);
    flow.previous.mockReset().mockImplementation((_tx, id) => [{ id: id === "r" ? "c" : "a" }]);
  });
  it("reconnaît le lot transféré sur la branche de reprise et conserve son origine matière", async () => {
    await expect(returnedLotForMachiningTx(db(), input, route, ["r"])).resolves.toBe(true);
    expect(flow.orders).toHaveBeenCalledWith(expect.anything(), ["a"]);
    expect(flow.previous).toHaveBeenCalledTimes(2);
  });
  it("conserve le contrôle sur la matière initiale en l'absence de retour", async () => {
    const tx = db();
    expect(await returnedLotForMachiningTx(tx, { ...input, lotId: "MP" }, route, ["r"])).toBe(false);
    expect(tx.query).not.toHaveBeenCalled();
  });
  it.each([{ effective: 2 }, { effective: 0 }, { operation_id: "other" },
    { successor_operation_id: "other" }, { subcontract_origin_id: "other" }])("refuse les transferts non imputables %o", async change => {
    flow.transfers.mockResolvedValue([{ ...transfer, ...change }]);
    await expect(returnedLotForMachiningTx(db(), input, route, ["r"])).rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_LOT_NOT_TRANSFERRED" });
  });
  it("refuse le dépassement cumulé, une autre origine et un chemin hors gamme", async () => {
    for (const tx of [db("MP", 4), db("other")]) {
      await expect(returnedLotForMachiningTx(tx, input, route, ["r"])).rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_LOT_NOT_TRANSFERRED" });
    }
    flow.previous.mockResolvedValue([{ id: "outside" }]);
    await expect(returnedLotForMachiningTx(db(), input, route, ["r"])).rejects.toMatchObject({ code: "SUBCONTRACT_ROUTE_INVALID" });
  });
});
