import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { formatCumpDecimal, parseCumpDecimal } from "../../stock/domain/cump-decimal";
import { reserveProducedDeliveryDemands } from "./receipt-delivery-reservations.repository";
import { lockShortfallTarget, shortfallSchemaAvailable } from "./production-shortfall.repository";

export type ReleasedShortfallOutput = {
  of_id: number; article_id: string; location_id: string; stock_level_id: string; stock_batch_id: string;
  lot_id: string; movement_id: string; qty_ok: number; release_offset?: string;
  actor_user_id: number; quality_gate_already_held: boolean;
};

export async function reserveReleasedShortfall(tx: Pick<PoolClient, "query">, args: ReleasedShortfallOutput) {
  if (!await shortfallSchemaAvailable(tx)) return null;
  await lockShortfallTarget(tx, args.of_id);
  const links = (await tx.query<{
    id: string; line: number; affair: number; remaining: string; eligible: boolean;
  }>(`
    SELECT a.id::text,d.commande_ligne_id::int AS line,d.livraison_affaire_id::int AS affair,
      greatest(0,a.quantity-COALESCE((SELECT sum(k.quantity)
        FROM public.production_shortfall_receipt_credits k WHERE k.assignment_id=a.id),0))::text AS remaining,
      (l.article_id=$2::uuid AND t.article_id=$2::uuid AND t.piece_technique_version_id=source.piece_technique_version_id
        AND source.article_id=$2::uuid AND COALESCE(d.article_ref_id,l.article_id)=$2::uuid
        AND source.commande_ligne_id=l.id AND t.piece_technique_id=source.piece_technique_id
        AND (t.client_id IS NULL OR t.client_id=customer.client_id)
        AND COALESCE((SELECT history.nouveau_statut::text FROM public.commande_historique history
          WHERE history.commande_id=customer.id ORDER BY history.date_action DESC,history.id DESC LIMIT 1),'BROUILLON')
          NOT IN ('ANNULE','ANNULEE','CANCELLED')
        AND source.affaire_id IN (d.livraison_affaire_id,d.production_affaire_id)
        AND f.statut::text NOT IN ('ANNULE','ANNULEE','CANCELLED')
        AND t.statut::text NOT IN ('ANNULE','CLOTURE')
        AND (a.mode='TRANSFER' OR (t.commande_ligne_id=l.id AND t.affaire_id IN (d.livraison_affaire_id,d.production_affaire_id)))) AS eligible
    FROM public.production_shortfall_assignments a
    JOIN public.ordres_fabrication t ON t.id=a.target_of_id
    JOIN public.ordres_fabrication source ON source.id=a.demand_of_id
    JOIN public.commande_ligne_affaire_allocation d ON d.id=a.allocation_id
    JOIN public.commande_ligne l ON l.id=d.commande_ligne_id
    JOIN public.commande_client customer ON customer.id=l.commande_id AND customer.id=source.commande_id
    JOIN public.affaire f ON f.id=d.livraison_affaire_id
    WHERE a.target_of_id=$1
    ORDER BY d.commande_ligne_id,d.id,a.created_at,a.id`, [args.of_id,args.article_id])).rows;
  if (!links.length) return null;
  const result = { matched: true as const, reservation_id: null as string | null, reservation_ids: [] as string[], qty_reserved: 0 };
  const offset = args.release_offset ?? "0";
  const evidence = (await tx.query<{ replayed: boolean; physical_remaining: string }>(`
    SELECT EXISTS (SELECT 1 FROM public.production_shortfall_receipt_credits k
      WHERE k.movement_id=m.id AND k.release_offset=$4::numeric) AS replayed,
      (lines.quantity-COALESCE((SELECT sum(k.quantity) FROM public.production_shortfall_receipt_credits k
        WHERE k.movement_id=m.id AND k.lot_id=$3::uuid),0))::text AS physical_remaining
    FROM public.stock_movements m
    JOIN LATERAL (SELECT sum(ml.qty) AS quantity FROM public.stock_movement_lines ml
      WHERE ml.movement_id=m.id AND ml.lot_id=$3::uuid) lines ON lines.quantity>0
    WHERE m.id=$1::uuid AND m.source_document_type='OF' AND m.source_document_id=$2::bigint::text
      AND m.status='POSTED' AND m.movement_type='IN'`,
    [args.movement_id,args.of_id,args.lot_id,offset])).rows[0];
  if (!evidence)
    throw new HttpError(409,"SHORTFALL_RECEIPT_SOURCE","La réception ne correspond pas à l’OF de reprise.");
  if (evidence.replayed) return result;
  const released = parseCumpDecimal(String(args.qty_ok));
  const physical = parseCumpDecimal(evidence.physical_remaining);
  const available = released<physical ? released : physical;
  let quantityLeft = available;
  for (const link of links) {
    if (quantityLeft<=0n) break;
    const pending = parseCumpDecimal(link.remaining);
    if (!link.eligible || pending<=0n) continue;
    const maximum = pending<quantityLeft ? pending : quantityLeft;
    const reserved = await reserveProducedDeliveryDemands(tx,{
      ...args, commande_ligne_id:link.line, livraison_affaire_id:link.affair,
      qty_ok:Number(formatCumpDecimal(maximum)), reservation_reason:"Réception affectée au reliquat de l’affaire",
    });
    if (!reserved) continue;
    if (reserved.reservation_ids.length!==1)
      throw new HttpError(409,"SHORTFALL_RECEIPT_ALLOCATION","Vérifiez l’affectation exacte de l’affaire avant la libération.");
    await tx.query(`INSERT INTO public.production_shortfall_receipt_credits
      (assignment_id,movement_id,release_offset,reservation_id,lot_id,quantity,created_by)
      VALUES($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,$6,$7)`,
    [link.id,args.movement_id,offset,reserved.reservation_id,args.lot_id,reserved.qty_reserved,args.actor_user_id]);
    quantityLeft-=parseCumpDecimal(String(reserved.qty_reserved));
    result.reservation_id??=reserved.reservation_id;
    result.reservation_ids.push(reserved.reservation_id);
  }
  result.qty_reserved=Number(formatCumpDecimal(available-quantityLeft));
  return result;
}
