-- Physical returns are independent of credits. No writes or backfill on historical BLs or lots.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.delivery_customer_returns (
  id uuid PRIMARY KEY,
  delivery_id uuid NOT NULL REFERENCES public.bon_livraison(id) ON DELETE RESTRICT,
  line_id uuid NOT NULL REFERENCES public.bon_livraison_ligne(id) ON DELETE RESTRICT,
  allocation_id uuid NOT NULL REFERENCES public.bon_livraison_ligne_allocations(id) ON DELETE RESTRICT,
  origin_lot_id uuid NOT NULL REFERENCES public.lots(id) ON DELETE RESTRICT,
  original_movement_line_id uuid NOT NULL REFERENCES public.stock_movement_lines(id) ON DELETE RESTRICT,
  original_movement_id uuid NOT NULL REFERENCES public.stock_movements(id) ON DELETE RESTRICT,
  lot_id uuid NOT NULL UNIQUE REFERENCES public.lots(id) ON DELETE RESTRICT,
  movement_id uuid NOT NULL UNIQUE REFERENCES public.stock_movements(id) ON DELETE RESTRICT,
  quantity numeric(18,3) NOT NULL CHECK(quantity>0 AND quantity<>'NaN'::numeric),
  unit text NOT NULL CHECK(btrim(unit)<>''),
  reason text NOT NULL CHECK(char_length(btrim(reason)) BETWEEN 3 AND 500),
  location_code text NOT NULL CHECK(btrim(location_code)<>''),
  actor_id integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  idempotency_key uuid NOT NULL UNIQUE,
  received_at timestamptz NOT NULL DEFAULT now(),
  CHECK (lot_id<>origin_lot_id AND movement_id<>original_movement_id)
);
CREATE INDEX delivery_customer_returns_history_idx ON public.delivery_customer_returns(delivery_id,received_at DESC,id DESC);
CREATE INDEX delivery_customer_returns_line_idx ON public.delivery_customer_returns(line_id);
CREATE INDEX delivery_customer_returns_allocation_idx ON public.delivery_customer_returns(allocation_id);
CREATE INDEX delivery_customer_returns_issue_idx ON public.delivery_customer_returns(original_movement_id);
CREATE INDEX delivery_customer_returns_issue_line_idx ON public.delivery_customer_returns(original_movement_line_id);
CREATE INDEX delivery_customer_returns_origin_idx ON public.delivery_customer_returns(origin_lot_id);

-- Independently verify the movement, allocation and ceilings before appending proof. All callers
-- serialize on one delivery; an unrelated allocation from another customer cannot be attached.
CREATE FUNCTION public.fn_verify_delivery_customer_return() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public AS $$
DECLARE
  allocation_qty numeric;
  line_qty numeric;
BEGIN
  PERFORM 1 FROM public.bon_livraison
    WHERE id=NEW.delivery_id AND statut IN ('SHIPPED','DELIVERED') AND intercompany_request_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CUSTOMER_RETURN_NOT_SHIPPED' USING ERRCODE='23514'; END IF;
  SELECT a.qty_consumed,b.quantite INTO allocation_qty,line_qty
    FROM public.bon_livraison_ligne b
    JOIN public.bon_livraison_ligne_allocations a ON a.bon_livraison_ligne_id=b.id
    JOIN public.stock_movement_lines ml ON ml.id=a.stock_movement_line_id
      AND ml.article_id=a.article_id AND ml.lot_id=a.lot_id AND ml.qty=a.qty_consumed
    JOIN public.stock_movements m ON m.id=ml.movement_id AND m.status='POSTED' AND m.movement_type='OUT'
      AND m.source_document_type='BON_LIVRAISON' AND m.source_document_id=NEW.delivery_id::text
      AND m.reason_code='BON_LIVRAISON_SHIPMENT' AND m.reversal_of_id IS NULL
    JOIN public.lots lot ON lot.id=NEW.lot_id AND lot.article_id=a.article_id AND lot.lot_status='QUARANTAINE'
    JOIN public.stock_movements r ON r.id=NEW.movement_id AND r.article_id=a.article_id
      AND r.movement_type='IN' AND r.status='POSTED' AND r.qty=NEW.quantity AND r.reason_code='CUSTOMER_RETURN'
      AND r.source_document_type='BON_LIVRAISON' AND r.source_document_id=NEW.delivery_id::text
    JOIN public.stock_movement_lines rl ON rl.movement_id=r.id AND rl.lot_id=lot.id
      AND rl.article_id=a.article_id AND rl.qty=NEW.quantity AND rl.unite=NEW.unit
    JOIN public.emplacements e ON e.id=rl.dst_emplacement_id AND e.magasin_id=rl.dst_magasin_id
      AND e.location_type='QUARANTINE' AND e.code=NEW.location_code
    WHERE b.id=NEW.line_id AND b.bon_livraison_id=NEW.delivery_id AND a.id=NEW.allocation_id
      AND a.qty_consumed>0 AND a.qty_consumed<=a.quantite AND a.lot_id=NEW.origin_lot_id
      AND ml.id=NEW.original_movement_line_id AND m.id=NEW.original_movement_id AND ml.unite=NEW.unit
      AND NOT EXISTS (SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=m.id AND rev.status IN ('DRAFT','POSTED'));
  IF NOT FOUND THEN RAISE EXCEPTION 'CUSTOMER_RETURN_SOURCE_CHANGED' USING ERRCODE='23514'; END IF;
  IF NEW.quantity + COALESCE((SELECT sum(quantity) FROM public.delivery_customer_returns
         WHERE allocation_id=NEW.allocation_id OR original_movement_line_id=NEW.original_movement_line_id),0) > allocation_qty
    OR NEW.quantity + COALESCE((SELECT sum(quantity) FROM public.delivery_customer_returns WHERE line_id=NEW.line_id),0) > line_qty
  THEN RAISE EXCEPTION 'CUSTOMER_RETURN_LIMIT' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER delivery_customer_returns_verify BEFORE INSERT ON public.delivery_customer_returns
  FOR EACH ROW EXECUTE FUNCTION public.fn_verify_delivery_customer_return();
