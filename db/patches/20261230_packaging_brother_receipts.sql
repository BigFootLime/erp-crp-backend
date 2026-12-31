-- Append-only acknowledgements from the Windows print bridge. No historical
-- intent is assumed to be a Brother job or proof of a physical print.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='12s';

CREATE TABLE public.packaging_brother_requests (
  intent_id uuid PRIMARY KEY REFERENCES public.finished_packaging_print_intents(id) ON DELETE RESTRICT,
  packaging_id uuid NOT NULL REFERENCES public.finished_lot_packaging(id) ON DELETE RESTRICT,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  printer_model text NOT NULL CHECK (printer_model IN ('BROTHER','QL-800','QL-580N','QL-810W','QL-820NWB')),
  first_package integer NOT NULL CHECK (first_package BETWEEN 1 AND 1000),
  label_count integer NOT NULL CHECK (label_count BETWEEN 1 AND 1000 AND first_package+label_count <= 1001)
);
CREATE INDEX packaging_brother_last ON public.packaging_brother_requests
  (packaging_id, requested_at DESC, intent_id DESC);

CREATE TABLE public.packaging_brother_receipts (
  intent_id uuid PRIMARY KEY REFERENCES public.packaging_brother_requests(intent_id) ON DELETE RESTRICT,
  acknowledged_count integer NOT NULL CHECK (acknowledged_count BETWEEN 0 AND 1000),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TRIGGER packaging_brother_request_immutable
  BEFORE UPDATE OR DELETE ON public.packaging_brother_requests
  FOR EACH ROW EXECUTE FUNCTION public.prevent_material_debit_rewrite();
CREATE TRIGGER packaging_brother_receipt_immutable
  BEFORE UPDATE OR DELETE ON public.packaging_brother_receipts
  FOR EACH ROW EXECUTE FUNCTION public.prevent_material_debit_rewrite();
REVOKE ALL ON public.packaging_brother_requests,public.packaging_brother_receipts FROM PUBLIC,cerp_app;
GRANT SELECT, INSERT ON public.packaging_brother_requests,public.packaging_brother_receipts TO cerp_app;
COMMIT;
