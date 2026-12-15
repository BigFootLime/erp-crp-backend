import type { PoolClient } from "pg"
import { physicalKits, assemblyOutputBlock } from "../domain/assembly-output"
import { readOfComponentCoverageTx } from "./of-component-coverage.repository"
import { OF_ASSEMBLY_OPERATIONS_SQL } from "./of-component-coverage.sql"

export function assemblySnapshotSql(alias:"o"|"fabrication"){
  return `EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(${alias}.technical_snapshot->'operations','[]'::jsonb)) frozen_op
    WHERE frozen_op->>'type_operation'='ASSEMBLAGE')`
}

/** The writer has already locked this OF, as do component withdrawals, returns
 * and quantity declarations. Recheck even for OFs completed on an older API. */
export async function readAssemblyOutputBlock(tx:Pick<PoolClient,"query">,ofId:number,good:number) {
  const kits=physicalKits(await readOfComponentCoverageTx(tx,ofId,true))
  const phases=await tx.query<{processed:number;good:number}>(`
    SELECT COALESCE(q.good,0)::float8 AS good,
      (COALESCE(q.good,0)+COALESCE(q.scrap,0)+COALESCE(q.rework,0)+COALESCE(q.pending,0))::float8 AS processed
    FROM (${OF_ASSEMBLY_OPERATIONS_SQL}) a
    LEFT JOIN public.production_operation_quantities q ON q.operation_id=a.id::uuid`,[ofId])
  return assemblyOutputBlock(kits,phases.rows,good)
}
