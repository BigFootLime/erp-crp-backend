import { HttpError } from "../../../utils/httpError"
import { getAssemblyComponentBalance, type AssemblyCoverage } from "./assembly-component-consumption"

/** Only unreversed component OUT movements back a physical kit. Coverage by an
 * active reservation still matters for planning, never for a declaration. */
export function physicalKits(coverage: AssemblyCoverage) {
  try {
    const balance=getAssemblyComponentBalance(coverage)
    return { issued:balance.alreadyInAssembly, remaining:balance.remaining, error:null }
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    return {issued:0,remaining:coverage.quantity,error:error.message}
  }
}

export function assertAssemblyFinish(op: {
  assemblyOperation: boolean; targetQuantity: number; processedQuantity: number;
  assemblyIssued?: number
}, added:number) {
  if(!op.assemblyOperation) return
  const issued=op.assemblyIssued??0
  if(issued<op.targetQuantity || op.processedQuantity+added!==op.targetQuantity)
    throw new HttpError(409,"ASSEMBLY_FINISH_INCOMPLETE",
      "Sortez les composants manquants et déclarez le solde de l’opération avant de terminer le montage.",
      {issued, target:op.targetQuantity, processed:op.processedQuantity, added})
}

export function assemblyOutputBlock(kits:ReturnType<typeof physicalKits>, phases:{processed:number;good:number}[], good:number) {
  if(kits.error) return kits.error
  if(!phases.length || phases.some(op=>op.processed>kits.issued || op.good<good) || good>kits.issued)
    return "Les déclarations de montage ne correspondent pas aux kits réellement sortis. Vérifiez le bilan des composants avant la mise en stock."
  return null
}
