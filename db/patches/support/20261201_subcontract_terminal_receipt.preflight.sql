SELECT to_regclass('public.reception_processing_events') IS NOT NULL
  AND to_regclass('public.production_receipt_lane_routes') IS NOT NULL
  AND to_regclass('public.of_receipts') IS NOT NULL AS prerequisites,
  md5(replace(p.prosrc,E'\r','')) AS installed_subcontract_guard
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='public' AND p.proname='guard_subcontract_completion_1273' AND p.pronargs=0;
