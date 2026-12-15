import type { PoolClient } from "pg"
import { HttpError } from "../../../utils/httpError"

type DraftSource = {
  client_id: string
  commande_id?: number | null
  affaire_id?: number | null
  lignes?: ReadonlyArray<{ commande_ligne_id?: number | null }>
}

export function missingDeliverySource(): never {
  throw new HttpError(
    422, "DELIVERY_PREPAYMENT_LINE_SOURCE_REQUIRED",
    "Choisissez une affaire à livrer et la ligne de commande correspondante pour contrôler les conditions de paiement."
  )
}

/** Contrôle anticipé de la saisie manuelle. Les contrôles d’acompte et de stock restent transactionnels. */
export async function assertDeliveryDraftSources(tx: Pick<PoolClient, "query">, input: DraftSource): Promise<void> {
  const lines = input.lignes ?? []
  if (!lines.length && !input.commande_id && !input.affaire_id) missingDeliverySource()
  const ids = [...new Set(lines.map(line => {
    if (!line.commande_ligne_id) missingDeliverySource()
    return line.commande_ligne_id
  }))]
  const result = await tx.query<{ id: string }>(
    `SELECT DISTINCT line.id::text AS id
       FROM public.commande_ligne_affaire_allocation source
       JOIN public.commande_ligne line ON line.id = source.commande_ligne_id AND line.commande_id = source.commande_id
       JOIN public.commande_client command ON command.id = source.commande_id
       JOIN public.affaire affair ON affair.id = source.livraison_affaire_id
      WHERE command.client_id = $1 AND command.order_type <> 'INTERNE'
        AND affair.statut::text NOT IN ('ANNULE', 'ANNULEE', 'CANCELLED')
        AND source.qty_ordered > 0 AND COALESCE(source.article_ref_id, line.article_id) IS NOT NULL
        AND ($2::bigint IS NULL OR source.commande_id = $2::bigint)
        AND ($3::bigint IS NULL OR source.livraison_affaire_id = $3::bigint)
        AND (cardinality($4::bigint[]) = 0 OR line.id = ANY($4::bigint[]))`,
    [input.client_id, input.commande_id ?? null, input.affaire_id ?? null, ids]
  )
  const found = new Set(result.rows.map(row => row.id))
  if (!found.size || ids.some(id => !found.has(String(id)))) {
    throw new HttpError(422, "DELIVERY_ALLOCATION_SOURCE_MISMATCH",
      "Choisissez une ligne livrable du même client et vérifiez sa commande et son affaire.")
  }
}
