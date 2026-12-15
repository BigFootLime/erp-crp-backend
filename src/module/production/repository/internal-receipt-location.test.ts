import { describe, it, expect } from "vitest";
import { internalReceiptLocation } from "./internal-receipt-location";

describe("Emplacement des réceptions internes", () => {
  it.each([
    ["INTERNE", null, true, "CRP"],
    ["INTERNE", "  CLI-002  ", false, "CLI-002"],
    ["INTERNE", "901", null, "901"],
    ["INTERNE", "  ", false, null],
    ["INTERNE", null, null, null],
    ["INTERNE", "crp", false, null],
    ["FERME", "CLI-002", false, null],
    ["FERME", null, true, null],
  ] as const)("type %s code %s propre %s", (order_type, client_code, own_product, destination) => {
    expect(internalReceiptLocation({ order_type, client_code, own_product })).toBe(destination);
  });
});
