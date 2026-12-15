-- Separate the immutable financial PO line from the confirmed physical target.
-- Do not infer a fee from a historical line or change a price, receipt or dispatch.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
LOCK TABLE public.subcontract_work_packages IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.fn_subcontract_package_contract_626()'::regprocedure
      AND md5(replace(prosrc,E'\r',''))='9d76b064fa0cc450af9dadd9487b87d7' AND NOT prosecdef AND proconfig IS NULL)
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.subcontract_work_packages'::regclass
      AND NOT tgisinternal AND tgenabled IN ('O','A') AND tgname='trg_subcontract_package_contract_626'
      AND tgfoid='public.fn_subcontract_package_contract_626()'::regprocedure) THEN
    RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
END $guard$;
ALTER TABLE public.subcontract_work_packages
  ADD COLUMN billing_mode text NOT NULL DEFAULT 'PER_PIECE',
  ADD COLUMN billing_confirmed_by integer,
  ADD COLUMN billing_confirmed_at timestamptz,
  ADD CONSTRAINT subcontract_package_billing_actor_fk FOREIGN KEY(billing_confirmed_by) REFERENCES public.users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT subcontract_package_billing_ck CHECK (
    (billing_mode='PER_PIECE' AND billing_confirmed_by IS NULL AND billing_confirmed_at IS NULL) OR
    (billing_mode='FLAT_FEE' AND billing_confirmed_by IS NOT NULL AND billing_confirmed_at IS NOT NULL
     AND qty_planned BETWEEN 2 AND 99999999999 AND qty_planned=trunc(qty_planned)));
CREATE INDEX subcontract_package_billing_actor_idx ON public.subcontract_work_packages(billing_confirmed_by)
  WHERE billing_confirmed_by IS NOT NULL;
