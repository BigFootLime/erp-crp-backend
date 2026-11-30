-- Preserve the exact PT purchase and its lots before the OF technical snapshot is frozen.
BEGIN;
SET LOCAL lock_timeout='10s';

ALTER TABLE public.stock_reservations
  ADD COLUMN IF NOT EXISTS cut_source_ref uuid,
  ADD COLUMN IF NOT EXISTS cut_version_id uuid;

DO $check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_reservations'::regclass
      AND conname='stock_reservations_cut_source_identity_ck'
  ) THEN
    ALTER TABLE public.stock_reservations ADD CONSTRAINT stock_reservations_cut_source_identity_ck
      CHECK ((cut_source_ref IS NULL AND cut_version_id IS NULL) OR (
        cut_source_ref IS NOT NULL AND cut_version_id IS NOT NULL AND source_type IS NOT DISTINCT FROM 'OF'
        AND of_id IS NOT NULL AND source_id IS NOT DISTINCT FROM of_id::text AND lot_id IS NOT NULL
      )) NOT VALID;
  END IF;
END
$check$;
ALTER TABLE public.stock_reservations VALIDATE CONSTRAINT stock_reservations_cut_source_identity_ck;

CREATE UNIQUE INDEX IF NOT EXISTS stock_reservations_active_cut_source_lot_uq
  ON public.stock_reservations(of_id,cut_version_id,cut_source_ref,article_id,location_id,lot_id)
  WHERE status='ACTIVE' AND lot_id IS NOT NULL AND material_need_id IS NULL AND cut_source_ref IS NOT NULL;

DROP INDEX IF EXISTS public.stock_reservations_active_legacy_source_lot_uq;
CREATE UNIQUE INDEX stock_reservations_active_legacy_source_lot_uq
  ON public.stock_reservations(source_type,source_id,article_id,location_id,lot_id)
  WHERE status='ACTIVE' AND lot_id IS NOT NULL AND material_need_id IS NULL AND cut_source_ref IS NULL;
DROP INDEX IF EXISTS public.stock_reservations_cut_source_idx;

COMMIT;
