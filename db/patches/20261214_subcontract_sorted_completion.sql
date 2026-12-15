-- A sorted return closes custody for all units. Only the released part counts as
-- output. This function accepts a separate, posted quarantine movement for each
-- difference. A held unit is never converted into scrap or into usable output.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

CREATE OR REPLACE FUNCTION public.subcontract_sorted_isolation(target uuid, accepted numeric, proof jsonb)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $sorted$
  WITH origins AS (
    SELECT r.id,r.receipt_line_id,r.issue_event_id,r.quantity,r.package_id,
      op.of_id,l.lot_id,upper(trim(p.unit)) AS unit
    FROM public.subcontract_work_packages p
    JOIN public.of_operations op ON op.id=p.of_operation_id
    JOIN public.reception_subcontract_origins r ON r.package_id=p.id
    JOIN public.reception_fournisseur_lignes l ON l.id=r.receipt_line_id
    JOIN public.subcontract_work_package_ledger issue
      ON issue.id=r.issue_event_id AND issue.package_id=p.id AND issue.event_type='ISSUE'
    JOIN public.subcontract_work_package_ledger receipt
      ON receipt.id=r.return_event_id AND receipt.package_id=p.id AND receipt.event_type='RETURN' AND receipt.lot_id=l.lot_id
    WHERE p.of_operation_id=target AND p.status='CLOSED'
  ), isolation AS (
    SELECT origin.id,m.id AS movement_id,ml.qty-COALESCE(concession.accepted,0) AS held
    FROM origins origin
    JOIN public.reception_processing_events e ON e.receipt_line_id=origin.receipt_line_id
      AND e.event_type='SUBCONTRACT_QUARANTINE_STOCK' AND e.details->>'originId'=origin.id::text
      AND e.details->>'sourceIssueId'=origin.issue_event_id::text AND e.details->>'sourceLotId'=origin.lot_id::text
      AND e.details->>'disposition' IN ('SUPPLIER_NC','AS_IS') AND e.details->>'destination'='QUARANTINE'
    JOIN public.lots segregated ON segregated.id::text=e.details->>'lotId'
      AND segregated.lot_status='QUARANTAINE' AND segregated.id<>origin.lot_id
    JOIN public.stock_movements m ON m.source_document_id=origin.receipt_line_id::text
      AND m.id::text=e.details->>'movementId' AND m.status='POSTED'
      AND m.movement_type='IN' AND m.reason_code='SUBCONTRACT_QUARANTINE'
    JOIN public.stock_movement_lines ml ON ml.movement_id=m.id AND ml.lot_id=segregated.id
      AND ml.qty>0 AND ml.qty<=origin.quantity AND ml.qty=m.qty AND upper(trim(ml.unite))=origin.unit
      AND e.details->'quantityIsolated'=to_jsonb(ml.qty) AND e.details->'quantity'=to_jsonb(ml.qty)
      AND e.details->'quantityGood'=to_jsonb(origin.quantity-ml.qty)
    JOIN public.emplacements place ON place.id=ml.dst_emplacement_id
      AND place.location_type='QUARANTINE' AND place.location_id::text=e.details->>'quarantineLocationId'
    LEFT JOIN LATERAL (
      SELECT sum(spent.qty) AS accepted FROM public.reception_processing_events approval
      JOIN public.stock_movements spent ON spent.id::text=approval.details->>'quarantineOutboundMovementId'
        AND spent.status='POSTED' AND spent.movement_type='OUT'
        AND spent.reason_code='SUBCONTRACT_CUSTOMER_CONCESSION' AND EXISTS(SELECT 1 FROM public.stock_movement_lines spent_line
          WHERE spent_line.movement_id=spent.id AND spent_line.lot_id=segregated.id AND spent_line.qty=spent.qty)
        AND spent.source_document_id=e.details->>'nonConformityId'
        AND approval.details->'quantity'=to_jsonb(spent.qty)
      WHERE approval.receipt_line_id=e.receipt_line_id AND approval.event_type='SUBCONTRACT_CUSTOMER_RELEASE'
        AND approval.details->>'originId'=origin.id::text
        AND approval.details->>'quarantineLotId'=segregated.id::text
        AND NOT EXISTS (SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=spent.id AND rev.status='POSTED')
    ) concession ON true
    WHERE NOT EXISTS (SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=m.id AND rev.status='POSTED')
      AND (e.details->>'disposition'='AS_IS' AND e.details->>'nonConformityId' IS NULL OR
        e.details->>'disposition'='SUPPLIER_NC' AND EXISTS (
          SELECT 1 FROM public.non_conformity nc WHERE nc.id::text=e.details->>'nonConformityId'
            AND nc.lot_id=segregated.id AND nc.of_operation_id=target AND nc.of_id=origin.of_id
            AND nc.reception_ligne_id=origin.receipt_line_id AND nc.qty=ml.qty AND upper(trim(nc.unite))=origin.unit))
      AND EXISTS (
        SELECT 1 FROM public.reception_processing_events verified
        WHERE verified.receipt_line_id=origin.receipt_line_id AND verified.event_type='SUBCONTRACT_RETURN_VERIFIED'
          AND verified.details->>'movementId'=m.id::text AND verified.details->>'sourceIssueId'=origin.issue_event_id::text
          AND verified.details->>'verdict'='NON_CONFORME' AND verified.details->>'proofStatus' IN ('VERIFIED','NOT_APPLICABLE')
          AND verified.details->>'disposition'=e.details->>'disposition'
          AND verified.details->>'nonConformityId' IS NOT DISTINCT FROM e.details->>'nonConformityId'
          AND verified.details->'quantityGood'=e.details->'quantityGood'
          AND verified.details->'quantityIsolated'=e.details->'quantityIsolated'
          AND (ml.qty=origin.quantity OR verified.details->'goodAppearanceConfirmed'='true'::jsonb)
          AND NULLIF(trim(verified.details->>'comment'),'') IS NOT NULL)
  ), physical AS (
    SELECT o.*,i.movement_id,COALESCE(i.held,0) AS held, o.quantity-COALESCE(i.held,0) AS good,
      COALESCE(t.transferred,0) AS transferred,COALESCE(s.stocked,0) AS stocked
    FROM origins o LEFT JOIN isolation i ON i.id=o.id
    LEFT JOIN LATERAL (
      SELECT sum(b.released_quantity) AS transferred FROM public.production_transfer_batches b
      WHERE b.operation_id=target AND b.subcontract_origin_id=o.id
    ) t ON true
    LEFT JOIN LATERAL (
      SELECT sum(COALESCE((e.details->'originQuantities'->>o.id::text)::numeric,o.quantity)) AS stocked
      FROM public.reception_processing_events e
      JOIN public.of_receipts receipt ON receipt.id::text=e.details->>'productionReceiptId'
        AND receipt.of_id=o.of_id AND receipt.quality_status='LIBERE'
      JOIN public.stock_movements m ON m.id=receipt.stock_movement_id AND m.status='POSTED'
        AND m.source_document_type='OF' AND m.source_document_id=o.of_id::text AND m.movement_type='IN'
        AND m.qty=receipt.qty_ok AND NOT EXISTS(SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=m.id AND rev.status='POSTED')
      JOIN public.articles article ON article.id=m.article_id AND article.article_category='fabrique'
      WHERE e.receipt_line_id=o.receipt_line_id AND e.event_type='SUBCONTRACT_FINISHED_STOCK'
        AND e.details->>'operationId'=target::text AND (e.details->'originIds') ? o.id::text
        AND receipt.qty_ok=(SELECT sum(COALESCE((e.details->'originQuantities'->>r.id::text)::numeric,r.quantity))
          FROM public.reception_subcontract_origins r WHERE r.receipt_line_id=e.receipt_line_id AND (e.details->'originIds') ? r.id::text)
        AND receipt.qty_ok=(SELECT sum(route.quantity) FROM public.production_receipt_lane_routes route WHERE route.receipt_id=receipt.id)
    ) s ON true
  )
  SELECT sum(x.held)
  FROM physical x
  JOIN LATERAL jsonb_array_elements(proof->'returns') evidence ON evidence->>'originId'=x.id::text
  HAVING sum(x.held)>0 AND sum(x.good)=accepted AND to_jsonb(sum(x.held))=proof->'isolatedQuantity'
    AND count(*)=(SELECT count(*) FROM origins) AND count(DISTINCT x.id)=count(*)
    AND count(*)=jsonb_array_length(proof->'returns')
    AND count(x.movement_id)=count(DISTINCT x.movement_id)
    AND bool_and(x.held>=0 AND x.good>=0 AND x.unit='U')
    AND bool_and(COALESCE(evidence->>'receiptLineId'=x.receipt_line_id::text AND evidence->>'lotId'=x.lot_id::text
      AND evidence->'quantity'=to_jsonb(x.quantity) AND evidence->'released'=to_jsonb(x.good)
      AND COALESCE(evidence->'isolated','0')=to_jsonb(x.held)
      AND evidence->'transferred'=to_jsonb(x.transferred)
      AND COALESCE(evidence->'stockedAsOutput','0')=to_jsonb(x.stocked),false))
    AND (bool_and(x.good=x.transferred AND x.stocked=0) OR (
      bool_and(x.good=x.stocked AND x.transferred=0) AND NOT EXISTS (
        SELECT 1 FROM public.of_operations final JOIN public.of_operations next ON next.of_id=final.of_id
        WHERE final.id=target AND next.status::text<>'CANCELLED'
          AND (next.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=next.revision_id AND r.statut='ACTIVE'))
          AND ((next.phase,next.id)>(final.phase,final.id) OR EXISTS(SELECT 1 FROM public.planning_operation_dependencies dep
            WHERE dep.predecessor_id='op:'||target::text AND dep.successor_id='op:'||next.id::text))
      )
    ));
