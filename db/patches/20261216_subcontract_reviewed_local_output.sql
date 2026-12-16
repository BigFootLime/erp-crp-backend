-- A prior local declaration may be counted as void only after an operator
-- reviewed this specific supplier operation. Never use SUM(qty_good)=0:
-- scrap, mixed declarations and generic corrections must still block closure.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

DO $pre$
DECLARE before_guard text;
BEGIN
  SELECT md5(replace(prosrc,E'\r','')) INTO before_guard FROM pg_proc
  WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure;
  IF before_guard NOT IN ('6445bce738cf78560bc2ce1a160b9b7e','071943c9d9321d794272d9a796e38a2d') OR before_guard IS NULL THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
  IF to_regprocedure('public.subcontract_local_output_reviewed(uuid)') IS NOT NULL AND
    NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=to_regprocedure('public.subcontract_local_output_reviewed(uuid)')
      AND md5(replace(prosrc,E'\r',''))='73c6c52aacf4efe9d804c488ef2dfeb7' AND NOT prosecdef) THEN
    RAISE EXCEPTION 'SUBCONTRACT_OUTPUT_REVIEW_DRIFT' USING ERRCODE='55000';
  END IF;
END $pre$;

CREATE OR REPLACE FUNCTION public.subcontract_local_output_reviewed(target uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public AS $review$
  SELECT (SELECT count(*) FROM public.production_quantity_declarations WHERE operation_id=target)=2
    AND EXISTS (
      SELECT 1
        FROM public.production_quantity_declarations d
        JOIN public.production_quantity_declarations c ON c.compensates_id=d.id
          AND c.operation_id=d.operation_id AND c.of_id=d.of_id AND c.pointage_id=d.pointage_id
        JOIN public.production_pointages p ON p.id=d.pointage_id AND p.of_id=d.of_id
          AND p.operation_id=d.operation_id AND p.end_ts IS NOT NULL AND p.status='DONE'
        JOIN public.of_operations op ON op.id=d.operation_id AND op.of_id=d.of_id
        JOIN public.production_pointage_events e ON e.pointage_id=p.id
          AND e.event_type='DECLARE_QUANTITY' AND e.user_id=c.declared_by
          AND e.new_values->>'review'='SUBCONTRACT_VOID_LOCAL_V1'
          AND e.new_values->>'compensates'=d.id::text AND e.new_values->>'declaration_id'=c.id::text
          AND e.new_values->>'operation_id'=target::text AND e.note=c.compensation_reason
        JOIN public.subcontract_work_packages w ON w.of_operation_id=op.id
          AND e.new_values->>'package_id'=w.id::text AND w.qty_planned=d.qty_good
        JOIN public.erp_audit_logs a ON a.entity_type='production_quantity_declarations' AND a.entity_id=d.id::text
          AND a.user_id=c.declared_by AND a.action='production.execution.compensate-quantity'
          AND a.details->>'review'='SUBCONTRACT_VOID_LOCAL_V1'
          AND a.details->>'compensation_id'=c.id::text AND a.details->>'package_id'=w.id::text
       WHERE d.operation_id=target AND d.compensates_id IS NULL
         AND d.non_conformity_id IS NULL AND c.non_conformity_id IS NULL
         AND d.qty_good>0 AND c.qty_good=-d.qty_good AND d.unite IS NOT DISTINCT FROM c.unite
         AND d.qty_scrap=0 AND d.qty_rework=0 AND d.qty_pending_control=0
         AND c.qty_scrap=0 AND c.qty_rework=0 AND c.qty_pending_control=0
         AND c.declared_at>=d.declared_at AND length(btrim(c.compensation_reason))>=10
         AND NULLIF(btrim(c.idempotency_key),'') IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM public.production_quantity_declarations more
                        WHERE more.compensates_id IN(d.id,c.id) AND more.id<>c.id)
    );
$review$;
REVOKE EXECUTE ON FUNCTION public.subcontract_local_output_reviewed(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.subcontract_local_output_reviewed(uuid) TO cerp_app;

DO $guard$
DECLARE installed text; original_hash text;
BEGIN
  SELECT replace(pg_get_functiondef(oid),E'\r',''),md5(replace(prosrc,E'\r','')) INTO installed,original_hash
  FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure;
  IF original_hash='071943c9d9321d794272d9a796e38a2d' THEN RETURN; END IF;
  IF original_hash IS DISTINCT FROM '6445bce738cf78560bc2ce1a160b9b7e' THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
  EXECUTE replace(installed,
    'IF EXISTS(SELECT 1 FROM public.production_quantity_declarations WHERE operation_id=NEW.operation_id) THEN',
    'IF EXISTS(SELECT 1 FROM public.production_quantity_declarations WHERE operation_id=NEW.operation_id) AND NOT public.subcontract_local_output_reviewed(NEW.operation_id) THEN');
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure
    AND md5(replace(prosrc,E'\r',''))='071943c9d9321d794272d9a796e38a2d') THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_GUARD_VERIFICATION_FAILED' USING ERRCODE='55000';
  END IF;
END $guard$;
COMMIT;
