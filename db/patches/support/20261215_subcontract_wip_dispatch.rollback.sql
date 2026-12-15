-- Offline maintenance only, never remove evidence of a dispatched piece.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
LOCK TABLE public.subcontract_work_package_ledger IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.fn_subcontract_ledger_contract_626()'::regprocedure
      AND md5(replace(prosrc,E'\r',''))='3a53dc272d0097fc14450ddde1a72e08' AND NOT prosecdef AND proconfig IS NULL)
    OR (SELECT count(*) FROM pg_trigger WHERE tgrelid='public.subcontract_work_package_ledger'::regclass
      AND NOT tgisinternal AND tgenabled IN ('O','A') AND tgname IN ('trg_subcontract_ledger_contract_626',
        'trg_subcontract_ledger_immutable_626','subcontract_flow_968'))<>3 THEN
    RAISE EXCEPTION 'SUBCONTRACT_WIP_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
END $guard$;
DO $rollback$
BEGIN
  IF EXISTS (SELECT 1 FROM public.subcontract_work_package_ledger WHERE wip_predecessor_id IS NOT NULL OR lot_id IS NULL) THEN
    RAISE EXCEPTION 'SUBCONTRACT_WIP_EVIDENCE_EXISTS' USING ERRCODE='55000';
  END IF;
END $rollback$;
CREATE OR REPLACE FUNCTION public.fn_subcontract_ledger_contract_626() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE package_unit text; package_status text; issued numeric; returned numeric;
BEGIN
 SELECT unit,status INTO package_unit,package_status FROM public.subcontract_work_packages WHERE id=NEW.package_id FOR UPDATE;
 IF NOT FOUND OR package_status<>'SENT' THEN RAISE EXCEPTION 'SUBCONTRACT_PACKAGE_NOT_OPEN' USING ERRCODE='23514'; END IF;
 IF upper(btrim(NEW.unit))<>upper(btrim(package_unit)) THEN RAISE EXCEPTION 'SUBCONTRACT_UNIT_MISMATCH' USING ERRCODE='23514'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.lots WHERE id=NEW.lot_id AND lot_status=CASE WHEN NEW.event_type='ISSUE' THEN 'LIBERE' ELSE 'QUARANTAINE' END) THEN RAISE EXCEPTION 'SUBCONTRACT_LOT_QUALITY_GATE' USING ERRCODE='23514'; END IF;
 IF NEW.event_type='RETURN' THEN SELECT COALESCE(sum(qty) FILTER (WHERE event_type='ISSUE'),0),COALESCE(sum(qty) FILTER (WHERE event_type='RETURN'),0) INTO issued,returned FROM public.subcontract_work_package_ledger WHERE package_id=NEW.package_id; IF returned+NEW.qty>issued THEN RAISE EXCEPTION 'SUBCONTRACT_OVER_RETURN' USING ERRCODE='23514'; END IF; END IF; RETURN NEW;
END $$;
ALTER TABLE public.subcontract_work_package_ledger ALTER COLUMN lot_id SET NOT NULL,
  DROP CONSTRAINT subcontract_ledger_origin_ck, DROP CONSTRAINT subcontract_ledger_wip_fk;
DROP INDEX public.subcontract_ledger_wip_predecessor_idx;
ALTER TABLE public.subcontract_work_package_ledger DROP COLUMN wip_predecessor_id;
COMMIT;
