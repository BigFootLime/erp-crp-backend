import { describe, expect, it } from "vitest";
import { rfqResponseSchema } from "./material-purchasing.validators";

const tierId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const quote = { tierId, price: 0 };
const valid = (fields: Record<string, unknown>) =>
  rfqResponseSchema.safeParse({ offers: [{ ...quote, ...fields }] }).success;

describe("réponse à un appel d’offres matière", () => {
  it.each([{ deliveryDate: "2028-02-29" }, { delay: 0 }, { delay: 3650, supplierReference: "REF" }])(
    "accepte un prix nul et une échéance valable %j", fields => expect(valid(fields)).toBe(true),
  );
  it.each([{}, {deliveryDate: "2027-02-29"}, {deliveryDate: "2027-01-02T00:00:00Z"},
    {deliveryDate:"2027-01-01",delay:1}, {delay:-1}, {delay:3651}, {delay:1.5},
    {delay: 1, price:-1}, {delay:1, supplierReference:"   "}, {delay:1, supplierReference:"x".repeat(121)}])(
    "refuse les conditions ambiguës ou hors limites %j", fields => expect(valid(fields)).toBe(false),
  );
  it("refuse un palier répété même si la casse de son UUID change", () => {
    expect(rfqResponseSchema.safeParse({offers:[{...quote,delay:1},{...quote,tierId:tierId.toUpperCase(),delay:2}]}).success)
      .toBe(false);
  });
});
