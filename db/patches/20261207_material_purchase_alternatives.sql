-- Ordered substitutions on a single purchase need. Constant default, no historical backfill.
-- Keep existing technical hashes unchanged by omitting empty arrays from snapshots.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.pieces_techniques_achats
  ADD COLUMN IF NOT EXISTS alternative_article_ids uuid[] NOT NULL DEFAULT '{}';

-- Foreign keys protect each member of the array, including concurrent article deletion.
CREATE TABLE IF NOT EXISTS public.piece_purchase_alternative_refs (
  purchase_id uuid NOT NULL REFERENCES public.pieces_techniques_achats(id) ON DELETE CASCADE,
  article_id uuid NOT NULL REFERENCES public.articles(id) ON DELETE RESTRICT,
  PRIMARY KEY (purchase_id, article_id)
);
CREATE INDEX IF NOT EXISTS piece_purchase_alternative_article_idx
  ON public.piece_purchase_alternative_refs(article_id);

CREATE OR REPLACE FUNCTION public.sync_purchase_alternative_refs()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE n integer := cardinality(NEW.alternative_article_ids);
BEGIN
  IF TG_OP='UPDATE' AND cardinality(OLD.alternative_article_ids)>0 THEN
    DELETE FROM public.piece_purchase_alternative_refs WHERE purchase_id=NEW.id;
  END IF;
  IF n=0 THEN RETURN NEW; END IF;
  IF NEW.type_achat IS DISTINCT FROM 'MATIERE' OR NEW.article_id IS NULL OR n>20 OR
     (SELECT count(DISTINCT alt.id)
        FROM public.articles main
        JOIN public.articles alt ON alt.id=ANY(NEW.alternative_article_ids) AND alt.id<>main.id
        LEFT JOIN public.articles_matiere mm ON mm.article_id=main.id
        LEFT JOIN public.articles_matiere am ON am.article_id=alt.id
       WHERE main.id=NEW.article_id AND main.article_category='matiere' AND main.is_active
         AND alt.article_category='matiere' AND alt.is_active AND upper(alt.unite)=upper(main.unite)
         AND mm.client_proprietaire_id IS NOT DISTINCT FROM am.client_proprietaire_id)<>n THEN
    RAISE EXCEPTION 'Invalid material alternatives' USING ERRCODE='23514', CONSTRAINT='pt_achats_material_alternatives_ck';
  END IF;
  INSERT INTO public.piece_purchase_alternative_refs(purchase_id,article_id)
    SELECT NEW.id,unnest(NEW.alternative_article_ids);
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER sync_purchase_alternative_refs
  AFTER INSERT OR UPDATE OF article_id, type_achat, alternative_article_ids ON public.pieces_techniques_achats
  FOR EACH ROW EXECUTE FUNCTION public.sync_purchase_alternative_refs();
GRANT SELECT, INSERT, DELETE ON public.piece_purchase_alternative_refs TO cerp_app;
COMMIT;
