BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.pieces_techniques
  ADD COLUMN designation_t1 text,
  ADD COLUMN designation_t2 text;

COMMIT;
