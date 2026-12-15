import { beforeEach, describe, expect, it, vi } from "vitest";
import { repoCreateHistoricalImport } from "./stock-historical-openings.repository";
import { historicalImportSchema } from "../validators/stock.validators";

const f = vi.hoisted(() => ({
  query: vi.fn(), release: vi.fn(), command: vi.fn(), complete: vi.fn(), createArticle: vi.fn(),
  lotCode: vi.fn(), unit: vi.fn(), lock: vi.fn(), bars: vi.fn(), level: vi.fn(), audit: vi.fn(),
}));
vi.mock("../../../config/database", () => ({ default: { connect: async () => f } }));
vi.mock("../../../shared/codes/code-generator.service", () => ({ generatePieceTechniqueBusinessCode: vi.fn() }));
vi.mock("../../../shared/codes/stock-lot-code.service", () => ({ generateStockLotCode: f.lotCode }));
vi.mock("./stock-movement-core.repository", () => ({
  beginStockCommand: f.command, completeStockCommand: f.complete, ensureStockBatchId: async () => "batch",
  ensureStockLevel: f.level, ensureArticleStockManaged: vi.fn(), insertAuditLog: f.audit,
  getEmplacementMapping: async () => ({ warehouse_id: "warehouse", location_id: "position" }),
  insertMovementEvent: vi.fn(), reserveMovementNo: async () => "SM-1", resolveUnitIdForArticle: f.unit,
}));
vi.mock("./stock-article-lifecycle.repository", () => ({
  normalizedArticleCategorySql: () => "a.article_category", repoCreateArticleTx: f.createArticle,
}));
vi.mock("./stock-article-projection", () => ({ pieceClientCodeSql: vi.fn() }));
vi.mock("./stock-material-referentials.repository", () => ({ defaultFamilyCodeForCategory: vi.fn() }));
vi.mock("./material-bar-posting.repository", () => ({ lockMaterialBarPostingScopeTx: f.lock }));
vi.mock("./stock-historical-bars.repository", () => ({ applyHistoricalMaterialBarsTx: f.bars }));
const article = "11111111-1111-4111-8111-111111111111";
const groups = [{ lengthMm: 3000, count: 2 }];
const bars = [{ id: "one", code: "MP-8123-1", lengthMm: 3000 }, { id: "two", code: "MP-8123-2", lengthMm: 3000 }];
const audit = { user_id: 7 } as Parameters<typeof repoCreateHistoricalImport>[1];
const base = { kind: "MP", quantity: 6000, lot_number: "OLD-1", article_id: article, material_bars: groups };
const open = (patch: Record<string, unknown> = {}) =>
  repoCreateHistoricalImport(historicalImportSchema.parse({ body: { ...base, ...patch } }).body, audit, "key");
const statements = () => f.query.mock.calls.map(([s]) => s as string);
let mm: boolean;
let cut: boolean;
beforeEach(() => {
  vi.resetAllMocks();
  mm = true;
  cut = true;
  f.command.mockResolvedValue({ correlation_id: "command" });
  f.createArticle.mockResolvedValue({ id: article });
  f.lotCode.mockResolvedValue("MP-8123");
  f.level.mockResolvedValue("level");
  f.unit.mockResolvedValue("mm-id");
  f.lock.mockResolvedValue({ enabled: true, required: true });
  f.bars.mockResolvedValue(bars);
  f.query.mockImplementation(async (stmt: string) => {
    if (stmt.includes("AS cut_bar")) return { rows: [{ category: "matiere", nuance: "A", millimetres: mm, cut_bar: cut }] };
    if (stmt.includes("FROM public.magasins")) return { rows: [{ id: "warehouse", warehouse_id: "storage", code: "OLD-MP" }] };
    if (stmt.includes("FROM public.emplacements")) return { rows: [{ id: 21 }] };
    if (stmt.includes("FROM public.locations")) return { rows: [{ id: "position" }] };
    if (stmt.includes("SELECT nextval")) return { rows: [{ value: "001" }] };
    if (stmt.startsWith("INSERT INTO public.lots")) return { rows: [{ id: "lot" }] };
    if (stmt.startsWith("INSERT INTO public.stock_movements")) return { rows: [{ id: "movement" }] };
    if (/^(BEGIN|SELECT revision|UPDATE public.emplacements|INSERT INTO public.stock_lot_trace_references|INSERT INTO public.stock_movement_lines|COMMIT|ROLLBACK)/.test(stmt)) return { rows: [] };
    throw new Error(stmt);
  });
});

