import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../../utils/httpError";
import { createMovementSchema } from "../validators/stock.validators";
import { repoPreviewMovement } from "./stock-movement-corrections.repository";
import { CUSTOMER_RETURN_IMPACT_SQL } from "./customer-return-impact";
import { RETURN_AWARE_STOCK_SQL, RETURN_MOVEMENT_CEILING_SQL } from "./customer-return-availability.sql";

const mock = vi.hoisted(() => ({
  query: vi.fn(), check: vi.fn(), map: vi.fn(), bars: vi.fn(),
}));
vi.mock("../../../config/database", () => ({ default: { query: mock.query } }));
vi.mock("./customer-return-transfer", () => ({ previewCustomerReturnTransfer: mock.check }));
vi.mock("./material-bar-posting.repository", () => ({ readMaterialBarPostingScope: mock.bars }));
vi.mock("./stock-movement-core.repository", async importOriginal => ({
  ...await importOriginal<typeof import("./stock-movement-core.repository")>(),
  ensureArticleStockManaged: vi.fn(), ensureLotTrackingRespected: vi.fn(), getEmplacementMapping: mock.map,
}));

const lot = "10000000-0000-4000-8000-000000000075";
const article = "20000000-0000-4000-8000-000000000075";
const warehouse = "30000000-0000-4000-8000-000000000075";
const source = "40000000-0000-4000-8000-000000000075";
const dest = "50000000-0000-4000-8000-000000000075";
const row = (location_id: string, applied: boolean, qty_on_hand: number, qty_available: number) => ({
  location_id, applied, lot_status: "LIBERE", qty_on_hand, qty_reserved: 0, qty_depreciated: 0, qty_available,
});
const preview = (type: "OUT" | "TRANSFER" | "SCRAP", qty = 1) => repoPreviewMovement(createMovementSchema.parse({
  body: { movement_type: type, lines: [{
    article_id: article, lot_id: lot, qty, unite: "u", src_magasin_id: warehouse, src_emplacement_id: 18,
    ...(type === "TRANSFER" ? { dst_magasin_id: warehouse, dst_emplacement_id: 14 } : {}),
  }] },
}).body);
function fixture(rows: ReturnType<typeof row>[], returned = true) {
  mock.query.mockImplementation(async (sql: string, values: unknown[]) => {
    if (sql === CUSTOMER_RETURN_IMPACT_SQL) return { rows };
    if (sql.includes("AS is_return")) return { rows: [{ lot_status: "LIBERE", is_return: returned }] };
    if (sql.includes("FROM public.v_stock_availability_225")) return { rows: [{
      stock_batch_id: "batch", qty_on_hand: values[1] === source ? 2 : 0,
      qty_reserved: 0, qty_depreciated: 0, lot_status: "LIBERE",
    }] };
    throw new Error("Unplanned statement");
  });
}

