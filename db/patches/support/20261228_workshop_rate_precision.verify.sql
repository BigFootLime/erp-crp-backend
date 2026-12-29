DO $body$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute WHERE attrelid='public.of_operations'::regclass AND attname='hourly_rate_applied'
      AND attnotnull AND atthasdef AND NOT attisdropped AND format_type(atttypid,atttypmod)='numeric'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='public.of_operations'::regclass AND contype='c'
      AND conname='of_operations_rate_range_ck'
      AND pg_get_constraintdef(oid) LIKE '%hourly_rate_applied >= %'
      AND pg_get_constraintdef(oid) LIKE '%hourly_rate_applied <= %9999999999.99%'
  ) THEN
    RAISE EXCEPTION 'The exact rate definition is incomplete';
  END IF;
END $body$;
SELECT pg_relation_filenode('public.of_operations') AS heap, count(*) AS operations,
       sum(hourly_rate_applied) AS frozen_sum
  FROM public.of_operations;
