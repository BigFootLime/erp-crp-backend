-- Supplier-provided material has receipt evidence and no CRP dispatch ledger.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='90s';

CREATE TABLE public.subcontract_supplier_receipt_proofs (
  receipt_line_id uuid PRIMARY KEY REFERENCES public.reception_fournisseur_lignes(id) ON DELETE RESTRICT,
  order_line_id uuid NOT NULL REFERENCES public.commande_fournisseur_ligne(id) ON DELETE RESTRICT,
  operation_id uuid NOT NULL REFERENCES public.of_operations(id) ON DELETE RESTRICT,
  lot_id uuid NOT NULL REFERENCES public.lots(id) ON DELETE RESTRICT,
  quality_control_id uuid NOT NULL UNIQUE REFERENCES public.quality_control(id) ON DELETE RESTRICT,
  quantity numeric(14,4) NOT NULL CHECK(quantity>0 AND quantity=trunc(quantity)),
  plan jsonb NOT NULL CHECK(jsonb_typeof(plan)='object'),
  documents jsonb NOT NULL CHECK(jsonb_typeof(documents)='array' AND jsonb_array_length(documents)=3),
  recorded_by integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.guard_subcontract_supplier_receipt_proof()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $proof$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'SUBCONTRACT_SUPPLIER_PROOF_IMMUTABLE' USING ERRCODE='55000'; END IF;
  PERFORM 1 FROM public.of_operations WHERE id=NEW.operation_id FOR UPDATE;
  IF NOT EXISTS (
    SELECT 1 FROM public.reception_fournisseur_lignes l
    JOIN public.receptions_fournisseurs r ON r.id=l.reception_id
    JOIN public.commande_fournisseur_ligne cl ON cl.id=l.commande_fournisseur_ligne_id
    JOIN public.commande_fournisseur cf ON cf.id=cl.commande_id AND cf.fournisseur_id=r.fournisseur_id
    JOIN public.commande_fournisseur_document frozen ON frozen.commande_id=cf.id AND frozen.version=cf.version_document
    JOIN public.subcontract_purchase_origins origin ON origin.line_id=cl.id AND origin.operation_id=NEW.operation_id
    JOIN public.of_operations op ON op.id=origin.operation_id AND op.of_id=origin.of_id
    JOIN public.quality_control q ON q.id=NEW.quality_control_id AND q.reception_ligne_id=l.id
      AND q.lot_id=l.lot_id AND q.operation_id=op.id AND q.status='VALIDATED' AND q.verdict='CONFORME'
      AND q.qty_conforming=NEW.quantity
    WHERE l.id=NEW.receipt_line_id AND cl.id=NEW.order_line_id AND l.lot_id=NEW.lot_id
      AND upper(trim(l.stock_unit))='U' AND l.qty_received=NEW.quantity AND l.stock_conversion_coef=1
      AND r.confirmation_state='CONFIRMED' AND r.status IN ('OPEN','CLOSED') AND cf.statut IN ('PARTIELLEMENT_RECUE','RECUE','CLOTUREE')
      AND cl.statut_ligne='ACTIVE' AND cl.type='SOUS_TRAITANCE' AND origin.material_origin_id IS NULL
      AND origin.preparation_snapshot->>'materialProvider'='SUPPLIER'
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(frozen.payload->'official_snapshot'->'subcontract_services','[]'::jsonb)) service
        WHERE service->>'lineId'=cl.id::text AND service->>'materialProvider'='SUPPLIER' AND service->'plan'=NEW.plan)
      AND NOT EXISTS(SELECT 1 FROM public.subcontract_work_packages p WHERE p.of_operation_id=op.id)
      AND NOT EXISTS(SELECT 1 FROM public.production_quantity_declarations pd WHERE pd.operation_id=op.id)
      AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['BON_LIVRAISON','CERTIFICAT_CONFORMITE','CERTIFICAT_MATIERE']) kind
        WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.documents) evidence
          JOIN public.reception_fournisseur_documents doc ON doc.id::text=evidence->>'id'
          WHERE evidence->>'kind'=kind AND doc.sha256=evidence->>'sha256' AND doc.removed_at IS NULL
            AND doc.reception_id=r.id AND (doc.reception_line_id=l.id OR (kind='BON_LIVRAISON' AND doc.reception_line_id IS NULL))
            AND (doc.document_type=kind OR (kind='CERTIFICAT_CONFORMITE' AND doc.document_type='AUTRE'
              AND upper(trim(doc.label))=kind))))
  ) THEN RAISE EXCEPTION 'SUBCONTRACT_SUPPLIER_PROOF_INVALID' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $proof$;