$sorted$;
REVOKE EXECUTE ON FUNCTION public.subcontract_sorted_isolation(uuid,numeric,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.subcontract_sorted_isolation(uuid,numeric,jsonb) TO cerp_app;

-- The previous trigger is the exact client/supplier contract of 2026-12-07.
-- Only the input population and custody balances include the segregated units.
-- Keep the output and all existing eligibility checks on the conforming quantity.
DO $guard$
DECLARE installed text; original_hash text; updated text; previous_constraint text;
BEGIN
  SELECT replace(pg_get_functiondef(oid),E'\r',''),md5(replace(prosrc,E'\r','')) INTO installed,original_hash
  FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure;
  IF original_hash='6445bce738cf78560bc2ce1a160b9b7e' THEN RETURN; END IF;
  IF original_hash IS DISTINCT FROM '8b7cdeb79bde9351dd78d80e5c1d5d4b' THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
  SELECT pg_get_constraintdef(oid) INTO previous_constraint FROM pg_constraint
  WHERE conrelid='public.subcontract_operation_completions'::regclass
    AND conname='subcontract_operation_completions_qty_good_check';
  IF previous_constraint IS DISTINCT FROM 'CHECK ((qty_good > (0)::numeric))' THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_CHECK_DRIFT' USING ERRCODE='55000';
  END IF;
  updated := replace(installed, E'BEGIN\n  IF TG_OP', E'DECLARE accounted numeric; isolated numeric;\nBEGIN\n  IF TG_OP');
  updated := replace(updated, '  IF NOT EXISTS(SELECT 1 FROM public.of_operations op JOIN',
    $addition$  accounted := NEW.qty_good;
  IF NEW.evidence ? 'isolatedQuantity' OR NEW.qty_good=0 THEN
    IF NEW.evidence->>'completionKind' IS DISTINCT FROM 'SORTED_RETURN_V1'
       OR NEW.evidence->>'materialProvider'='SUPPLIER' THEN
      RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_SORT_INVALID' USING ERRCODE='23514';
    END IF;
    isolated := public.subcontract_sorted_isolation(NEW.operation_id,NEW.qty_good,NEW.evidence);
    IF isolated IS NULL OR isolated<=0 THEN
      RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_SORT_NOT_PROVEN' USING ERRCODE='23514';
    END IF;
    accounted := accounted+isolated;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.of_operations op JOIN$addition$);
  updated := replace(updated,'o.quantite_lancee>=NEW.qty_good','o.quantite_lancee>=accounted');
  updated := replace(updated,'o.quantite_lancee))=NEW.qty_good','o.quantite_lancee))=accounted');
  updated := replace(updated,'sum(issued)=NEW.qty_good','sum(issued)=accounted');
  updated := replace(updated,'OR NEW.qty_good<>(SELECT COALESCE(sum(origin.quantity)','OR accounted<>(SELECT COALESCE(sum(origin.quantity)');
  updated := replace(updated,'movement.transferred=0 AND public.subcontract_finished_receipt_stock_quantity',
    'movement.transferred=0 AND isolated IS NOT NULL AND isolated>0)
        OR (movement.transferred=0 AND public.subcontract_finished_receipt_stock_quantity');
  IF strpos(updated,'o.quantite_lancee>=accounted')=0 OR strpos(updated,'o.quantite_lancee))=accounted')=0
    OR strpos(updated,'OR accounted<>')=0 OR strpos(updated,'sum(issued)=accounted')=0
    OR strpos(updated,'movement.transferred=0 AND isolated IS NOT NULL')=0 OR strpos(updated,'SORTED_RETURN_V1')=0 THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
  EXECUTE updated;
  ALTER TABLE public.subcontract_operation_completions
    DROP CONSTRAINT subcontract_operation_completions_qty_good_check,
    ADD CONSTRAINT subcontract_operation_completions_qty_good_check CHECK (
      qty_good>0 OR (qty_good=0 AND COALESCE(evidence->>'completionKind'='SORTED_RETURN_V1',false)
        AND evidence ? 'isolatedQuantity')
    ) NOT VALID;
END $guard$;

ALTER TABLE public.subcontract_operation_completions
  VALIDATE CONSTRAINT subcontract_operation_completions_qty_good_check;
COMMIT;
