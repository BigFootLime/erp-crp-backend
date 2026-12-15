import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { assertCustomerReturnTransfer, previewCustomerReturnTransfer } from "./customer-return-transfer";
import { assertOperationalLotQualityEligibility } from "../../qualite/repository/quality-operational-gate.repository";

const move = {
  source: "QUARANTINE", destination: "STORAGE", lotId: "00000000-0000-4000-8000-000000000075", unit: "u", qty: 1,
};
const limit = { status: 409, code: "CUSTOMER_RETURN_TRANSFER_LIMIT" };

function fixture({ received = 2, released = 1, consumed = 0, committed = 0, outside = "0", pending = false, returned = true } = {}) {
  const calls: string[] = [];
  const release = vi.fn();
  const client = {
    release,
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push(sql);
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
      if (sql.startsWith("SELECT 1 FROM public.delivery_customer_returns WHERE")) {
        expect(values).toEqual([move.lotId]);
        return { rows: returned ? [{}] : [] };
      }
      if (sql.includes("SELECT e.location_type FROM public.stock_batches")) {
        expect(values?.[1]).toBe(move.lotId);
        const type = values?.[0];
        return { rows: type ? [{ location_type: type }] : [] };
      }
      if (sql.includes("WITH holds AS")) {
        expect(values).toEqual([move.lotId]);
        expect(sql).toContain("stock_batch_id=b.id");
        expect(sql).toContain("status='ACTIVE'");
        expect(sql).toContain("qty_reserved-qty_consumed");
        expect(sql).toContain("expires_at>now()");
        return { rows: [{ outside }] };
      }
      if (sql.includes("FROM public.lots lot")) return { rows: [{
        lot_code: "LOT-45", lot_status: "LIBERE", article_unit: "u", expiry_at: null, historical_material: false,
        historical_component: false, customer_return_quantity: returned ? String(received) : null,
      }] };
      if (sql.includes("FROM public.quality_control qc")) return { rows: [{
        id: "latest", qty_released: "4", qty_consumed: "0", qty_held: "0", trigger_type: "RECHECK", unite: "u", pending,
      }] };
      if (sql.includes("FROM public.delivery_customer_returns r"))
        return { rows: [{ released: String(released), spent: String(consumed) }] };
      if (/FROM public\.stock_reservations r\s+WHERE r\.lot_id/.test(sql)) return { rows: [{ qty: String(committed) }] };
      if (sql.includes("FROM public.non_conformity nc")) return { rows: [{ total: 0 }] };
      if (/FROM public\.(stock_lot_genealogy_edges edge|quality_release_decision|reception_stock_portions)/.test(sql))
        return { rows: [] };
      throw new Error("Lecture inattendue " + sql);
    }),
  } as unknown as PoolClient;
  return { client, calls, release, pool: { connect: async () => client } as unknown as Pool };
}

