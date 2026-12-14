import { packagingPolicySchema, type PackagingPolicy } from "../../stock/domain/finished-packaging"
import type { PoolClient } from "pg"
import type { ReceiptLaneDistribution } from "../domain/receipt-lane-distribution"
import { receiptLabelBatches, type PackagingTarget, type LabelBatch } from "../domain/receipt-packaging"
import { HttpError } from "../../../utils/httpError"

// The version frozen on the OF wins over any later PT change. A deliberate
// adoption for this particular phase is the only permitted override.
export function packagingForOfSql(alias: "o" | "fabrication" | "production") {
  return `COALESCE(
    (SELECT changes.settings->'packaging_policy' FROM public.of_operations op
      JOIN public.workshop_operation_settings changes ON changes.of_operation_id=op.id
      WHERE op.of_id=${alias}.id AND changes.settings ? 'packaging_policy'
        AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions rev
          WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'))
      ORDER BY op.phase DESC LIMIT 1),
    (SELECT step->'packaging_policy' FROM jsonb_array_elements(COALESCE(
         ${alias}.technical_snapshot#>'{preparation_evidence,operations}',${alias}.technical_snapshot->'operations','[]'::jsonb)) step
      WHERE step->>'type_operation'='EMBALLAGE' AND jsonb_typeof(step->'packaging_policy')='object'
      ORDER BY (step->>'phase')::int DESC LIMIT 1),
    ${alias}.technical_snapshot#>'{preparation_evidence,version,packaging_policy}',
    ${alias}.technical_snapshot#>'{version,packaging_policy}'
  )`
}

export function readPackagingPolicy(value: unknown): PackagingPolicy {
  if (value == null) return {mode:"GLOBAL",lotSize:null}
  const parsed = packagingPolicySchema.safeParse(value)
  if (!parsed.success) throw new HttpError(409,"WORKSHOP_PACKAGING_INVALID","Vérifiez la quantité par lot du dossier de fabrication.")
  return parsed.data
}

export async function planReceiptLabels(tx: Pick<PoolClient,"query">, input: {
  policy: unknown
  distribution: ReceiptLaneDistribution | null
  quantity: number
  manual?: LabelBatch[]
}) {
  const policy = readPackagingPolicy(input.policy)
  const targets: PackagingTarget[] = []
  for (const destination of input.distribution?.destinations ?? []) {
    const { lane, reservations } = destination
    let quantity = Number(destination.quantity)
    if (lane === "DELIVERY" && reservations.length) {
      const rows = await tx.query<{ id:string; affair:number|null }>(
        "SELECT id::text,livraison_affaire_id::int AS affair FROM public.stock_reservations WHERE id=ANY($1::uuid[]) ORDER BY id",
        [reservations.map(row => row.source_reservation_id ?? row.reservation_id)])
      const map = new Map(rows.rows.map(row => [row.id,row.affair]))
      for (const part of reservations) {
        const affair = map.get(part.source_reservation_id ?? part.reservation_id)
        if (!affair) continue
        targets.push({lane, quantity: Number(part.quantity), affaire_id: affair})
        quantity -= Number(part.quantity)
      }
    }
    if (quantity > 0) targets.push({lane,quantity})
  }
  if (!input.distribution) targets.push({lane:"FREE",quantity:input.quantity})
  if (policy.mode==="GLOBAL" && !input.manual?.length && targets.some(t => !Number.isSafeInteger(t.quantity))) {
    // Decimal stock units are not discrete bags. Keep the existing quantity label.
    return undefined
  }
  if (targets.reduce((n,t)=>n+t.quantity,0)!==input.quantity)
    throw new HttpError(409,"OF_RECEIPT_LABEL_DISTRIBUTION","La répartition a changé depuis la préparation. Actualisez les pistes.")
  return receiptLabelBatches(policy,targets,input.manual)
}
