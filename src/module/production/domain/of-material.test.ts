import {describe,it,expect} from "vitest";
import {materialPropertiesFingerprint,materialBalance,proposeMaterialCoverage,lotCompatibility,purchaseQuantity,materialPurchaseQuantity,debitQuantity,materialRequirementForPieces,type MaterialNeed,type MaterialLot} from "./of-material";
const need:MaterialNeed={key:"n",articleId:"a",unit:"u",required:100,reserved:0,consumed:0,expected:0,receivedBlocked:0,requirements:{grade:null,condition:null,ownerClientId:null,dimensions:{},certificates:[],manualChecks:[]}};
const lot:MaterialLot={id:"l",batchId:"b",articleId:"a",code:"LOT-1",unit:"u",quality:"LIBERE",available:60,receivedAt:"2026-09-01",grade:null,condition:null,ownerClientId:null,dimensions:{},certificates:[],manualVerified:false};
describe("Material coverage",()=>{
  it("checks OLD customer ownership, profile, evidence, quality and bar lengths independently", () => {
    const bar = { id: "bar", batchId: "b", lengthMm: 200, version: 1 };
    const profile: MaterialNeed = {
      ...need, unit: "mm", requirements: {
        ...need.requirements, ownerClientId: "client", dimensions: { diameter: 25 },
        manualChecks: ["Profil"], certificates: ["3.1"],
      },
      debitRule: { form: "BAR", unitsPerBlank: 100, kerfPerBlank: 0, stockUnit: "mm", yieldValidated: true },
      barInventories: { b: { status: "CONFIRMED", holds: [], bars: [bar], version: "v", warning: null } },
    };
    const valid: MaterialLot = {
      ...lot, unit: "mm", stockScope: "OLD", ownerClientId: "client", available: 200,
      dimensions: { diameter: 25 }, certificates: ["3.1"], manualVerified: true,
    };
    const check = (change: Partial<MaterialLot>, spec = profile) =>
      proposeMaterialCoverage([spec], [{ ...valid, ...change }])[0];
    for (const [change, reason] of [
      [{ ownerClientId: "other" }, /Propriété/], [{ dimensions: { diameter: 24 } }, /Dimension/],
      [{ manualVerified: false }, /vérifier/], [{ certificates: [] }, /Certificat/],
      [{ quality: "QUARANTAINE" }, /non libéré/],
    ] as Array<[Partial<MaterialLot>, RegExp]>) {
      const result = check(change);
      expect(result.selections).toHaveLength(0);
      expect(result.candidates[0].reasons.join(" ")).toMatch(reason);
    }
    const opening = {oldCustomerOpening:true, manualVerified:false};
    expect(check(opening).selections[0].quantity).toBe(100);
    for (const change of [{ownerClientId:"other"}, {quality:"BLOQUE"}, {qualityBlocks:["NC"]},
      {available:0}, {certificates:[]}, {dimensions:{diameter:24}}]) {
      expect(check({...opening,...change}).selections).toHaveLength(0);
    }
    expect(check({}, { ...profile, barInventories: {} }).candidates[0].geometryPending).toBe(true);
    const short = { ...profile.barInventories!.b, bars: [1,2,3,4].map(n => ({ ...bar, id: String(n), lengthMm: 50 })) };
    expect(check({}, { ...profile, barInventories: { b: short } }).selections).toHaveLength(0);
    expect(check({}).selections[0].quantity).toBe(100);
  });
  it("shares a finite quality release across locations and needs for the same lot",()=>{
    const result=proposeMaterialCoverage([{...need,required:50},{...need,key:"second",required:50}],[{...lot,qualityAvailable:70},{...lot,batchId:"b2",qualityAvailable:70}]);
    expect(result[0].selections.map(s=>s.quantity)).toEqual([50]);
    expect(result[1].selections.map(s=>s.quantity)).toEqual([10,10]);
    expect(result[1].purchaseMissing).toBe(30);
  });
  it("excludes a quality-blocked lot before asking the operator to confirm",()=>{
    const result=proposeMaterialCoverage([need],[{...lot,qualityAvailable:60,qualityBlocks:["Contrôle obligatoire en attente."]}])[0];
    expect(result.selections).toEqual([]);
    expect(result.candidates[0].reasons).toContain("Contrôle obligatoire en attente.");
  });
  it("keeps evidence stable after JSONB reorders nested keys",()=>{expect(materialPropertiesFingerprint({unit:"u",properties:{dimensions:{diameter:25,length:35},grade:"6082"}})).toBe(materialPropertiesFingerprint({properties:{grade:"6082",dimensions:{length:35,diameter:25}},unit:"u"}));});
  it("respects reservations recorded at location level across distinct batches",()=>{const result=proposeMaterialCoverage([need],[{...lot,stockLevelId:"s",levelAvailable:70},{...lot,id:"l2",batchId:"b2",stockLevelId:"s",levelAvailable:70}])[0];expect(result.selections.map(s=>s.quantity)).toEqual([60,10]);expect(result.purchaseMissing).toBe(30);});
  it("reserves 60 and buys 40, or only 15 when 25 are already assigned",()=>{expect(proposeMaterialCoverage([need],[lot])[0].purchaseMissing).toBe(40);expect(proposeMaterialCoverage([{...need,expected:25}],[lot])[0].purchaseMissing).toBe(15);});
  it("does not reserve or buy again after confirmation",()=>{const result=proposeMaterialCoverage([{...need,reserved:60,expected:40}],[lot])[0];expect(result.purchaseMissing).toBe(0);expect(result.selections).toEqual([]);});
  it("transfers expected to physical and then consumed without creating a new need",()=>{expect(materialBalance({...need,reserved:80,expected:20}).missing).toBe(0);expect(materialBalance({...need,reserved:30,consumed:50,expected:20}).missing).toBe(0);});
  it("keeps quarantine visible without buying replacements silently",()=>{expect(materialBalance({...need,reserved:60,expected:20,receivedBlocked:20}).missing).toBe(0);expect(lotCompatibility(need,{...lot,quality:"QUARANTAINE"})).not.toEqual([]);});
  it("uses compatible FIFO and a shared pool across distinct needs",()=>{const result=proposeMaterialCoverage([{...need,required:40},{...need,key:"n2",required:40}],[{...lot,id:"old",batchId:"old",ownerClientId:"another",receivedAt:"2026-08-01"},lot]);expect(result[0].selections).toEqual([{lotId:"l",batchId:"b",quantity:40}]);expect(result[1].purchaseMissing).toBe(20);});
  it("blocks missing certificates, unknown constraints and mismatched units",()=>{expect(lotCompatibility({...need,requirements:{...need.requirements,certificates:["3.1"],manualChecks:["Origine UE"]}},lot)).toHaveLength(2);expect(lotCompatibility({...need,unit:null},lot)).toHaveLength(1);expect(lotCompatibility({...need,requirements:{...need.requirements,dimensions:{diameter:25}}},lot)).toHaveLength(1);});
  it("shows procurement surplus without assigning it",()=>{expect(purchaseQuantity(15,20,12)).toEqual({ordered:24,assigned:15,surplus:9});expect(purchaseQuantity(0,20,12)).toEqual({ordered:0,assigned:0,surplus:0});});
  it("purchases whole source bars in millimetres or metres without increasing the assigned need", () => {
    expect(materialPurchaseQuantity(500, null, null, "mm", 3000)).toEqual({ ordered: 3000, assigned: 500, surplus: 2500 });
    expect(materialPurchaseQuantity(4000, null, null, "mm", 3020)).toEqual({ ordered: 6040, assigned: 4000, surplus: 2040 });
    expect(materialPurchaseQuantity(4, null, null, "m", 3020)).toEqual({ ordered: 6.04, assigned: 4, surplus: 2.04 });
    expect(materialPurchaseQuantity(4000, null, null, "mm", null).ordered).toBe(4000);
    expect(materialPurchaseQuantity(4000, 6100, 6040, "mm", 3020).ordered).toBe(12080);
    expect(materialPurchaseQuantity(0, 6100, 6040, "mm", 3020).ordered).toBe(0);
  });
  it("uses OLD before newer stock while keeping FIFO within each base", () => {
    const coverage=proposeMaterialCoverage([{...need,required:70}],[
      {...lot,stockScope:"NEW",receivedAt:"2026-08-01"},
      {...lot,id:"old",batchId:"old-batch",available:40,stockScope:"OLD",receivedAt:"2026-09-15"},
    ])[0];
    expect(coverage.selections.map(s=>[s.batchId,s.quantity])).toEqual([["old-batch",40],["b",30]]);
  });
  it("converts whole bars into the supplier purchase unit", () => {
    expect(materialPurchaseQuantity(8, null, null, "kg", 3020, { stockUnit: "mm", coefficient: 500 }))
      .toEqual({ ordered: 12.08, assigned: 8, surplus: 4.08 });
    expect(materialPurchaseQuantity(4, 6.1, 6.04, "m", 3020, { stockUnit: "mm", coefficient: 1000 }).ordered)
      .toBe(12.08);
  });
  it("explains when conversion precision or supplier packaging prevents a whole-bar order", () => {
    expect(materialPurchaseQuantity(1333.334, null, null, "kg", 3020, { stockUnit: "mm", coefficient: 3 }).problem)
      .toMatch(/trois décimales/);
    expect(materialPurchaseQuantity(8, null, 2, "kg", 3020, { stockUnit: "mm", coefficient: 500 }).problem)
      .toMatch(/conditionnement/);
    expect(materialPurchaseQuantity(4, null, null, "m", 3020, { stockUnit: "mm", coefficient: 1010 }).problem)
      .toMatch(/conversion fournisseur/);
  });
  it("keeps decimal balances exact",()=>{expect(materialBalance({...need,required:.3,reserved:.1,consumed:.1,expected:.1}).missing).toBe(0);});
  it("requires a methods decision for sheets and an explicit debit conversion",()=>{expect(()=>debitQuantity({form:"SHEET",stockUnit:"mm²",unitsPerBlank:100,kerfPerBlank:2,yieldValidated:false},3)).toThrow(/méthodes/);expect(debitQuantity({form:"BAR",stockUnit:"mm",unitsPerBlank:35,kerfPerBlank:2,yieldValidated:true},20)).toBe(740);});
  it("rounds raw blanks before calculating a cutting requirement",()=>{
    const rule={form:"BAR" as const,stockUnit:"mm",unitsPerBlank:100,kerfPerBlank:0,yieldValidated:true,piecesPerBlank:2};
    expect(materialRequirementForPieces(rule,101)).toBe(5100);
    expect(materialRequirementForPieces({...rule,piecesPerBlank:1/3},101)).toBe(30300);
  });
  it("rounds positive demand up to a physical blank at the allowed yield limits", () => {
    const rule = { form: "BAR" as const, stockUnit: "mm", unitsPerBlank: 1000, kerfPerBlank: 0, yieldValidated: true };
    expect(materialRequirementForPieces({ ...rule, piecesPerBlank: 200 }, 200)).toBe(1000);
    expect(materialRequirementForPieces({ ...rule, piecesPerBlank: 200 }, 201)).toBe(2000);
    expect(materialRequirementForPieces({ ...rule, piecesPerBlank: 1e9 }, 1)).toBe(1000);
    expect(materialRequirementForPieces({ ...rule, piecesPerBlank: 0.9999999999 }, 3)).toBe(4000);
  });
});
