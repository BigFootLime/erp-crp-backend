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


// Les quantités des brouillons n’ont pas encore forcément de lot. Les sommer depuis les
// lignes du BL évite de compter deux fois une ligne répartie entre plusieurs lots.
export const draftLineTotalsSql = `
  SELECT cl.quantite AS ordered, cl.unite AS unit,
    COALESCE(sum(l.quantite) FILTER (WHERE bl.statut IN ('DRAFT','READY')),0) AS pending,
    COALESCE(sum(l.quantite) FILTER (WHERE bl.statut IN ('SHIPPED','DELIVERED')),0) AS shipped
  FROM public.commande_ligne cl
  LEFT JOIN public.bon_livraison_ligne l ON l.commande_ligne_id=cl.id
    AND l.id IS DISTINCT FROM scope.replaced_id
  LEFT JOIN public.bon_livraison bl ON bl.id=l.bon_livraison_id
  WHERE cl.id=scope.commande_ligne_id
  GROUP BY cl.id,cl.quantite`

export async function assertDeliveryDraftQuantities(
  tx: Pick<PoolClient, "query">,
  lines: ReadonlyArray<{ commande_ligne_id?: number | null; quantite: number }>,
  replacedId?: string,
) {
  const sources = lines.filter(item => item.commande_ligne_id != null)
  if (!sources.length) return
  // Même ordre de verrouillage pour deux magasiniers. La seconde lecture voit le premier BL validé.
  const ids = [...new Set(sources.map(item => item.commande_ligne_id))]
  const locked = await tx.query(
    "SELECT id FROM public.commande_ligne WHERE id=ANY($1::bigint[]) ORDER BY id FOR NO KEY UPDATE", [ids],
  )
  if (locked.rows.length !== ids.length) missingDeliverySource()
  const check = await tx.query<{ remaining: string; proposed: string; line: number; unit: string | null }>(
    `WITH scope AS (
       SELECT commande_ligne_id,$2::uuid AS replaced_id, sum(quantite::numeric(18,3)) AS proposed,
              min(position)::int AS line
       FROM jsonb_to_recordset($1::jsonb) AS req(commande_ligne_id bigint, quantite numeric, position int)
       GROUP BY commande_ligne_id
     )
     SELECT scope.line, t.unit, scope.proposed::text,
            GREATEST(t.ordered-t.shipped-t.pending,0)::text AS remaining
       FROM scope CROSS JOIN LATERAL (${draftLineTotalsSql}) t
      WHERE scope.proposed > t.ordered-t.shipped-t.pending
      ORDER BY scope.line LIMIT 1`,
    [JSON.stringify(sources.map(({ commande_ligne_id, quantite }, index) => ({ commande_ligne_id, quantite, position: index + 1 }))), replacedId ?? null],
  )
  const excess = check.rows[0]
  if (excess) throw new HttpError(409, "DELIVERY_QUANTITY_EXCEEDS_REMAINDER",
    `Ligne ${excess.line}. Il reste ${Number(excess.remaining).toLocaleString("fr-FR")} ${excess.unit?.trim() || "u"} à préparer. Vérifiez les BL en cours.`,
    { remaining: Number(excess.remaining), proposed: Number(excess.proposed), line: excess.line })
}