describe("import OLD et barres dans une transaction", () => {
  it("réutilise l’article en mm et retourne uniquement les barres créées avec leur mouvement", async () => {
    const result = await open({ unite: "mm", historical_lot_status: "QUARANTAINE" });
    expect(result).toMatchObject({ replayed: false, stock_batch_id: "batch", movement_id: "movement", created_bars: bars });
    expect(result).not.toHaveProperty("material_bars_pending");
    expect(f.lock).toHaveBeenCalledWith(f, { articleId: article, lotIds: ["lot"], explicit: true });
    expect(f.lock.mock.invocationCallOrder[0]).toBeLessThan(f.level.mock.invocationCallOrder[0]);
    expect(f.bars).toHaveBeenCalledWith(f, {
      articleId: article, batchId: "batch", levelId: "level", lotId: "lot", lotCode: "MP-8123", movementId: "movement",
      quantityMm: 6000, actor: 7, groups,
    });
    expect(f.command.mock.calls[0][1].request_payload.historical_import.material_bars).toEqual(groups);
    expect(f.query.mock.calls.find(([stmt]) => stmt.startsWith("INSERT INTO public.lots"))![1][7]).toBe("QUARANTAINE");
    expect(f.complete.mock.calls[0][1].result_payload).toEqual(result);
    expect(statements().at(-1)).toBe("COMMIT");
    expect(f.release).toHaveBeenCalledOnce();
  });
  it("relit l’unité de l’article nouvellement créé sans supposer des pièces", async () => {
    const result = await open({ article_id: undefined, article: { article_category: "matiere", family_code: "ROND",
      article_matiere: { barre_a_decouper: true, longueur_barre_source_mm: 3000, diametre_mm: 40 },
      traceability: { heat_number: "C1", certificate_reference: "Q1" } } });
    expect(f.createArticle).toHaveBeenCalledOnce();
    expect(f.unit).toHaveBeenCalledWith(f, article, null);
    expect(result.created_bars).toEqual(bars);
  });
  it("un ancien client peut enregistrer le total sans inventer des barres", async () => {
    const result = await open({ material_bars: undefined });
    expect(result).toMatchObject({ stock_batch_id: "batch", material_bars_pending: true });
    expect(result).not.toHaveProperty("created_bars");
    expect(f.bars).not.toHaveBeenCalled();
    expect(f.lock).not.toHaveBeenCalled();
  });
  it("laisse les autres matières et leurs unités inchangées", async () => {
    mm = false;
    cut = false;
    const result = await open({ material_bars: undefined, unite: "kg" });
    expect(result).not.toHaveProperty("created_bars");
    expect(result).not.toHaveProperty("stock_batch_id");
    expect(f.unit).toHaveBeenCalledWith(f, article, "kg");
  });
  it("ne recrée ni mouvement ni identité après une réponse perdue", async () => {
    const first = await open();
    f.command.mockResolvedValueOnce({ existing: { result_payload: first } });
    expect(await open()).toEqual({ ...first, replayed: true });
    expect(f.lotCode).toHaveBeenCalledOnce();
    expect(f.bars).toHaveBeenCalledOnce();
    expect(f.complete).toHaveBeenCalledOnce();
    expect(statements().filter(s => s.startsWith("INSERT INTO public.stock_movements"))).toHaveLength(1);
  });
  it("refuse un article incompatible avant la création du lot", async () => {
    mm = false;
    await expect(open()).rejects.toMatchObject({ code: "MATERIAL_BAR_UNIT_REQUIRED" });
    mm = true;
    cut = false;
    await expect(open()).rejects.toMatchObject({ code: "MATERIAL_BAR_NOT_CONFIGURED" });
    expect(f.lotCode).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
  });
  it("annule mouvement et barres si la relecture échoue", async () => {
    f.bars.mockRejectedValue(new Error("identité incohérente"));
    await expect(open()).rejects.toThrow("identité incohérente");
    expect(statements().some(stmt => stmt.startsWith("INSERT INTO public.stock_movements"))).toBe(true);
    expect(statements().at(-1)).toBe("ROLLBACK");
    expect(f.audit).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
  });
});

const versionId = "22222222-2222-4222-8222-222222222222";
const pf = { kind: "PF", client_number: "002", article_id: article, quantity: 26, finished_bags: [10, 7, 9] };
const openPF = (patch: Record<string, unknown> = {}) =>
  repoCreateHistoricalImport(historicalImportSchema.parse({ body: { ...pf, ...patch } }).body, audit, "pf-key");