CREATE TRIGGER subcontract_supplier_receipt_proof BEFORE INSERT OR UPDATE OR DELETE
  ON public.subcontract_supplier_receipt_proofs FOR EACH ROW EXECUTE FUNCTION public.guard_subcontract_supplier_receipt_proof();
GRANT SELECT, INSERT ON public.subcontract_supplier_receipt_proofs TO cerp_app;
CREATE INDEX subcontract_supplier_receipt_proofs_operation ON public.subcontract_supplier_receipt_proofs(operation_id);
CREATE INDEX subcontract_supplier_receipt_proofs_documents ON public.subcontract_supplier_receipt_proofs
  USING gin(documents jsonb_path_ops);

ALTER TABLE public.production_transfer_batches
  ADD COLUMN supplier_subcontract_receipt_line_id uuid
    REFERENCES public.subcontract_supplier_receipt_proofs(receipt_line_id) ON DELETE RESTRICT,
  ADD CONSTRAINT production_transfer_batches_single_subcontract_source
    CHECK (supplier_subcontract_receipt_line_id IS NULL OR (material_debit_id IS NULL AND subcontract_origin_id IS NULL));
CREATE UNIQUE INDEX production_transfer_supplier_subcontract_line
  ON public.production_transfer_batches(supplier_subcontract_receipt_line_id) WHERE supplier_subcontract_receipt_line_id IS NOT NULL;
CREATE OR REPLACE FUNCTION public.guard_supplier_subcontract_transfer()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $transfer$
BEGIN
  IF TG_OP='UPDATE' AND OLD.supplier_subcontract_receipt_line_id IS NOT NULL
    AND (NEW.supplier_subcontract_receipt_line_id,NEW.operation_id,NEW.successor_operation_id,NEW.quantity)
    IS DISTINCT FROM (OLD.supplier_subcontract_receipt_line_id,OLD.operation_id,OLD.successor_operation_id,OLD.quantity)
  THEN RAISE EXCEPTION 'SUBCONTRACT_SUPPLIER_TRANSFER_SOURCE_IMMUTABLE' USING ERRCODE='55000'; END IF;
  IF NEW.supplier_subcontract_receipt_line_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.subcontract_supplier_receipt_proofs p
    JOIN public.of_operations a ON a.id=p.operation_id
    JOIN public.of_operations b ON b.id=NEW.successor_operation_id AND b.of_id=a.of_id
    WHERE p.receipt_line_id=NEW.supplier_subcontract_receipt_line_id AND p.operation_id=NEW.operation_id
      AND p.quantity=NEW.quantity AND NEW.released_quantity<=p.quantity AND b.phase>a.phase
      AND a.status::text NOT IN('CANCELLED','BLOCKED') AND b.status::text NOT IN('CANCELLED','BLOCKED')
      AND (a.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions ar WHERE ar.id=a.revision_id AND ar.statut='ACTIVE'))
      AND (b.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions br WHERE br.id=b.revision_id AND br.statut='ACTIVE'))
      AND (EXISTS(SELECT 1 FROM public.planning_operation_dependencies edge
        WHERE edge.predecessor_id='op:'||a.id::text AND edge.successor_id='op:'||b.id::text)
        OR (b.id=(SELECT route.id FROM public.of_operations route WHERE route.of_id=a.of_id AND route.status::text<>'CANCELLED'
              AND (route.phase,route.id)>(a.phase,a.id)
              AND (route.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions rr WHERE rr.id=route.revision_id AND rr.statut='ACTIVE'))
              ORDER BY route.phase,route.id LIMIT 1)
          AND NOT EXISTS(SELECT 1 FROM public.planning_operation_dependencies edge
            WHERE edge.successor_id='op:'||b.id::text AND edge.predecessor_id LIKE 'op:%')))
  ) THEN RAISE EXCEPTION 'SUBCONTRACT_SUPPLIER_TRANSFER_INVALID' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $transfer$;
