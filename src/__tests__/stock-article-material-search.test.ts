import { beforeEach, describe, expect, it, vi } from "vitest";
import { listArticlesQuerySchema } from "../module/stock/validators/stock.validators";
import { repoListArticles, repoGetArticleMaterialFacets } from "../module/stock/repository/stock.repository";

const query = vi.hoisted(() => vi.fn());
vi.mock("../config/database", () => ({ default: { query } }));

describe("recherche des articles matière", () => {
  beforeEach(() => {
    query.mockReset().mockResolvedValueOnce({ rows: [{ total: 1 }] }).mockResolvedValueOnce({
      rows: [{
        material_article_category: "matiere", material_designation: "Plaque", material_profile_code: "PL",
        material_nuance_code: "6082", material_etat_code: "T6", material_sous_etat_code: "LAM",
        material_largeur_mm: 87, material_epaisseur_mm: 5, material_longueur_mm: 450,
        material_hauteur_mm: null, material_diametre_mm: null,
      }],
    });
  });

  it("recherche aussi les caractéristiques absentes de la désignation avant la pagination", async () => {
    const result = await repoListArticles(listArticlesQuerySchema.parse({ q: "6082 T6 laminé 87x5 mm" }));
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain("JOIN public.articles_matiere");
      expect(sql).toContain("material_nuance.norme_werkstoff");
      expect(sql).toContain("material_etat.designation");
      expect(sql).toContain("material_sous_etat.designation");
      expect(sql).toContain("article_material.epaisseur_mm");
      expect(sql).not.toContain("6082");
      expect(params).toContainEqual(["6082", "T6", "LAMINE", "87", "5"]);
    }
    expect(result.items[0]?.material).toEqual({
      nuance_code: "6082", etat_code: "T6", sous_etat_code: "LAM", largeur_mm: 87,
      epaisseur_mm: 5, longueur_mm: 450, hauteur_mm: null, diametre_mm: null,
    });
  });

  it("cumule les filtres exacts et distingue les axes dans le total et les lignes", async () => {
    const filters = listArticlesQuerySchema.parse({
      nuance_id: "11", etat_id: "12", sous_etat_id: "13", largeur_mm: "87", epaisseur_mm: "5",
      longueur_mm: "450", hauteur_mm: "40", diametre_mm: "35", page: "3", pageSize: "25",
    });
    await repoListArticles(filters);
    for (const [sql, params] of query.mock.calls) {
      for (const [field, n] of Object.entries({nuance_id: 11, etat_id: 12, sous_etat_id: 13, epaisseur_mm: 5, hauteur_mm: 40, diametre_mm: 35})) {
        expect(sql).toContain(`article_material.${field} = $${params.indexOf(n) + 1}`);
      }
      expect(params).toEqual(expect.arrayContaining([87, 450]));
      expect(sql).toContain("article_material.largeur_plat_mm");
      expect(sql).toContain("article_material.longueur_barre_source_mm");
    }
    expect(query.mock.calls[1][1]).toEqual([...query.mock.calls[0][1], null, 25, 50]);
  });

  it.each(["1.5", "1,5", "1,500"])("conserve la cote %s pour le filtre SQL", async largeur_mm => {
    const filters = listArticlesQuerySchema.parse({ largeur_mm });
    expect(filters.largeur_mm).toBe(1.5);
    await repoListArticles(filters);
    for (const [, params] of query.mock.calls) expect(params).toContain(1.5);
  });

  it.each(["-1", "0", "1.0001", "2147483648", "12 OR TRUE"])("refuse la cote %s", largeur_mm => {
    expect(listArticlesQuerySchema.safeParse({ largeur_mm }).success).toBe(false);
  });

  it("propose les valeurs du catalogue sans dépendre de la page courante", async () => {
    query.mockReset().mockResolvedValueOnce({ rows: [] });
    const facets = await repoGetArticleMaterialFacets();
    expect(facets).toMatchObject({ nuance_id: [], sous_etat_id: [], largeur_mm: [], diametre_mm: [] });
    expect(query.mock.calls[0][0]).not.toMatch(/\b(LIMIT|OFFSET)\b/i);
  });
});
