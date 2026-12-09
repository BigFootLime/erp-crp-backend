-- The previous constraints already guarantee that every stored value passes
-- these broader checks. Skip table scans while replacing the constraints.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.articles
  DROP CONSTRAINT articles_sale_price_reference_chk,
  ADD CONSTRAINT articles_sale_price_reference_chk
    CHECK (sale_price_reference IS NULL OR sale_price_reference >= 0) NOT VALID;

ALTER TABLE public.article_sale_price_history
  DROP CONSTRAINT article_sale_price_history_price_chk,
  ADD CONSTRAINT article_sale_price_history_price_chk
    CHECK ((previous_price IS NULL OR previous_price >= 0)
       AND (new_price IS NULL OR new_price >= 0)) NOT VALID;

ALTER TABLE public.commande_ligne
  DROP CONSTRAINT commande_ligne_sale_price_reference_chk,
  ADD CONSTRAINT commande_ligne_sale_price_reference_chk
    CHECK (sale_price_reference_at_entry IS NULL OR sale_price_reference_at_entry >= 0) NOT VALID;

COMMIT;
