-- An explicit operator landing page belongs to a paired device, never to an
-- operator account. NULL keeps all existing ERP, planning and stock launches.
BEGIN;
SET LOCAL lock_timeout = '4s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.production_devices ADD COLUMN IF NOT EXISTS operator_home text;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='public.production_devices'::regclass
      AND conname='production_devices_operator_home_check'
  ) THEN
    ALTER TABLE public.production_devices ADD CONSTRAINT production_devices_operator_home_check
      CHECK (operator_home IS NULL OR operator_home IN ('CUTTING','WORKSHOP'));
  END IF;
END $$;
COMMIT;
