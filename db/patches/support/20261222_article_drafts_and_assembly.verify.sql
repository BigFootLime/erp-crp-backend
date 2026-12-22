DO $verify$
BEGIN
  IF NOT EXISTS (SELECT FROM public.erp_settings s JOIN public.postes p ON p.id::text=s.value_json#>>'{postes,ASSEMBLAGE}'
                 WHERE s.key='production.workstation_defaults' AND p.machine_id IS NULL AND p.archived_at IS NULL AND p.is_active)
     OR NOT EXISTS (SELECT FROM pg_index WHERE indexrelid='public.consumable_customer_identity'::regclass AND indisvalid AND indisunique)
     OR to_regclass('public.article_technical_drafts') IS NULL THEN
    RAISE EXCEPTION 'ARTICLE_OR_STATION_VERIFICATION_FAILED';
  END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='cerp_app') AND
     (NOT has_table_privilege('cerp_app','public.article_technical_drafts','INSERT')
       OR NOT has_table_privilege('cerp_app','public.consumable_customer_parts','INSERT')) THEN
    RAISE EXCEPTION 'ARTICLE_DRAFT_GRANTS_MISSING';
  END IF;
END $verify$;
