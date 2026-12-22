import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { checkOrderPlans, readAllowances, type Position } from "../../commande-client/domain/plan-allocation";

type DeliveryReuse = {
  lineId: number;
  targetVersion: string;
  sourceVersion: string | null;
  articleId: string;
  batchId: string;
  scope: string;
  lotId: string;
  quantity: number;
  reservationIds: string[];
};

// Called after the physical hold and before the OF is reduced, in the same
// transaction. Receipt reservations can split by affair or extend an existing
// reservation. A free-text approval is never an agreement on a client plan.
export async function linkDeliveryReuse(tx: PoolClient, input: DeliveryReuse) {
  const { lineId, targetVersion, sourceVersion, articleId, batchId, lotId, quantity } = input;
  const line = (await tx.query<{
    order_id: number; target: string | null; governed: boolean; compatible: boolean; same_demand: boolean;
  }>(`SELECT cl.commande_id::int AS order_id, cl.piece_technique_version_id AS target,
      (EXISTS (SELECT FROM public.piece_technique_versions v
         WHERE v.piece_technique_id=COALESCE(cl.piece_technique_id,a.piece_technique_id)
           AND v.client_plan_import AND v.statut IN ('APPLICABLE','OBSOLETE'))
       OR EXISTS (SELECT FROM public.plan_reviews r WHERE r.target_id=cl.piece_technique_version_id)) AS governed,
      EXISTS (SELECT FROM public.v_technical_stock_compatibility_832 c
         WHERE c.stock_version_id=$2 AND c.target_version_id=cl.piece_technique_version_id) AS compatible,
      EXISTS (SELECT FROM public.v_technical_stock_compatibility_832 c
         WHERE c.stock_version_id=$3 AND c.target_version_id=cl.piece_technique_version_id) AS same_demand
    FROM public.commande_ligne cl JOIN public.articles a ON a.id=$4
    WHERE cl.id=$1 AND (cl.article_id IS NULL OR cl.article_id=a.id)
    FOR UPDATE OF cl`, [lineId, sourceVersion, targetVersion, articleId])).rows[0];
  if (!line) throw new HttpError(409, "STOCK_DEMAND_CHANGED", "La ligne de commande a changé.");
  if (!line.governed) return;
  if (!line.target || !line.same_demand)
    throw new HttpError(409, "PLAN_ON_HOLD", "Vérifiez le plan de la commande et celui de l’OF avant la réservation.");
  if (!line.compatible) {
    const ids = [...new Set(input.reservationIds)];
    const lot: Position = { article_id: articleId, lot_id: lotId, stock_batch_id: batchId,
      stock_scope: input.scope === "OLD" ? "OLD" : "NEW", qty_available: quantity, compatible_version_ids: [] };
    // Same agreement locks and order / lot / global limits as order allocation.
    await readAllowances(tx, line.order_id, [lot], true);
    const holds = (await tx.query<{ id: string; agreement: string | null; amount: number }>(
      `SELECT r.id, p.agreement_id AS agreement, r.qty_reserved::float8 AS amount
       FROM public.stock_reservations r
       LEFT JOIN public.plan_reservations p ON p.reservation_id=r.id
       WHERE r.id=ANY($1::uuid[]) AND r.commande_ligne_id=$2 AND r.article_id=$3
         AND r.stock_batch_id=$4 AND r.lot_id=$5 AND r.status='ACTIVE'
         AND (p.reservation_id IS NULL OR (p.order_id=$6 AND p.lot_id=r.lot_id))
       ORDER BY r.id FOR UPDATE OF r`,
      [ids, lineId, articleId, batchId, lotId, line.order_id])).rows;
    if (!ids.length || holds.length !== ids.length)
      throw new HttpError(409, "STOCK_DEMAND_CHANGED", "La réservation a changé. Actualisez le stock.");
    let left = quantity;
    for (const hold of holds) {
      // An existing link is already counted, including any increment, by plan_usage.
      const cost = hold.agreement ? 0 : hold.amount;
      const grant = lot.allowances?.find(a => a.target_id === line.target &&
        (!hold.agreement || a.id === hold.agreement) && a.order_left >= cost && a.lot_left >= cost);
      if (!grant || cost > left + 1e-9)
        throw new HttpError(409, "PLAN_LIMIT",
          "Aucun accord client actif ne couvre ce lot et cette quantité. Vérifiez le bilan du plan et les plafonds de dérogation.");
      if (!hold.agreement) {
        await tx.query(`INSERT INTO public.plan_reservations(reservation_id,agreement_id,order_id,lot_id)
            VALUES($1,$2,$3,$4)`, [hold.id, grant.id, line.order_id, lotId]);
        left -= cost;
        grant.order_left -= cost;
        grant.lot_left -= cost;
      }
    }
  }
  await checkOrderPlans(tx, line.order_id);
}
