import { executionOwnerJoins } from "../../commande-client/repository/commande-client-execution.sql";
import { planningOwner } from "../../production/repository/machining-series.sql";
import { lineWorkScope } from "./piece-tracking-orders.sql";

export const trackingWorks = `
  SELECT DISTINCT ON (w.id) w.id::int AS id, w.numero AS number, o.parent_of_id::int AS "parentId",
    COALESCE(pt.code_piece,'') AS reference,
    COALESCE(NULLIF(w.technical_snapshot#>>'{version,plan_reference}',''),v.plan_reference) AS plan,
    COALESCE(NULLIF(w.technical_snapshot#>>'{version,indice_externe}',''),v.indice_externe_original,v.indice) AS index,
    COALESCE(NULLIF(w.technical_snapshot#>>'{piece,designation}',''),pt.designation,line.designation) AS designation,
    w.quantite_lancee::float8 AS quantity, w.quantite_bonne::float8 AS good, producer.id IS NOT NULL AS consolidated,
    w.statut AS status, w.priority IN ('CRITICAL','HIGH') AS urgent,
    COALESCE(w.technical_readiness='VALIDATED' AND (COALESCE(w.preparation_rules_version,0)<2 OR EXISTS (
      SELECT 1 FROM public.of_dossier_validations dv WHERE dv.of_id=w.id AND dv.invalidated_at IS NULL
    )),false) AS validated,
    (SELECT COALESCE(sum(r.qty_ok),0)::float8 FROM public.of_receipts r WHERE r.of_id=w.id) AS received
  FROM public.commande_ligne line
  JOIN public.commande_client cc ON cc.id=line.commande_id
  JOIN public.ordres_fabrication o ON ${lineWorkScope}
  ${executionOwnerJoins}
  JOIN public.ordres_fabrication w ON w.id=COALESCE(producer.id,o.id)
  LEFT JOIN public.pieces_techniques pt ON pt.id=w.piece_technique_id
  LEFT JOIN public.piece_technique_versions v ON v.id=w.piece_technique_version_id AND v.piece_technique_id=w.piece_technique_id
  WHERE line.id=$1 AND (share.source_of_id IS NULL OR producer.id IS NOT NULL)
  ORDER BY w.id,o.parent_of_id NULLS FIRST,o.id`;

export const trackingOperations = `
  SELECT op.id::text, op.phase::int, op.designation AS name, op.status,
    COALESCE(NULLIF(m.name,''),m.display_name,m.code) AS machine,
    COALESCE(m.status::text IN ('OUT_OF_SERVICE','IN_MAINTENANCE') OR NOT m.is_available OR hold.active
      OR incident.activity_code='BREAKDOWN',false) AS stopped,
    CASE WHEN m.status::text='OUT_OF_SERVICE' THEN 'OUT_OF_SERVICE'
         WHEN m.status::text='IN_MAINTENANCE' OR hold.active THEN 'MAINTENANCE'
         WHEN incident.activity_code='BREAKDOWN' THEN 'BREAKDOWN'
         WHEN NOT m.is_available THEN 'UNAVAILABLE'
         WHEN incident.activity_code IS NOT NULL THEN 'INCIDENT' END AS issue,
    COALESCE(ev.start_ts,CASE WHEN src.type_operation='SOUS_TRAITANCE' THEN task.committed_start END) AS start,
    COALESCE(ev.end_ts,CASE WHEN src.type_operation='SOUS_TRAITANCE' THEN task.committed_end END) AS "end",
    COALESCE(incoming.blanks,0)::float8 AS "transferredBlanks",
    COALESCE(q.good,0)::float8 AS good, COALESCE(q.pending,0)::float8 AS pending
  FROM public.of_operations op
  LEFT JOIN public.pieces_techniques_operations src ON src.id=op.source_piece_operation_id
  LEFT JOIN public.planning_tasks task ON task.operation_id=op.id
  LEFT JOIN LATERAL (
    SELECT e.start_ts,e.end_ts,COALESCE(e.machine_id,post.machine_id) AS machine_id
    FROM public.planning_events e LEFT JOIN public.postes post ON post.id=e.poste_id
    WHERE e.of_operation_id=${planningOwner("op")} AND e.archived_at IS NULL AND e.status<>'CANCELLED'
    ORDER BY e.start_ts,e.id LIMIT 1
  ) ev ON TRUE
  LEFT JOIN public.machines m ON m.id=COALESCE(ev.machine_id,op.machine_id)
  LEFT JOIN LATERAL (
    SELECT true AS active FROM public.production_maintenance_holds h
    WHERE h.machine_id=m.id AND h.resolved_at IS NULL LIMIT 1
  ) hold ON TRUE
  LEFT JOIN LATERAL (
    SELECT p.activity_code FROM public.production_pointages p
    WHERE p.status='RUNNING' AND p.operation_id=op.id AND (
      p.activity_code='BREAKDOWN' OR EXISTS (
        SELECT 1 FROM public.production_pointage_events event
        WHERE event.pointage_id=p.previous_segment_id AND event.event_type='INCIDENT'
      )
    )
    ORDER BY (p.activity_code='BREAKDOWN') DESC,p.start_ts DESC,p.id LIMIT 1
  ) incident ON TRUE
  LEFT JOIN public.production_operation_quantities q ON q.operation_id=op.id
  LEFT JOIN LATERAL (
    SELECT SUM(t.released_quantity) AS blanks
    FROM public.production_transfer_batches t
    JOIN public.of_operations src ON src.id=t.operation_id AND src.of_id=op.of_id
    WHERE t.successor_operation_id=op.id AND t.material_debit_id IS NOT NULL AND t.released_quantity>0
      AND src.status::text<>'CANCELLED' AND src.phase<op.phase
      AND (src.revision_id IS NULL OR src.revision_id=op.revision_id)
  ) incoming ON TRUE
  WHERE op.of_id=$1 AND op.status::text<>'CANCELLED'
    AND (op.revision_id IS NULL OR EXISTS (
      SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.of_id=op.of_id AND r.statut='ACTIVE'
    ))
  ORDER BY op.phase,op.id`;

