BEGIN;
SET LOCAL lock_timeout = '5s';

-- Keep the physical release valid when rolling back to a reader that predates
-- pending finishing operations.
CREATE FUNCTION public.assert_symmetric_split_ready_for_release() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(operation_id)
      FROM public.of_symmetric_split_members
      WHERE split_id=NEW.split_id) <> 3 THEN
    RAISE EXCEPTION 'Both finishing operations must exist before releasing the split'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER symmetric_split_ready_for_release
  BEFORE INSERT ON public.of_symmetric_split_releases
  FOR EACH ROW EXECUTE FUNCTION public.assert_symmetric_split_ready_for_release();

COMMIT;
