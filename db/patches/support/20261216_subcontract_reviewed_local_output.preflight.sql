\set ON_ERROR_STOP 1
BEGIN READ ONLY;
SET LOCAL statement_timeout='10s';
DO $check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure
    AND md5(replace(prosrc,E'\r','')) IN ('6445bce738cf78560bc2ce1a160b9b7e','071943c9d9321d794272d9a796e38a2d'))
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.subcontract_operation_completions'::regclass
      AND tgfoid='public.guard_subcontract_completion_1273()'::regprocedure AND tgenabled IN ('O','A'))
    OR EXISTS (SELECT 1 FROM unnest(ARRAY['production_quantity_declarations','production_pointages',
      'production_pointage_events','erp_audit_logs','subcontract_work_packages','of_operations']) AS rel(name)
      WHERE NOT has_table_privilege('cerp_app','public.'||name,'SELECT')) THEN
    RAISE EXCEPTION 'SUBCONTRACT_REVIEW_PREREQUISITES' USING ERRCODE='55000';
  END IF;
END $check$;
COMMIT;
