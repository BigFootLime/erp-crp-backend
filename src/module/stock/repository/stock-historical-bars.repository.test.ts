import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyHistoricalMaterialBarsTx } from "./stock-historical-bars.repository";

const db = vi.hoisted(() => ({ query: vi.fn(), lock: vi.fn(), read: vi.fn(), codes: vi.fn(), check: vi.fn() }));
vi.mock("./material-bar-inventory.repository", () => ({
  lockMaterialBarInventoryTx: db.lock, readMaterialBarInventoryTx: db.read, assertMaterialBarSchema: db.check,
}));
vi.mock("./material-bar-receipt-code.repository", () => ({ allocateReceivedBarCodesTx: db.codes }));
const request = {
  batchId: "batch", levelId: "level", lotId: "lot", lotCode: "MP-8123", movementId: "movement", actor: 7,
  articleId: "article", quantityMm: 6017.125, groups: [{ lengthMm: 3000, count: 2 }, { lengthMm: 17.125, count: 1 }],
};
const batch = { id: "batch", levelId: "level", articleId: "article", lotId: "lot", lotCode: "MP-8123", unit: "mm",
  movementCount: "1", physicalMm: 6017.125, reservedMm: 0, depreciatedMm: 0 };
const fresh = { status: "UNCONFIRMED", revision: 0, batch, bars: [], holds: [], reservations: [] };
const codes = ["MP-8123-1", "MP-8123-2", "MP-8123-3"];
function stored() {
  const values = db.query.mock.calls.find(([stmt]) => stmt.startsWith("WITH added"))![1];
  const bars = (values[1] as string[]).map((id, i) => ({
    id, code: values[3][i], batchId: batch.id, initialLengthMm: values[2][i], lengthMm: values[2][i],
  }));
  return { ...fresh, status: "CONFIRMED", bars: bars.reverse() };
}
beforeEach(() => {
  vi.resetAllMocks();
  db.lock.mockResolvedValue(fresh);
  db.codes.mockResolvedValue(codes);
  db.query.mockImplementation(async (stmt: string) => {
    if (stmt.startsWith("SELECT m.id")) return { rows: [{ id: request.movementId }] };
    if (stmt.startsWith("INSERT INTO public.stock_material_bar_inventories")) return { rowCount: 1 };
    if (stmt.startsWith("WITH added")) return { rowCount: 3 };
    throw new Error(stmt);
  });
  db.read.mockImplementation(stored);
});
describe("barres réelles de la seule entrée OLD", () => {
  it("rattache chaque identité à sa longueur, indépendamment de l’ordre de relecture", async () => {
    const bars = await applyHistoricalMaterialBarsTx(db, request);
    expect(bars.map(x => x.code)).toEqual(codes);
    expect(bars.map(x => x.lengthMm)).toEqual([3000, 3000, 17.125]);
    expect(new Set(bars.map(x => x.id))).toHaveLength(3);
    expect(db.codes).toHaveBeenCalledWith(db, batch, 3);
    const [proof, args] = db.query.mock.calls[0];
    expect(args).toEqual(["movement", "batch", "article", "lot", 6017.125, 7, "level"]);
    expect(proof).toContain("m.source_document_type='CERP_HISTORICAL_OPENING'");
    expect(proof).toContain("lot.source_scope='OLD' AND mp.barre_a_decouper");
    const [insert, values] = db.query.mock.calls[2];
    expect(insert).toContain("INSERT INTO public.stock_material_bar_events");
    expect(insert).toContain("'INITIALIZE'");
    expect(values).toEqual(["batch", bars.map(x => x.id), bars.map(x => x.lengthMm), codes, 7, "movement"]);
    expect(db.query.mock.calls.map(([sql]) => sql).join(" ")).not.toMatch(/UPDATE public\.(stock_levels|stock_batches|lots)|INSERT INTO public\.stock_movements/);
  });
  it.each([{ movementCount: "2" }, { physicalMm: 6018 }, { reservedMm: 1 }, { depreciatedMm: 1 },
    { articleId: "other" }, { unit: "kg" }, { lotId: "other" }, { levelId: "other" }, { lotCode: "MP-9999" }])(
    "rejette un lot qui ne correspond pas au mouvement %j", async patch => {
      db.lock.mockResolvedValue({ ...fresh, batch: { ...batch, ...patch } });
      await expect(applyHistoricalMaterialBarsTx(db, request)).rejects.toMatchObject({ code: "HISTORICAL_BAR_OPENING_CHANGED" });
      expect(db.codes).not.toHaveBeenCalled();
    });
  it("refuse toute géométrie préexistante et un mouvement non prouvé", async () => {
    db.lock.mockResolvedValueOnce({ ...fresh, bars: [{ id: "old" }] });
    await expect(applyHistoricalMaterialBarsTx(db, request)).rejects.toMatchObject({ code: "HISTORICAL_BAR_OPENING_CHANGED" });
    db.query.mockResolvedValueOnce({ rows: [] });
    await expect(applyHistoricalMaterialBarsTx(db, request)).rejects.toMatchObject({ code: "HISTORICAL_BAR_OPENING_CHANGED" });
    expect(db.codes).not.toHaveBeenCalled();
  });
  it.each([{ codes: [] }, { codes: [...codes.slice(0, 2), codes[0]] }, { codes: [...codes.slice(0, 2), "MP-8124-3"] }])(
    "refuse un identifiant manquant, en double ou étranger %j", async bad => {
      db.codes.mockResolvedValue(bad.codes);
      await expect(applyHistoricalMaterialBarsTx(db, request)).rejects.toMatchObject({ code: "HISTORICAL_BAR_OPENING_CHANGED" });
      expect(db.query).toHaveBeenCalledTimes(1);
    });
  it("refuse de répondre si les codes ou longueurs relus ne concordent pas", async () => {
    db.read.mockImplementation(() => {
      const result = stored();
      result.bars[0].lengthMm = 1;
      return result;
    });
    await expect(applyHistoricalMaterialBarsTx(db, request)).rejects.toMatchObject({ code: "HISTORICAL_BAR_OPENING_CHANGED" });
  });
  it("bloque une longueur manquante avant toute allocation", async () => {
    await expect(applyHistoricalMaterialBarsTx(db, { ...request, quantityMm: 6018 })).rejects.toMatchObject({ code: "MATERIAL_BAR_RECEIPT_INVALID" });
    expect(db.codes).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });
});
