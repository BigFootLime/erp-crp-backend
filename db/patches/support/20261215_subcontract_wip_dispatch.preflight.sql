-- Read only. Inspect owner, grants, patch baseline and lock exposure on each target.
SELECT current_database() AS database, current_user AS operator,
       pg_get_userbyid(c.relowner) AS table_owner, c.reltuples AS estimated_entries,
       pg_total_relation_size(c.oid) AS bytes_with_indexes,
       pg_get_userbyid(p.proowner) AS function_owner,
       md5(replace(p.prosrc,E'\r',''))='36420d171542d3a953419a2d9cb74cfd' AND NOT p.prosecdef AND p.proconfig IS NULL AS guard_matches,
       NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=c.oid AND attname='wip_predecessor_id' AND NOT attisdropped) AS new_column_absent,
       EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=c.oid AND attname='lot_id' AND attnotnull AND NOT attisdropped) AS lot_required,
       (SELECT count(*)=3 FROM pg_trigger WHERE tgrelid=c.oid AND tgenabled IN ('O','A') AND NOT tgisinternal
        AND tgname IN ('trg_subcontract_ledger_contract_626','trg_subcontract_ledger_immutable_626','subcontract_flow_968')) AS guards_enabled,
       has_table_privilege('cerp_app',c.oid,'INSERT') AND has_table_privilege('cerp_app',c.oid,'SELECT') AS role_ok
FROM pg_class c CROSS JOIN pg_proc p
WHERE c.oid='public.subcontract_work_package_ledger'::regclass AND p.oid='public.fn_subcontract_ledger_contract_626()'::regprocedure;
WITH required(rel,cols) AS (VALUES
 ('subcontract_work_packages','id status of_operation_id supplier_order_line_id unit qty_planned'),
 ('subcontract_purchase_origins','operation_id of_id material_origin_id line_id preparation_snapshot'),
 ('of_operations','id of_id designation source_piece_operation_id status phase revision_id'),
 ('of_revisions','id statut'), ('ordres_fabrication','id numero statut piece_technique_version_id piece_technique_id technical_snapshot'),
 ('pieces_techniques_operations','id type_operation'),('pieces_techniques_achats','piece_technique_id piece_technique_version_id type_achat'),
 ('commande_fournisseur','id statut code version_document'),('commande_fournisseur_ligne','id of_id type statut_ligne commande_id quantite qty_annulee'),
 ('of_material_needs','of_id need_kind'),('production_material_debits','of_id'),
 ('stock_reservations','of_id source_type source_id lot_id status expires_at qty_reserved qty_consumed'),
 ('planning_operation_dependencies','predecessor_id successor_id'),('production_operation_quantities','operation_id good'),
 ('authoritative_pdf_archives','entity_type entity_id document_kind ged_document_id ged_version_id source_snapshot archived_at'),
 ('commande_fournisseur_document','id commande_id version payload'))
SELECT r.rel, array_agg(col.name ORDER BY col.name) FILTER (WHERE a.attname IS NULL) AS missing_columns,
       has_table_privilege('cerp_app',c.oid,'SELECT') AS can_read,
       CASE WHEN r.rel='of_operations' THEN has_table_privilege('cerp_app',c.oid,'UPDATE') END AS can_lock_operation
FROM required r CROSS JOIN LATERAL unnest(string_to_array(r.cols,' ')) col(name)
LEFT JOIN pg_class c ON c.relnamespace='public'::regnamespace AND c.relname=r.rel
LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname=col.name AND NOT a.attisdropped
GROUP BY r.rel,c.oid ORDER BY r.rel;
SELECT relation::regclass AS target,mode,granted,count(*) AS locks FROM pg_locks
WHERE relation IN ('public.subcontract_work_package_ledger'::regclass,'public.of_operations'::regclass)
  AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND pid<>pg_backend_pid()
GROUP BY relation,mode,granted ORDER BY 1,2;
