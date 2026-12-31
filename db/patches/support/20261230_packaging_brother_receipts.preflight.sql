BEGIN READ ONLY;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='10s';
SELECT relname, reltuples::bigint AS estimated_rows, pg_total_relation_size(oid) AS bytes
  FROM pg_class WHERE oid IN ('public.finished_packaging_print_intents'::regclass,'public.finished_lot_packaging'::regclass);
DO $$
BEGIN
  IF to_regrole('cerp_app') IS NULL OR to_regprocedure('public.prevent_material_debit_rewrite()') IS NULL
    OR EXISTS (
      SELECT 1 FROM (VALUES
        ('finished_packaging_print_intents','id','uuid'),('finished_packaging_print_intents','packaging_id','uuid'),
        ('finished_lot_packaging','id','uuid'),('finished_lot_packaging','portion_quantities','jsonb')
      ) t(rel,col,kind) WHERE NOT EXISTS (
        SELECT 1 FROM pg_attribute c WHERE c.attrelid=('public.'||t.rel)::regclass AND c.attname=t.col
          AND c.atttypid=t.kind::regtype AND NOT c.attisdropped
      )
    ) THEN RAISE EXCEPTION 'Missing prerequisite for packaging Brother acknowledgements'; END IF;
  IF (to_regclass('public.packaging_brother_requests') IS NULL) <> (to_regclass('public.packaging_brother_receipts') IS NULL)
    THEN RAISE EXCEPTION 'Incomplete packaging Brother schema'; END IF;
END $$;
COMMIT;
