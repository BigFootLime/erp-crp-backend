import { HttpError } from "../../../utils/httpError"

type Rate = { form:string; piecesPerBlank?:number } | null

export type MixedCut = {
  step:number
  materials: Array<{
    key:string; label:string; piecesPerBlank:number; targetBlanks:number
    consumedBlanks:number; availableBlanks:number
  }>
}

/** A transfer counts complete sets in pieces when the materials do not have a
 * common blank unit. Each stock reservation still measures its own physical bar.
 * The smallest repeatable set is the least common multiple of the yields. */
export function mixedBarStep(rules: readonly Rate[]):number|null {
  if (rules.length<2 || rules.some(rule=>rule?.form!=="BAR")) return null
  const rates=new Set(rules.map(rule=>rule?.piecesPerBlank??1))
  if (rates.size<2 || [...rates].some(rate=>!Number.isSafeInteger(rate) || rate<1)) return null
  let step=1
  for (const rate of rates) {
    let a=step,b=rate
    while (b) [a,b]=[b,a%b]
    step=step/a*rate
    // At most a billion pieces can be declared. An even larger group can
    // only be cut as a final balance, never as an intermediate transfer.
    if (!Number.isSafeInteger(step)) return Number.MAX_SAFE_INTEGER
  }
  return step
}

/** A final incomplete group is usable only if it covers the actual balance.
 * Project each material separately before comparing them. */
export function mixedCutCapacity(blanks:number, rate:number, step:number, target:number) {
  const capacity=Math.max(0, Math.floor(blanks))*rate
  return capacity>=target ? target : Math.floor(capacity/step)*step
}

export function assertMixedCutBatch(step:number, count:number, remaining:number) {
  if (count>remaining || !Number.isSafeInteger(count) || count<0 || (count!==remaining && count%step!==0)) {
    const message = remaining>step
      ? `Débitez par groupes de ${step} pièces ou indiquez le solde de ${remaining} pièces.`
      : `Débitez le solde de ${remaining} pièce(s).`
    throw new HttpError(409,"MIXED_CUT_GROUP_REQUIRED",message,{step,remaining})
  }
}
