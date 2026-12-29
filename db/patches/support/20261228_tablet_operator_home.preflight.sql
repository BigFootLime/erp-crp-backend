-- Only the device registry is changed. No update, default or backfill.
SELECT count(*) AS existing_devices, count(*) FILTER(WHERE assignment_mode='FIXED') AS fixed_devices,
       pg_total_relation_size('public.production_devices') AS registry_bytes
FROM public.production_devices;
DO $$
BEGIN
  IF EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.production_devices'::regclass
    AND attname='operator_home' AND NOT attisdropped AND (atttypid<>'text'::regtype OR attnotnull OR atthasdef)) THEN
    RAISE EXCEPTION 'Unexpected operator_home column on production_devices';
  END IF;
END $$;
