import { describe, expect, it } from "vitest";
import { barCutEvidence } from "./bar-cut-evidence";

describe("Détail des débits de barre", () => {
  it("retrouve le débit et la chute sans ajouter la rallonge de réservation ni divulguer les réservations", () => {
    expect(barCutEvidence(2600, [
      { cutMm: 2412.375, discardedMm: 0, extraCutMm: 12.375, extraMm: 12.375, reservationId: "a" },
      { cutMm: 179.625, discardedMm: 8, extraCutMm: 0, extraMm: 8, reservationId: "b" },
    ])).toEqual({ cut_mm: 2592, discarded_mm: 8 });
    expect(barCutEvidence(0.3, [{cutMm: 0.1, discardedMm: 0.2}])).toEqual({ cut_mm: 0.1, discarded_mm: 0.2 });
  });
  it("conserve le total physique seul si la preuve ancienne est incomplète ou incohérente", () => {
    for (const sources of [null, [], [null], [{ cutMm: 100 }], [{cutMm: 90, discardedMm: 9}],
      [{cutMm: 101, discardedMm: -1}], [{cutMm: 100.0001, discardedMm: 0}], [{cutMm: "100", discardedMm: 0}]]) {
      expect(barCutEvidence(100, sources)).toBeNull();
    }
  });
});
