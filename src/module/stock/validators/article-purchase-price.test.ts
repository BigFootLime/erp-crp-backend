import { describe, expect, it } from "vitest";
import { updateArticleSchema } from "./stock.validators";

const price = (value: unknown) => updateArticleSchema.safeParse({
  body: { expected_row_version: 1, purchase_price_reference: value },
});

describe("Prix d’achat de référence", () => {
  it.each([[0, 0], ["0016,875000", 16.875], ["0.000001", 0.000001], ["9999999999.999998", 9999999999.999998],
    [null, null]])("accepte et conserve exactement %s", (raw, expected) => {
    const parsed = price(raw);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.body.purchase_price_reference).toBe(expected);
  });
  it.each([-1, 10_000_000_000, "1,0000001", "9999999999.999999", "9123456789.000001", "1.1.1", "1e2"])
    ("refuse %s plutôt que d’enregistrer un autre tarif", value => expect(price(value).success).toBe(false));
});
