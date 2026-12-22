BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- No update to any existing dispatch, returned quantity or customer requirement.
CREATE TABLE public.subcontract_shortfalls (
  package_id uuid PRIMARY KEY REFERENCES public.subcontract_work_packages(id) ON DELETE RESTRICT,
  origin_id uuid NOT NULL UNIQUE REFERENCES public.reception_subcontract_origins(id) ON DELETE RESTRICT,
  qty integer NOT NULL CHECK(qty>0),
  reason text NOT NULL CHECK(char_length(btrim(reason)) BETWEEN 3 AND 500),
  actor_id integer NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
DO $grants$
BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='cerp_app') THEN
    GRANT SELECT, INSERT ON public.subcontract_shortfalls TO cerp_app;
  END IF;
END;
$grants$;

-- A loss can close only the exact residual custody of a documented dispatch.
-- Lock before checking. At commit the package must be closed in this same transaction.
CREATE FUNCTION public.check_subcontract_shortfall() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $body$
BEGIN
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'SUBCONTRACT_SHORTFALL_IMMUTABLE' USING ERRCODE='55000'; END IF;
 IF TG_WHEN='AFTER' THEN
   IF NOT EXISTS(SELECT FROM public.subcontract_work_packages p WHERE p.id=NEW.package_id
      AND p.status='CLOSED' AND p.closed_by=NEW.actor_id) THEN
     RAISE EXCEPTION 'SUBCONTRACT_SHORTFALL_NOT_CLOSED' USING ERRCODE='23514';
   END IF;
   RETURN NEW;
 END IF;
 PERFORM 1 FROM public.subcontract_work_packages WHERE id=NEW.package_id AND status='SENT' FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(
   SELECT FROM public.reception_subcontract_origins o
   JOIN public.subcontract_work_packages p ON p.id=o.package_id
   JOIN public.reception_fournisseur_lignes l ON l.id=o.receipt_line_id AND l.commande_fournisseur_ligne_id=p.supplier_order_line_id
   JOIN public.receptions_fournisseurs r ON r.id=l.reception_id
   JOIN public.commande_fournisseur_ligne cl ON cl.id=l.commande_fournisseur_ligne_id
   JOIN public.commande_fournisseur c ON c.id=cl.commande_id AND c.fournisseur_id=r.fournisseur_id
   JOIN LATERAL (
     SELECT sum(qty) FILTER(WHERE event_type='ISSUE') AS issued, sum(qty) FILTER(WHERE event_type='RETURN') AS received
     FROM public.subcontract_work_package_ledger WHERE package_id=p.id
   ) q ON true
   WHERE o.id=NEW.origin_id AND p.id=NEW.package_id AND upper(trim(p.unit))='U'
     AND q.issued=p.qty_planned AND q.received>0 AND q.issued-q.received=NEW.qty
     AND r.status<>'CANCELLED' AND r.confirmation_state IS DISTINCT FROM 'DRAFT'
     AND c.statut IN ('PARTIELLEMENT_RECUE','ENVOYEE','ACCUSE_RECU')
     AND EXISTS(SELECT FROM public.reception_processing_events e WHERE e.receipt_line_id=l.id
        AND e.details->>'sourceIssueId'=o.issue_event_id::text AND e.details->>'verdict'='CONFORME')
 ) THEN RAISE EXCEPTION 'SUBCONTRACT_SHORTFALL_UNPROVEN' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END
$body$;
CREATE TRIGGER subcontract_shortfall_validate BEFORE INSERT OR UPDATE OR DELETE ON public.subcontract_shortfalls
FOR EACH ROW EXECUTE FUNCTION public.check_subcontract_shortfall();
CREATE CONSTRAINT TRIGGER subcontract_shortfall_closed AFTER INSERT ON public.subcontract_shortfalls
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_subcontract_shortfall();

DO $migration$
DECLARE old_def text; revised text; digest_before text;
BEGIN
 SELECT pg_get_functiondef(oid),md5(replace(prosrc,chr(13),'')) INTO old_def,digest_before
 FROM pg_proc WHERE oid='public.fn_subcontract_package_contract_626()'::regprocedure;
 IF digest_before IS DISTINCT FROM '6877697dfc0368494a3d391d5922d1e3' THEN RAISE EXCEPTION 'Unexpected package guard revision'; END IF;
 revised:=replace(old_def, $find$<>COALESCE(sum(e.qty) FILTER (WHERE e.event_type='RETURN'),0)$find$,
  $new$<>COALESCE(sum(e.qty) FILTER (WHERE e.event_type='RETURN'),0)
          + CASE WHEN NEW.status='CLOSED' THEN COALESCE((SELECT s.qty FROM public.subcontract_shortfalls s WHERE s.package_id=OLD.id),0) ELSE 0 END$new$);
 IF revised=old_def THEN RAISE EXCEPTION 'Missing custody check'; END IF;
 EXECUTE revised;
 SELECT pg_get_functiondef(oid),md5(replace(prosrc,chr(13),'')) INTO old_def,digest_before
 FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure;
 IF digest_before IS DISTINCT FROM '071943c9d9321d794272d9a796e38a2d' THEN RAISE EXCEPTION 'Unexpected completion guard revision'; END IF;
 revised:=replace(old_def,'DECLARE accounted numeric;', 'DECLARE lost numeric; accounted numeric;');
 revised:=replace(revised,'accounted := NEW.qty_good;', $new$
  SELECT COALESCE(sum(s.qty),0) INTO lost FROM public.subcontract_shortfalls s
  JOIN public.subcontract_work_packages p ON p.id=s.package_id WHERE p.of_operation_id=NEW.operation_id;
  IF lost IS DISTINCT FROM COALESCE((NEW.evidence->>'lostQuantity')::numeric,0)
      OR (lost>0 AND (NEW.evidence->>'materialProvider'='SUPPLIER' OR NEW.evidence ? 'isolatedQuantity')) THEN
    RAISE EXCEPTION 'SUBCONTRACT_SHORTFALL_MISMATCH' USING ERRCODE='23514';
  END IF;
  accounted := NEW.qty_good;$new$);
 revised:=replace(revised,'o.quantite_lancee>=accounted','o.quantite_lancee>=accounted+lost');
 revised:=replace(revised,'o.quantite_lancee))=accounted','o.quantite_lancee))=accounted+lost');
 revised:=replace(revised,'bool_and(issued=returned) AND sum(issued)=accounted',
   'bool_and(issued=returned+COALESCE((SELECT s.qty FROM public.subcontract_shortfalls s WHERE s.package_id=packages.id),0)) AND sum(issued)=accounted+lost');
 IF position('packages.id' in revised)=0 OR position('SUBCONTRACT_SHORTFALL_MISMATCH' in revised)=0 OR
   (length(revised)-length(replace(revised,'accounted+lost','')))<>3*length('accounted+lost') THEN
    RAISE EXCEPTION 'Missing completion guard clauses';
 END IF;
 EXECUTE revised;
END;
$migration$;
COMMIT;
