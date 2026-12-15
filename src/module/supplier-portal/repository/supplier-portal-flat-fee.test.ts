import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPromiseReview, decideReview, listPortalOrders } from "./supplier-portal.repository";

const db = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }));
vi.mock("../../../config/database", () => ({ default: { query: db.query, connect: async () => db } }));
vi.mock("../domain/supplier-portal-security", () => ({ opaqueHash: () => "hash" }));

const identity = { accountId: "account", supplierId: "supplier", sessionEpoch: 1 };
const request = {
  identity, orderId: "BCF", lineId: "L1", quantity: 60, date: "2027-01-15",
  reason: "Retour du solde", version: "after-40", key: "attempt", hash: "hash",
  estimatedReturn: null, estimateReason: null,
};
const decision = () => decideReview("review", "ACCEPT", "Vérifié", 1, "decision");
const statements = () => db.query.mock.calls.map(([sql]) => sql as string);
function arrange(options: { remaining?: number; flat?: boolean; promised?: number; version?: string; replay?: boolean } = {}) {
  const projection = {
    supplier_id: identity.supplierId, remaining: options.remaining ?? 60,
    version: options.version ?? request.version, flat_fee: options.flat ?? true,
  };
  db.query.mockImplementation(async (stmt: string) => {
    if (stmt.includes("AS order_number")) return { rows: [{ remaining_quantity: "60", ordered_quantity: "100", received_quantity: "40" }] };
    if (stmt.startsWith("SELECT id::text,status,request_hash")) return { rows: options.replay ? [{ id: "review", request_hash: "hash" }] : [] };
    if (stmt.startsWith("SELECT id::text,status,decision_note")) return { rows: [{
      status: "PENDING", source_version: request.version, promise_quantity: options.promised ?? 60,
      order_id: request.orderId, line_id: request.lineId, supplier_id: identity.supplierId,
    }] };
    if (stmt.includes("FOR SHARE OF c,l")) return { rowCount: 1, rows: [{ id: "L1" }] };
    if (stmt.includes("AS remaining,")) return { rows: [projection] };
    if (stmt.startsWith("INSERT INTO supplier_portal_promise_reviews")) return { rows: [{ id: "review", status: "PENDING" }] };
    if (stmt.startsWith("UPDATE supplier_portal_promise_reviews")) return { rows: [{ id: "review", status: "ACCEPTED" }] };
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory)/.test(stmt)) return { rows: [] };
    throw new Error("Requête inattendue " + stmt);
  });
}
beforeEach(() => { vi.resetAllMocks(); arrange(); });

describe("promesse de retour des pièces d’un forfait", () => {
  it("partage le solde et l’empreinte sur la liste, la proposition et la décision", async () => {
    expect(await listPortalOrders(identity)).toEqual([{ ordered_quantity: "100", received_quantity: "40", remaining_quantity: "60" }]);
    expect(db.query.mock.calls[0][1]).toEqual(["account", "supplier"]);
    expect(await createPromiseReview(request)).toMatchObject({ status: "PENDING" });
    expect(await decision()).toMatchObject({ status: "ACCEPTED" });
    const sql = statements().filter(s => s.includes("md5(concat_ws"));
    expect(sql).toHaveLength(3);
    const balance = "GREATEST(COALESCE(fee.qty_planned,l.quantite-l.qty_annulee)-COALESCE(received.qty,0),0)";
    expect(sql[0]).toContain("COALESCE(fee.qty_planned,l.quantite)::text AS ordered_quantity");
    expect(sql[0]).toContain(balance + ">0");
    for (const statement of sql) {
      expect(statement).toContain(balance);
      expect(statement).toContain("fee.supplier_order_line_id=l.id AND fee.billing_mode='FLAT_FEE'");
      expect(statement).toContain("CASE WHEN fee.id IS NOT NULL THEN 'FLAT_FEE:'||fee.qty_planned::text END");
      expect(statement).toContain("rh.status NOT IN('ANNULEE','CANCELLED')");
      expect(statement).not.toMatch(/prix_|frais_|remise_|billing_confirmed|ged_evidence|of_operation/);
    }
    expect(new Set(sql.map(s => s.match(/md5\(concat_ws[\s\S]+? AS version/)?.[0])).size).toBe(1);
    expect(statements().filter(s => s.includes("FOR SHARE OF c,l"))).toHaveLength(2);
    expect(statements().join(" ")).not.toMatch(/UPDATE (public\.)?commande_fournisseur/);
    const insert = db.query.mock.calls.find(([stmt]) => stmt.startsWith("INSERT INTO"))!;
    expect(insert[1][5]).toBe(60);
  });
  it.each([0.5, 1.1, 0, -1])("refuse la quantité de pièces %s", async quantity => {
    await expect(createPromiseReview({ ...request, quantity })).rejects.toMatchObject({ code: "SUPPLIER_PORTAL_WHOLE_PIECES_REQUIRED" });
    expect(statements().at(-1)).toBe("ROLLBACK");
  });
  it("préserve les achats ordinaires fractionnables", async () => {
    arrange({ flat: false });
    expect(await createPromiseReview({ ...request, quantity: 0.5 })).toMatchObject({ status: "PENDING" });
  });
  it("refuse 61 après 40 retours sur 100 et toute quantité après le solde", async () => {
    await expect(createPromiseReview({ ...request, quantity: 61 })).rejects.toMatchObject({ code: "SUPPLIER_PORTAL_QUANTITY_EXCEEDS_REMAINING" });
    arrange({ remaining: 0 });
    await expect(createPromiseReview({ ...request, quantity: 1 })).rejects.toMatchObject({ code: "SUPPLIER_PORTAL_QUANTITY_EXCEEDS_REMAINING" });
    expect(statements().some(s => s.startsWith("INSERT"))).toBe(false);
  });
  it("refuse une version antérieure à la conversion ou à la dernière réception", async () => {
    await expect(createPromiseReview({ ...request, version: "before" })).rejects.toMatchObject({ code: "SUPPLIER_PORTAL_VERSION_STALE" });
  });
  it.each([{ remaining: 59 }, { promised: 1.5 }, { version: "converted" }])("revalide au moment de la décision %j", async options => {
    arrange(options);
    await expect(decision()).rejects.toMatchObject({ code: "SUPPLIER_PORTAL_REVIEW_STALE" });
    expect(statements().at(-1)).toBe("ROLLBACK");
    expect(statements().some(s => s.startsWith("UPDATE"))).toBe(false);
  });
  it("un rejeu du dépôt ne recrée aucune promesse après réception", async () => {
    arrange({ remaining: 0, replay: true });
    expect(await createPromiseReview(request)).toMatchObject({ id: "review", replayed: true });
    expect(statements().some(s => s.startsWith("INSERT"))).toBe(false);
  });
});
