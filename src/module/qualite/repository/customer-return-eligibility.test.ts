import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { readReturnedLotEligibility } from "./customer-return-eligibility";
import { repoEvaluateEligibility } from "./quality-360.repository";

const pool = vi.hoisted(() => ({ query:vi.fn(),connect:vi.fn() }));
vi.mock("../../../config/database", () => ({ default: pool }));
vi.mock("../../commande-client/repository/commande-quality-milestone.repository", () => ({}));
vi.mock("../../production/repository/production-receipt-lot-reconciliation.repository", () => ({}));
vi.mock("../../stock/repository/stock-lane-routing.repository", () => ({}));
vi.mock("../../receptions/repository/receipt-subcontract-destination.repository", () => ({}));
vi.mock("../../receptions/repository/receipt-quality-release.repository", () => ({}));
vi.mock("../../metrologie/repository/metrology-registry.repository", () => ({}));
vi.mock("../../audit-logs/repository/audit-logs.repository", () => ({}));
vi.mock("../../access-control/repository/access-control.repository", () => ({}));
vi.mock("../../../shared/realtime/realtime-outbox.service", () => ({}));
vi.mock("../../../shared/realtime/realtime-outbox-transaction", () => ({}));
vi.mock("../../../shared/codes/code-generator.service", () => ({}));
vi.mock("./quality-of-context", () => ({}));
vi.mock("./autocontrol-scan", () => ({}));

const lotId = "00000000-0000-4000-8000-000000000075";
function fixture({ incoming = 4, limit = 2, spent = 0, committed = 0, pending = false, fail = false, lose = false } = {}) {
  const calls: string[] = [];
  const release = vi.fn();
  const client = {
    release,
    query: vi.fn(async (sql: string) => {
      calls.push(sql);
      if (calls.length > 64) throw new Error("Unexpected repeated quality lookup");
      if (sql.includes("FROM public.stock_lot_genealogy_edges edge")) return { rows: [] };
      if (sql === "ROLLBACK" && lose) throw new Error("rollback failed");
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
      if (sql.includes("FROM public.lots lot")) return { rows: [{
        lot_code: "LOT-75", lot_status: "LIBERE", article_unit: "U", expiry_at: null,
        historical_material: false, historical_component: false, customer_return_quantity: String(incoming),
      }] };
      if (sql.includes("FROM public.quality_control qc")) return { rows: [{
        id: "latest", qty_released: "4", qty_consumed: "0", qty_held: "0",
        trigger_type: "RECHECK", unite: "U", pending,
      }] };
      if (sql.includes("FROM public.delivery_customer_returns r")) {
        if (fail) throw new Error("missing snapshot");
        return { rows: [{ released: String(limit), spent: String(spent) }] };
      }
      if (/FROM public\.stock_reservations r\s+WHERE r\.lot_id/.test(sql)) return { rows: [{ qty: String(committed) }] };
      if (sql.includes("FROM public.non_conformity nc")) return { rows: [{ total: 0 }] };
      if (sql.includes("FROM public.quality_release_decision") || sql.includes("FROM public.reception_stock_portions")) return { rows: [] };
      throw new Error("Unexpected query " + sql);
    }),
  };
  return { db: { connect: async () => client as unknown as PoolClient }, calls, release };
}

describe("GET eligibility, retour client identifié", () => {
  it("la lecture Qualité délègue le retour sans passer par le cumul historique",async()=>{
    const {db} = fixture({limit:2,spent:1,committed:1});
    pool.connect.mockImplementationOnce(db.connect);
    pool.query.mockResolvedValueOnce({rows:[{customer_return:true}]});
    const out=await repoEvaluateEligibility({object_type:"LOT",object_id:lotId,qty:1,purpose:"RESERVE"});
    expect(out.verdict).toMatchObject({allowed:false,qty_allowed:0});
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0][0]).toContain("delivery_customer_returns");
  });
  it("conserve la lecture des lots ordinaires et les clés du contrat",async()=>{
    pool.connect.mockClear();
    pool.query.mockResolvedValueOnce({rows:[{lot_code:"NORMAL",lot_status:"LIBERE",customer_return:false}]})
      .mockResolvedValueOnce({rows:[{qty_released:"10",qty_consumed:"3",qty_held:"0",pending_controls:0}]})
      .mockResolvedValueOnce({rows:[{total:0}]});
    const out=await repoEvaluateEligibility({object_type:"LOT",object_id:lotId,qty:7,purpose:"RESERVE"});
    expect(out.target).toMatchObject({label:"NORMAL",qty_released:10,qty_consumed:3});
    expect(out.verdict).toEqual({allowed:true,qty_allowed:7,blocks:[]});
    expect(pool.connect).not.toHaveBeenCalled();
  });
  it.each(["RESERVE", "SHIP", "INVOICE"] as const)("respecte le dernier recontrôle et les sorties lors de %s", async purpose => {
    const { db, calls, release } = fixture({ limit: 2, spent: 1 });
    const output = await readReturnedLotEligibility(db,lotId,2,purpose);
    expect(Object.keys(output).sort()).toEqual(["target","verdict"]);
    expect(output.target).toMatchObject({ object_id:lotId,qty_requested:2,qty_released:2,qty_consumed:1 });
    expect(output.verdict).toMatchObject({ allowed:false,qty_allowed:1,blocks:[{code:"QTY_NOT_RELEASED"}] });
    expect(calls[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(calls.at(-1)).toBe("COMMIT");
    expect(calls.join(" ")).not.toMatch(/\b(FOR UPDATE|FOR SHARE|INSERT INTO|UPDATE public|DELETE FROM)\b/i);
    expect(release).toHaveBeenCalledWith(false);
  });
  it("n’ajoute pas la quantité réservée à la demande affichée ou aux sorties physiques", async () => {
    const { db } = fixture({ committed:1 });
    const short = await readReturnedLotEligibility(db,lotId,2,"RESERVE");
    expect(short.target).toMatchObject({qty_requested:2,qty_released:2,qty_consumed:0});
    expect(short.verdict).toMatchObject({allowed:false,qty_allowed:1});
    expect(short.verdict.blocks[0].message).toContain("réservations");
    const ok = await readReturnedLotEligibility(db,lotId,1,"RESERVE");
    expect(ok.verdict).toEqual({allowed:true,qty_allowed:1,blocks:[]});
  });
  it("protège aussi le plafond reçu, les millièmes et les contrôles en attente",async()=>{
    const capped=fixture({incoming:2,limit:4});
    expect((await readReturnedLotEligibility(capped.db,lotId,3,"SHIP")).verdict.qty_allowed).toBe(2);
    const decimal=fixture({incoming:1,limit:0.3,committed:0.2});
    expect((await readReturnedLotEligibility(decimal.db,lotId,0.2,"RESERVE")).verdict.qty_allowed).toBe(0.1);
    const pending=fixture({pending:true});
    expect((await readReturnedLotEligibility(pending.db,lotId,1,"RESERVE")).verdict).toMatchObject({allowed:false,qty_allowed:0});
  });
  it.each([true,false])("en cas d’erreur ne recalcule jamais un solde par cumul, perte de connexion %s",async lose=>{
    const {db,calls,release}=fixture({fail:true,lose});
    await expect(readReturnedLotEligibility(db,lotId,1,"RESERVE")).rejects.toThrow("missing snapshot");
    expect(calls.at(-1)).toBe("ROLLBACK");
    expect(release).toHaveBeenCalledWith(lose);
  });
});
