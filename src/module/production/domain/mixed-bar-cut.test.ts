import { describe, expect, it } from 'vitest'
import { assertMixedCutBatch, mixedBarStep, mixedCutCapacity } from './mixed-bar-cut'
import { materialSourceYields } from './material-source-yield'
import { blankCoverage, previewCutClosure } from './blank-coverage'

const rule={form:"BAR" as const, stockUnit:"mm", unitsPerBlank:85, kerfPerBlank:2, yieldValidated:false, piecesPerBlank:2}
const step=(...rates:number[])=>mixedBarStep(rates.map(piecesPerBlank=>({...rule,piecesPerBlank})))
const source=(id:string,good:number,quantity:number)=>({id,quantity,yield:{good,scrap:0}})
const checked=(good:number,sources:Array<ReturnType<typeof source> & {groupKey?:string}>)=>materialSourceYields({
  rule,piecesPerBlank:2,varianceReason:"Écart de longueur mesuré",sources,good,scrap:0,
})

describe('découpe de matières à rendements distincts',()=>{
  it('conserve les gammes en bruts et les rendements uniformes',()=>{
    expect(step(1)).toBeNull()
    expect(step(2,2)).toBeNull()
    expect(step(1,1/3)).toBeNull()
    expect(mixedBarStep([rule,{form:"UNIT"}])).toBeNull()
    expect(mixedBarStep([rule,{form:"BAR"}])).toBe(2)
  })
  it('calcule les groupes communs et protège le dernier reliquat',()=>{
    expect(step(1,2)).toEqual(2)
    expect(step(4,6,3)).toEqual(12)
    expect(step(6,4,3)).toEqual(12)
    expect(()=>assertMixedCutBatch(2,1,6)).toThrow(/groupes de 2/)
    expect(()=>assertMixedCutBatch(2,3,6)).toThrow(/groupes de 2/)
    expect(()=>assertMixedCutBatch(2,8,6)).toThrow()
    expect(()=>assertMixedCutBatch(2,4,5)).not.toThrow()
    expect(()=>assertMixedCutBatch(2,1,1)).not.toThrow()
    expect(()=>assertMixedCutBatch(2,5,5)).not.toThrow()
    expect(mixedCutCapacity(3,2,2,5)).toEqual(5)
    expect(mixedCutCapacity(3,1,2,5)).toEqual(2)
    expect(mixedCutCapacity(2,2,6,8)).toEqual(0)
  })
  it('crédite une seule pièce par ensemble et conserve le manque après un rebut',()=>{
    const project=(good:number,processed:number,cutClosed=false)=>blankCoverage({
      route:[{id:'cut',conversion:null},{id:'cnc',conversion:null}],cutId:'cut',
      targetBlanks:6,finishedQuantity:6,good,processed,cutClosed,barYield:null,
      reservedAndConsumedBlanks:[mixedCutCapacity(6,1,2,6),mixedCutCapacity(3,2,2,6)],
      mixedCut:{step:2,materials:[]},
    })!
    expect(project(2,2)).toMatchObject({availableBlanks:4,coveredPieces:6,missingPieces:0})
    expect(project(1,2)).toMatchObject({coveredPieces:5,missingPieces:1})
    expect(previewCutClosure(project(1,2,true))).toContain('Il manque 5 pièce(s)')
  })
  it('le motif ne couvre ni une longueur insuffisante ni deux demi-bruts de barres distinctes',()=>{
    expect(()=>checked(6,[source('a',6,260)])).toThrow(/longueur/)
    expect(()=>checked(6,[source('a',1,87),source('b',5,261)])).toThrow(/entier/)
    expect(()=>checked(5,[source('a',4,174),source('b',1,87)])).not.toThrow()
    expect(checked(6,[source('a',6,261)])[0].good).toBe(6)
    expect(()=>checked(2,[{...source('a',1,43),groupKey:'x'},{...source('b',1,44),groupKey:'x'}])).not.toThrow()
  })
})
