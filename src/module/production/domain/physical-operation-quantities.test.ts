import { describe, expect, it } from "vitest";
import { barMachiningYield, physicalOperationTargets, physicalOutputForInput } from "./physical-operation-quantities";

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

describe("Découpe de barres avant usinage", () => {
  const route = [
    {id:"cut", kind:"DECOUPE", conversion:null},
    {id:"turn", kind:"TOURNAGE", conversion:null},
    {id:"check", kind:"CONTROLE", conversion:null},
  ];
  const edges = [{predecessor:"cut",successor:"turn"},{predecessor:"turn",successor:"check"}];
  const bar = (piecesPerBlank:number) => ({operationId:"cut",debitRule:{form:"BAR",piecesPerBlank}});
  it.each([[140,35,4],[5,35,1],[50,200,1],[141,35,5]])("compte %i pièces à %i par brut en %i bruts", (qty,yieldPerBar,blanks) => {
    const inferred = barMachiningYield(route,[bar(yieldPerBar)],edges);
    expect(inferred).toMatchObject({cutId:"cut",successorId:"turn"});
    const targets = physicalOperationTargets(route,qty,inferred);
    expect(targets.get("cut")).toBe(blanks);
    expect(targets.get("turn")).toBe(qty);
    expect(targets.get("check")).toBe(qty);
  });
  it("ne convertit que les bruts transférés et préserve les phases précédentes", () => {
    const stages = [{id:"prep",kind:"AUTRE",conversion:null}, ...route];
    const yieldRule = barMachiningYield(stages,[bar(35)],edges)!;
    expect(physicalOperationTargets(stages,140,yieldRule).get("prep")).toBe(140);
    expect([0,1,4].map(n => physicalOutputForInput(n,yieldRule.conversion))).toEqual([0,35,140]);
  });
  it("préserve les conversions de gamme et écarte les cas ambigus", () => {
    const explicit = [route[0],{...route[1],conversion:{input:1,output:7}}];
    expect(barMachiningYield(explicit,[bar(35)],edges)).toBeNull();
    expect(physicalOperationTargets(explicit,140).get("cut")).toBe(20);
    expect(barMachiningYield(route,[bar(35),bar(5)],edges)).toBeNull();
    expect(barMachiningYield(route,[bar(35)],[...edges,{predecessor:"cut",successor:"check"}])).toBeNull();
    expect(barMachiningYield(route,[bar(35)],[...edges,{predecessor:"other",successor:"turn"}])).toBeNull();
    expect(barMachiningYield(route,[bar(35)],[])).toBeNull();
    expect(barMachiningYield([route[0]],[bar(35)],edges)).toBeNull();
    expect(barMachiningYield(route,[bar(1.5)],edges)).toBeNull();
    expect(barMachiningYield(route,[{operationId:"cut",debitRule:{form:"UNIT",piecesPerBlank:35}}],edges)).toBeNull();
  });
});
