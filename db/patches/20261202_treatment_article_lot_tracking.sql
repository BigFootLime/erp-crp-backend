-- Receipt lots identify the processed parts even when the treatment service carries no stock.
BEGIN;
ALTER TABLE public.articles
  DROP CONSTRAINT articles_stock_managed_lot_tracking_check,
  ADD CONSTRAINT articles_stock_managed_lot_tracking_check
    CHECK (stock_managed OR NOT lot_tracking OR article_category = 'traitement');
COMMIT;
