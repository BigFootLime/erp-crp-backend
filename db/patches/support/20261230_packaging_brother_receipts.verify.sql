BEGIN READ ONLY;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='10s';
DO $$
DECLARE item regclass;
BEGIN
  FOREACH item IN ARRAY ARRAY['public.packaging_brother_requests'::regclass,'public.packaging_brother_receipts'::regclass] LOOP
    IF NOT has_table_privilege('cerp_app', item,'SELECT') OR NOT has_table_privilege('cerp_app',item,'INSERT')
       OR has_table_privilege('cerp_app',item,'DELETE, UPDATE, TRUNCATE')
       OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=item AND tgenabled='O'
                       AND tgfoid='public.prevent_material_debit_rewrite()'::regprocedure)
      THEN RAISE EXCEPTION 'Missing protection for %', item; END IF;
  END LOOP;
  IF NOT EXISTS (SELECT FROM pg_index WHERE indexrelid='public.packaging_brother_last'::regclass AND indisvalid)
    OR EXISTS (SELECT FROM public.packaging_brother_requests r
      JOIN public.finished_packaging_print_intents i ON r.intent_id=i.id
      JOIN public.finished_lot_packaging p ON p.id=i.packaging_id
      LEFT JOIN public.packaging_brother_receipts a ON a.intent_id=i.id
      WHERE r.packaging_id<>i.packaging_id OR r.first_package+r.label_count-1<>jsonb_array_length(p.portion_quantities)
        OR a.acknowledged_count>r.label_count)
    THEN RAISE EXCEPTION 'Packaging Brother index or consistency check failed'; END IF;
END $$;
COMMIT;
