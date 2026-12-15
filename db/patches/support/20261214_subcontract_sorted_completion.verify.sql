BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout='10s';
DO $verify$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure
    AND md5(replace(prosrc,E'\r',''))='6445bce738cf78560bc2ce1a160b9b7e')
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.subcontract_operation_completions'::regclass
      AND conname='subcontract_operation_completions_qty_good_check' AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%SORTED_RETURN_V1%')
    OR NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.subcontract_operation_completions'::regclass
      AND tgfoid='public.guard_subcontract_completion_1273()'::regprocedure AND tgenabled IN ('O','A'))
    OR NOT has_function_privilege('cerp_app','public.subcontract_sorted_isolation(uuid,numeric,jsonb)','EXECUTE') THEN
    RAISE EXCEPTION 'SUBCONTRACT_SORTED_COMPLETION_NOT_INSTALLED';
  END IF;
END $verify$;
SELECT count(*) AS verified_sorted_operations FROM public.subcontract_operation_completions
WHERE evidence->>'completionKind'='SORTED_RETURN_V1';
ROLLBACK;
