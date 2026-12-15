import type { PoolClient } from "pg";

// Read only the header of the block produced by composeCommandeCommentaire.
// Customer instructions can themselves contain the word "Priorite".
const priorityFromOrder = `CASE upper((regexp_match(
  (regexp_match(c.commentaire, '\\[Commande operations\\](.*?)\\[/Commande operations\\]'))[1],
  '^[[:space:]]*Priorite:[ \\t]*(CRITIQUE|HAUTE|NORMALE)[ \\t]*(?:\\r?\\n|$)', 'i'))[1])
  WHEN 'CRITIQUE' THEN 'CRITICAL'
  WHEN 'HAUTE' THEN 'HIGH'
  ELSE 'NORMAL' END::of_priority`;

export function generatedPrioritySql(orderId: "$4" | "$6") {
  return `COALESCE((SELECT ${priorityFromOrder} FROM public.commande_client c
                     WHERE c.id=${orderId}::bigint),'NORMAL'::of_priority)`;
}

export type InheritedPriorityChange = { id: number; old_priority: string; new_priority: string };

/**
 * The caller already holds the customer order lock. Lock candidates in id order,
 * then take a fresh snapshot of production evidence. An operator can have started
 * work or taken priority ownership while the commercial edit waited for its lock.
 * A reservation is deliberately not evidence of work. Never touch planning_events.
 */
export async function syncOrderWorkshopPriorityTx(
  tx: Pick<PoolClient, "query">, orderId: number, actorUserId: number | null,
): Promise<InheritedPriorityChange[]> {
  const locked = await tx.query<{ id: number }>(`
    WITH own AS (
      SELECT o.id FROM public.ordres_fabrication o
      LEFT JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
      WHERE (o.commande_id=$1 OR (o.commande_id IS NULL AND l.commande_id=$1)) AND o.statut<>'ANNULE'
    )
    SELECT o.id::int FROM public.ordres_fabrication o
    WHERE o.statut IN ('BROUILLON','PLANIFIE') AND o.id IN (
      SELECT id FROM own
      UNION SELECT b.producer_of_id FROM public.production_consolidation_allocations a
      JOIN public.production_consolidations b ON b.id=a.consolidation_id AND b.state='ACTIVE'
      WHERE a.state='ACTIVE' AND a.quantity>0 AND a.source_of_id IN (SELECT id FROM own)
    ) ORDER BY o.id FOR UPDATE OF o`, [orderId]);
  if (!locked.rows.length) return [];

  const changed = await tx.query<InheritedPriorityChange>(`
    WITH eligible AS (
      SELECT o.id, o.priority, COALESCE(o.commande_id,l.commande_id) AS order_id
      FROM public.ordres_fabrication o
      LEFT JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
      LEFT JOIN public.of_generation_batches b ON b.id=o.generation_batch_id
      WHERE o.id=ANY($1::bigint[]) AND o.statut IN ('BROUILLON','PLANIFIE')
        AND o.date_lancement_reelle IS NULL AND o.date_fin_reelle IS NULL
        AND COALESCE(o.quantite_bonne,0)=0 AND COALESCE(o.quantite_rebut,0)=0
        AND NOT EXISTS(SELECT 1 FROM public.of_operations op WHERE op.of_id=o.id
           AND (op.status IN ('RUNNING','DONE') OR op.started_at IS NOT NULL OR op.ended_at IS NOT NULL
              OR COALESCE(op.temps_total_real,0)>0
              OR EXISTS(SELECT 1 FROM public.of_time_logs t WHERE t.of_operation_id=op.id)))
        AND NOT EXISTS(SELECT 1 FROM public.production_pointages p WHERE p.of_id=o.id)
        AND NOT EXISTS(SELECT 1 FROM public.production_quantity_declarations d WHERE d.of_id=o.id)
        AND NOT EXISTS(SELECT 1 FROM public.of_material_consumptions m WHERE m.of_id=o.id)
        AND (o.priority_origin='ORDER' OR (o.priority_origin IS NULL AND o.priority='NORMAL'
           AND b.source_type IS DISTINCT FROM 'MANUAL'
           AND NOT EXISTS(SELECT 1 FROM public.erp_audit_logs log
             WHERE log.entity_type='ordres_fabrication' AND log.entity_id=o.id::text
               AND (log.action='production.of.create' OR
                    (log.action='production.of.update' AND log.details->'patch' ? 'priority')))))
    ), requested AS (
      SELECT e.id, ${priorityFromOrder} AS priority FROM eligible e
      JOIN public.commande_client c ON c.id=e.order_id
      WHERE e.order_id=$2 OR EXISTS(SELECT 1 FROM public.production_consolidations b
           WHERE b.producer_of_id=e.id AND b.state='ACTIVE')
    ), targets AS (
      SELECT id,priority FROM requested
      UNION ALL
      SELECT e.id, COALESCE(r.priority,s.priority)
      FROM eligible e JOIN public.production_consolidations b ON b.producer_of_id=e.id AND b.state='ACTIVE'
      JOIN public.production_consolidation_allocations a ON a.consolidation_id=b.id AND a.state='ACTIVE' AND a.quantity>0
      JOIN public.ordres_fabrication s ON s.id=a.source_of_id AND s.statut<>'ANNULE'
      LEFT JOIN requested r ON r.id=s.id
    ), highest AS (
      SELECT id,max(priority) AS priority FROM targets GROUP BY id
    )
    UPDATE public.ordres_fabrication o SET priority=h.priority,priority_origin='ORDER',
      updated_at=now(),updated_by=COALESCE($3,o.updated_by)
    FROM highest h JOIN eligible e ON e.id=h.id WHERE o.id=h.id AND e.priority IS DISTINCT FROM h.priority
    RETURNING o.id::int,e.priority::text AS old_priority,o.priority::text AS new_priority
  `, [locked.rows.map((row) => row.id),orderId,actorUserId]);
  return changed.rows;
}
