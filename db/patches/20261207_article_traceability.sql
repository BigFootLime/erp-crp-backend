BEGIN;
SET LOCAL lock_timeout = '5s';

-- Nullable for historical articles. No backfill, no index or table rewrite.
-- Deploy before the new readers. A rollback of the application keeps this column.
ALTER TABLE public.articles ADD COLUMN IF NOT EXISTS traceability jsonb;
COMMENT ON COLUMN public.articles.traceability IS
  'Déclaration à la création de la fiche. Les réceptions et les lots conservent leur propre déclaration.';

COMMIT;
