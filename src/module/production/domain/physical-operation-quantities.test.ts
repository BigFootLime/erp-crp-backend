import { describe, expect, it } from "vitest";
import { physicalOperationTargets, physicalOutputForInput } from "./physical-operation-quantities";

describe("Quantités physiques par phase", () => {
  it("prévoit un brut à la découpe et 200 pièces à l’usinage", () => {
    const cut = { id: "decoupe", conversion: null };
    const machine = { id: "usinage", conversion: { input: 1, output: 200 } };
    expect(physicalOperationTargets([cut, machine], 200)).toEqual(new Map([["usinage", 200], ["decoupe", 1]]));
    expect(physicalOperationTargets([cut, machine], 201).get("decoupe")).toBe(2);
    expect(physicalOutputForInput(0, machine.conversion)).toBe(0);
    expect(physicalOutputForInput(1, machine.conversion)).toBe(200);
  });

  it("enchaîne les conversions sans compter une fraction de lot comme une pièce", () => {
    const stages = [
      { id: "decoupe", conversion: null },
      { id: "fraisage", conversion: { input: 1, output: 6 } },
      { id: "reprise", conversion: { input: 2, output: 1 } },
    ];
    expect(physicalOperationTargets(stages, 4)).toEqual(new Map([["reprise", 4], ["fraisage", 8], ["decoupe", 2]]));
    expect(physicalOutputForInput(1, stages[2].conversion)).toBe(0);
    expect(physicalOutputForInput(6, stages[2].conversion)).toBe(3);
  });

  it("conserve la quantité lancée sur une ancienne gamme sans conversion", () => {
    expect(physicalOperationTargets([{ id: "a", conversion: null }, { id: "b", conversion: null }], 30))
      .toEqual(new Map([["b", 30], ["a", 30]]));
    expect(physicalOutputForInput(17, null)).toBe(17);
  });
});
