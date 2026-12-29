DO $body$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.of_operations'::regclass
                 AND conname='of_operations_rate_range_ck' AND contype='c' AND convalidated) THEN
    RAISE EXCEPTION 'OF rate range constraint not validated';
  END IF;
END $body$;
