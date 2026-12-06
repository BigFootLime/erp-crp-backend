BEGIN READ ONLY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid='public.of_symmetric_split_members'::regclass
      AND attname='operation_id' AND NOT attnotnull
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.of_symmetric_split_members'::regclass
      AND conname='of_symmetric_split_common_operation_required' AND convalidated
  ) THEN
    RAISE EXCEPTION 'Missing symmetric split preparation schema';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.of_symmetric_split_releases'::regclass
      AND tgname='symmetric_split_ready_for_release' AND tgenabled IN ('O','A')
  ) THEN
    RAISE EXCEPTION 'Missing symmetric split release guard';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.of_symmetric_split_members member
    LEFT JOIN public.of_operations operation ON operation.id=member.operation_id
    LEFT JOIN public.of_symmetric_split_releases release ON release.split_id=member.split_id
    WHERE (member.operation_id IS NULL AND (member.member_role='COMMON' OR release.split_id IS NOT NULL))
      OR (member.operation_id IS NOT NULL AND operation.of_id IS DISTINCT FROM member.of_id)
  ) THEN
    RAISE EXCEPTION 'Invalid phase or release on a symmetric split';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cerp_app') AND NOT has_column_privilege(
    'cerp_app', 'public.of_symmetric_split_members', 'operation_id', 'UPDATE'
  ) THEN
    RAISE EXCEPTION 'The application cannot register the generated finishing operation';
  END IF;
END $$;

ROLLBACK;