describe("Retour client · sortie de quarantaine vers un rangement ordinaire", () => {
  it.each(["QUARANTINE", "SCRAP"])("préserve le solde de %s après le transfert de la pièce autorisée", async source => {
    const { client, pool } = fixture({ outside: "1" });
    const options = { client, lotId: move.lotId, qty: 1, unit: "u", purpose: "RESERVE" as const };
    const blocked = { code:"CUSTOMER_RETURN_QUARANTINE_LIMIT", details:{qty_allowed:0, qty_outside_unreserved:1} };
    await expect(previewCustomerReturnTransfer(pool, { ...move, source, destination:"OUT" })).rejects.toMatchObject(blocked);
    await expect(assertCustomerReturnTransfer(client, { ...move, source })).rejects.toMatchObject(limit);
    await expect(assertOperationalLotQualityEligibility({ ...options, stockBatchId: source })).rejects.toMatchObject(blocked);
    await assertOperationalLotQualityEligibility({ ...options, stockBatchId:"STORAGE" });
    await assertOperationalLotQualityEligibility({ ...options, stockBatchId:source, qty:0 });
    await expect(assertOperationalLotQualityEligibility({ ...options, stockBatchId:null })).rejects.toMatchObject({
      code:"CUSTOMER_RETURN_POSITION_UNKNOWN",
    });
  });
  it("autorise une pièce encore disponible dans la zone, sans pénaliser une réservation déjà localisée dehors", async () => {
    const {client} = fixture({received:3, released:2, committed:1, outside:"0"});
    await assertOperationalLotQualityEligibility({client, lotId:move.lotId, stockBatchId:"QUARANTINE", qty:1, purpose:"RESERVE"});
    const ordinary = fixture({returned:false, outside:"2"});
    await assertOperationalLotQualityEligibility({client:ordinary.client, lotId:move.lotId, stockBatchId:"QUARANTINE", qty:1, purpose:"RESERVE"});
    expect(ordinary.calls.join(" ")).not.toContain("SELECT e.location_type FROM public.stock_batches");
  });
  it.each(["preview", "post"])("refuse deux quand une est libérée au %s", async mode => {
    const { client, pool, calls, release } = fixture();
    const both = { ...move, qty: 2 };
    const action = mode === "post" ? assertCustomerReturnTransfer(client, both) : previewCustomerReturnTransfer(pool, both);
    await expect(action).rejects.toMatchObject({ ...limit, details: { qty_allowed: 1, qty_requested: 2 } });
    if (mode === "preview") {
      expect(calls[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      expect(calls.at(-1)).toBe("ROLLBACK");
      expect(calls.join(" ")).not.toMatch(/FOR UPDATE|FOR SHARE/);
      expect(release).toHaveBeenCalledWith(false);
    } else {
      const lotLock = calls.findIndex(s => s.includes("FROM public.lots lot") && s.includes("FOR UPDATE"));
      expect(lotLock).toBeGreaterThan(0);
      expect(calls.findIndex(s => s.includes("WITH holds AS"))).toBeGreaterThan(lotLock);
      expect(calls.join(" ")).not.toMatch(/BEGIN|COMMIT|ROLLBACK|UPDATE public|INSERT INTO|DELETE FROM/);
      expect(release).not.toHaveBeenCalled();
    }
  });

  it("autorise la première, refuse la suivante en relisant les positions du lot", async () => {
    const first = fixture();
    await previewCustomerReturnTransfer(first.pool, move);
    expect(first.calls.at(-1)).toBe("COMMIT");
    await assertCustomerReturnTransfer(first.client, move);
    const second = fixture({ outside: "1" });
    await expect(previewCustomerReturnTransfer(second.pool, move)).rejects.toMatchObject(limit);
    await expect(assertCustomerReturnTransfer(second.client, move)).rejects.toMatchObject({
      ...limit, details: { qty_allowed: 0, qty_outside_unreserved: 1 },
    });
  });
  it("retire les sorties et engagements puis seulement les quantités non déjà engagées hors quarantaine", async () => {
    const state = fixture({ received: 5, released: 4, consumed: 1, committed: 1, outside: "1" });
    await assertCustomerReturnTransfer(state.client, move);
    await expect(assertCustomerReturnTransfer(state.client, { ...move, qty: 2 })).rejects.toMatchObject({
      ...limit, details: { qty_allowed: 1, qty_consumed: 1, qty_committed: 1, qty_outside_unreserved: 1 },
    });
    await expect(assertCustomerReturnTransfer(fixture({ consumed: 1 }).client, move)).rejects.toMatchObject(limit);
    await expect(assertCustomerReturnTransfer(fixture({ committed: 1 }).client, move)).rejects.toMatchObject(limit);
  });
  it("préserve les quantités décimales et ne dépasse pas le retour", async () => {
    const state = fixture({ received: 0.3, released: 4, outside: "0.2" });
    await assertCustomerReturnTransfer(state.client, { ...move, qty: 0.1 });
    await expect(assertCustomerReturnTransfer(state.client, { ...move, qty: 0.101 })).rejects.toMatchObject({
      ...limit, details: { qty_allowed: 0.1 },
    });
  });
  it("respecte un nouveau contrôle en attente et refuse une position inconnue", async () => {
    const hold = fixture({ pending: true });
    await expect(previewCustomerReturnTransfer(hold.pool, move)).rejects.toMatchObject({code:"QUALITY_NOT_ELIGIBLE"});
    await expect(assertCustomerReturnTransfer(hold.client, move)).rejects.toMatchObject({code:"QUALITY_NOT_ELIGIBLE"});
    await expect(assertCustomerReturnTransfer(fixture({outside:"invalid"}).client, move)).rejects.toMatchObject({
      code:"CUSTOMER_RETURN_POSITION_UNKNOWN",
    });
  });
  it("ne taxe ni les déplacements déjà hors quarantaine, ni le rangement sécurisé, ni les autres lots", async () => {
    const { client, calls, pool } = fixture({ returned: false });
    for (const change of [{source:"STORAGE"}, {destination:"QUARANTINE"}, {destination:"SCRAP"}, {lotId:null}]) {
      await previewCustomerReturnTransfer(pool, { ...move, ...change });
      await assertCustomerReturnTransfer(client, { ...move, ...change });
    }
    expect(calls).toHaveLength(0);
    await assertCustomerReturnTransfer(client, move);
    expect(calls).toHaveLength(1);
  });
});
