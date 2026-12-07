BEGIN;
SET LOCAL lock_timeout = '5s';
-- An incoming inspection owns one physical lot. A heat may span inspections.
CREATE TABLE IF NOT EXISTS public.material_heat_lot (
  article_id uuid NOT NULL REFERENCES public.articles(id),
  owner_key text NOT NULL,
  heat_key text NOT NULL CHECK (btrim(heat_key) <> ''),
  crp_lot_code text NOT NULL,
  PRIMARY KEY (article_id, owner_key, heat_key)
);
ALTER TABLE public.reception_fournisseur_lignes ADD COLUMN IF NOT EXISTS traceability jsonb;
ALTER TABLE public.reception_fournisseur_lignes ADD COLUMN IF NOT EXISTS crp_lot_code text;
CREATE INDEX IF NOT EXISTS receipt_crp_lot_article_idx ON public.reception_fournisseur_lignes
  (article_id, crp_lot_code) WHERE crp_lot_code IS NOT NULL;
GRANT SELECT, INSERT, UPDATE ON public.material_heat_lot TO cerp_app;
COMMIT;