CREATE FUNCTION public.subcontract_flat_fee_limit(target_line uuid,target_op uuid) RETURNS numeric
LANGUAGE sql STABLE STRICT SECURITY INVOKER SET search_path=pg_catalog,public AS $limit$
-- Physical pieces eligible for explicit confirmation. No stock assumption.
-- Only this OF's immediate, active predecessors support the upper bound.
-- An absent native declaration never implies one piece or the full OF.
WITH scope AS (
  SELECT op.id AS operation_id,op.of_id,op.phase,fab.quantite_lancee AS launched,
         source.preparation_snapshot->'purchase'->>'id' AS purchase_id
  FROM public.commande_fournisseur_ligne l
  JOIN public.commande_fournisseur c ON c.id=l.commande_id
  JOIN public.of_operations op ON op.id=target_op AND op.of_id=l.of_id
  JOIN public.ordres_fabrication fab ON fab.id=op.of_id
  JOIN public.subcontract_purchase_origins source
    ON source.line_id=l.id AND source.operation_id=op.id AND source.of_id=op.of_id
  JOIN public.pieces_techniques_operations phase
    ON phase.id=op.source_piece_operation_id AND phase.type_operation='SOUS_TRAITANCE'
  LEFT JOIN public.subcontract_work_packages p ON p.supplier_order_line_id=l.id
  WHERE l.id=target_line AND l.type='SOUS_TRAITANCE' AND l.statut_ligne='ACTIVE'
    AND c.statut IN ('ENVOYEE','ACCUSE_RECU','PARTIELLEMENT_RECUE')
    AND l.quantite=1 AND l.qty_annulee=0 AND COALESCE(l.qty_confirmee,1)=1
    AND COALESCE(l.coef_conversion,1)=1
    AND upper(btrim(l.unite)) IN ('U','UNITE','UNITÉ','UNIT','PCE','PC','PCS','PIECE','PIÈCE')
    AND upper(btrim(COALESCE(l.unite_stock,l.unite)))=upper(btrim(l.unite))
    AND source.preparation_snapshot->>'materialProvider' IS DISTINCT FROM 'SUPPLIER'
    AND fab.statut NOT IN ('ANNULE','TERMINE','CLOTURE')
    AND op.status::text NOT IN ('CANCELLED','BLOCKED','DONE')
    AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions rv WHERE rv.id=op.revision_id AND rv.statut='ACTIVE'))
    AND to_jsonb(op)->>'conversion_input_qty' IS NULL
    AND (p.id IS NULL OR (p.status='SENT' AND p.qty_planned=1 AND p.billing_mode='PER_PIECE'
      AND p.of_operation_id=op.id AND NOT EXISTS (
        SELECT 1 FROM public.subcontract_work_package_ledger e WHERE e.package_id=p.id)))
    AND NOT EXISTS (SELECT 1 FROM public.reception_fournisseur_lignes r WHERE r.commande_fournisseur_ligne_id=l.id)
), links AS (
  SELECT d.predecessor_id AS predecessor FROM scope s JOIN public.planning_operation_dependencies d
    ON d.successor_id='op:'||s.operation_id::text AND d.predecessor_id LIKE 'op:%'
), route AS (
  SELECT prior.id,prior.phase,prior.status::text AS state FROM scope s
    JOIN public.of_operations prior ON prior.of_id=s.of_id
   WHERE prior.id<>s.operation_id AND prior.status::text<>'CANCELLED'
     AND (prior.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions rv WHERE rv.id=prior.revision_id AND rv.statut='ACTIVE'))
), previous AS (
  SELECT p.id,p.state FROM links d LEFT JOIN route p ON d.predecessor='op:'||p.id::text
  UNION ALL
  (SELECT p.id,p.state FROM route p CROSS JOIN scope s
    WHERE NOT EXISTS (SELECT 1 FROM links) AND (p.phase,p.id)<(s.phase,s.operation_id)
    ORDER BY p.phase DESC,p.id DESC LIMIT 1)
), approved AS (
  SELECT min(CASE WHEN p.state IN ('DONE','RUNNING') THEN COALESCE(q.good,
    (SELECT SUM(b.released_quantity) FROM public.production_transfer_batches b
      WHERE b.operation_id=p.id AND b.successor_operation_id=target_op AND b.subcontract_origin_id IS NOT NULL),0)
    ELSE 0 END) AS qty
  FROM previous p LEFT JOIN public.production_operation_quantities q ON q.operation_id=p.id
), allocated AS (
  SELECT COALESCE(sum(CASE WHEN wp.billing_mode='FLAT_FEE' THEN wp.qty_planned
               ELSE greatest(0,l.quantite-COALESCE(l.qty_annulee,0)) END),0) AS qty
  FROM scope s JOIN public.subcontract_purchase_origins peer
    ON peer.operation_id=s.operation_id AND peer.of_id=s.of_id AND peer.line_id<>target_line
  JOIN public.commande_fournisseur_ligne l ON l.id=peer.line_id AND l.statut_ligne='ACTIVE'
  JOIN public.commande_fournisseur c ON c.id=l.commande_id AND c.statut<>'ANNULEE'
  LEFT JOIN public.subcontract_work_packages wp ON wp.supplier_order_line_id=l.id
  WHERE s.purchase_id IS NULL OR peer.preparation_snapshot->'purchase'->>'id' IS NULL
     OR peer.preparation_snapshot->'purchase'->>'id'=s.purchase_id
)
SELECT COALESCE((SELECT CASE WHEN x.maximum>=2 AND x.maximum<=99999999999 THEN x.maximum ELSE 0 END
 FROM (SELECT floor(least(COALESCE(s.launched,0),COALESCE(a.qty,0))-r.qty) AS maximum
       FROM scope s CROSS JOIN approved a CROSS JOIN allocated r) x),0)::numeric;
$limit$;
REVOKE ALL ON FUNCTION public.subcontract_flat_fee_limit(uuid,uuid) FROM PUBLIC;
DO $grants$ BEGIN IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='cerp_app') THEN
  GRANT EXECUTE ON FUNCTION public.subcontract_flat_fee_limit(uuid,uuid) TO cerp_app;
