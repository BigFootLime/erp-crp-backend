BEGIN READ ONLY;

DO $verify$
DECLARE
  relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'material_purchase_needs','material_rfqs','material_rfq_lines','material_rfq_tiers',
    'material_rfq_suppliers','material_rfq_offers','material_rfq_response_attachments'
  ] LOOP
    IF to_regclass('public.' || relation_name) IS NULL THEN
      RAISE EXCEPTION 'Missing material purchasing relation %', relation_name;
    END IF;
    IF NOT has_table_privilege('cerp_app','public.' || relation_name,'SELECT')
       OR NOT has_table_privilege('cerp_app','public.' || relation_name,'INSERT') THEN
      RAISE EXCEPTION 'Missing application grants on %', relation_name;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid=to_regclass('public.' || relation_name) AND NOT convalidated
    ) THEN
      RAISE EXCEPTION 'Unvalidated constraint on %', relation_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='material_purchase_needs_active_source'
      AND indexdef LIKE 'CREATE UNIQUE INDEX%'
  ) THEN
    RAISE EXCEPTION 'Missing unique active source guard';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid='public.material_rfq_response_attachments'::regclass
      AND tgname='material_rfq_response_attachments_immutable' AND tgenabled<>'D'
  ) THEN
    RAISE EXCEPTION 'Missing response archive guard';
  END IF;
END
$verify$;

ROLLBACK;
