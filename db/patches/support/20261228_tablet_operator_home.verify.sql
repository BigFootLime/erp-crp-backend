DO $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.production_devices'::regclass
    AND attname='operator_home' AND NOT attisdropped AND atttypid='text'::regtype AND NOT attnotnull AND NOT atthasdef)
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.production_devices'::regclass
      AND conname='production_devices_operator_home_check' AND convalidated)
    OR EXISTS(SELECT 1 FROM public.production_devices WHERE operator_home NOT IN ('CUTTING','WORKSHOP')) THEN
    RAISE EXCEPTION 'Invalid device landing page';
  END IF;
END $$;
SELECT count(*) AS existing_devices, count(*) FILTER(WHERE assignment_mode='FIXED') AS fixed_devices,
       count(operator_home) AS configured_devices FROM public.production_devices;
