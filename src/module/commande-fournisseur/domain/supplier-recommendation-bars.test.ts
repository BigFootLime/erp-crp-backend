import { describe, expect, it } from "vitest";
import { estimateRecommendationPrice, type RecommendationCatalogue } from "./supplier-recommendation";

const offer: RecommendationCatalogue = {
  catalogue_id: "MAT-10", version: "1", supplier_id: "FOU-004", type: "MATIERE",
  unit: "barre", stock_unit: "mm", coefficient: 3000, source_bar_length_mm: 3000,
  moq: null, pack: null, pricing_basis: "NONE", price_multiple: 1, delay_days: 6,
  prix_unitaire: 40.5, forfait_ht: null, minimum_facturation_ht: null, price_tiers: [], currency: "EUR",
};

describe("MAT-10 – comparaison des offres de barres", () => {
  it.each([null, 1])("propose une barre de 3 000 mm pour 248 mm, lot d'achat %s", pack => {
    expect(estimateRecommendationPrice({ ...offer, pack }, 248, "mm", "EUR")).toEqual({ quantity: 1, total: 40.5 });
  });

  it("applique les paliers, le forfait et le minimum à la quantité commandable", () => {
    const catalogue = { ...offer, price_tiers: [{ qty_min: 2, qty_max: null, unit_price: 38 }],
      forfait_ht: 2, minimum_facturation_ht: 80 };
    expect(estimateRecommendationPrice(catalogue, 3000.001, "mm", "EUR")).toEqual({ quantity: 2, total: 80 });
    expect(estimateRecommendationPrice({ ...catalogue, pack: 2, moq: 3 }, 248, "mm", "EUR"))
      .toEqual({ quantity: 4, total: 154 });
  });

  it("respecte la conversion en mètres et les devises", () => {
    const catalogue = { ...offer, stock_unit: "m", coefficient: 3, currency: "USD" };
    expect(estimateRecommendationPrice(catalogue, 3, "m", "USD")).toEqual({ quantity: 1, total: 40.5 });
    expect(estimateRecommendationPrice(catalogue, 3, "m", "EUR")).toBeNull();
  });

  it.each([{ coefficient: 60 }, { source_bar_length_mm: null }, { pack: 1.5 }, { prix_unitaire: null }])(
    "écarte une offre non comparable sans inventer de conversion ni de prix (%j)", changes => {
      expect(estimateRecommendationPrice({ ...offer, ...changes }, 248, "mm", "EUR")).toBeNull();
    },
  );

  it("conserve l'achat au détail d'un produit vendu au mètre", () => {
    expect(estimateRecommendationPrice({ ...offer, unit: "m", coefficient: 1000, source_bar_length_mm: null }, 248, "mm", "EUR"))
      .toEqual({ quantity: 0.248, total: 10.04 });
  });
});
