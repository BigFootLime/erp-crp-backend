-- Release ACCESS EXCLUSIVE before scanning the tables. Rerunning after a timeout is safe.
BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';
ALTER TABLE public.articles VALIDATE CONSTRAINT article_reference_purchase_price_ok;
ALTER TABLE public.article_subcontract_definition VALIDATE CONSTRAINT subcontract_lead_time_ok;
ALTER TABLE public.pieces_techniques_achats VALIDATE CONSTRAINT purchase_blank_yield_ok;
COMMIT;