END IF; END $grants$;
CREATE OR REPLACE FUNCTION public.fn_subcontract_package_contract_626() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' AND NOT EXISTS(SELECT 1 FROM public.commande_fournisseur_ligne l JOIN public.commande_fournisseur c ON c.id=l.commande_id JOIN public.of_operations o ON o.id=NEW.of_operation_id AND o.of_id=l.of_id JOIN public.pieces_techniques_operations source ON source.id=o.source_piece_operation_id AND source.type_operation='SOUS_TRAITANCE' WHERE l.id=NEW.supplier_order_line_id AND l.type='SOUS_TRAITANCE' AND l.statut_ligne='ACTIVE' AND c.statut IN('ENVOYEE','ACCUSE_RECU','PARTIELLEMENT_RECUE')) THEN RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_CANONICAL_LINK_INVALID' USING ERRCODE='23514'; END IF;
 IF TG_OP='INSERT' AND NOT EXISTS(SELECT 1 FROM public.ged_documents WHERE id=NEW.ged_evidence_document_id AND archived_at IS NULL) THEN RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_GED_EVIDENCE_INVALID' USING ERRCODE='23503'; END IF;
 IF TG_OP='UPDATE' AND (
   NEW.supplier_order_line_id IS DISTINCT FROM OLD.supplier_order_line_id
   OR NEW.of_operation_id IS DISTINCT FROM OLD.of_operation_id
   OR NEW.unit IS DISTINCT FROM OLD.unit
   OR NEW.ged_evidence_document_id IS DISTINCT FROM OLD.ged_evidence_document_id
   OR ((NEW.qty_planned,NEW.billing_mode,NEW.billing_confirmed_by,NEW.billing_confirmed_at)
       IS DISTINCT FROM (OLD.qty_planned,OLD.billing_mode,OLD.billing_confirmed_by,OLD.billing_confirmed_at)
     AND NOT (OLD.status='SENT' AND OLD.qty_planned=1 AND OLD.billing_mode='PER_PIECE'
       AND NEW.billing_mode='FLAT_FEE' AND NEW.row_version=OLD.row_version+1
       AND to_jsonb(NEW)-ARRAY['billing_mode','billing_confirmed_by','billing_confirmed_at','row_version','qty_planned']
          =to_jsonb(OLD)-ARRAY['billing_mode','billing_confirmed_by','billing_confirmed_at','row_version','qty_planned']))
 ) THEN RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_IMMUTABLE' USING ERRCODE='55000'; END IF;
 IF NEW.billing_mode='FLAT_FEE' AND (TG_OP='INSERT' OR OLD.billing_mode='PER_PIECE') THEN
   PERFORM 1 FROM public.of_operations op JOIN public.commande_fournisseur_ligne l ON l.of_id=op.of_id
      JOIN public.commande_fournisseur cf ON cf.id=l.commande_id
      JOIN public.ged_documents d ON d.id=NEW.ged_evidence_document_id AND d.archived_at IS NULL
     WHERE op.id=NEW.of_operation_id AND l.id=NEW.supplier_order_line_id
       AND upper(btrim(l.unite))=upper(btrim(NEW.unit))
     FOR UPDATE OF op,l,cf;
   IF NOT FOUND OR NEW.status<>'SENT' OR NEW.billing_confirmed_by IS NULL
       OR (TG_OP='INSERT' AND NEW.created_by IS DISTINCT FROM NEW.billing_confirmed_by)
       OR NEW.qty_planned>public.subcontract_flat_fee_limit(NEW.supplier_order_line_id,NEW.of_operation_id) THEN
     RAISE EXCEPTION 'SUBCONTRACT_FLAT_FEE_NOT_ELIGIBLE' USING ERRCODE='23514';
   END IF;
   NEW.billing_confirmed_at:=clock_timestamp();
 END IF;
 IF TG_OP='UPDATE' AND NEW.status IN('CLOSED','CANCELLED') AND OLD.status='SENT' AND EXISTS(SELECT 1 FROM public.subcontract_work_package_ledger e WHERE e.package_id=OLD.id GROUP BY e.package_id HAVING COALESCE(sum(e.qty) FILTER (WHERE e.event_type='ISSUE'),0)<>COALESCE(sum(e.qty) FILTER (WHERE e.event_type='RETURN'),0)) THEN RAISE EXCEPTION 'SUBCONTRACT_CUSTODY_OPEN' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' AND OLD.status IN('CLOSED','CANCELLED') THEN RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_FINAL' USING ERRCODE='55000'; END IF; RETURN NEW;
END $$;
COMMIT;
