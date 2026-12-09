import { describe, expect, it } from "vitest";

import { createArticleSchema, updateArticleSchema } from "./stock.validators";

describe("stock article sale-price validation", () => {
  const create = (salePrice: unknown) => createArticleSchema.safeParse({
    body: {
      designation: "Article test",
      article_category: "achat",
      family_code: "ACH",
      sale_price_reference: salePrice,
    },
  });
  const update = (salePrice: unknown) => updateArticleSchema.safeParse({
    body: { expected_row_version: 1, sale_price_reference: salePrice },
  });

  it.each([[null, null], [0, 0], ["0,0", 0], ["0,025", 0.025], [12.3456, 12.3456]])(
    "keeps the submitted price %s distinct from absence on create and update",
    (input, expected) => {
      expect(create(input)).toMatchObject({ success: true, data: { body: { sale_price_reference: expected } } });
      expect(update(input)).toMatchObject({ success: true, data: { body: { sale_price_reference: expected } } });
    }
  );

  it.each([-1, "", " ", "0,,5", false])("rejects malformed or negative prices: %s", (input) => {
    expect(create(input).success).toBe(false);
    expect(update(input).success).toBe(false);
  });

  it("preserves omission on unrelated updates", () => {
    const parsed = updateArticleSchema.parse({ body: { expected_row_version: 1, notes: "Note de recette" } });
    expect(parsed.body).not.toHaveProperty("sale_price_reference");
  });
});
