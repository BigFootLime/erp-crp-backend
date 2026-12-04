import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { readReceiptSubcontract } from "./receipt-subcontract.repository";

vi.mock("../../production/repository/consumable-command.repository", () => ({}));
vi.mock("./receipt-processing.repository", () => ({}));
vi.mock("./receipt-subcontract-documents", () => ({}));
vi.mock("../../subcontract/subcontract-return-proof.repository", () => ({}));

const orderId = "6b4b551e-1cec-4212-9055-eebd25c92ce4";
function context(overrides: Record<string, unknown> = {}) {
  const query = vi.fn().mockResolvedValueOnce({rows: [{
    tracked_return:true, order_id: orderId, order_code:"CF-TEST", canonical_of_id:7, canonical_phase:20,
    has_dispatch:false, supplier_material:false, ...overrides,
  }]}).mockResolvedValue({rows:[]});
  return {query} as unknown as PoolClient;
}

describe("rattachement du retour à la commande fournisseur", () => {
  it("renvoie le dossier de départ pour une ligne sans expédition", async () => {
    expect(await readReceiptSubcontract(context(),"line")).toMatchObject({
      orderId, linked:false, options:[], missingDispatch:{orderCode:"CF-TEST",ofId:7,phase:20},
    });
  });
  it("distingue un dossier expédié sans retour disponible d’un départ absent", async () => {
    const result = await readReceiptSubcontract(context({has_dispatch:true}),"line");
    expect(result).toMatchObject({orderId,linked:false,options:[]});
    expect(result).not.toHaveProperty("missingDispatch");
  });
  it("préserve le cas matière fournisseur et ne fabrique pas un identifiant manquant", async () => {
    const result = await readReceiptSubcontract(context({supplier_material:true,order_id:null,supplier_accepted:false}),"line");
    expect(result).toMatchObject({supplierMaterial:true,linked:false});
    expect(result).not.toHaveProperty("orderId");
    expect(result).not.toHaveProperty("missingDispatch");
  });
});
