BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
DO $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.ordres_fabrication'::regclass
      AND attname='priority_origin' AND atttypid='text'::regtype AND NOT attnotnull AND NOT atthasdef AND NOT attisdropped)
   OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.ordres_fabrication'::regclass
      AND conname='ordres_fabrication_priority_origin_ck' AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%priority_origin%ORDER%MANUAL%')
   THEN RAISE EXCEPTION 'Installation incomplète de l’origine des priorités'; END IF;
END $$;
SELECT priority_origin, count(*) AS ordres FROM public.ordres_fabrication GROUP BY priority_origin ORDER BY priority_origin;
ROLLBACK;
