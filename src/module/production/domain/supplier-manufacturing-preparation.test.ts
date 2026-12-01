import { describe, expect, it } from "vitest";
import { projectSupplierManufacturingPreparation } from "./supplier-manufacturing-preparation";

const cut = {id:"cut",phase:10,type_operation:"DECOUPE"};
const subcontract = {id:"sub",phase:20,type_operation:"SOUS_TRAITANCE"};
const inspect = {id:"control",phase:30,type_operation:"CONTROLE"};
const supplier = {id:"buy",type_achat:"SOUS_TRAITANCE",gamme_operation_id:"sub",supplier_material:true};
const directMaterial = {id:"material",type_achat:"MATIERE",gamme_operation_id:"cut"};
const data = {operations:[cut,subcontract,inspect],purchases:[directMaterial,supplier],components:[]};

describe("Gamme d’un OF fabriqué avec matière fournisseur", () => {
  it("omet l’achat de matière et la découpe d’une pièce intégralement achetée", () => {
    expect(projectSupplierManufacturingPreparation(data)).toEqual({
      operations:[subcontract,inspect],purchases:[supplier],components:[],
      supplier_manufacturing_exclusions:{purchases:["material"],operations:["cut"]},
    });
    expect(data.operations).toEqual([cut,subcontract,inspect]);
  });

  it("préserve une découpe et sa matière en présence d’un usinage, d’une autre prestation ou d’un composant", () => {
    for (const candidate of [
      {...data,operations:[...data.operations,{id:"mach",phase:40,type_operation:"FRAISAGE"}]},
      {...data,purchases:[...data.purchases,{...supplier,id:"second-service"}]},
      {...data,components:[{id:"component"}]},
    ]) expect(projectSupplierManufacturingPreparation(candidate)).toBe(candidate);
  });

  it("retire seulement la matière explicitement liée à la prestation fournisseur dans une gamme mixte", () => {
    const ownMaterial = {...directMaterial,id:"supplier-material",gamme_operation_id:"sub"};
    const candidate={...data,components:[{id:"component"}],purchases:[...data.purchases,ownMaterial]};
    const result=projectSupplierManufacturingPreparation(candidate);
    expect(result.operations).toEqual(data.operations);
    expect(result.purchases).toEqual(data.purchases);
  });

  it("conserve le débit et la matière fournie par CRP", () => {
    const candidate = {...data,purchases:[directMaterial,{...supplier,supplier_material:false}]};
    expect(projectSupplierManufacturingPreparation(candidate)).toBe(candidate);
  });
});
