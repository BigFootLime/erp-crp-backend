-- Pin the exact scanned plan selected for a subcontract article. Legacy definitions remain unchanged.
ALTER TABLE public.article_subcontract_definition
  ADD COLUMN IF NOT EXISTS plan_document_version_id uuid
  REFERENCES public.ged_document_versions(id) ON DELETE RESTRICT;

-- The existing supplier preview/send excludes intercompany orders by the buyer
-- order id. The application does not need the other relation columns.
GRANT SELECT (buyer_purchase_order_id) ON public.intercompany_purchase_order_links TO cerp_app;
