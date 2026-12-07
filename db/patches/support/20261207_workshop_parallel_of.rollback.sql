-- Manual only. Rebuilding the original indexes/exclusions aborts atomically
-- if parallel starts have created incompatible open or historical segments.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '90s';
LOCK TABLE public.production_pointages IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.production_pointages DROP CONSTRAINT production_pointages_machine_operator_no_overlap;
DO $rollback$
DECLARE
  resource text;
  cname text;
  previous text;
BEGIN
  FOREACH resource IN ARRAY ARRAY['operator','machine'] LOOP
    cname := 'production_pointages_' || resource || '_no_overlap';
    SELECT pg_get_constraintdef(oid) INTO STRICT previous FROM pg_constraint
      WHERE conrelid='public.production_pointages'::regclass AND conname=cname;
    IF previous NOT LIKE '%int8range%' THEN RAISE EXCEPTION 'Unexpected constraint %', cname; END IF;
    EXECUTE format('ALTER TABLE public.production_pointages DROP CONSTRAINT %I', cname);
    -- Running-only fallback means #274 did not install the historical constraint.
    IF previous LIKE '%DONE%' THEN
      EXECUTE format($sql$
        ALTER TABLE public.production_pointages ADD CONSTRAINT %I EXCLUDE USING gist (
          %I WITH =, tstzrange(start_ts,COALESCE(end_ts,'infinity'::timestamptz),'[)') WITH &&
        ) WHERE (status IN ('RUNNING','DONE') AND %s)
      $sql$, cname, CASE resource WHEN 'operator' THEN 'operator_user_id' ELSE 'machine_id' END,
        CASE resource WHEN 'operator' THEN 'activity_code IS DISTINCT FROM ''AUTO_MACHINE''' ELSE 'machine_id IS NOT NULL' END);
    END IF;
  END LOOP;
END
$rollback$;
DROP INDEX public.production_pointages_running_operator_uniq;
DROP INDEX public.production_pointages_running_machine_uniq;
CREATE UNIQUE INDEX production_pointages_running_operator_uniq ON public.production_pointages(operator_user_id)
  WHERE status='RUNNING' AND activity_code IS DISTINCT FROM 'AUTO_MACHINE';
CREATE UNIQUE INDEX production_pointages_running_machine_uniq ON public.production_pointages(machine_id)
  WHERE status='RUNNING' AND machine_id IS NOT NULL;
COMMIT;
