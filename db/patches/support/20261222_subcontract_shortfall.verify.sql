DO $verify$
BEGIN
 IF to_regclass('public.subcontract_shortfalls') IS NULL OR
    (SELECT count(*) FROM pg_trigger WHERE tgrelid='public.subcontract_shortfalls'::regclass AND NOT tgisinternal AND tgenabled='O')<>2 OR
    position('SUBCONTRACT_SHORTFALL_MISMATCH' IN pg_get_functiondef('public.guard_subcontract_completion_1273()'::regprocedure))=0 OR
    position('subcontract_shortfalls' IN pg_get_functiondef('public.fn_subcontract_package_contract_626()'::regprocedure))=0 THEN
    RAISE EXCEPTION 'Missing shortfall checks';
 END IF;
END;
$verify$;
