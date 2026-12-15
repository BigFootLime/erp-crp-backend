import { describe, expect, it } from "vitest";
import { createTarificationClientBodySchema as create, updateTarificationClientBodySchema as edit, validTariffPeriod } from "./tarification.validators";

describe("dates et version des tarifs client", () => {
  const values = {client_id: "002", valid_from: "2027-03-01", valid_to: "2027-03-15"};
  it.each(["2027-02-28", "2027-02-29", "2027-03-00"])("rattache l'erreur à la date de fin %s", end => {
    const data = { ...values, valid_to: end, expected_updated_at: "2026-12-14 19:46:18.207387+00" };
    for (const result of [create.safeParse(data),edit.safeParse(data)]) {
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0]?.path).toEqual(["valid_to"]);
    }
  });
  it("autorise un jour unique et une limite ouverte", () => {
    expect(create.parse({ ...values, valid_to: values.valid_from }).valid_to).toBe(values.valid_from);
    expect(create.parse({ ...values, valid_to: "" }).valid_to).toBeNull();
    expect(validTariffPeriod({ valid_from: "2027-04-30",valid_to: values.valid_to })).toBe(false);
  });
  it("n'autorise pas de modification sans la version chargée", () => {
    expect(edit.safeParse({delai_paiement_jours: 45}).success).toBe(false);
    expect(edit.parse({escompte_pct:1.5,expected_updated_at:"2026-12-14 19:46:18.207387+00"}).expected_updated_at)
      .toBe("2026-12-14 19:46:18.207387+00");
  });
});
