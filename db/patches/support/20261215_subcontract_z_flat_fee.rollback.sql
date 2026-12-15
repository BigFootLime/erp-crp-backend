-- Maintenance only. Never remove recorded confirmation evidence.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
LOCK TABLE public.subcontract_work_packages IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.fn_subcontract_package_contract_626()'::regprocedure
      AND md5(replace(prosrc,E'\r',''))='6877697dfc0368494a3d391d5922d1e3' AND NOT prosecdef AND proconfig IS NULL)
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.subcontract_work_packages'::regclass
      AND NOT tgisinternal AND tgenabled IN ('O','A') AND tgname='trg_subcontract_package_contract_626'
      AND tgfoid='public.fn_subcontract_package_contract_626()'::regprocedure) THEN
    RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
END $guard$;
DO $rollback$
BEGIN
  IF EXISTS (SELECT 1 FROM public.subcontract_work_packages WHERE billing_mode<>'PER_PIECE' OR billing_confirmed_by IS NOT NULL OR billing_confirmed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'SUBCONTRACT_FLAT_FEE_EVIDENCE_EXISTS' USING ERRCODE='55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.subcontract_flat_fee_limit(uuid,uuid)'::regprocedure AND md5(replace(prosrc,E'\r',''))='df2d4c874d41a2f4c3b0bbea87321e1f') THEN
    RAISE EXCEPTION 'SUBCONTRACT_FLAT_FEE_FUNCTION_DRIFT' USING ERRCODE='55000';
  END IF;
END $rollback$;
CREATE OR REPLACE FUNCTION public.fn_subcontract_package_contract_626() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' AND NOT EXISTS(SELECT 1 FROM public.commande_fournisseur_ligne l JOIN public.commande_fournisseur c ON c.id=l.commande_id JOIN public.of_operations o ON o.id=NEW.of_operation_id AND o.of_id=l.of_id JOIN public.pieces_techniques_operations source ON source.id=o.source_piece_operation_id AND source.type_operation='SOUS_TRAITANCE' WHERE l.id=NEW.supplier_order_line_id AND l.type='SOUS_TRAITANCE' AND l.statut_ligne='ACTIVE' AND c.statut IN('ENVOYEE','ACCUSE_RECU','PARTIELLEMENT_RECUE')) THEN RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_CANONICAL_LINK_INVALID' USING ERRCODE='23514'; END IF;
 IF TG_OP='INSERT' AND NOT EXISTS(SELECT 1 FROM public.ged_documents WHERE id=NEW.ged_evidence_document_id AND archived_at IS NULL) THEN RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_GED_EVIDENCE_INVALID' USING ERRCODE='23503'; END IF;
 IF TG_OP='UPDATE' AND (NEW.supplier_order_line_id IS DISTINCT FROM OLD.supplier_order_line_id OR NEW.of_operation_id IS DISTINCT FROM OLD.of_operation_id OR NEW.unit IS DISTINCT FROM OLD.unit OR NEW.qty_planned IS DISTINCT FROM OLD.qty_planned OR NEW.ged_evidence_document_id IS DISTINCT FROM OLD.ged_evidence_document_id) THEN RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_IMMUTABLE' USING ERRCODE='55000'; END IF;
 IF TG_OP='UPDATE' AND NEW.status IN('CLOSED','CANCELLED') AND OLD.status='SENT' AND EXISTS(SELECT 1 FROM public.subcontract_work_package_ledger e WHERE e.package_id=OLD.id GROUP BY e.package_id HAVING COALESCE(sum(e.qty) FILTER (WHERE e.event_type='ISSUE'),0)<>COALESCE(sum(e.qty) FILTER (WHERE e.event_type='RETURN'),0)) THEN RAISE EXCEPTION 'SUBCONTRACT_CUSTODY_OPEN' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' AND OLD.status IN('CLOSED','CANCELLED') THEN RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_FINAL' USING ERRCODE='55000'; END IF; RETURN NEW;
END $$;
DROP FUNCTION public.subcontract_flat_fee_limit(uuid,uuid);
ALTER TABLE public.subcontract_work_packages DROP CONSTRAINT subcontract_package_billing_ck, DROP CONSTRAINT subcontract_package_billing_actor_fk;
DROP INDEX public.subcontract_package_billing_actor_idx;
ALTER TABLE public.subcontract_work_packages DROP COLUMN billing_mode,DROP COLUMN billing_confirmed_by,DROP COLUMN billing_confirmed_at;
COMMIT;
