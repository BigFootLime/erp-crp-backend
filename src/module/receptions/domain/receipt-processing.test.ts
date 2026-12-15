import { describe, expect, it } from "vitest";
import { assertTreatmentReturnPlanEvidence } from "./treatment-return-plan";
import type { QualityCharacteristicSpec } from "../../qualite/domain/quality-plan";
import {
  assertPackingQuantity,
  assertStockingQuantity,
  processingPolicy,
  receiptProcessingState,
  withTreatmentTransfer,
} from "./receipt-processing";

describe("receipt processing policy #1069", () => {
  it.each(["fabrique", "achat"])(
    "requires control and packing for purchased pieces (%s)",
    (category) => {
      expect(processingPolicy({ category, categories: [] })).toBe(
        "PIECES_CONTROLE_EMBALLAGE",
      );
    },
  );
  it("requires the same flow for a material subcontract return", () => {
    expect(
      processingPolicy({
        category: "matiere",
        categories: ["matiere_premiere"],
        orderType: "SOUS_TRAITANCE",
      }),
    ).toBe("PIECES_CONTROLE_EMBALLAGE");
  });
  it("preserves ordinary raw material and consumable policies", () => {
    expect(processingPolicy({ category: "matiere", categories: [] })).toBe(
      "STANDARD",
    );
    expect(
      processingPolicy({ category: "achat", categories: ["consommable"] }),
    ).toBe("STANDARD");
    expect(
      processingPolicy({ category: "achat", categories: [], toolId: 12 }),
    ).toBe("STANDARD");
  });
});

describe("published treatment return evidence", () => {
  const dimension: QualityCharacteristicSpec = {
    key:"epaisseur",position:1,label:"Épaisseur",characteristic_type:"DIMENSIONAL",value_kind:"NUMERIC",
    unit:"mm",nominal:15,tolerance_min:-0.1,tolerance_max:0.1,precision:null,expected_boolean:null,allowed_values:null,
    criticality:"MAJOR",mandatory:true,requires_instrument:false,instrument_category:null,method:null,acceptance_rule:null,
    sampling:{rule:"LOT",value:null,justification:null},trigger:"RECEPTION",
  };
  const source = { originId:"origine",issueId:"envoi",operationId:"traitement",ofId:42,quantity:10,unit:"u",lotCode:"A",
    proofs:[{controlId:"controle",operationId:"usinage",ofId:42,lotId:"lot",mode:"DIGITAL" as const,confirmedAt:"2026-12-01",
      contentSha256:"preuve",snapshotSha256:"plan",conformingQuantity:10,unit:"u",
      measurements:[{characteristicKey:"epaisseur",sampleNo:1,label:"Épaisseur",valueMm:15,minMm:14.8,maxMm:15.2}]}] };
  const withValue = (valueMm: number) => ({...source,recorded:{verdict:"CONFORME" as const,appearance:"OK" as const,
    nonConformityId:null,measurements:[{characteristicKey:"epaisseur",sampleNo:1,valueMm}]}});
  const plan = { code:"RETOUR-PIECE",characteristics:[dimension] };
  it("uses a measured sample in bounds and accepts an empty compatible plan",()=>{
    expect(()=>assertTreatmentReturnPlanEvidence(plan,[withValue(15.05)])).not.toThrow();
    expect(()=>assertTreatmentReturnPlanEvidence({...plan,characteristics:[]},[source])).not.toThrow();
  });
  it("reports missing measures and a more restrictive return tolerance",()=>{
    expect(()=>assertTreatmentReturnPlanEvidence(plan,[source])).toThrow(expect.objectContaining({
      code:"SUBCONTRACT_RETURN_PLAN_EVIDENCE_REQUIRED", details:{planCode:plan.code,
        action:expect.any(String),missing:[expect.objectContaining({characteristicKey:"epaisseur",writableInReturn:true})]},
    }));
    expect(()=>assertTreatmentReturnPlanEvidence(plan,[withValue(15.18)])).toThrow(expect.objectContaining({
      code:"SUBCONTRACT_RETURN_PLAN_OUT_OF_TOLERANCE",
    }));
  });
});

describe("partial processing quantities", () => {
  const q = { received: 100, accepted: 60, packed: 50, stocked: 0 };
  it("permits exactly the 50 packed pieces and keeps independent queues", () => {
    expect(() => assertStockingQuantity(q, 50)).not.toThrow();
    expect(() => assertStockingQuantity(q, 51)).toThrow();
    expect(receiptProcessingState(q, false)).toEqual({
      stage: "TO_STOCK",
      queues: { TO_CONTROL: 40, TO_PACK: 10, TO_STOCK: 50 },
    });
  });
  it("does not permit receipt or quality alone to create stock", () => {
    expect(() => assertStockingQuantity({ ...q, packed: 0 }, 1)).toThrow();
    expect(() =>
      assertPackingQuantity({ ...q, accepted: 0, packed: 0 }, 1),
    ).toThrow();
  });
  it("accounts for previous entries and previous packing", () => {
    expect(() => assertStockingQuantity({ ...q, stocked: 30 }, 21)).toThrow();
    expect(() =>
      assertStockingQuantity({ ...q, stocked: 30 }, 20),
    ).not.toThrow();
    expect(() => assertPackingQuantity(q, 11)).toThrow();
    expect(() => assertPackingQuantity(q, 10)).not.toThrow();
  });
  it.each([0, -1, NaN, Infinity])(
    "rejects invalid command quantities %s",
    (qty) => {
      expect(() => assertPackingQuantity(q, qty)).toThrow();
      expect(() => assertStockingQuantity(q, qty)).toThrow();
    },
  );
  it("keeps blocked and complete states explicit", () => {
    expect(receiptProcessingState(q, true).stage).toBe("BLOCKED");
    expect(
      receiptProcessingState(
        { received: 100, accepted: 100, packed: 100, stocked: 100 },
        false,
      ).stage,
    ).toBe("DONE");
  });
});

describe("traitement contrôlé et transfert physique", () => {
  const state = {stage:"TO_CONTROL" as const, queues:{TO_PACK:0, TO_CONTROL:0, TO_STOCK:0},
    accepted:4, stocked:0, transferred:0, subcontract:{linked:true} }
  it.each([[0,4], [1,3], [3,1]])("annonce le reste après %i transférées", (transferred, remaining) => {
    const {stage, queues} = withTreatmentTransfer({...state, transferred}, true)
    expect(stage).toBe("TO_TRANSFER")
    expect(queues).toEqual({TO_CONTROL:0,TO_PACK:0,TO_STOCK:0,TO_TRANSFER:remaining})
  })
  it("conserve l’étape lisible dans les anciens clients et déduit le stock final", () => {
    const result = withTreatmentTransfer({...state, stocked:1}, false)
    expect(result.stage).toBe("TO_CONTROL")
    expect(result.queues).toMatchObject({TO_TRANSFER:3})
    expect(state.queues).not.toHaveProperty("TO_TRANSFER")
  })
  it.each([{...state,stage:"DONE" as const}, {...state,stage:"BLOCKED" as const},
    {...state,subcontract:null}, {...state,subcontract:{linked:false}}, {...state,accepted:0},
    {...state,queues:{...state.queues,TO_CONTROL:1}}, {...state,transferred:4}, {...state,stocked:4}])(
    "ne propose aucun transfert sans ligne prête", line => expect(withTreatmentTransfer(line,true)).toEqual(line)
  )
})
