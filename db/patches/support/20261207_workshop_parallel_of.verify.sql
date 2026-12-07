-- Read-only. Expect three exclusion constraints and two valid unique indexes.
SELECT conname, pg_get_constraintdef(oid) AS definition
FROM pg_constraint WHERE conrelid='public.production_pointages'::regclass
  AND conname IN ('production_pointages_machine_operator_no_overlap',
    'production_pointages_machine_no_overlap','production_pointages_operator_no_overlap')
ORDER BY conname;
SELECT c.relname, i.indisvalid, pg_get_indexdef(c.oid)
FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
WHERE i.indrelid='public.production_pointages'::regclass AND c.relname IN
  ('production_pointages_running_operator_uniq','production_pointages_running_machine_uniq');
SELECT count(*) AS segments, pg_size_pretty(pg_total_relation_size('public.production_pointages')) AS footprint
FROM public.production_pointages;