// A receipt is history. The current lane must follow the live reservation
// after routing, transfer, partial withdrawal or release, never the first IN.
export const trackingStock = `
  SELECT lane.lane, CASE WHEN $3 THEN loc.code END AS location,
    CASE WHEN $3 THEN lot.lot_code END AS lot, CASE WHEN $3 THEN lot.id::text END AS "lotId",
    sum(s.qty_reserved-COALESCE(s.qty_consumed,0))::float8 AS quantity,
    COALESCE(lot.lot_status IN ('BLOQUE','EN_ATTENTE','QUARANTAINE'),false) AS held
  FROM public.stock_reservations s
  LEFT JOIN public.locations loc ON loc.id=s.location_id
  LEFT JOIN public.stock_lane_locations lane ON lane.location_id=loc.id
  LEFT JOIN public.lots lot ON lot.id=s.lot_id AND lot.article_id=s.article_id
  WHERE s.status='ACTIVE' AND (s.expires_at IS NULL OR s.expires_at>CURRENT_TIMESTAMP)
    AND s.qty_reserved>COALESCE(s.qty_consumed,0) AND s.material_need_id IS NULL
    AND (
      ($4 AND s.commande_ligne_id=$1 AND (
        s.source_type='COMMANDE_LIGNE'
        OR (s.source_type='BON_LIVRAISON_LIGNE' AND EXISTS (
          SELECT 1 FROM public.bon_livraison_ligne_allocations alloc
          JOIN public.bon_livraison_ligne bl_line ON bl_line.id=alloc.bon_livraison_ligne_id
          JOIN public.bon_livraison bl ON bl.id=bl_line.bon_livraison_id
          JOIN public.commande_ligne line ON line.id=s.commande_ligne_id
          JOIN public.commande_client customer_order ON customer_order.id=line.commande_id
          WHERE alloc.reservation_id=s.id AND bl_line.id=s.bon_livraison_ligne_id
            AND bl.client_id=customer_order.client_id AND bl.statut IN ('DRAFT','READY')
            AND alloc.article_id=s.article_id AND alloc.lot_id IS NOT DISTINCT FROM s.lot_id
            AND alloc.location_id=s.location_id AND alloc.quantite>COALESCE(alloc.qty_consumed,0)
            AND ((alloc.commande_ligne_affaire_allocation_id IS NULL AND bl_line.commande_ligne_id=line.id) OR EXISTS (
              SELECT 1 FROM public.commande_ligne_affaire_allocation source
              WHERE source.id=alloc.commande_ligne_affaire_allocation_id
                AND source.commande_id=line.commande_id AND source.commande_ligne_id=line.id
            ))
        ))
      ))
      OR ($2::bigint IS NOT NULL AND s.of_component_requirement_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.of_component_requirements req
        JOIN public.ordres_fabrication child ON child.id=req.component_of_id
        WHERE req.id=s.of_component_requirement_id AND child.id=$2 AND child.commande_ligne_id=$1
      ))
    )
  GROUP BY lane.lane,loc.code,lot.id,lot.lot_code,lot.lot_status
  ORDER BY lane.lane,loc.code,lot.lot_code`;
