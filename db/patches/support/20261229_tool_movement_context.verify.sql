BEGIN READ ONLY;
SET LOCAL statement_timeout='10s';
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid='public.outillage_movement_context'::regclass
      AND contype='f' AND convalidated)<>5 OR NOT EXISTS (
      SELECT 1 FROM pg_index WHERE indexrelid='public.outillage_movement_request_key'::regclass
        AND indisunique AND indisvalid) THEN RAISE EXCEPTION 'Missing movement context constraints'; END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='cerp_app') AND (
    NOT has_table_privilege('cerp_app','public.outillage_movement_context','SELECT')
    OR NOT has_table_privilege('cerp_app','public.outillage_movement_context','INSERT')
    OR has_table_privilege('cerp_app','public.outillage_movement_context','UPDATE,DELETE,TRUNCATE')
  ) THEN RAISE EXCEPTION 'Unexpected movement context privileges'; END IF;
END $$;
SELECT count(*) AS contexts, count(*) FILTER (WHERE request_key IS NOT NULL) AS with_replay
  FROM public.outillage_movement_context;
ROLLBACK;
