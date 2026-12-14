import type { PoolClient } from "pg"
import { HttpError } from "../../../utils/httpError"

type Workstation = { poste_id: string | null; machine_id: string | null }

function changed(): never {
  throw new HttpError(409, "OPERATION_RESOURCE_CHANGED", "L’affectation du poste a changé. Rechargez le dossier et vérifiez le planning.")
}

/** The operation is locked by the execution transaction, never inferred from the tablet's previous machine. */
export async function resolveExecutionWorkstation(
  tx: Pick<PoolClient, "query">,
  operation: Workstation | null,
  machineId: string | null,
  requested?: string | null,
): Promise<string | null> {
  if (!operation) return requested ?? null
  const assigned = operation.poste_id ?? null
  if (requested && requested !== assigned) changed()
  if (machineId || operation.machine_id) {
    if (assigned && machineId !== operation.machine_id) changed()
    if (requested && !machineId) changed()
    return requested ?? null
  }
  if (!assigned) return null
  const { rows } = await tx.query(
    `SELECT id FROM public.postes
       WHERE id=$1::uuid AND is_active AND archived_at IS NULL AND machine_id IS NULL
       FOR SHARE`,
    [assigned]
  )
  if (!rows.length) changed()
  return assigned
}

export async function assertManualWorkstationUnchanged(
  tx: Pick<PoolClient, "query">, operationId: string, posteId: string, machineId: string | null,
) {
  const { rows } = await tx.query<Workstation>(
    "SELECT poste_id::text, machine_id::text FROM public.of_operations WHERE id=$1::uuid FOR UPDATE",
    [operationId],
  )
  if (!rows[0]) changed()
  await resolveExecutionWorkstation(tx, rows[0], machineId, posteId)
}
