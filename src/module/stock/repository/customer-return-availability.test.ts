import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RETURN_AWARE_STOCK_SQL as relation } from "./customer-return-availability.sql";
import { repoGetStockAnalytics, repoListBalances, repoListConsolidatedInventory } from "./stock-reporting.repository";
import { repoListAvailableArticleLots } from "./stock-article-lifecycle.repository";
import {
  listAnalyticsQuerySchema, listBalancesQuerySchema, listConsolidatedInventoryQuerySchema,
} from "../validators/stock.validators";

const query = vi.hoisted(() => vi.fn());
vi.mock("../../../config/database", () => ({ default: { query } }));
vi.mock("./material-bar-count-read-model.repository", () => ({ readMaterialBarCountRequirementsTx: async () => new Map() }));

describe("customer returns · stock read contract", () => {
  beforeEach(() => { query.mockReset().mockResolvedValue({ rows: [] }); });

  it("uses the same ceiling in the count and data, before only_available and pagination", async () => {
    const lotId = "16d25da9-bae3-42cb-a784-b22be3743791";
    query.mockResolvedValueOnce({ rows: [{ total: 1 }] });
    await repoListBalances(listBalancesQuerySchema.parse({ lot_id: lotId, only_available: true, page: 1, pageSize: 10 }));
    expect(query).toHaveBeenCalledTimes(2);
    for (const [sql] of query.mock.calls) {
      expect(sql).toContain(relation);
      expect(sql.indexOf("b.qty_available > 0")).toBeGreaterThan(sql.indexOf(relation));
    }
    const data = query.mock.calls[1]![0];
    expect(data).toContain("b.qty_quarantine::float8 AS qty_quarantine");
    expect(data.indexOf("LIMIT $")).toBeGreaterThan(data.indexOf("b.qty_available > 0"));
  });

  it("counts and pages only available return batches in article detail", async () => {
    const id = "376d5947-4297-4558-aba8-ff6afe828650";
    query.mockResolvedValueOnce({ rows: [{ ok: 1 }] }).mockResolvedValueOnce({ rows: [{ total: 0 }] });
    await expect(repoListAvailableArticleLots(id, { page: 1, limit: 10 })).resolves.toEqual({ total: 0, items: [] });
    expect(query).toHaveBeenCalledTimes(3);
    for (const [sql, params] of query.mock.calls.slice(1)) {
      expect(sql).toContain(relation);
      expect(sql).toContain("v.qty_available > 0");
      expect(params[0]).toBe(id);
    }
  });

  it("corrects the consolidated inventory and all three availability indicators without an extra query", async () => {
    query.mockResolvedValueOnce({ rows: [{ total: 1 }] });
    await repoListConsolidatedInventory(listConsolidatedInventoryQuerySchema.parse({ scope: "NEW" }));
    expect(query.mock.calls.filter(([sql]) => sql.includes(relation))).toHaveLength(2);
    query.mockClear();
    await repoGetStockAnalytics(listAnalyticsQuerySchema.parse({ from: "2026-11-01T00:00:00Z", to: "2026-11-14T00:00:00Z" }));
    expect(query).toHaveBeenCalledTimes(6);
    expect(query.mock.calls.filter(([sql]) => sql.includes(relation))).toHaveLength(3);
    expect(query.mock.calls.some(([sql]) => sql.includes("OR qty_quarantine > 0"))).toBe(true);
  });

  it("keeps the original physical view for unrelated stock, without writes or binds", () => {
    expect(relation).not.toMatch(/\b(?:INSERT|DELETE|UPDATE|FOR SHARE)\b|\$\d+/i);
    expect(relation).toContain("cr.lot_id=availability.lot_id AND availability.lot_status='LIBERE'");
    expect(relation).toContain("WHEN cr.lot_id IS NOT NULL THEN COALESCE(eligible.free_qty,0)");
    expect(relation).toContain("availability.qty_quarantine + availability.qty_available -");
    expect(relation).toContain("ELSE availability.qty_available END AS qty_available");
  });

  it("counts a voluntary partial recheck once, net of reservations across every batch", () => {
    expect(relation).toContain("qc.delivery_allocation_id IS NULL");
    expect(relation).toContain("ORDER BY qc.control_date DESC,qc.id DESC LIMIT 1");
    expect(relation).toContain("latest.trigger_type='RECHECK'");
    expect(relation).toContain("d.decision='PARTIAL'");
    expect(relation).toContain("b.lot_id=checked.lot_id AND b.id<availability.stock_batch_id");
    expect(relation).toContain("r.lot_id=checked.lot_id");
    expect(relation).toContain("COALESCE(checked.qty_consumed,0)");
    expect(relation.match(/WHEN checked.id IS NOT NULL THEN COALESCE\(remaining.free_qty,0\)/g)).toHaveLength(2);
  });

  it("counts each release only once across warehouses, ordinary stock before quarantine", () => {
    expect(relation).toContain("WHERE b.lot_id=cr.lot_id AND b.qty_total>0");
    expect(relation).toContain("b.qty_total-LEAST(b.qty_reserved,COALESCE(h.active_hold,0))");
    expect(relation).toContain("OVER (ORDER BY CASE WHEN e.location_type IN ('QUARANTINE','SCRAP') THEN 1 ELSE 0 END");
    expect(relation).toContain("b.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING");
    expect(relation).toContain("p.id=availability.stock_batch_id AND p.location_type<>'SCRAP'");
    expect(relation).toContain("LEAST(availability.qty_available, GREATEST(0,");
    expect(relation).toContain("- COALESCE((SELECT SUM(committed) FROM commitments),0) - COALESCE(p.prior_qty,0)");
  });

  it("keeps the gate's compensation, active reservation and cancelled-check semantics", () => {
    const gate = readFileSync(join(__dirname, "../../qualite/repository/quality-operational-gate.repository.ts"), "utf8");
    const compact = (s: string) => s.replace(/\s+/g,"");
    const from = gate.indexOf("WHEN r.status='CONSUMED' AND r.of_id");
    const to = gate.indexOf("ELSE r.qty_consumed END", from);
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    expect(compact(relation)).toContain(compact(gate.slice(from, to + "ELSE r.qty_consumed END".length)));
    expect(relation).toContain("q.trigger_type='RECHECK' AND q.status::text<>'CANCELLED'");
    expect(relation).toContain("SUM(q.qty_consumed) FROM public.quality_control q WHERE q.lot_id=cr.lot_id");
    expect(relation).toContain("d.object_id=cr.lot_id::text AND d.decision IN ('FULL','PARTIAL')");
    expect(relation).toContain("AND applicable.validation_date IS NOT NULL AND applicable.verdict<>'EN_ATTENTE'");
  });
});
