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
    (SELECT step->'packaging_policy' FROM jsonb_array_elements(CASE
         WHEN jsonb_typeof(${alias}.technical_snapshot#>'{preparation_evidence,operations}')='array'
           THEN ${alias}.technical_snapshot#>'{preparation_evidence,operations}'
         WHEN jsonb_typeof(${alias}.technical_snapshot->'operations')='array'
           THEN ${alias}.technical_snapshot->'operations'
         ELSE '[]'::jsonb END) step
      WHERE step->>'type_operation'='EMBALLAGE' AND jsonb_typeof(step->'packaging_policy')='object'
      ORDER BY CASE WHEN step->>'phase' ~ '^[0-9]{1,9}$' THEN (step->>'phase')::int END DESC NULLS LAST LIMIT 1),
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

/** The receipt remains isolated. A bag size never represents availability,
 * a sales allocation or an instruction to move the lot into a stock lane. */
export function quarantineBatches(value: unknown, quantity: number, _legacyBatches?: LabelBatch[]): LabelBatch[] {
  // Historical callers may have supplied commercial batches. The frozen policy alone applies to a hold.
  const policy = packagingPolicySchema.safeParse(value)
  // Older files and non-discrete units retain a single label with the exact total.
  // Never block a physical isolation because an old packaging policy is unusable.
  const size = !policy.success || policy.data.mode === "GLOBAL" ? quantity
    : policy.data.mode === "UNIT" ? 1 : policy.data.lotSize
  if (!policy.success || !Number.isSafeInteger(quantity) || Math.floor(quantity / size) > 1_000_000)
    return [{ pieces:quantity, copies:1, lane:null }]
  return receiptLabelBatches(policy.data, [{lane:"FREE",quantity}]).map(({pieces,copies}) => ({pieces,copies,lane:null}))
}
