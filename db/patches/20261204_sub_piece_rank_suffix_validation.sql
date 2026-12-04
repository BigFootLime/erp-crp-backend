BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.pieces_techniques VALIDATE CONSTRAINT pieces_techniques_commercial_scope_ck;
COMMIT;
