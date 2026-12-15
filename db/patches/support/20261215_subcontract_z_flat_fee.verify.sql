-- Read only. Before first opt-in, confirmed_fees and invalid_confirmations must both be zero.
SELECT current_database() AS database,pg_get_userbyid(c.relowner) AS table_owner,
       pg_get_userbyid(p.proowner) AS function_owner,
       md5(replace(p.prosrc,E'\r',''))='6877697dfc0368494a3d391d5922d1e3' AND NOT p.prosecdef AND p.proconfig IS NULL AS guard_matches,
       md5(replace(f.prosrc,E'\r',''))='df2d4c874d41a2f4c3b0bbea87321e1f' AND f.provolatile='s' AND NOT f.prosecdef AND f.proisstrict AS limit_ok,
       has_function_privilege('cerp_app',f.oid,'EXECUTE') AS app_can_execute,
       NOT EXISTS (SELECT 1 FROM aclexplode(f.proacl) a WHERE a.grantee=0 AND privilege_type='EXECUTE') AND f.proacl IS NOT NULL AS no_public_execute,
       (SELECT count(*)=3 FROM pg_attribute WHERE attrelid=c.oid AND NOT attisdropped AND attname IN ('billing_mode','billing_confirmed_by','billing_confirmed_at')) AS columns_ok,
       (SELECT count(*)=2 FROM pg_constraint WHERE conrelid=c.oid AND convalidated
         AND conname IN ('subcontract_package_billing_ck','subcontract_package_billing_actor_fk')) AS constraints_valid,
       EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.subcontract_package_billing_actor_idx') AND indisvalid) AS index_valid,
       EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=c.oid AND tgenabled IN ('O','A') AND NOT tgisinternal
          AND tgname='trg_subcontract_package_contract_626' AND tgfoid=p.oid) AS guard_enabled,
       has_table_privilege('cerp_app',c.oid,'UPDATE') AND has_table_privilege('cerp_app',c.oid,'INSERT') AND has_table_privilege('cerp_app',c.oid,'SELECT') AS role_ok
FROM pg_class c CROSS JOIN pg_proc p CROSS JOIN pg_proc f
WHERE c.oid='public.subcontract_work_packages'::regclass AND p.oid='public.fn_subcontract_package_contract_626()'::regprocedure
  AND f.oid='public.subcontract_flat_fee_limit(uuid,uuid)'::regprocedure;
SELECT count(*) AS packages, count(*) FILTER(WHERE p.billing_mode='FLAT_FEE') AS confirmed_fees,
       count(*) FILTER(WHERE p.billing_mode='FLAT_FEE' AND (l.quantite<>1 OR l.type<>'SOUS_TRAITANCE'
          OR p.qty_planned<=1 OR p.billing_confirmed_by IS NULL OR p.billing_confirmed_at IS NULL)) AS invalid_confirmations
FROM public.subcontract_work_packages p JOIN public.commande_fournisseur_ligne l ON l.id=p.supplier_order_line_id;
