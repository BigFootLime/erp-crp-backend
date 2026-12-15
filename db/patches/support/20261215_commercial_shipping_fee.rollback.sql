-- Manual fallback, never run in the forward cycle. Stop all writers first.
-- If any shipping fee exists keep the additive patch and its history, do not
-- re-enable incompatible order editing or invoicing. Use a forward repair.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
LOCK TABLE public.commande_client,public.facture_shipping_charges,public.facture_ligne IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM public.commande_client WHERE shipping_fee_ht IS NOT NULL OR shipping_fee_tax_rate_percent IS NOT NULL)
   OR EXISTS (SELECT 1 FROM public.facture_shipping_charges)
   OR EXISTS (SELECT 1 FROM public.commande_client_event_log
     WHERE event_type='SHIPPING_FEE_CHANGED' OR (new_values::jsonb ? 'shipping_fee_ht'))
 THEN RAISE EXCEPTION 'Shipping history detected: retain the schema and reconcile before any application rollback'; END IF;
END $$;
DROP TRIGGER facture_shipping_line_frozen ON public.facture_ligne;
DROP TRIGGER facture_shipping_charge_guard ON public.facture_shipping_charges;
DROP TRIGGER order_shipping_fee_frozen ON public.commande_client;
DROP FUNCTION public.guard_facture_shipping_line(),public.guard_facture_shipping_charge(),public.guard_order_shipping_fee();
DROP FUNCTION public.order_shipping_started(bigint);
DROP TABLE public.facture_shipping_charges;
ALTER TABLE public.commande_client DROP CONSTRAINT commande_shipping_fee_valid,
 DROP COLUMN shipping_fee_ht, DROP COLUMN shipping_fee_tax_rate_percent;
COMMIT;
