-- Read only. Check table size, previous precision, range and dependencies
-- before scheduling the brief metadata lock. No rate is reconstructed.
SELECT pg_relation_filenode('public.of_operations') AS heap,
       pg_total_relation_size('public.of_operations') AS total_bytes,
       count(*) AS operations, sum(hourly_rate_applied) AS frozen_sum
  FROM public.of_operations;
DO $body$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
    WHERE a.attrelid='public.of_operations'::regclass AND a.attname='hourly_rate_applied'
      AND c.relkind='r' AND a.attnotnull AND a.atthasdef AND NOT a.attisdropped
      AND format_type(a.atttypid,a.atttypmod) IN ('numeric(12,2)','numeric')
  ) OR EXISTS (
    SELECT 1 FROM pg_attribute a JOIN pg_depend d ON d.refobjid=a.attrelid AND d.refobjsubid=a.attnum
    WHERE a.attrelid='public.of_operations'::regclass AND a.attname='hourly_rate_applied'
      AND d.refclassid='pg_class'::regclass AND d.classid NOT IN ('pg_attrdef'::regclass,'pg_constraint'::regclass)
  ) THEN
    RAISE EXCEPTION 'Review column definition, indexes and dependencies of the frozen OF rate';
  END IF;
  IF EXISTS (SELECT 1 FROM public.of_operations WHERE hourly_rate_applied NOT BETWEEN 0 AND 9999999999.99) THEN
    RAISE EXCEPTION 'Invalid frozen OF rate';
  END IF;
END $body$;
