-- Customer transport is a monetary charge, never a catalogue item, stock or a withdrawal.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.commande_client
  ADD COLUMN shipping_fee_ht numeric(12,2),
  ADD COLUMN shipping_fee_tax_rate_percent numeric(9,4),
  ADD CONSTRAINT commande_shipping_fee_valid CHECK (
    (shipping_fee_ht IS NULL AND shipping_fee_tax_rate_percent IS NULL) OR
    (shipping_fee_ht IS NOT NULL AND shipping_fee_tax_rate_percent IS NOT NULL
      AND shipping_fee_ht>0 AND shipping_fee_ht<1000000000
      AND shipping_fee_tax_rate_percent BETWEEN 0 AND 100
      AND order_type IS NOT DISTINCT FROM 'FERME'
      AND fulfilment_mode IS NOT DISTINCT FROM 'STANDARD' AND client_id IS NOT NULL)
  ) NOT VALID;

CREATE TABLE public.facture_shipping_charges (
  commande_id bigint PRIMARY KEY REFERENCES public.commande_client(id) ON DELETE RESTRICT,
  facture_id bigint NOT NULL REFERENCES public.facture(id) ON DELETE RESTRICT,
  facture_ligne_id bigint NOT NULL UNIQUE REFERENCES public.facture_ligne(id) ON DELETE RESTRICT,
  delivery_line_id uuid NOT NULL UNIQUE REFERENCES public.bon_livraison_ligne(id) ON DELETE RESTRICT,
  created_by integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX facture_shipping_charges_invoice_idx ON public.facture_shipping_charges(facture_id);
REVOKE ALL ON public.facture_shipping_charges FROM PUBLIC,cerp_app;
GRANT SELECT,INSERT ON public.facture_shipping_charges TO cerp_app;

-- A billable delivery already used by another draft or issued invoice closes
-- the window to add fees to a historical order, even after a credit.
CREATE FUNCTION public.order_shipping_started(target bigint) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
  SELECT EXISTS(
    SELECT 1 FROM public.bon_livraison_ligne bll
    JOIN public.bon_livraison bl ON bl.id=bll.bon_livraison_id
    LEFT JOIN public.commande_ligne cl ON cl.id=bll.commande_ligne_id
    JOIN public.facture_source_allocations src ON src.source_type='DELIVERY_LINE'
      AND src.source_line_id=bll.id::text AND src.source_id=bl.id::text
      AND src.allocation_status IN ('DRAFT','CONSUMED')
    WHERE COALESCE(cl.commande_id,bl.commande_id)=target)
    OR EXISTS (SELECT 1 FROM public.facture_shipping_charges WHERE commande_id=target);
$$;

CREATE FUNCTION public.guard_order_shipping_fee() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF (OLD.shipping_fee_ht IS NOT NULL OR NEW.shipping_fee_ht IS NOT NULL)
     AND ROW(OLD.shipping_fee_ht,OLD.shipping_fee_tax_rate_percent,OLD.client_id,OLD.currency)
          IS DISTINCT FROM ROW(NEW.shipping_fee_ht,NEW.shipping_fee_tax_rate_percent,NEW.client_id,NEW.currency)
     AND (OLD.ar_sent_at IS NOT NULL OR public.order_shipping_started(OLD.id)) THEN
    RAISE EXCEPTION 'Customer shipping was already committed' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_shipping_fee_frozen
  BEFORE UPDATE OF shipping_fee_ht,shipping_fee_tax_rate_percent,client_id,currency ON public.commande_client
  FOR EACH ROW EXECUTE FUNCTION public.guard_order_shipping_fee();

CREATE FUNCTION public.guard_facture_shipping_charge() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE ord record; line record; invoice record;
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Shipping provenance is immutable' USING ERRCODE='55000'; END IF;
  SELECT id,client_id,currency,shipping_fee_ht,shipping_fee_tax_rate_percent INTO ord
    FROM public.commande_client WHERE id=NEW.commande_id FOR UPDATE;
  SELECT * INTO invoice FROM public.facture WHERE id=NEW.facture_id FOR UPDATE;
  SELECT * INTO line FROM public.facture_ligne WHERE id=NEW.facture_ligne_id;
  IF ord.shipping_fee_ht IS NULL OR COALESCE(invoice.document_status,invoice.statut) IS DISTINCT FROM 'DRAFT'
    OR ord.client_id IS DISTINCT FROM invoice.client_id OR ord.currency IS DISTINCT FROM invoice.currency
    OR line.facture_id IS DISTINCT FROM NEW.facture_id OR line.quantite IS DISTINCT FROM 1::numeric
    OR line.prix_unitaire_ht IS DISTINCT FROM ord.shipping_fee_ht OR line.remise_ligne IS DISTINCT FROM 0::numeric
    OR line.taux_tva IS DISTINCT FROM ord.shipping_fee_tax_rate_percent
    OR line.total_ht IS DISTINCT FROM ord.shipping_fee_ht
    OR line.tax_amount IS DISTINCT FROM round(ord.shipping_fee_ht*ord.shipping_fee_tax_rate_percent/100,2)
    OR line.total_ttc IS DISTINCT FROM line.total_ht+line.tax_amount
    OR line.snapshot_json->>'source_type' IS DISTINCT FROM 'ORDER_CHARGE'
    OR line.snapshot_json->>'rule_code' IS DISTINCT FROM 'SHIPPING_ONCE_PER_ORDER'
    OR line.snapshot_json->>'source_id' IS DISTINCT FROM ord.id::text
    OR line.snapshot_json->>'source_line_id' IS DISTINCT FROM ('shipping:'||ord.id::text)
    OR line.snapshot_json->>'shipping_delivery_line_id' IS DISTINCT FROM NEW.delivery_line_id::text
    OR NOT EXISTS(
      SELECT 1 FROM public.facture_source_allocations src
      JOIN public.bon_livraison_ligne bll ON bll.id=NEW.delivery_line_id AND bll.id::text=src.source_line_id
      JOIN public.bon_livraison bl ON bl.id=bll.bon_livraison_id AND bl.id::text=src.source_id
      LEFT JOIN public.commande_ligne cl ON cl.id=bll.commande_ligne_id
      WHERE src.source_type='DELIVERY_LINE' AND src.facture_id=NEW.facture_id AND src.allocation_status='DRAFT'
        AND COALESCE(cl.commande_id,bl.commande_id)=ord.id AND bl.client_id=ord.client_id)
    OR EXISTS(
      SELECT 1 FROM public.facture_source_allocations src
      JOIN public.bon_livraison_ligne bll ON bll.id::text=src.source_line_id
      JOIN public.bon_livraison bl ON bl.id=bll.bon_livraison_id AND bl.id::text=src.source_id
      LEFT JOIN public.commande_ligne cl ON cl.id=bll.commande_ligne_id
      WHERE src.source_type='DELIVERY_LINE' AND src.facture_id<>NEW.facture_id
        AND src.allocation_status IN ('DRAFT','CONSUMED') AND COALESCE(cl.commande_id,bl.commande_id)=ord.id)
  THEN RAISE EXCEPTION 'Invalid customer shipping invoice source' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER facture_shipping_charge_guard BEFORE INSERT OR UPDATE OR DELETE ON public.facture_shipping_charges
  FOR EACH ROW EXECUTE FUNCTION public.guard_facture_shipping_charge();

CREATE FUNCTION public.guard_facture_shipping_line() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.facture_shipping_charges WHERE facture_ligne_id=OLD.id) THEN
    RAISE EXCEPTION 'Shipping fee line is immutable; use a credit note' USING ERRCODE='55000';
  END IF;
  RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER facture_shipping_line_frozen BEFORE UPDATE OR DELETE ON public.facture_ligne
  FOR EACH ROW EXECUTE FUNCTION public.guard_facture_shipping_line();
REVOKE ALL ON FUNCTION public.guard_order_shipping_fee(),public.guard_facture_shipping_charge(),
  public.guard_facture_shipping_line(),public.order_shipping_started(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.order_shipping_started(bigint) TO cerp_app;
COMMIT;
