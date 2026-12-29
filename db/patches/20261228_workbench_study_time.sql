-- Study time is PART of the existing planned hours. NULL preserves a historical
-- task without guessing a breakdown. No backfill and no extra planning task.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='8s';
ALTER TABLE public.piece_version_programming_tasks ADD COLUMN IF NOT EXISTS study_hours numeric(12,3);
DO $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.piece_version_programming_tasks'::regclass
                AND conname='programming_study_within_total') THEN
    ALTER TABLE public.piece_version_programming_tasks ADD CONSTRAINT programming_study_within_total
      CHECK(study_hours IS NULL OR (study_hours>=0 AND study_hours<=estimated_hours));
  END IF;
END $$;
COMMIT;
