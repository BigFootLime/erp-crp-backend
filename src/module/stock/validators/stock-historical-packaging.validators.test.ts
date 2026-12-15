import { describe, expect, it } from "vitest";
import { historicalImportSchema } from "./stock.validators";
import { historicalPackagingQuery } from "./finished-packaging.validators";
import { historicalPackagingProposal } from "../domain/historical-finished-packaging";

const article_id = "21417d0e-bff7-4af6-812b-96eea8cce599";
const input = { kind: "PF", article_id, client_number: "002", quantity: 26, finished_bags: [10, 9, 7] };
const parse = (patch: Record<string, unknown> = {}) => historicalImportSchema.safeParse({ body: { ...input, ...patch } });

describe("sachets réels de reprise des produits finis", () => {
  it("accepte les entiers positifs dans l’ordre saisi et les alias d’unité pièce", () => {
    expect(parse({ unite: "PCE", quantity: "26" }).data?.body).toMatchObject(input);
    expect(parse({ quantity: 1000, finished_bags: Array(1000).fill(1) }).success).toBe(true);
    expect(parse({ article_id: undefined, reference: "T87", designation: "Brut" }).success).toBe(true);
  });
  it("ne modifie pas les anciens imports, même sans répartition ou avec une autre unité", () => {
    const result = parse({ finished_bags: undefined, quantity: 5.2, unite: "kg" });
    expect(result.success).toBe(true);
    expect(result.data?.body).toMatchObject({ quantity: 5.2, unite: "kg" });
  });
  it.each([
    { finished_bags: [] }, { finished_bags: [10, 16, 0] }, { finished_bags: [-1, 27] },
    { finished_bags: [10.5, 15.5] }, { finished_bags: [25] }, { finished_bags: [27] },
    { finished_bags: ["26"] }, { finished_bags: [{ pieces: 26 }] }, { finished_bags: null },
    { finished_bags: [true, 25] }, { quantity: 1001, finished_bags: Array(1001).fill(1) },
    { quantity: true, finished_bags: [1] }, { quantity: [26] },
    { quantity: 1e15, finished_bags: [1e15] }, { quantity: 26.1 }, { unite: "kg" },
    { finished_packaging: { quantity: 26, portions: [26] } },
  ])("refuse un découpage incohérent %#", patch => expect(parse(patch).success).toBe(false));
  it("interdit les sachets PF sur une matière", () => {
    const body = { kind: "MP", quantity: 26, lot_number: "lot", article_id, finished_bags: [26] };
    expect(historicalImportSchema.safeParse({ body }).success).toBe(false);
  });
  it("n’accepte que la référence article et la quantité en lecture", () => {
    expect(historicalPackagingQuery.parse({ article_id, quantity: "26" })).toEqual({ article_id, quantity: 26 });
    for (const quantity of ["-1", "1.1", "1e2", "0", ["5"], "1000000000000000"])
      expect(historicalPackagingQuery.safeParse({ article_id, quantity }).success).toBe(false);
    expect(historicalPackagingQuery.safeParse({ article_id, quantity: "26", technical_version_id: article_id }).success).toBe(false);
  });
  it("ne réduit pas une proposition trop grande à un sachet arbitraire", () => {
    const policy = { mode: "UNIT", lotSize: null };
    expect(historicalPackagingProposal(1001, article_id, policy)).toEqual({
      source: "APPLICABLE", policy, portions: [], technical_version_id: article_id,
    });
  });
  it("ne charge aucune règle de brouillon en l’absence de version applicable", () => {
    expect(historicalPackagingProposal(26, null, { mode: "LOT", lotSize: 10 })).toEqual({
      source: "MANUAL", technical_version_id: null, policy: null, portions: [26],
    });
    expect(() => historicalPackagingProposal(26, article_id, { mode: "LOT", lotSize: 0 }))
      .toThrow(expect.objectContaining({ code: "WORKSHOP_PACKAGING_INVALID" }));
  });
});
