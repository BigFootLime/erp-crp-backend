\set ON_ERROR_STOP 1
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SELECT relname,reltuples::bigint AS estimated_rows,pg_total_relation_size(oid) AS bytes,
       pg_get_userbyid(relowner) AS owner
FROM pg_class WHERE oid IN ('public.pieces_techniques_operations'::regclass,'public.of_operations'::regclass);
DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name IN ('pieces_techniques_operations','of_operations')
      AND column_name='programme_ponctuel' AND (
        data_type<>'character varying' OR character_maximum_length IS DISTINCT FROM 60
        OR is_nullable<>'YES' OR column_default IS NOT NULL)
  ) THEN RAISE EXCEPTION 'Existing programme_ponctuel column is incompatible'; END IF;
END $preflight$;
ROLLBACK;