CREATE TRIGGER supplier_subcontract_transfer BEFORE INSERT OR UPDATE
  ON public.production_transfer_batches FOR EACH ROW EXECUTE FUNCTION public.guard_supplier_subcontract_transfer();

DO $version$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace
    AND proname='subcontract_receipt_transferred_968' AND md5(replace(prosrc,E'\r',''))='b3adec0f332e3a8c2d8cea59297f39ca')
  THEN RAISE EXCEPTION 'SUBCONTRACT_TRANSFER_READER_DRIFT' USING ERRCODE='55000'; END IF;
END $version$;

CREATE OR REPLACE FUNCTION public.subcontract_receipt_transferred_968(receipt uuid) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $reader$
  SELECT COALESCE(sum(released_quantity),0) FROM public.production_transfer_batches b
  LEFT JOIN public.reception_subcontract_origins o ON o.id=b.subcontract_origin_id
  WHERE o.receipt_line_id=receipt OR b.supplier_subcontract_receipt_line_id=receipt
$reader$;

CREATE OR REPLACE FUNCTION public.subcontract_supplier_completion_verified(target_operation uuid, target_quantity numeric, proof_ids jsonb)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $completion$
  SELECT count(*)>0 AND COALESCE(sum(p.quantity),0)=target_quantity
    AND count(*)=(SELECT count(*) FROM public.subcontract_supplier_receipt_proofs all_proofs WHERE all_proofs.operation_id=target_operation)
    AND count(*)=jsonb_array_length(proof_ids)
    AND bool_and((
      SELECT COALESCE(sum(b.released_quantity),0) FROM public.production_transfer_batches b
      WHERE b.operation_id=target_operation AND b.supplier_subcontract_receipt_line_id=p.receipt_line_id
    ) + (
      SELECT COALESCE(sum(receipt.qty_ok),0) FROM public.reception_processing_events e
      JOIN public.of_operations op ON op.id=target_operation
      JOIN public.of_receipts receipt ON receipt.id=(e.details->>'productionReceiptId')::uuid AND receipt.of_id=op.of_id
        AND receipt.quality_status='LIBERE' AND receipt.qty_ok=p.quantity
      JOIN public.stock_movements m ON m.id=receipt.stock_movement_id AND m.status='POSTED'
        AND m.source_document_type='OF' AND m.source_document_id=op.of_id::text AND m.movement_type='IN' AND m.qty=receipt.qty_ok
      JOIN public.articles article ON article.id=m.article_id AND article.article_category='fabrique'
        AND article.piece_technique_id=(SELECT o.piece_technique_id FROM public.ordres_fabrication o WHERE o.id=op.of_id)
      WHERE e.receipt_line_id=p.receipt_line_id AND e.event_type='SUBCONTRACT_FINISHED_STOCK'
        AND e.details->>'operationId'=target_operation::text AND e.details->>'materialProvider'='SUPPLIER'
        AND e.details->>'sourceLotId'=p.lot_id::text AND e.details->>'stockMovementId'=m.id::text
        AND receipt.qty_ok=(SELECT sum(route.quantity) FROM public.production_receipt_lane_routes route WHERE route.receipt_id=receipt.id)
        AND EXISTS(SELECT 1 FROM public.stock_movement_lines movement_line
          JOIN public.stock_lot_genealogy_edges edge ON edge.child_lot_id=movement_line.lot_id AND edge.parent_lot_id=p.lot_id
            AND edge.operation_type='TRANSFORM' AND edge.qty_contributed=p.quantity
          WHERE movement_line.movement_id=m.id AND movement_line.lot_id::text=e.details->>'stockLotId' AND movement_line.qty=p.quantity)
        AND NOT EXISTS(SELECT 1 FROM public.of_operations successor
          WHERE successor.of_id=op.of_id AND successor.status::text<>'CANCELLED'
            AND (successor.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions rev WHERE rev.id=successor.revision_id AND rev.statut='ACTIVE'))
            AND ((successor.phase,successor.id)>(op.phase,op.id)
              OR EXISTS(SELECT 1 FROM public.planning_operation_dependencies dependency
                WHERE dependency.predecessor_id='op:'||op.id::text AND dependency.successor_id='op:'||successor.id::text)))
    ) = p.quantity)
  FROM public.subcontract_supplier_receipt_proofs p
  WHERE p.operation_id=target_operation AND proof_ids ? p.receipt_line_id::text