describe("reprise historique de sachets PF", () => {
  beforeEach(() => {
    f.lotCode.mockResolvedValue("LOT-OLD");
    f.unit.mockResolvedValue("u-id");
    const common = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (stmt: string, values?: unknown[]) => {
      if (stmt.includes("AS client_code") && stmt.includes("FROM public.articles a"))
        return { rows: [{ id: article, category: "fabrique", piece_technique_id: "pt", is_active: true, client_code: "002" }] };
      if (stmt.includes("FROM public.clients WHERE client_code")) return { rows: [{ client_id: "002", client_code: "002" }] };
      if (stmt.includes("SELECT client_id FROM public.pieces_techniques")) return { rows: [{ client_id: "002" }] };
      if (stmt.includes("FROM public.articles WHERE piece_technique_id") || stmt.includes("WHERE code_piece =") ||
          stmt.includes("historical-pt") || stmt.includes("pg_advisory_xact_lock") ||
          /^INSERT INTO public\.(pieces_techniques|piece_technique_versions)/.test(stmt)) return { rows: [] };
      if (stmt.includes("SELECT version.id::text AS id"))
        return { rows: !values?.[1] || values[1] === versionId ? [{ id: versionId }] : [] };
      return common(stmt, values);
    });
  });
  it("fige la répartition réellement saisie, avec ses références à l’article, au mouvement et au lot", async () => {
    const actual = await openPF({ technical_version_id: versionId });
    expect(actual).toMatchObject({
      replayed: false, lot_id: "lot", lot_code: "LOT-OLD", movement_id: "movement", article_id: article,
      finished_packaging: { quantity: 26, portions: [10, 7, 9], technical_version_id: versionId },
    });
    expect(f.complete.mock.calls[0][1].result_payload).toEqual(actual);
    expect(f.command.mock.calls[0][1].request_payload.historical_import.finished_bags).toEqual(pf.finished_bags);
    expect(f.audit.mock.calls[0][2].details.bag_count).toBe(3);
    expect(statements().some(stmt => stmt.includes("finished_lot_packaging"))).toBe(false);
    expect(f.bars).not.toHaveBeenCalled();
    f.command.mockResolvedValueOnce({ existing: { result_payload: actual } });
    expect(await openPF({ technical_version_id: versionId })).toEqual({ ...actual, replayed: true });
    expect(f.complete).toHaveBeenCalledOnce();
    expect(statements().filter(stmt => stmt.startsWith("INSERT INTO public.stock_movements"))).toHaveLength(1);
  });
  it("conserve le parcours sans PT préalable et sans nouvelle publication", async () => {
    const actual = await openPF({ article_id: undefined, reference: "T87", designation: "Produit" });
    expect(f.createArticle).toHaveBeenCalledOnce();
    expect(statements().some(stmt => stmt.includes("INSERT INTO public.piece_technique_versions") && stmt.includes("BROUILLON"))).toBe(true);
    expect(actual.finished_packaging?.portions).toEqual([10, 7, 9]);
  });
  it("préserve l’ouverture sans sachets d’un ancien client", async () => {
    const actual = await openPF({ finished_bags: undefined, quantity: 1.5 });
    expect(actual).not.toHaveProperty("finished_packaging");
    expect(f.complete.mock.calls[0][1].result_payload).not.toHaveProperty("finished_packaging");
  });
  it("n’attache pas la version d’un autre article", async () => {
    await expect(openPF({ technical_version_id: article })).rejects.toMatchObject({ code: "PF_TECHNICAL_VERSION_MISMATCH" });
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.lotCode).not.toHaveBeenCalled();
  });
  it("contrôle l’unité de l’article sans se fier à celle soumise", async () => {
    f.unit.mockResolvedValueOnce("mm-id");
    await expect(openPF({ unite: "u" })).rejects.toMatchObject({ code: "PF_BAG_UNIT_REQUIRED" });
    expect(f.lotCode).not.toHaveBeenCalled();
  });
  it("annule l’ouverture si le reçu immuable ne peut pas être enregistré", async () => {
    f.complete.mockRejectedValueOnce(new Error("proof insert refused"));
    await expect(openPF()).rejects.toThrow("proof insert refused");
    expect(statements().at(-1)).toBe("ROLLBACK");
    expect(statements()).not.toContain("COMMIT");
  });
});
