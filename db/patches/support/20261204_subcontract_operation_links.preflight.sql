SELECT pg_get_functiondef('public.fn_guard_version_purchase_712()'::regprocedure);
SELECT pg_get_functiondef('public.fn_sync_purchase_operation_1833()'::regprocedure);
SELECT to_regclass('public.article_subcontract_definition') AS subcontract_definition,
       to_regclass('public.pt_achats_operation_1833_idx') AS operation_link_index;
