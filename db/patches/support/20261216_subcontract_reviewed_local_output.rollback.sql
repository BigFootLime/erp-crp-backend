\set ON_ERROR_STOP 1
-- Stop the correction writers first. After a recorded review use a forward fix.
-- Never remove the audit, declaration or compensation.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='20s';
DO $revert$
DECLARE installed text;
BEGIN
  IF EXISTS(SELECT 1 FROM public.production_pointage_events
      WHERE event_type='DECLARE_QUANTITY' AND new_values->>'review'='SUBCONTRACT_VOID_LOCAL_V1')
    OR EXISTS(SELECT 1 FROM public.erp_audit_logs WHERE action='production.execution.compensate-quantity'
      AND details->>'review'='SUBCONTRACT_VOID_LOCAL_V1') THEN
    RAISE EXCEPTION 'SUBCONTRACT_REVIEW_ALREADY_USED' USING ERRCODE='55000';
  END IF;
  SELECT replace(pg_get_functiondef(oid),E'\r','') INTO STRICT installed FROM pg_proc
  WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure
    AND md5(replace(prosrc,E'\r',''))='071943c9d9321d794272d9a796e38a2d';
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.subcontract_local_output_reviewed(uuid)'::regprocedure
    AND md5(replace(prosrc,E'\r',''))='73c6c52aacf4efe9d804c488ef2dfeb7' AND NOT prosecdef) THEN
    RAISE EXCEPTION 'SUBCONTRACT_OUTPUT_REVIEW_DRIFT' USING ERRCODE='55000';
  END IF;
  EXECUTE replace(installed,
    'IF EXISTS(SELECT 1 FROM public.production_quantity_declarations WHERE operation_id=NEW.operation_id) AND NOT public.subcontract_local_output_reviewed(NEW.operation_id) THEN',
    'IF EXISTS(SELECT 1 FROM public.production_quantity_declarations WHERE operation_id=NEW.operation_id) THEN');
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure
    AND md5(replace(prosrc,E'\r',''))='6445bce738cf78560bc2ce1a160b9b7e') THEN
    RAISE EXCEPTION 'SUBCONTRACT_RESTORE_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
END $revert$;
DROP FUNCTION public.subcontract_local_output_reviewed(uuid);
COMMIT;
