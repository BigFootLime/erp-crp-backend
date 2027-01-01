import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
  release: vi.fn(),
}));

vi.mock("../../../config/database", () => ({
  default: { connect: mocks.connect, query: vi.fn() },
}));

import { repoConfirmGenerateAffaires, repoGenerateAffairesFromCommande, repoGenerateAffairesFromOrderTx, repoUpdateCommande } from "./commande-client.repository";

beforeEach(() => {
  mocks.connect.mockReset();
  mocks.query.mockReset();
  mocks.release.mockReset();
  mocks.connect.mockResolvedValue({ query: mocks.query, release: mocks.release });
});

describe("commande order type invariant", () => {
  it.each(["edit", "launch", "generate", "confirm"] as const)("relit l’annulation après le verrou de commande (%s)", async mode => {
    const reads: string[] = [];
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM commande_client") && sql.includes("FOR UPDATE")) {
        reads.push("lock");
        return { rows: [{ numero: "CMD-123", client_id: "001", order_type: "FERME", creation_flow_version: 2, ar_sent_at: null }] };
      }
      if (sql.includes("commercial_order_cancellations")) {
        reads.push("check");
        return { rows: [{ cancelled: true }] };
      }
      return { rows: [] };
    });
    const request = mode === "edit" ? repoUpdateCommande("123", { order_type: "FERME", lignes: [] } as never, [])
      : mode === "launch" ? repoGenerateAffairesFromOrderTx({ query: mocks.query } as never, "123", {} as never, {} as never)
      : mode === "generate" ? repoGenerateAffairesFromCommande("123", {} as never)
      : repoConfirmGenerateAffaires("123", {} as never);
    await expect(request).rejects.toMatchObject({ status: 409, code: "COMMANDE_CANCELLED" });
    expect(reads).toEqual(["lock", "check"]);
    expect(mocks.query.mock.calls.some(([sql]) => /^\s*(INSERT|UPDATE|DELETE)/i.test(String(sql)))).toBe(false);
  });

  it.each([{shipping_fee_ht:8.5,shipping_fee_tax_rate_percent:20},{shipping_fee_ht:null,shipping_fee_tax_rate_percent:null}])(
    "verrouille le port dès la première facture de livraison, y compris au brouillon",async patch=>{
      mocks.query.mockImplementation(async (sql:string) => {
        if(sql.includes("FROM commande_client")&&sql.includes("FOR UPDATE"))return {rows:[{
          numero:"CMD-123",client_id:"001",order_type:"FERME",ar_sent_at:null,shipping_fee_ht:3,shipping_fee_tax_rate_percent:20}]};
        if(sql.includes("public.order_shipping_started"))return {rows:[{locked:true}]};
        return {rows:[]};
      });
      await expect(repoUpdateCommande("123",{...patch,client_id:"001",order_type:"FERME",lignes:[]} as never,[]))
        .rejects.toMatchObject({status:409,code:"SHIPPING_FEE_ALREADY_BILLED"});
      expect(mocks.query.mock.calls.some(([sql])=>/^\s*(UPDATE|DELETE)/i.test(String(sql)))).toBe(false);
    });
  it("refuse le passage INTERNE vers FERME sous verrou, même sans AR", async () => {
    mocks.query.mockImplementation(async (sql: unknown) => {
      const query = String(sql);
      if (query.includes("FROM commande_client") && query.includes("FOR UPDATE")) {
        return {
          rows: [{
            numero: "CI-123",
            client_id: null,
            devis_id: null,
            order_type: "INTERNE",
            adresse_facturation_id: null,
            cadre_start_date: null,
            cadre_end_date: null,
            dest_stock_magasin_id: null,
            dest_stock_emplacement_id: null,
            ar_sent_at: null,
          }],
        };
      }
      return { rows: [] };
    });

    await expect(repoUpdateCommande("123", { order_type: "FERME", lignes: [] } as never, []))
      .rejects.toMatchObject({ status: 409, code: "COMMANDE_ORDER_TYPE_IMMUTABLE" });

    expect(mocks.query.mock.calls.some(([sql]) => /^\s*UPDATE commande_client/i.test(String(sql)))).toBe(false);
    expect(mocks.query.mock.calls.some(([sql]) => /^\s*DELETE FROM commande_ligne/i.test(String(sql)))).toBe(false);
  });
});
