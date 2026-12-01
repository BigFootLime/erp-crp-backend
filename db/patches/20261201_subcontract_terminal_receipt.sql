-- A terminal subcontract operation can complete from its posted OF receipt and physical stock routes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='120s';
DO $preflight$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='guard_subcontract_completion_1273'
      AND p.pronargs=0 AND md5(replace(p.prosrc,E'\r','')) IN('28cdd52fec5aae7cd2297cc4ed5373f6','9d9de2e568be5a82f44dd933faa9d965')) THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
END $preflight$;
CREATE OR REPLACE FUNCTION public.subcontract_finished_receipt_stock_quantity(p_operation_id uuid)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $stock$
  WITH terminal AS (
    SELECT op.id,op.of_id FROM public.of_operations op
    WHERE op.id=p_operation_id AND op.status::text NOT IN('CANCELLED','BLOCKED')
      AND (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'))
      AND NOT EXISTS (
        SELECT 1 FROM public.of_operations next WHERE next.of_id=op.of_id AND next.status::text<>'CANCELLED'
          AND (next.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions rev WHERE rev.id=next.revision_id AND rev.statut='ACTIVE'))
          AND ((next.phase,next.id)>(op.phase,op.id) OR EXISTS(SELECT 1 FROM public.planning_operation_dependencies dep
            WHERE dep.predecessor_id='op:'||op.id::text AND dep.successor_id='op:'||next.id::text))
      )
  ), accounted AS (
    SELECT origin.id,origin.quantity,count(*) AS records,count(DISTINCT receipt.id) AS receipts,
      sum(COALESCE((e.details->'originQuantities'->>origin.id::text)::numeric,origin.quantity)) AS accounted_quantity
    FROM terminal JOIN public.subcontract_work_packages package ON package.of_operation_id=terminal.id
    JOIN public.reception_subcontract_origins origin ON origin.package_id=package.id
    JOIN public.reception_processing_events e ON e.receipt_line_id=origin.receipt_line_id
      AND e.event_type='SUBCONTRACT_FINISHED_STOCK' AND e.details->>'operationId'=terminal.id::text
      AND (e.details->'originIds') ? origin.id::text
    JOIN public.of_receipts receipt ON receipt.id=(e.details->>'productionReceiptId')::uuid
      AND receipt.of_id=terminal.of_id AND receipt.quality_status='LIBERE'
    JOIN public.stock_movements m ON m.id=receipt.stock_movement_id AND m.status='POSTED'
      AND m.source_document_type='OF' AND m.source_document_id=terminal.of_id::text AND m.movement_type='IN' AND m.qty=receipt.qty_ok
    JOIN public.articles article ON article.id=m.article_id AND article.article_category='fabrique'
    WHERE receipt.qty_ok=(SELECT sum(COALESCE((e.details->'originQuantities'->>r.id::text)::numeric,r.quantity)) FROM public.reception_subcontract_origins r
      WHERE r.receipt_line_id=origin.receipt_line_id AND (e.details->'originIds') ? r.id::text)
      AND receipt.qty_ok=(SELECT sum(route.quantity) FROM public.production_receipt_lane_routes route WHERE route.receipt_id=receipt.id)
      AND COALESCE((e.details->'originQuantities'->>origin.id::text)::numeric,origin.quantity)>0
    GROUP BY origin.id,origin.quantity
  ) SELECT COALESCE(sum(quantity) FILTER(WHERE records=receipts AND quantity=accounted_quantity),0) FROM accounted;
$stock$;

CREATE OR REPLACE FUNCTION public.guard_subcontract_completion_1273() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_IMMUTABLE' USING ERRCODE='55000'; END IF;
  IF EXISTS(SELECT 1 FROM public.production_quantity_declarations WHERE operation_id=NEW.operation_id) THEN
    RAISE EXCEPTION 'SUBCONTRACT_LOCAL_OUTPUT_EXISTS' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id
    WHERE op.id=NEW.operation_id AND o.quantite_lancee>=NEW.qty_good AND op.status::text NOT IN('CANCELLED','BLOCKED')
      AND o.statut::text NOT IN('ANNULE','CLOTURE')
      AND(op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb)) frozen
        WHERE frozen->>'phase'=op.phase::text AND frozen->>'type_operation'='SOUS_TRAITANCE')
      AND (WITH route AS (
        SELECT p.id,lag(p.id) OVER(ORDER BY p.phase,p.id) AS previous FROM public.of_operations p
        WHERE p.of_id=o.id AND p.status::text<>'CANCELLED'
          AND(p.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=p.revision_id AND r.statut='ACTIVE'))
      ), edges AS (
        SELECT substring(d.predecessor_id from 4)::uuid AS id FROM public.planning_operation_dependencies d
          WHERE d.successor_id='op:'||op.id::text AND d.predecessor_id LIKE 'op:%'
        UNION SELECT previous FROM route WHERE id=op.id AND previous IS NOT NULL AND NOT EXISTS(
          SELECT 1 FROM public.planning_operation_dependencies d WHERE d.successor_id='op:'||op.id::text AND d.predecessor_id LIKE 'op:%')
      ) SELECT COALESCE(bool_and(p.status::text='DONE'),true)
        AND LEAST(o.quantite_lancee,COALESCE(min(COALESCE(q.good,0)),o.quantite_lancee))=NEW.qty_good
        FROM edges e JOIN public.of_operations p ON p.id=e.id LEFT JOIN public.production_operation_quantities q ON q.operation_id=p.id)
  ) THEN RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_OPERATION_INVALID' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS(
    WITH packages AS(
      SELECT p.id,p.status,p.unit,
        COALESCE(sum(e.qty) FILTER(WHERE e.event_type='ISSUE'),0) AS issued,
        COALESCE(sum(e.qty) FILTER(WHERE e.event_type='RETURN'),0) AS returned
      FROM public.subcontract_work_packages p LEFT JOIN public.subcontract_work_package_ledger e ON e.package_id=p.id
      WHERE p.of_operation_id=NEW.operation_id GROUP BY p.id
    ) SELECT 1 FROM packages HAVING count(*) FILTER(WHERE status='CLOSED')>0
      AND bool_and(status='CLOSED' OR(status='CANCELLED' AND issued=0 AND returned=0))
      AND bool_and(issued=returned) AND sum(issued)=NEW.qty_good AND bool_and(upper(trim(unit))='U')
  ) OR NEW.qty_good<>(SELECT COALESCE(sum(origin.quantity),0) FROM public.reception_subcontract_origins origin
      JOIN public.subcontract_work_packages p ON p.id=origin.package_id WHERE p.of_operation_id=NEW.operation_id)
    OR NOT EXISTS (
      SELECT 1 FROM (
        SELECT COALESCE(sum(b.released_quantity),0) AS transferred FROM public.production_transfer_batches b
        JOIN public.reception_subcontract_origins origin ON origin.id=b.subcontract_origin_id
        JOIN public.subcontract_work_packages p ON p.id=origin.package_id
        WHERE p.of_operation_id=NEW.operation_id AND b.operation_id=NEW.operation_id
      ) movement WHERE movement.transferred=NEW.qty_good
        OR (movement.transferred=0 AND public.subcontract_finished_receipt_stock_quantity(NEW.operation_id)=NEW.qty_good)
    ) THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_CUSTODY_INVALID' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
COMMIT;