$completion$;

CREATE OR REPLACE FUNCTION public.guard_subcontract_supplier_document()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $document$
BEGIN
  IF EXISTS(SELECT 1 FROM public.subcontract_supplier_receipt_proofs p
    WHERE p.documents @> jsonb_build_array(jsonb_build_object('id',OLD.id::text)))
  THEN RAISE EXCEPTION 'SUBCONTRACT_SUPPLIER_DOCUMENT_FROZEN' USING ERRCODE='55000'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $document$;
CREATE TRIGGER subcontract_supplier_receipt_document BEFORE DELETE OR UPDATE OF removed_at,sha256,storage_path,
  reception_id,reception_line_id,document_type,label,size_bytes
  ON public.reception_fournisseur_documents FOR EACH ROW EXECUTE FUNCTION public.guard_subcontract_supplier_document();

ALTER TABLE public.subcontract_operation_completions
  DROP CONSTRAINT subcontract_operation_completions_evidence_check,
  ADD CONSTRAINT subcontract_operation_completions_evidence_check CHECK(
    COALESCE(jsonb_typeof(evidence)='object' AND CASE
      WHEN evidence->>'materialProvider'='SUPPLIER' THEN
        jsonb_typeof(evidence->'supplierReceiptLines')='array' AND jsonb_array_length(evidence->'supplierReceiptLines')>0
      ELSE jsonb_typeof(evidence->'packageIds')='array' AND jsonb_array_length(evidence->'packageIds')>0
    END, false)
  );

-- Preserve the installed CRP guard byte for byte except for a supplier-proof
-- branch after its shared operation/predecessor check. Refuse unknown bodies.
DO $guard$
DECLARE existing text; updated text; anchor text;
BEGIN
  SELECT pg_get_functiondef(oid) INTO existing FROM pg_proc
    WHERE pronamespace='public'::regnamespace AND proname='guard_subcontract_completion_1273' AND pronargs=0
      AND md5(replace(prosrc,E'\r','')) IN ('28cdd52fec5aae7cd2297cc4ed5373f6','9d9de2e568be5a82f44dd933faa9d965');
  anchor := E'  IF NOT EXISTS(\n    WITH packages AS(';
  updated := replace(replace(existing,E'\r',''),anchor,
    $supplier$  IF NEW.evidence->>'materialProvider'='SUPPLIER' THEN
    IF NOT public.subcontract_supplier_completion_verified(NEW.operation_id, NEW.qty_good, NEW.evidence->'supplierReceiptLines') THEN
      RAISE EXCEPTION 'SUBCONTRACT_SUPPLIER_COMPLETION_INVALID' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
$supplier$ || anchor);
  IF existing IS NULL OR updated=replace(existing,E'\r','') THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
  EXECUTE updated;
END $guard$;
COMMIT;
