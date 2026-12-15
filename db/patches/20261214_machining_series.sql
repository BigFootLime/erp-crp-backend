-- A-054. Both operations reference the same physical capacity owner.
-- Existing groups remain simple. No previous event or time log is rewritten.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $$
BEGIN
 IF to_regclass('public.production_machining_groups') IS NULL OR to_regclass('public.production_machining_group_members') IS NULL THEN
   RAISE EXCEPTION 'Installer le regroupement d’usinage avant le mode série commune';
 END IF;
 IF EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.of_operations'::regclass
   AND attname='machining_series_leader_id' AND NOT attisdropped AND (atttypid<>'uuid'::regtype OR attnotnull)) THEN
   RAISE EXCEPTION 'Colonne machining_series_leader_id incompatible';
 END IF;
END $$;
ALTER TABLE public.of_operations ADD COLUMN IF NOT EXISTS machining_series_leader_id uuid;
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.of_operations'::regclass AND conname='of_operations_machining_series_fk') THEN
   ALTER TABLE public.of_operations ADD CONSTRAINT of_operations_machining_series_fk
     FOREIGN KEY(machining_series_leader_id) REFERENCES public.of_operations(id) DEFERRABLE INITIALLY DEFERRED NOT VALID;
 END IF;
END $$;
COMMENT ON COLUMN public.of_operations.machining_series_leader_id IS 'Phase portant le créneau unique et le pointage commun. NULL pour les phases individuelles.';
-- Use a single bounded transaction as required by the patch runner.
-- The partial index is empty on first installation. Check table size and
-- active sessions before taking the metadata lock in the maintenance window.
CREATE INDEX IF NOT EXISTS of_operations_machining_series_idx
  ON public.of_operations(machining_series_leader_id) WHERE machining_series_leader_id IS NOT NULL;
ALTER TABLE public.of_operations VALIDATE CONSTRAINT of_operations_machining_series_fk;
COMMIT;
