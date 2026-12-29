import { describe, expect, it } from "vitest";
import { materialRequirementForPieces } from "./of-material";
import { precutPreparationCandidate, firstMachiningOperationForPrecutStock, frozenCuttingOperations, isPrecutUnitRule, proposeMaterialConfiguration } from "./material-configuration-proposal";

describe("material cutting proposal", () => {
    it("ne propose un brut prêt à usiner que sur la première phase certaine, sans débit", () => {
        const first = {id:"m",phase:10,type_operation:"FRAISAGE"};
        const next = {id:"c",phase:20,type_operation:"CONTROLE"};
        expect(precutPreparationCandidate([next,first])).toEqual({id:"m",phase:10});
        for (const extra of [{...next,phase:5},{...next,phase:null},{...next,phase:10},{...next,type_operation:"DECOUPE"},{...next,type_operation:null}]) {
            expect(precutPreparationCandidate([first,extra])).toBeNull();
        }
    });
  it("réserve les bruts prédécoupés sur le premier usinage de la gamme figée", () => {
    const first = { id: "fraiser", phase: 10, status: "TODO" };
    const last = { id: "reprendre", phase: 20, status: "TODO" };
    const frozen = [{ phase: 20, type_operation: "REPRISE" }, { phase: "10", type_operation: "FRAISAGE" }];

    expect(firstMachiningOperationForPrecutStock([last, first], frozen)).toEqual(first);
    expect(firstMachiningOperationForPrecutStock([last, first], [...frozen, { phase: 30, type_operation: "DECOUPE" }])).toBeUndefined();
    expect(firstMachiningOperationForPrecutStock([last, first], [...frozen, { phase: 10, type_operation: "CONTROLE" }])).toBeUndefined();
    expect(firstMachiningOperationForPrecutStock([last, first], [{ phase: 10, type_operation: "CONTROLE" }, frozen[0]])).toBeUndefined();
    expect(firstMachiningOperationForPrecutStock([last, first], null)).toBeUndefined();
  });

  it("limite le cas prédécoupé aux bruts gérés à la pièce sans perte de débit", () => {
    const unit = { form: "UNIT", stockUnit: "PCE", unitsPerBlank: 1, kerfPerBlank: 0, yieldValidated: true } as const;
    expect(isPrecutUnitRule(unit)).toBe(true);
    expect(isPrecutUnitRule({ ...unit, stockUnit: "mm" })).toBe(false);
    expect(isPrecutUnitRule({ ...unit, form: "BAR" })).toBe(false);
    expect(isPrecutUnitRule({ ...unit, kerfPerBlank: 2 })).toBe(false);
    expect(isPrecutUnitRule({ ...unit, unitsPerBlank: 0.5 })).toBe(false);
    expect(isPrecutUnitRule({ ...unit, piecesPerBlank: 2 })).toBe(false);
  });
  it("ne propose que les phases de découpe de la révision figée et conserve le rattachement valide", () => {
    const operations = [10,20,30,40,50].map(phase => ({id:String(phase),phase,status:phase===40?"CANCELLED":"TODO"}));
    const cuts = frozenCuttingOperations(operations,operations.map(op=>({id:op.id,sourceId:"pt-"+op.id})),[
      {phase:10,type_operation:"TOURNAGE"}, {phase:"20",type_operation:"DECOUPE"},
      {phase:30,type_operation:"DECOUPE"}, {phase:40,type_operation:"DECOUPE"},
      {phase:50,type_operation:"DECOUPE"}, {phase:50,type_operation:"FRAISAGE"},
    ]);
    expect(cuts.map(op=>op.id)).toEqual(["20","30"]);
    const proposal = (source:string) => proposeMaterialConfiguration(
      {quantite:1,unite_prix:"u",gamme_operation_id:source},undefined,cuts,null);
    expect(proposal("pt-30").operationId).toBe("30");
    expect(proposal("pt-10").operationId).toBeNull();
    expect(frozenCuttingOperations(operations,[],null)).toEqual([]);
  });
  it("keeps a physical 100 mm blank and rounds 101 finished pieces to 51 blanks before confirmation", () => {
    const proposal = proposeMaterialConfiguration(
      { quantite: .5, unite_prix: "mm", longueur_mm: 100, quantite_pieces: 2 },
      { id: "article", code: "MP-CUT", unite: "mm", client_proprietaire_id: null, grade: null, condition: null, sub_condition: null, longueur_mm: null, longueur_brut_mm: null, diametre_mm: null, largeur_mm: null, epaisseur_mm: null },
      [], null,
    );
    expect(proposal.debitRule).toMatchObject({ form: "BAR", unitsPerBlank: 100, piecesPerBlank: 2 });
    expect(materialRequirementForPieces(proposal.debitRule!, 101)).toBe(5100);
  });
});
