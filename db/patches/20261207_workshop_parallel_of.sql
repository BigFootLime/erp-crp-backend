BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '90s';

-- The two GiST exclusions continue to arbitrate even concurrent inserts.
-- A workshop segment occupies its OF. Other activities retain the full range
-- and thus remain exclusive against both workshop and non-workshop segments.
-- #274 could omit a historical exclusion when old data already overlapped.
-- In that case enforce it only on open rows, as the old unique indexes did.
DO $patch$
DECLARE
  resource text;
  resource_key text;
  exclusion_name text;
  predicate text;
BEGIN
  FOREACH resource IN ARRAY ARRAY['operator', 'machine'] LOOP
    resource_key := CASE resource WHEN 'operator' THEN 'operator_user_id' ELSE 'machine_id' END;
    exclusion_name := 'production_pointages_' || resource || '_no_overlap';
    predicate := CASE resource WHEN 'operator' THEN 'activity_code IS DISTINCT FROM ''AUTO_MACHINE'''
                               ELSE 'machine_id IS NOT NULL' END;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.production_pointages'::regclass
               AND conname = exclusion_name AND pg_get_constraintdef(oid) LIKE '%int8range%') THEN
      CONTINUE;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.production_pointages'::regclass
               AND conname = exclusion_name) THEN
      EXECUTE format('ALTER TABLE public.production_pointages DROP CONSTRAINT %I', exclusion_name);
      predicate := predicate || ' AND status IN (''RUNNING'', ''DONE'')';
    ELSE
      predicate := predicate || ' AND status = ''RUNNING''';
    END IF;
    EXECUTE format($sql$
      ALTER TABLE public.production_pointages ADD CONSTRAINT %I EXCLUDE USING gist (
        %I WITH =,
        (CASE WHEN operation_id IS NOT NULL AND (
                activity_code IN ('PRODUCTION','SETUP','CONTROL','AUTO_MACHINE')
                OR (previous_segment_id IS NOT NULL AND context_snapshot->>'activity_code' IN ('PRODUCTION','SETUP','CONTROL','AUTO_MACHINE'))
              )
              THEN int8range(of_id,of_id,'[]') ELSE int8range(NULL,NULL) END) WITH &&,
        tstzrange(start_ts,COALESCE(end_ts,'infinity'::timestamptz),'[)') WITH &&
      ) WHERE (%s)
    $sql$, exclusion_name, resource_key, predicate);
    IF resource = 'machine' THEN
      -- A station cannot be taken over while a different operator owns it.
      EXECUTE format($sql$
        ALTER TABLE public.production_pointages ADD CONSTRAINT production_pointages_machine_operator_no_overlap
        EXCLUDE USING gist (machine_id WITH =, operator_user_id WITH <>,
          tstzrange(start_ts,COALESCE(end_ts,'infinity'::timestamptz),'[)') WITH &&)
        WHERE (%s)
      $sql$, predicate);
    END IF;
  END LOOP;
END
$patch$;

DROP INDEX IF EXISTS public.production_pointages_running_operator_uniq;
DROP INDEX IF EXISTS public.production_pointages_running_machine_uniq;
CREATE UNIQUE INDEX production_pointages_running_operator_uniq ON public.production_pointages(operator_user_id,of_id)
  WHERE status='RUNNING' AND activity_code IS DISTINCT FROM 'AUTO_MACHINE';
CREATE UNIQUE INDEX production_pointages_running_machine_uniq ON public.production_pointages(machine_id,of_id)
  WHERE status='RUNNING' AND machine_id IS NOT NULL;
COMMIT;
