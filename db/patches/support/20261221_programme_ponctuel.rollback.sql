\set ON_ERROR_STOP 1
-- Only when both columns were created by this release and have never been used.
BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';
LOCK TABLE public.pieces_techniques_operations,public.of_operations IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public.pieces_techniques_operations WHERE programme_ponctuel IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.of_operations WHERE programme_ponctuel IS NOT NULL)
  THEN RAISE EXCEPTION 'Program data present. Keep the compatible columns.'; END IF;
END $guard$;
ALTER TABLE public.pieces_techniques_operations DROP COLUMN programme_ponctuel;
ALTER TABLE public.of_operations DROP COLUMN programme_ponctuel;
COMMIT;
