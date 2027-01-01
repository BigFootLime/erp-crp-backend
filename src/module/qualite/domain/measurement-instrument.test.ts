import { describe, expect, it } from "vitest";
import { measurementInstrumentRequirement } from "./measurement-instrument";
import type { QualityCharacteristicSpec } from "./quality-plan";
import { executionInstrumentsSchema } from "../validators/quality-360.validators";

describe("Instruments d’un contrôle", () => {
  const spec = { key: "DIA", requires_instrument: false, criticality: "CRITICAL",
    nominal: 14.14, tolerance_min: -0.02, tolerance_max: 0.02, unit: "mm", method: null,
    instrument_category: "PIED_A_COULISSE" } as QualityCharacteristicSpec;

  it("applique les mêmes limites à un instrument fourni même facultatif", () => {
    expect(measurementInstrumentRequirement(spec)).toMatchObject({
      requires_instrument: true, tolerance_min: 14.12, tolerance_max: 14.16, requires_certificate: true,
    });
    expect(spec.requires_instrument).toBe(false);
  });

  it("utilise les bornes absolues en l’absence de valeur nominale", () => {
    expect(measurementInstrumentRequirement({ ...spec, nominal: null, tolerance_min: 2, tolerance_max: 3 }))
      .toMatchObject({ tolerance_min: 2, tolerance_max: 3 });
  });

  it("n’accepte aucune tolérance, catégorie ou identité fournie en plus de la caractéristique", () => {
    const params = { id: "8035717c-d654-49d5-8ce0-4ce4598cec56" };
    const query = { characteristic_key: "DIA" };
    expect(executionInstrumentsSchema.safeParse({ params, query }).success).toBe(true);
    for (const extra of [{ instrument_id: params.id }, { instrument_category: "OTHER" }, { tolerance_min: 0 }]) {
      expect(executionInstrumentsSchema.safeParse({ params, query: { ...query, ...extra } }).success).toBe(false);
    }
  });
});
