import { describe, expect, it } from "vitest";
import { firmBalance, requireMatchingFirmBalance } from "./firm-balance";

describe("Échéances fermes rattachées", () => {
  const allocation = { initial_quantity: "7", shipped_quantity: "2" };
  it("compare le total ou le solde selon le relevé, sans retirer deux fois les expéditions", () => {
    for (const [quantity, quantity_basis] of [["5","REMAINING"],["7","TOTAL"]] as const)
      expect(requireMatchingFirmBalance({quantity,quantity_basis}, allocation)).toEqual({remaining:5,requested:5,issue:null});
  });
  it("bloque une différence avant acceptation, y compris si le stock suffit", () => {
    for (const quantity of ["0","4.999","6"])
      expect(() => requireMatchingFirmBalance({quantity,quantity_basis:"REMAINING"},allocation)).toThrow(/quantité a changé/);
    expect(firmBalance({quantity:1,quantity_basis:"TOTAL"},allocation).issue).toBe("AMENDMENT");
  });
  it("distingue la livraison complète d’un avenant", () => {
    expect(() => requireMatchingFirmBalance({quantity:7,quantity_basis:"TOTAL"},{...allocation,shipped_quantity:7})).toThrow(/expédiée/);
  });
});
