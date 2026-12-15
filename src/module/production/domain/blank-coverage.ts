import { physicalOutputForInput, type PhysicalConversion } from "./physical-operation-quantities"

import type { MixedCut } from "./mixed-bar-cut"

type Stage = { id:string; conversion:PhysicalConversion|null }

type Input = {
  route: readonly Stage[]
  mixedCut?: MixedCut
  cutId:string
  targetBlanks:number
  finishedQuantity:number
  good:number
  processed:number
  reservedAndConsumedBlanks: number[]
  cutClosed:boolean
  barYield: {successorId:string; conversion:PhysicalConversion}|null
}

/** Project the remaining whole blanks through the same conversions as the
 * production declarations. Unused offcuts and expected purchases cannot be
 * combined into an available blank. A closed cut no longer credits its holds. */
export function blankCoverage(input:Input) {
  const index=input.route.findIndex(stage=>stage.id===input.cutId)
  if (index<0 || !input.reservedAndConsumedBlanks.length) return null
  const downstream=input.route.slice(index+1)
  const output=(blanks:number)=>Math.min(input.finishedQuantity,downstream.reduce((value,op)=>
    physicalOutputForInput(value,op.conversion ?? (input.barYield?.successorId===op.id ? input.barYield.conversion : null)),blanks))
  const goodBlanks=Math.max(0, Math.floor(input.good))
  const held=input.cutClosed ? 0 : Math.max(0,Math.floor(Math.min(...input.reservedAndConsumedBlanks)-input.processed))
  const fromGood=output(goodBlanks)
  const covered=output(goodBlanks+held)
  return {
    ...(input.mixedCut ? {mixedCut:input.mixedCut} : {}),
    targetBlanks: input.targetBlanks, goodBlanks, availableBlanks:held,
    missingBlanks:Math.max(0,input.targetBlanks-goodBlanks-held),
    targetPieces:input.finishedQuantity, fromGood, coveredPieces:covered,
    missingPieces:Math.max(0,input.finishedQuantity-covered),
    missingIfClosed:Math.max(0,input.finishedQuantity-fromGood),
    cutClosed:input.cutClosed,
  }
}
export type BlankCoverage=NonNullable<ReturnType<typeof blankCoverage>>

export function blankShortfallMessage(c:BlankCoverage) {
  if (c.mixedCut) return `${c.coveredPieces} pièce(s) couvertes sur ${c.targetPieces}. Il manque la matière pour ${c.missingPieces} pièce(s). Le solde ne peut pas être promis avant couverture.`
  return `${c.coveredPieces} pièce(s) couvertes sur ${c.targetPieces}. Il manque ${c.missingBlanks} brut(s) pour ${c.missingPieces} pièce(s). Le solde ne peut pas être promis avant couverture.`
}

export function previewCutClosure(c:BlankCoverage) {
  if(!c.missingIfClosed)return null
  if (c.mixedCut) return `Clôture avec ${c.fromGood} pièce(s) bonne(s) sur ${c.targetPieces}. Il manque ${c.missingIfClosed} pièce(s). Poursuivez la découpe ou préparez un OF de complément après clôture.`
  const uncut=Math.max(0,c.targetBlanks-c.goodBlanks)
  return `Clôture avec ${c.goodBlanks} brut(s) bon(s) sur ${c.targetBlanks}. Il manque ${uncut} brut(s) pour couvrir les ${c.missingIfClosed} pièce(s) restantes.` +
    (c.availableBlanks ? " Poursuivez la découpe des bruts disponibles ou préparez un OF de complément après clôture."
       : " Complétez la matière ou préparez un OF de complément après clôture.")
}
