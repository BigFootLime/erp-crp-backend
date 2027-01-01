BEGIN READ ONLY;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

DO $$
DECLARE
  target record;
  relation regclass;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('hr_work_defaults', true),
      ('hr_private_day_notes', true),
      ('hr_day_allowances', true),
      ('hr_day_decisions', false)
    ) AS expected(name, can_update)
  LOOP
    relation := to_regclass('public.' || target.name);
    IF relation IS NULL
      OR NOT has_table_privilege('cerp_app', relation, 'SELECT')
      OR NOT has_table_privilege('cerp_app', relation, 'INSERT')
      OR has_table_privilege('cerp_app', relation, 'UPDATE') IS DISTINCT FROM target.can_update
      OR has_table_privilege('cerp_app', relation, 'DELETE, TRUNCATE')
      OR NOT EXISTS (SELECT 1 FROM pg_index WHERE indrelid = relation AND indisprimary AND indisvalid)
    THEN
      RAISE EXCEPTION 'Missing table, primary key or expected privileges for %', target.name;
    END IF;
  END LOOP;
END $$;

COMMIT;
