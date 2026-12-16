\set ON_ERROR_STOP 1
BEGIN READ ONLY;
SET LOCAL statement_timeout='10s';
DO $verify$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure
    AND md5(replace(prosrc,E'\r',''))='071943c9d9321d794272d9a796e38a2d')
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.subcontract_operation_completions'::regclass
      AND tgfoid='public.guard_subcontract_completion_1273()'::regprocedure AND tgenabled IN ('O','A'))
    OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.subcontract_local_output_reviewed(uuid)'::regprocedure
      AND md5(replace(prosrc,E'\r',''))='73c6c52aacf4efe9d804c488ef2dfeb7' AND NOT prosecdef)
    OR NOT has_function_privilege('cerp_app','public.subcontract_local_output_reviewed(uuid)','EXECUTE')
    OR public.subcontract_local_output_reviewed(NULL) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'SUBCONTRACT_REVIEW_POSTCONDITIONS' USING ERRCODE='55000';
  END IF;
END $verify$;
COMMIT;