CREATE TRIGGER delivery_customer_returns_immutable BEFORE UPDATE OR DELETE ON public.delivery_customer_returns
  FOR EACH ROW EXECUTE FUNCTION public.fn_protect_stock_immutable_evidence();

-- A direct stock edit must not release a returned lot. Even scrap and negative adjustments
-- need a recorded disposition first. Normal Quality 360 retains its partial-quantity ledger.
CREATE FUNCTION public.fn_delivery_customer_return_quality() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public AS $$
DECLARE
  target uuid;
  release_requested boolean;
  latest_decision text;
  released numeric;
BEGIN
  release_requested := TG_TABLE_NAME='lots';
  IF release_requested THEN target:=NEW.id; ELSE target:=OLD.lot_id; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.delivery_customer_returns WHERE lot_id=target) THEN RETURN NEW; END IF;
  SELECT d.decision,c.qty_released INTO latest_decision,released
  FROM public.delivery_customer_returns r
  JOIN LATERAL (
    SELECT q.id,q.validation_date,q.qty_released,q.qty_population,q.unite
    FROM public.quality_control q WHERE q.lot_id=target AND q.source_type='LOT'
      AND q.source_id=target::text AND q.trigger_type='RECHECK' AND q.status::text<>'CANCELLED'
    ORDER BY q.control_date DESC,q.id DESC LIMIT 1
  ) c ON c.validation_date IS NOT NULL AND c.qty_population<=r.quantity AND upper(trim(c.unite))=upper(trim(r.unit))
  JOIN public.quality_release_decision d ON d.quality_control_id=c.id AND d.object_type='LOT'
    AND d.object_id=target::text AND upper(trim(d.unite))=upper(trim(r.unit))
  WHERE r.lot_id=target ORDER BY d.decided_at DESC,d.id DESC LIMIT 1;
  IF NOT FOUND OR latest_decision='HOLD' OR (release_requested AND
      (latest_decision NOT IN ('FULL','PARTIAL') OR COALESCE(released,0)<=0))
  THEN RAISE EXCEPTION 'CUSTOMER_RETURN_CONTROL_REQUIRED' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER delivery_customer_return_lot_release BEFORE UPDATE OF lot_status ON public.lots
  FOR EACH ROW WHEN (NEW.lot_status='LIBERE' AND OLD.lot_status IS DISTINCT FROM NEW.lot_status)
  EXECUTE FUNCTION public.fn_delivery_customer_return_quality();
CREATE TRIGGER delivery_customer_return_batch_debit BEFORE UPDATE OF qty_total,qty_reserved,qty_depreciated ON public.stock_batches
  FOR EACH ROW WHEN (OLD.lot_id IS NOT NULL AND
    (NEW.qty_total<OLD.qty_total OR NEW.qty_reserved>OLD.qty_reserved OR NEW.qty_depreciated>OLD.qty_depreciated))
  EXECUTE FUNCTION public.fn_delivery_customer_return_quality();

REVOKE ALL ON public.delivery_customer_returns FROM PUBLIC,cerp_app;
GRANT SELECT,INSERT ON public.delivery_customer_returns TO cerp_app;
COMMIT;
