BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

-- All old rows remain valid. No inferred prices, lead times or yield measurements.
ALTER TABLE public.articles
  ADD COLUMN IF NOT EXISTS purchase_price_reference numeric;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid='public.articles'::regclass AND conname='article_reference_purchase_price_ok') THEN
    ALTER TABLE public.articles ADD CONSTRAINT article_reference_purchase_price_ok CHECK (
      purchase_price_reference IS NULL OR (purchase_price_reference BETWEEN 0 AND 9999999999.999999
      AND purchase_price_reference = round(purchase_price_reference, 6))
    ) NOT VALID;
  END IF;
END $$;

ALTER TABLE public.article_subcontract_definition
  ADD COLUMN IF NOT EXISTS lead_time_days integer,
  ADD COLUMN IF NOT EXISTS lead_time_basis text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid='public.article_subcontract_definition'::regclass AND conname='subcontract_lead_time_ok') THEN
    ALTER TABLE public.article_subcontract_definition ADD CONSTRAINT subcontract_lead_time_ok CHECK (
      (lead_time_days IS NULL AND lead_time_basis IS NULL) OR
      (lead_time_days IS NOT NULL AND lead_time_basis IS NOT NULL AND lead_time_days BETWEEN 0 AND 3660
       AND lead_time_basis IN ('WORKING','CALENDAR'))
    ) NOT VALID;
  END IF;
END $$;

ALTER TABLE public.pieces_techniques_achats
  ADD COLUMN IF NOT EXISTS planned_blank_count integer,
  ADD COLUMN IF NOT EXISTS usable_blank_count integer;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid='public.pieces_techniques_achats'::regclass AND conname='purchase_blank_yield_ok') THEN
    ALTER TABLE public.pieces_techniques_achats ADD CONSTRAINT purchase_blank_yield_ok CHECK (
      (planned_blank_count IS NULL AND usable_blank_count IS NULL) OR
      (planned_blank_count IS NOT NULL AND usable_blank_count IS NOT NULL AND type_achat IS NOT DISTINCT FROM 'MATIERE'
       AND planned_blank_count BETWEEN 1 AND 1000000 AND usable_blank_count BETWEEN 1 AND planned_blank_count
       AND coefficient_chute IS NOT NULL
       AND abs(coefficient_chute - planned_blank_count::numeric / NULLIF(usable_blank_count,0)) < 0.00000001)
    ) NOT VALID;
  END IF;
END $$;
COMMIT;
