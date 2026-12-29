SELECT count(*) AS tasks, sum(estimated_hours) AS planned_hours,
       pg_total_relation_size('public.piece_version_programming_tasks') AS task_bytes
FROM public.piece_version_programming_tasks;
DO $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.piece_version_programming_tasks'::regclass
    AND attname='estimated_hours' AND NOT attisdropped AND attnotnull AND format_type(atttypid,atttypmod)='numeric(12,3)')
    OR EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.piece_version_programming_tasks'::regclass
    AND attname='study_hours' AND NOT attisdropped AND (attnotnull OR atthasdef OR format_type(atttypid,atttypmod)<>'numeric(12,3)')) THEN
    RAISE EXCEPTION 'Unexpected definition of programming task durations';
  END IF;
END $$;
