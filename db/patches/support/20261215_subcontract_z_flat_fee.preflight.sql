-- Run read only before maintenance. Require owners, permissions and zero drift.
SELECT current_database() AS database,current_user AS operator,pg_get_userbyid(c.relowner) AS table_owner,
       c.reltuples AS estimated_entries,pg_total_relation_size(c.oid) AS bytes_with_indexes,
       pg_get_userbyid(p.proowner) AS function_owner,
       md5(replace(p.prosrc,E'\r',''))='9d76b064fa0cc450af9dadd9487b87d7' AND NOT p.prosecdef AND p.proconfig IS NULL AS guard_matches,
       NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=c.oid AND NOT attisdropped
         AND attname IN ('billing_mode','billing_confirmed_at','billing_confirmed_by')) AS new_columns_absent,
       to_regprocedure('public.subcontract_flat_fee_limit(uuid,uuid)') IS NULL AS limit_absent,
       to_regclass('public.subcontract_package_billing_actor_idx') IS NULL AS index_absent,
       EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=c.oid AND tgenabled IN ('O','A') AND NOT tgisinternal
         AND tgname='trg_subcontract_package_contract_626' AND tgfoid=p.oid) AS guard_enabled,
       has_table_privilege('cerp_app',c.oid,'UPDATE') AND has_table_privilege('cerp_app',c.oid,'INSERT') AND has_table_privilege('cerp_app',c.oid,'SELECT') AS role_ok
FROM pg_class c CROSS JOIN pg_proc p
WHERE c.oid='public.subcontract_work_packages'::regclass AND p.oid='public.fn_subcontract_package_contract_626()'::regprocedure;
WITH required(rel,cols) AS (VALUES
 ('users','id'),('subcontract_work_packages','id status of_operation_id supplier_order_line_id unit qty_planned row_version created_by ged_evidence_document_id'),
 ('subcontract_work_package_ledger','package_id qty event_type wip_predecessor_id'),
 ('subcontract_purchase_origins','operation_id of_id material_origin_id line_id preparation_snapshot'),
 ('of_operations','id of_id source_piece_operation_id status phase revision_id'),
 ('of_revisions','id statut'), ('ordres_fabrication','id numero statut quantite_lancee'),
 ('pieces_techniques_operations','id type_operation'),('ged_documents','id archived_at'),
 ('commande_fournisseur','id statut'),('commande_fournisseur_ligne','id of_id type statut_ligne commande_id quantite qty_annulee qty_confirmee coef_conversion unite unite_stock'),
 ('reception_fournisseur_lignes','id commande_fournisseur_ligne_id qty_received'),
 ('planning_operation_dependencies','predecessor_id successor_id'),('production_operation_quantities','operation_id good'),
 ('production_transfer_batches','operation_id successor_operation_id subcontract_origin_id released_quantity'))
SELECT r.rel, array_agg(col.name ORDER BY col.name) FILTER (WHERE a.attname IS NULL) AS missing_columns,
       has_table_privilege('cerp_app',c.oid,'SELECT') AS can_read,
       CASE WHEN r.rel IN ('of_operations','commande_fournisseur_ligne','commande_fournisseur')
         THEN has_table_privilege('cerp_app',c.oid,'UPDATE') END AS can_lock
FROM required r CROSS JOIN LATERAL unnest(string_to_array(r.cols,' ')) col(name)
LEFT JOIN pg_class c ON c.relnamespace='public'::regnamespace AND c.relname=r.rel
LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname=col.name AND NOT a.attisdropped
GROUP BY r.rel,c.oid ORDER BY r.rel;
SELECT count(*) AS packages, count(*) FILTER(WHERE p.status='SENT' AND p.qty_planned=1) AS one_unit_open,
       count(*) FILTER(WHERE p.status='SENT' AND p.qty_planned=1 AND l.quantite=1
       AND NOT EXISTS(SELECT 1 FROM public.subcontract_work_package_ledger e WHERE e.package_id=p.id)
       AND NOT EXISTS(SELECT 1 FROM public.reception_fournisseur_lignes r WHERE r.commande_fournisseur_ligne_id=l.id)) AS unopened_candidates
FROM public.subcontract_work_packages p JOIN public.commande_fournisseur_ligne l ON l.id=p.supplier_order_line_id;
SELECT relation::regclass AS target,mode,granted,count(*) AS locks FROM pg_locks
WHERE relation IN ('public.subcontract_work_packages'::regclass,'public.users'::regclass)
  AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND pid<>pg_backend_pid()
GROUP BY relation,mode,granted ORDER BY 1,2;
