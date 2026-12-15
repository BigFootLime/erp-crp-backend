import { describe, expect, it } from "vitest";
import { assertReturnSource, customerReturnBody, customerReturnKey, replayCustomerReturn, returnBlocker,
  type ReturnSource } from "./customer-returns";

const id = "10101010-1010-4010-8010-101010101010";
const header = { delivery_id: id, delivery_number: "BL-25", status: "SHIPPED", intercompany: false };
const request = { delivery_id: id, key: id, allocation_id: id, quantity: 0.3, reason: "Retour partiel" };
const saved = { ...request, actor_id: 7, id, lot_code: "LOT-99", lot_id: id, movement_id: id, movement_no: "SM-77" };
const source: ReturnSource = { allocation_id: id, lot_code: "LOT-43", lot_id: id, article_id: id,
  line_id: id, reference: "T87", designation: "Témoin", unit: "u", category: "fabrique",
  shipped: 3, returned: 2.7, remaining: 0.3, movement_line_id: id, movement_id: id };
const body = { allocation_id: id, reason: "  Retour physique  ", quantity: 0.001 };

describe("Retour physique depuis le BL expédié", () => {
  it.each([0, -2, 0.0001, 0.00099, 123.0004, Infinity, NaN, "1"])("refuse la quantité %s", quantity => {
    expect(customerReturnBody.safeParse({ ...body, quantity }).success).toBe(false);
  });
  it("n’accepte du client ni lot, ni destinataire, ni statut, ni prix et exige une clé UUID", () => {
    expect(customerReturnBody.parse(body).reason).toBe("Retour physique");
    for (const key of ["lot_id", "lot_status", "emplacement_id", "unit_cost", "avoir_id", "actor_id"])
      expect(customerReturnBody.safeParse({ ...body, [key]: id }).success).toBe(false);
    expect(customerReturnKey.safeParse("absente").success).toBe(false);
    expect(customerReturnKey.parse(id)).toBe(id);
  });
  it("ne retourne que le disponible de la ligne/du lot choisis, sans transfert du plafond entre lots", () => {
    const rows = [source, { ...source, allocation_id: "autre", remaining: 5 }];
    expect(assertReturnSource(header, request, 1, rows)).toBe(source);
    expect(() => assertReturnSource(header, { ...request, quantity: 0.301 }, 1, rows)).toThrow(/0.3/);
    expect(() => assertReturnSource(header, { ...request, allocation_id: "inconnue" }, 1, rows)).toThrow(/mouvement/);
    expect(() => assertReturnSource(header, { ...request, delivery_id: "autre" }, 1, rows)).toThrow(/mouvement/);
  });
  it("applique les mêmes motifs de blocage en lecture et à la réception", () => {
    expect(returnBlocker(header, true, 1, [source])).toBeNull();
    expect(returnBlocker({ ...header, status: "DELIVERED" }, true, 1, [source])).toBeNull();
    for (const status of ["DRAFT", "CANCELLED", "READY"]) {
      expect(returnBlocker({ ...header, status }, true, 1, [source])?.code).toBe("CUSTOMER_RETURN_NOT_SHIPPED");
      expect(() => assertReturnSource({ ...header, status }, request, 1, [source])).toThrow(/expédié/);
    }
    expect(returnBlocker(header, false, 1, [source])?.code).toBe("CUSTOMER_RETURN_FORBIDDEN");
    expect(returnBlocker(header, true, 1, [])?.code).toBe("CUSTOMER_RETURN_SOURCE_CHANGED");
    expect(returnBlocker({ ...header, intercompany: true }, true, 1, [source])?.code).toBe("CUSTOMER_RETURN_SOURCE_CHANGED");
    for (const n of [0,2]) expect(() => assertReturnSource(header,request,n,[source])).toThrow(/quarantaine/);
    expect(returnBlocker(header, true, 1, [{ ...source, remaining: 0 }])?.code).toBe("CUSTOMER_RETURN_LIMIT");
  });
  it("ne rejoue qu’une demande identique du même opérateur et ne réexpose pas son motif", () => {
    expect(replayCustomerReturn(saved,request,7)).toEqual({id,lot_id:id,lot_code:"LOT-99",movement_id:id,movement_no:"SM-77",replayed:true});
    for (const different of [{ actor_id: 2 },{ delivery_id: "autre" },{ allocation_id: "autre" },{ quantity: 1 },{ reason: "autre" }])
      expect(() => replayCustomerReturn({ ...saved,...different },request,7)).toThrow(/clé/);
  });
});
