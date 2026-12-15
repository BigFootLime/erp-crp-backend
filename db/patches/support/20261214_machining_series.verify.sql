BEGIN READ ONLY;
SET LOCAL statement_timeout='30s';
DO $verify$
BEGIN
 IF NOT (EXISTS (
 SELECT 1 FROM pg_attribute a WHERE a.attrelid='public.of_operations'::regclass
 AND a.attname='machining_series_leader_id' AND a.atttypid='uuid'::regtype AND NOT a.attnotnull AND NOT a.attisdropped
 AND EXISTS(SELECT 1 FROM pg_constraint c WHERE c.conrelid=a.attrelid AND c.conname='of_operations_machining_series_fk'
    AND c.convalidated AND c.contype='f' AND c.confrelid=a.attrelid AND c.conkey=ARRAY[a.attnum])
 AND EXISTS(SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.of_operations_machining_series_idx')
   AND i.indrelid=a.attrelid AND i.indisvalid AND i.indisready AND a.attnum=ANY(i.indkey))
 AND has_column_privilege('cerp_app',a.attrelid,a.attnum,'UPDATE')
) AND NOT EXISTS(SELECT 1 FROM (
 SELECT machining_series_leader_id FROM public.of_operations WHERE machining_series_leader_id IS NOT NULL
 GROUP BY machining_series_leader_id HAVING count(*)<>2 OR count(DISTINCT of_id)<>2 OR NOT bool_or(machining_series_leader_id=id)
) invalid)) THEN
    RAISE EXCEPTION 'Installation ou cohérence des séries à vérifier';
 END IF;
END $verify$;
SELECT EXISTS (
 SELECT 1 FROM pg_attribute a WHERE a.attrelid='public.of_operations'::regclass
 AND a.attname='machining_series_leader_id' AND a.atttypid='uuid'::regtype AND NOT a.attnotnull AND NOT a.attisdropped
 AND EXISTS(SELECT 1 FROM pg_constraint c WHERE c.conrelid=a.attrelid AND c.conname='of_operations_machining_series_fk'
    AND c.convalidated AND c.contype='f' AND c.confrelid=a.attrelid AND c.conkey=ARRAY[a.attnum])
 AND EXISTS(SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.of_operations_machining_series_idx')
   AND i.indrelid=a.attrelid AND i.indisvalid AND i.indisready AND a.attnum=ANY(i.indkey))
 AND has_column_privilege('cerp_app',a.attrelid,a.attnum,'UPDATE')
) AS machining_series_installed;
SELECT count(*) AS invalid_series_links FROM (
 SELECT machining_series_leader_id FROM public.of_operations WHERE machining_series_leader_id IS NOT NULL
 GROUP BY machining_series_leader_id HAVING count(*)<>2 OR count(DISTINCT of_id)<>2 OR NOT bool_or(machining_series_leader_id=id)
) bad;

ROLLBACK;
