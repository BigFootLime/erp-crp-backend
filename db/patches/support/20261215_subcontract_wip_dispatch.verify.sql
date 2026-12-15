-- Read only. Check both invariants and metadata, not just the presence of the new column.
SELECT current_database() AS database, pg_get_userbyid(c.relowner) AS table_owner,
       pg_get_userbyid(p.proowner) AS function_owner,
       md5(replace(p.prosrc,E'\r',''))='3a53dc272d0097fc14450ddde1a72e08' AS guard_matches,
       (SELECT count(*)=2 FROM pg_attribute WHERE attrelid=c.oid AND attname IN ('lot_id','wip_predecessor_id')
         AND atttypid='uuid'::regtype AND NOT attisdropped AND NOT attnotnull) AS nullable_references,
       (SELECT count(*)=2 FROM pg_constraint WHERE conrelid=c.oid AND convalidated
         AND conname IN ('subcontract_ledger_wip_fk','subcontract_ledger_origin_ck')) AS constraints_valid,
       EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.subcontract_ledger_wip_predecessor_idx') AND indisvalid) AS index_valid,
       (SELECT count(*)=3 FROM pg_trigger WHERE tgrelid=c.oid AND tgenabled IN ('O','A') AND NOT tgisinternal
        AND tgname IN ('trg_subcontract_ledger_contract_626','trg_subcontract_ledger_immutable_626','subcontract_flow_968')) AS guards_enabled,
       has_table_privilege('cerp_app',c.oid,'INSERT') AND has_table_privilege('cerp_app',c.oid,'SELECT') AS role_ok
FROM pg_class c CROSS JOIN pg_proc p
WHERE c.oid='public.subcontract_work_package_ledger'::regclass AND p.oid='public.fn_subcontract_ledger_contract_626()'::regprocedure;
SELECT count(*) FILTER (WHERE e.wip_predecessor_id IS NOT NULL) AS wip_events,
       count(*) FILTER (WHERE (e.lot_id IS NULL)=(e.wip_predecessor_id IS NULL) OR
         (e.wip_predecessor_id IS NOT NULL AND (e.event_type<>'ISSUE' OR op.of_id IS DISTINCT FROM src.of_id OR src.id=op.id))) AS invalid_links
FROM public.subcontract_work_package_ledger e JOIN public.subcontract_work_packages p ON p.id=e.package_id
JOIN public.of_operations op ON op.id=p.of_operation_id LEFT JOIN public.of_operations src ON src.id=e.wip_predecessor_id;
