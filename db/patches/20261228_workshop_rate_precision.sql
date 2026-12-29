-- Keep each operation's exact rate. The cost of the lot is rounded later.
-- Dropping only the numeric typmod preserves the physical heap and every
-- historical value. Extending the scale with numeric(14,4) would rewrite it.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='8s';
DO $body$
DECLARE
  prior_file oid;
  prior_type text;
BEGIN
  LOCK TABLE public.of_operations IN ACCESS EXCLUSIVE MODE;
  SELECT pg_relation_filenode(attrelid),format_type(atttypid,atttypmod)
    INTO STRICT prior_file,prior_type FROM pg_attribute
    WHERE attrelid='public.of_operations'::regclass AND attname='hourly_rate_applied'
      AND NOT attisdropped AND attnotnull;
  IF prior_type='numeric(12,2)' THEN
    ALTER TABLE public.of_operations ALTER COLUMN hourly_rate_applied TYPE numeric;
  ELSIF prior_type<>'numeric' THEN
    RAISE EXCEPTION 'Unexpected type of of_operations.hourly_rate_applied (%)',prior_type;
  END IF;
  IF prior_file IS DISTINCT FROM pg_relation_filenode('public.of_operations') THEN
    RAISE EXCEPTION 'Unexpected table rewrite';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.of_operations'::regclass
                 AND conname='of_operations_rate_range_ck') THEN
    ALTER TABLE public.of_operations ADD CONSTRAINT of_operations_rate_range_ck
      CHECK (hourly_rate_applied >= 0 AND hourly_rate_applied <= 9999999999.99) NOT VALID;
  END IF;
END $body$;
COMMIT;
