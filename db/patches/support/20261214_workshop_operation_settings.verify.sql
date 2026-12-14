SELECT current_database() AS database,
  to_regclass('public.workshop_operation_settings') IS NOT NULL AS installed,
  to_regclass('public.workshop_operation_commands') IS NOT NULL AS idempotency,
  NOT EXISTS (SELECT 1 FROM public.workshop_operation_settings
    WHERE num_nonnulls(piece_operation_id,of_operation_id) <> 1
       OR jsonb_typeof(settings)<>'object') AS targets_valid,
  NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid IN
    ('public.workshop_operation_settings'::regclass,'public.workshop_operation_commands'::regclass) AND NOT convalidated) AS constraints_valid,
  CASE WHEN to_regrole('cerp_app') IS NOT NULL THEN
    has_table_privilege('cerp_app','public.workshop_operation_settings','SELECT') AND
    has_table_privilege('cerp_app','public.workshop_operation_settings','UPDATE') AND
    has_table_privilege('cerp_app','public.workshop_operation_settings','INSERT') AND
    has_table_privilege('cerp_app','public.workshop_operation_commands','SELECT') AND
    has_table_privilege('cerp_app','public.workshop_operation_commands','INSERT')
  END AS application_access;
