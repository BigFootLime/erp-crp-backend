DO $verify$
BEGIN
  IF to_regclass('public.of_customer_material_mail_claim') IS NULL OR
     to_regclass('public.of_customer_material_mail_history') IS NULL OR
     (SELECT count(*) FROM pg_constraint WHERE conrelid='public.of_customer_material_mail'::regclass AND contype='f' AND convalidated) <> 2 THEN
    RAISE EXCEPTION 'Missing material-mail constraints';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cerp_app') THEN
    IF NOT has_table_privilege('cerp_app','public.of_customer_material_mail','SELECT') OR
       NOT has_table_privilege('cerp_app','public.of_customer_material_mail','INSERT') OR
       NOT has_column_privilege('cerp_app','public.of_customer_material_mail','state','UPDATE') THEN
      RAISE EXCEPTION 'Insufficient material-mail permissions';
    END IF;
  END IF;
END;
$verify$;
