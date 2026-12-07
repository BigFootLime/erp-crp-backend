import { describe, expect, it } from "vitest";
import { createArticleSchema } from "./stock.validators";

const common = { designation: "Recette atelier", family_code: "F" };
const create = (fields: Record<string, unknown>) => createArticleSchema.parse({ body: { ...common, ...fields } }).body;

describe("Traçabilité proposée à la création", () => {
  it("suit la matière et respecte un choix explicite", () => {
    expect(create({ traceability: { no_certificate: true, no_heat_number: true }, article_category: "matiere" }).lot_tracking).toBe(true);
    expect(create({ traceability: { no_certificate: true, no_heat_number: true }, article_category: "matiere", lot_tracking: false }).lot_tracking).toBe(false);
  });
  it("suit un traitement hors stock sans imposer le lot aux pièces finies", () => {
    expect(create({ traceability: { no_certificate: true }, article_category: "traitement", stock_managed: false })).toMatchObject({ stock_managed: false, lot_tracking: true });
    expect(create({ article_category: "fabrique", piece_technique_id: "c1847629-ea30-45ae-901d-ef9ff0e72183" }).lot_tracking).toBe(false);
    expect(() => create({ article_category: "achat", stock_managed: false, lot_tracking: true })).toThrow();
  });
});
