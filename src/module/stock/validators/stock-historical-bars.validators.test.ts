import { describe, expect, it } from "vitest";
import { historicalImportSchema } from "./stock.validators";

const article_id = "11111111-1111-4111-8111-111111111111";
const material_bars = [{ lengthMm: 3000, count: 2 }, { lengthMm: 17.125, count: 1 }];
const body = { kind: "MP", quantity: 6017.125, lot_number: "MP-OLD", article_id, material_bars };
const parse = (patch: Record<string, unknown> = {}) => historicalImportSchema.safeParse({ body: { ...body, ...patch } });
const article = {
  article_category: "matiere", article_categories: ["matiere_premiere"], family_code: "ROND",
  article_matiere: { barre_a_decouper: true, longueur_barre_source_mm: 3000, diametre_mm: 40 },
  traceability: { no_heat_number: true, no_certificate: true },
};
describe("contrat d’entrée des barres OLD", () => {
  it("admet une mesure au millième et le format des réceptions", () => {
    expect(parse({ unite: " MM " }).success).toBe(true);
    expect(historicalImportSchema.parse({ body }).body).toMatchObject({ material_bars });
  });
  it("admet la création de matière depuis le formulaire sans imposer l’unité d’achat", () => {
    expect(parse({ article_id: undefined, article }).success).toBe(true);
    expect(parse({ article_id: undefined, article: { ...article, unite: "u" } }).success).toBe(false);
    expect(parse({ article_id: undefined, article: { ...article, article_matiere: { barre_a_decouper: false } } }).success).toBe(false);
  });
  it("conserve l’ancien import sans détail, y compris les matières en kg", () => {
    expect(parse({ material_bars: undefined, unite: "kg" }).success).toBe(true);
    expect(parse({ material_bars: undefined, unite: "mm" }).success).toBe(true);
  });
  it("refuse des informations de barre sur un PF", () => {
    expect(historicalImportSchema.safeParse({ body: { kind: "PF", article_id, client_number: "002",
      quantity: 1, material_bars } }).success).toBe(false);
  });
  it.each([
    { quantity: 6017.124 }, { quantity: 6017.126 }, { unite: "kg" }, { material_bars: [] },
    { material_bars: [{ lengthMm: 6017.125, count: 1, id: article_id }] },
    { material_bars: [{ lengthMm: 6017.125, count: 1, code: "MP-9999-1" }] },
    { material_bars: [{ lengthMm: 6017.125, count: 1.5 }] },
    { quantity: 1.0001, material_bars: [{ lengthMm: 1.0001, count: 1 }] },
    { quantity: 1001, material_bars: [{ lengthMm: 1, count: 900 }, { lengthMm: 1, count: 101 }] },
  ])("rejette toute incohérence %j", patch => {
    expect(parse(patch).success).toBe(false);
  });
});