describe("customer return · display-only movement impacts", () => {
  beforeEach(() => {
    mock.query.mockReset();
    mock.check.mockReset().mockResolvedValue(undefined);
    mock.bars.mockReset().mockResolvedValue({ enabled: false });
    mock.map.mockReset().mockImplementation((_db, _wh, id) => id === 18
      ? { location_id: source, location_type: "QUARANTINE" }
      : { location_id: dest, location_type: "STORAGE" });
  });

  it("shows 1 then 0 available in quarantine and 0 then 1 at the new location without spending the release", async () => {
    fixture([row(source, false, 2, 1), row(dest, false, 0, 0), row(dest, true, 1, 1), row(source, true, 1, 0)]);
    const result = await preview("TRANSFER");
    expect(mock.check).toHaveBeenCalledWith(expect.anything(), {
      source: "QUARANTINE", destination: "STORAGE", lotId: lot, qty: 1, unit: "u",
    });
    expect(mock.query).toHaveBeenCalledWith(CUSTOMER_RETURN_IMPACT_SQL, [lot, source, dest, 1, false, false]);
    expect(result).toMatchObject({ can_post: true, blockers: [], impacts: [
      { side: "SOURCE", before: { qty_on_hand: 2, qty_available: 1, qty_quarantine: 1 },
        after: { qty_on_hand: 1, qty_available: 0, qty_quarantine: 1 } },
      { side: "DESTINATION", before: { qty_on_hand: 0, qty_available: 0 },
        after: { qty_on_hand: 1, qty_available: 1, qty_quarantine: 0 } },
    ] });
  });

  it.each(["TRANSFER", "OUT"] as const)("shows no fictitious change on a refused %s", async kind => {
    const code = kind === "TRANSFER" ? "CUSTOMER_RETURN_TRANSFER_LIMIT" : "CUSTOMER_RETURN_QUARANTINE_LIMIT";
    mock.check.mockRejectedValueOnce(new HttpError(409, code, "Solde isolé"));
    fixture([row(source, false, 1, 0), row(source, true, 1, 0), row(dest, false, 0, 0), row(dest, true, 0, 0)]);
    const result = await preview(kind);
    expect(result).toMatchObject({ can_post: false, blockers: [{ code, message: "Solde isolé" }] });
    expect(result.impacts[0]?.before).toMatchObject({ qty_available: 0, qty_quarantine: 1 });
    for (const impact of result.impacts) expect(impact.after).toEqual(impact.before);
    expect(mock.query).toHaveBeenCalledWith(CUSTOMER_RETURN_IMPACT_SQL, [
      lot, source, kind === "OUT" ? null : dest, 0, false, kind === "OUT",
    ]);
  });

  it("accounts for the direct issue exactly once and keeps outstanding reservations", async () => {
    fixture([{ ...row(source, false, 3, 1), qty_reserved: 1 }, { ...row(source, true, 2, 0), qty_reserved: 1 }]);
    const result = await preview("OUT");
    expect(mock.query).toHaveBeenCalledWith(CUSTOMER_RETURN_IMPACT_SQL, [lot, source, null, 1, false, true]);
    expect(result.impacts[0]).toMatchObject({
      before: { qty_available: 1, qty_reserved: 1, qty_quarantine: 1 },
      after: { qty_available: 0, qty_reserved: 1, qty_quarantine: 1 },
    });
  });

  it("keeps depreciation separate from a commercial issue", async () => {
    fixture([row(source, false, 2, 1), { ...row(source, true, 2, 1), qty_depreciated: 1 }]);
    const result = await preview("SCRAP");
    expect(mock.query).toHaveBeenCalledWith(CUSTOMER_RETURN_IMPACT_SQL, [lot, source, null, 1, true, false]);
    expect(result.impacts[0]?.after).toMatchObject({ qty_on_hand: 2, qty_depreciated: 1, qty_quarantine: 0 });
    expect(mock.check).not.toHaveBeenCalled();
  });

  it("does not run another statement on unrelated lots", async () => {
    fixture([], false);
    const result = await preview("OUT");
    expect(result.impacts[0]).toMatchObject({ before: { qty_available: 2 }, after: { qty_available: 1 } });
    expect(mock.query).toHaveBeenCalledTimes(2);
  });

  it("never falls back to gross quantities for an ambiguous return position", async () => {
    fixture([row(source, false, 1, 0)]);
    await expect(preview("OUT")).rejects.toMatchObject({ code: "CUSTOMER_RETURN_POSITION_UNKNOWN" });
  });

  it("uses the same placement rules in independent before/after sets and contains no lock or write", () => {
    expect(CUSTOMER_RETURN_IMPACT_SQL).not.toMatch(/\b(?:INSERT|DELETE|UPDATE|FOR SHARE)\b/i);
    expect(CUSTOMER_RETURN_IMPACT_SQL).toContain(RETURN_MOVEMENT_CEILING_SQL);
    expect(CUSTOMER_RETURN_IMPACT_SQL).toContain("b.applied=availability.applied");
    expect(CUSTOMER_RETURN_IMPACT_SQL).toContain("- availability.direct_issue");
    expect(CUSTOMER_RETURN_IMPACT_SQL).toContain("p.id IS NULL AND p.location_id=availability.location_id");
    expect(CUSTOMER_RETURN_IMPACT_SQL).toContain("WHEN $6::boolean THEN step.qty ELSE 0 END AS direct_issue");
    expect(RETURN_AWARE_STOCK_SQL).not.toMatch(/preview_positions|direct_issue|\$\d/);
  });
});
