import { beforeEach, describe, expect, it, vi } from "vitest";
import { repoGetLot, repoListLots } from "./stock-lots.repository";
import { RETURN_AWARE_STOCK_SQL } from "./customer-return-availability.sql";
import { listLotsQuerySchema } from "../validators/stock.validators";

const query = vi.hoisted(() => vi.fn());
vi.mock("../../../config/database", () => ({ default: { query } }));

const lot = {
  id: "00000000-0000-4000-8000-000000000075", lot_status: "LIBERE", lot_status_note: "Une unité libérée.",
  unit_code: "u", quantity_on_hand: 1, quantity_reserved: 0, qty_available: 0,
  qty_quarantine: 1, qty_blocked: 0, qty_depreciated: 0,
};

function checkSummary(sql: string) {
  expect(sql).toContain(RETURN_AWARE_STOCK_SQL);
  expect(sql).toContain("WHERE v.lot_id=l.id");
  expect(sql).toContain("a.unite AS unit_code");
  for (const [source, target] of [
    ["qty_on_hand", "quantity_on_hand"], ["qty_reserved", "quantity_reserved"],
    ["qty_available", "qty_available"], ["qty_quarantine", "qty_quarantine"],
    ["qty_blocked", "qty_blocked"], ["qty_depreciated", "qty_depreciated"],
  ]) expect(sql).toContain(`COALESCE(SUM(v.${source}),0)::float8 AS ${target}`);
  expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|FOR SHARE)\b/i);
}

describe("stock lot · current quantities and historical decision", () => {
  beforeEach(() => { query.mockReset(); });

  it("limits the stock calculation to the requested page, without adding a query per lot", async () => {
    query.mockResolvedValueOnce({ rows: [{ total: 15 }] }).mockResolvedValueOnce({ rows: [lot] });
    const data = await repoListLots(listLotsQuerySchema.parse({
      lot_status: "LIBERE", page: 2, pageSize: 10, sortBy: "received_at", sortDir: "asc",
    }));
    expect(data).toEqual({ items: [lot], total: 15 });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]?.[0]).not.toContain(RETURN_AWARE_STOCK_SQL);
    const [sql, values] = query.mock.calls[1]!;
    expect(values).toEqual(["LIBERE", 10, 10]);
    expect(sql).toContain("WITH lot_page AS MATERIALIZED");
    expect(sql).toContain("LIMIT $2");
    expect(sql.indexOf("OFFSET $3")).toBeLessThan(sql.indexOf(RETURN_AWARE_STOCK_SQL));
    expect(sql.match(/ORDER BY COALESCE\(l\.received_at, \(SELECT MIN\(rf\.reception_date\)/g)).toHaveLength(2);
    expect(sql.match(/\)\) ASC, l\.id/g)).toHaveLength(2);
    checkSummary(sql);
  });

  it("keeps the original status and decision when all released units were consumed", async () => {
    query.mockResolvedValueOnce({ rows: [{ ...lot, notes: null }] });
    await expect(repoGetLot(lot.id)).resolves.toMatchObject(lot);
    const [sql, values] = query.mock.calls[0]!;
    expect(values).toEqual([lot.id]);
    expect(sql).toContain("l.lot_status_note");
    expect(sql).toContain("l.lot_status,");
    checkSummary(sql);
  });

  it("retains the absent-lot contract", async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(repoGetLot(lot.id)).resolves.toBeNull();
  });
});
