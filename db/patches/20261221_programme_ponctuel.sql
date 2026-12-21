-- Deux références indépendantes. Les OF historiques gardent leur définition figée.
BEGIN;
SET LOCAL lock_timeout = '4s';
ALTER TABLE public.pieces_techniques_operations
  ADD COLUMN IF NOT EXISTS programme_ponctuel varchar(60);
ALTER TABLE public.of_operations
  ADD COLUMN IF NOT EXISTS programme_ponctuel varchar(60);
COMMIT;
