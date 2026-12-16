import { describe, expect, it } from "vitest";
import { clientPatchSchema, createClientSchema } from "./client.validators";

const addresses = {
  name: "Adresse", street: "1 rue Exemple", postal_code: "42000", city: "Saint-Étienne", country: "France",
};
const base = {
  status: "prospect", blocked: false, creation_date: "2026-10-26", payment_mode_ids: [],
  bill_address: addresses, delivery_address: addresses,
};

describe("client professional and individual identity", () => {
  it("preserves explicit clears and validates credit limits on PATCH", () => {
    const parsed = clientPatchSchema.parse({ encours_max: null, observations: "", website_url: "" });
    expect(parsed.encours_max).toBeNull();
    expect(Object.keys(parsed)).toEqual(expect.arrayContaining(["observations", "website_url"]));
    expect(clientPatchSchema.parse({ encours_max: 0 }).encours_max).toBe(0);
    expect(clientPatchSchema.parse({ observations: "note" })).not.toHaveProperty("encours_max");
    expect(clientPatchSchema.safeParse({ encours_max: -1 }).success).toBe(false);
    expect(createClientSchema.safeParse({ ...base, company_name: "Essai", encours_max: null }).success).toBe(false);
  });
  it("keeps omitted historical/API creates professional and requires a company name", () => {
    expect(createClientSchema.safeParse({ ...base, company_name: "Atelier Exemple" }).success).toBe(true);
    expect(createClientSchema.safeParse({ ...base }).success).toBe(false);
  });
  it("accepts an explicit individual and derives the legacy display label", () => {
    const parsed = createClientSchema.parse({ ...base, customer_type: "INDIVIDUAL", individual_first_name: "Ana", individual_last_name: "Martin" });
    expect(parsed.company_name).toBe("Ana Martin");
    expect(parsed.customer_type).toBe("INDIVIDUAL");
  });
  it("requires clearing professional identifiers when changing to an individual", () => {
    expect(clientPatchSchema.safeParse({ customer_type: "INDIVIDUAL", individual_first_name: "Ana", individual_last_name: "Martin", siret: "", siren: "", vat_number: "", naf_code: "" }).success).toBe(true);
    expect(clientPatchSchema.safeParse({ customer_type: "INDIVIDUAL", individual_first_name: "Ana", individual_last_name: "Martin", siret: "12345678901234" }).success).toBe(false);
  });
});
