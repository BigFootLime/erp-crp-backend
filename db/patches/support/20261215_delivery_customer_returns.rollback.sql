-- Manual fallback, never run automatically. Keep the patch installed after any physical receipt.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
LOCK TABLE public.delivery_customer_returns IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.delivery_customer_returns) THEN
    RAISE EXCEPTION 'A customer return exists. Preserve all stock evidence and controls.';
  END IF;
END;
$$;
DROP TRIGGER delivery_customer_return_batch_debit ON public.stock_batches;
DROP TRIGGER delivery_customer_return_lot_release ON public.lots;
DROP TABLE public.delivery_customer_returns;
DROP FUNCTION public.fn_verify_delivery_customer_return();
DROP FUNCTION public.fn_delivery_customer_return_quality();
COMMIT;
