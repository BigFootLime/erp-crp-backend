import { beforeEach, describe, expect, it, vi } from "vitest";
import { repoPreviewOfGeneration } from "../../production/repository/production-generation.repository";
import { repoPreviewPropositions } from "../../commande-fournisseur/repository/commande-fournisseur.repository";
import { RETURN_AWARE_STOCK_SQL } from "./customer-return-availability.sql";

const mock = vi.hoisted(() => ({
  query: vi.fn(), release: vi.fn(), tree: vi.fn(),
  article: "20000000-0000-4000-8000-000000000075", piece: "30000000-0000-4000-8000-000000000075",
}));
vi.mock("../../../config/database", () => ({
  default: { query: mock.query, connect: async () => ({ query: mock.query, release: mock.release }) },
}));
vi.mock("../../production/domain/of-generation", () => ({
  loadFabricationGenerationTree: mock.tree,
  loadApplicableTechnicalSnapshot: async () => ({ sha256: "test", snapshot: { operations: [{ phase: 10 }], documents: [{ id: "doc" }] } }),
  computeOfSourceHash: () => "synthetic",
}));

const row = {
  article_code: "BL38-TEMOIN", article_id: mock.article, stock_level_id: "slot-a",
  f_id: "40000000-0000-4000-8000-000000000075", f_code: "FOU-TEMOIN", f_nom: "Fournisseur fictif", f_status: "actif", f_actif: true,
  min_qty: "3", disponible: "1", reorder_qty: "0", cat_moq: "1", cat_devise: "EUR", cat_prix: "12.35",
  cat_fournisseur_id: "50000000-0000-4000-8000-000000000075", catalogue_id: "prix-a", unite: "U",
};
const preview = (fournisseur_id?: string) =>
  repoPreviewPropositions({ origines: ["SEUIL_STOCK"], limit: 25, ...(fournisseur_id ? { fournisseur_id } : {}) });

describe("legacy previews · customer return and stock threshold", () => {
  beforeEach(() => {
    mock.query.mockReset().mockResolvedValue({ rows: [] });
    mock.tree.mockReset();
    mock.release.mockClear();
  });

  it("preserves the supplier on the grouped line for BL38-TEMOIN, two units at 12.35", async () => {
    mock.query.mockResolvedValueOnce({ rows: [row] });
    const output = await preview();
    expect(output.bloques).toEqual([]);
    expect(output.groupes).toMatchObject([{
      fournisseur: { id: row.f_id, code: row.f_code }, devise: "EUR", total_estime_ht: 24.7,
      lignes: [{ article_code: "BL38-TEMOIN", besoin_ref: row.stock_level_id, quantite: 2, prix_unitaire_ht: 12.35 }],
    }]);
    expect(JSON.stringify(output)).not.toContain("__fournisseur");
    expect(JSON.stringify(output)).not.toContain("__devise");
    expect(mock.query).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing supplier filter, catalogue fallback, currency split and minimum quantity", async () => {
    const fallback = { ...row, f_id: null, f_code: null, f_nom: null, stock_level_id: "slot-b", cat_devise: "USD", cat_moq: "5" };
    mock.query.mockResolvedValueOnce({ rows: [row, fallback, { ...fallback, stock_level_id: "slot-c", cat_devise: "EUR" }] });
    const output = await preview(row.cat_fournisseur_id);
    expect(output.groupes).toMatchObject([
      { fournisseur: { id: row.cat_fournisseur_id }, devise: "USD", total_estime_ht: 61.75,
        lignes: [{ besoin_ref: "slot-b", quantite: 5, alertes: ["MOQ_APPLIQUE"] }] },
      { fournisseur: { id: row.cat_fournisseur_id }, devise: "EUR", lignes: [{ besoin_ref: "slot-c", quantite: 5 }] },
    ]);
  });

  it("keeps unavailable and inactive supplier lines blocked", async () => {
    mock.query.mockResolvedValueOnce({ rows: [
      { ...row, f_id: null, cat_fournisseur_id: null }, { ...row, f_actif: false, stock_level_id: "slot-b" },
    ] });
    const output = await preview();
    expect(output.groupes).toEqual([]);
    expect(output.bloques.map(line => line.raison)).toEqual(["AUCUN_FOURNISSEUR", "FOURNISSEUR_INACTIF"]);
  });

  it("uses the corrected return quantity both to detect the threshold and to compute the need", async () => {
    await preview();
    const [sql, values] = mock.query.mock.calls[0]!;
    expect(sql).toContain(RETURN_AWARE_STOCK_SQL);
    expect(sql).toContain("sl.usable_qty::text AS disponible");
    expect(sql).not.toMatch(/\blevel\.(?:supplier_id|lead_time_days)\b/);
    expect(sql).toContain("to_jsonb(level)->>'lead_time_days'");
    expect(sql).toContain("to_jsonb(level)->>'supplier_id'");
    expect(sql).toContain("sl.supplier_id IS NULL OR c.fournisseur_id = sl.supplier_id");
    expect(sql).toContain("f.id = COALESCE(sl.supplier_id, cat.fournisseur_id)");
    expect(sql).toContain("sl.usable_qty < sl.min_qty");
    expect(sql).toContain("AND NOT b.annule");
    expect(values).toEqual([25]);
    expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE)\b/i);
  });

  it("previews thresholds and shortages together on enum-backed OF status", async () => {
    await repoPreviewPropositions({ origines: ["SEUIL_STOCK", "RUPTURE_OF"], limit: 25 });
    const [sql, values] = mock.query.mock.calls[1]!;
    expect(sql).toContain("upper(COALESCE(o.statut::text, ''))");
    expect(sql).toContain("pta.fournisseur_id IS NULL OR c.fournisseur_id = pta.fournisseur_id");
    expect(sql).toContain("f.id = COALESCE(pta.fournisseur_id, cat.fournisseur_id)");
    expect(values).toEqual([25]);
  });

  it("shows a one-unit shortage in the OF preview when one out of two is held", async () => {
    mock.tree.mockResolvedValue([{ key: "root", level: 0, piece_technique_id: mock.piece, article_id: mock.article,
      quantite_par_parent: 1, quantite_cumulee: 1, code_piece: "BL38-TEMOIN" }]);
    mock.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ article_id: mock.article, available: 1 }] });
    const output = await repoPreviewOfGeneration({ body: { source: { type: "MANUAL", piece_technique_id: mock.piece, quantity: 2 } }, audit: {} as never });
    expect(output.tree[0]?.stock).toEqual({ article_id: mock.article, available: 1, missing: 1 });
    const [sql, values] = mock.query.mock.calls[1]!;
    expect(sql).toContain(RETURN_AWARE_STOCK_SQL);
    expect(sql).toContain("SUM(sl.usable_qty)");
    expect(values).toEqual([[mock.article]]);
    expect(mock.query.mock.calls[2]?.[0]).toBe("ROLLBACK");
    expect(mock.release).toHaveBeenCalledTimes(1);
  });
});
