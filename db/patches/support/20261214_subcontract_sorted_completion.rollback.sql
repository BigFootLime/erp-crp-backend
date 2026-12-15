-- Only before use. After a sorted completion, revert the application alone and
-- retain the immutable ledger and the compatible guard.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $rollback$
DECLARE current_body text; original_hash text;
BEGIN
  SELECT replace(pg_get_functiondef(oid),E'\r',''),md5(replace(prosrc,E'\r','')) INTO current_body,original_hash
  FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure;
  IF original_hash='8b7cdeb79bde9351dd78d80e5c1d5d4b' THEN RETURN; END IF;
  IF original_hash IS DISTINCT FROM '6445bce738cf78560bc2ce1a160b9b7e' THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
  LOCK TABLE public.subcontract_operation_completions IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS(SELECT 1 FROM public.subcontract_operation_completions WHERE evidence->>'completionKind'='SORTED_RETURN_V1') THEN
    RAISE EXCEPTION 'SORTED_COMPLETION_IN_USE' USING ERRCODE='55000';
  END IF;
  current_body := replace(current_body,E'DECLARE accounted numeric; isolated numeric;\nBEGIN\n  IF TG_OP',E'BEGIN\n  IF TG_OP');
  current_body := overlay(current_body placing '' from strpos(current_body,'  accounted := NEW.qty_good;')
    for strpos(current_body,'  IF NOT EXISTS(SELECT 1 FROM public.of_operations op JOIN')-strpos(current_body,'  accounted := NEW.qty_good;'));
  current_body := replace(current_body,'o.quantite_lancee>=accounted','o.quantite_lancee>=NEW.qty_good');
  current_body := replace(current_body,'o.quantite_lancee))=accounted','o.quantite_lancee))=NEW.qty_good');
  current_body := replace(current_body,'sum(issued)=accounted','sum(issued)=NEW.qty_good');
  current_body := replace(current_body,'OR accounted<>(SELECT COALESCE(sum(origin.quantity)','OR NEW.qty_good<>(SELECT COALESCE(sum(origin.quantity)');
  current_body := replace(current_body,E'OR (movement.transferred=0 AND isolated IS NOT NULL AND isolated>0)\n        OR (movement.transferred=0 AND public.subcontract_finished_receipt_stock_quantity',
    'OR (movement.transferred=0 AND public.subcontract_finished_receipt_stock_quantity');
  EXECUTE current_body;
  IF NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure
    AND md5(replace(prosrc,E'\r',''))='8b7cdeb79bde9351dd78d80e5c1d5d4b') THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_ROLLBACK_DRIFT';
  END IF;
  ALTER TABLE public.subcontract_operation_completions
    DROP CONSTRAINT subcontract_operation_completions_qty_good_check,
    ADD CONSTRAINT subcontract_operation_completions_qty_good_check CHECK(qty_good>0);
  DROP FUNCTION public.subcontract_sorted_isolation(uuid,numeric,jsonb);
END $rollback$;
COMMIT;
