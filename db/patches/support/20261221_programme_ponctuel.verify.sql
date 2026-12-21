\set ON_ERROR_STOP 1
BEGIN READ ONLY;
DO $verify$
BEGIN
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema='public' AND table_name IN ('pieces_techniques_operations','of_operations')
        AND column_name='programme_ponctuel' AND data_type='character varying'
        AND character_maximum_length=60 AND is_nullable='YES' AND column_default IS NULL) <> 2
  THEN RAISE EXCEPTION 'Missing or invalid programme_ponctuel column'; END IF;
END $verify$;
ROLLBACK;
