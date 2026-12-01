SELECT to_regprocedure('public.subcontract_finished_receipt_stock_quantity(uuid)') IS NOT NULL AS terminal_stock_evidence_installed,
  md5(replace(p.prosrc,E'\r',''))='9d9de2e568be5a82f44dd933faa9d965' AS terminal_completion_guard_installed
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='public' AND p.proname='guard_subcontract_completion_1273' AND p.pronargs=0;

SELECT count(*) AS terminal_completion_rows FROM public.subcontract_operation_completions c
WHERE EXISTS(SELECT 1 FROM jsonb_array_elements(c.evidence->'returns') evidence WHERE evidence ? 'stockedAsOutput');
