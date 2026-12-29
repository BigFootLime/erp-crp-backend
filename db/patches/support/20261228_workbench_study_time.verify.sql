DO $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.piece_version_programming_tasks'::regclass
    AND attname='study_hours' AND NOT attisdropped AND NOT attnotnull AND NOT atthasdef AND format_type(atttypid,atttypmod)='numeric(12,3)')
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.piece_version_programming_tasks'::regclass
    AND conname='programming_study_within_total' AND contype='c' AND convalidated)
    OR EXISTS(SELECT 1 FROM public.piece_version_programming_tasks WHERE study_hours<0 OR study_hours>estimated_hours) THEN
    RAISE EXCEPTION 'Invalid task study time or constraint';
  END IF;
END $$;
SELECT count(*) AS tasks, count(study_hours) AS split_tasks, sum(estimated_hours) AS planned_hours
FROM public.piece_version_programming_tasks;
