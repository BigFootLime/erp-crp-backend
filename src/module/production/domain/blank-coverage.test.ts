import { describe, expect, it } from "vitest"
import {blankCoverage,previewCutClosure} from "./blank-coverage"

const sample={
  route:[{id:"cut",conversion:null},{id:"mill",conversion:null},{id:"pack",conversion:null}],
  cutId:"cut", targetBlanks:3,finishedQuantity:26,good:2,processed:2,reservedAndConsumedBlanks:[3],
  cutClosed:false,barYield:{successorId:"mill",conversion:{input:1,output:10}}
}
describe("Bruts et engagement de livraison",()=>{
  it("affiche les six pièces à risque avant de clore à deux bruts sur trois",()=>{
    const c=blankCoverage(sample)!
    expect(c).toMatchObject({fromGood:20,coveredPieces:26,missingPieces:0,missingIfClosed:6,availableBlanks:1})
    expect(previewCutClosure(c)).toContain("1 brut pour 6 pièces")
    expect(blankCoverage({...sample,cutClosed:true})).toMatchObject({availableBlanks:0,missingPieces:6,coveredPieces:20})
  })
  it("prend le minimum utilisable et ne compte pas les rebuts",()=>{
    expect(blankCoverage({...sample,good:1,reservedAndConsumedBlanks:[3,2]})).toMatchObject({availableBlanks:0,missingPieces:16})
    expect(blankCoverage({...sample,good:0,processed:0,reservedAndConsumedBlanks:[2]})).toMatchObject({availableBlanks:2,coveredPieces:20,missingPieces:6})
    expect(blankCoverage({...sample,good:0,processed:0,reservedAndConsumedBlanks:[0]})).toMatchObject({coveredPieces:0,missingPieces:26})
  })
  it("compte les cycles complets et borne le dernier brut au besoin",()=>{
    const c=blankCoverage({...sample,barYield:null,targetBlanks:4,route:[sample.route[0],{id:"mill",conversion:{input:2,output:13}}]})!
    expect(c.coveredPieces).toBe(13)
    expect(previewCutClosure(blankCoverage({...sample,processed:3,good:3})!)).toBeNull()
  })
})
