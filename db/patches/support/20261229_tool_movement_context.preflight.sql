BEGIN READ ONLY;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='10s';
SELECT c.relname, c.reltuples::bigint AS estimated_rows, pg_total_relation_size(c.oid) AS bytes
  FROM pg_class c
 WHERE c.oid IN ('public.gestion_outils_mouvement_stock'::regclass,'public.machines'::regclass,
    'public.affaire'::regclass,'public.ordres_fabrication'::regclass,'public.outillage_allocations'::regclass);
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('gestion_outils_mouvement_stock','id_mouvement','integer'),
      ('machines','id','uuid'),('affaire','id','bigint'),
      ('ordres_fabrication','id','bigint'),('outillage_allocations','id','uuid')
    ) t(rel,col,kind)
    WHERE NOT EXISTS (SELECT FROM pg_attribute c WHERE c.attrelid=('public.'||t.rel)::regclass
      AND c.attname=t.col AND c.atttypid=t.kind::regtype AND NOT c.attisdropped)
  ) THEN RAISE EXCEPTION 'Unexpected parent column type for tool movement attribution'; END IF;
  IF to_regclass('public.outillage_movement_context') IS NOT NULL AND
    (SELECT count(*) FROM pg_attribute WHERE attrelid=to_regclass('public.outillage_movement_context')
      AND attnum>0 AND NOT attisdropped)<>12 THEN
    RAISE EXCEPTION 'Unexpected tool movement attribution structure';
  END IF;
END $$;
ROLLBACK;
