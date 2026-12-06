BEGIN;
SET LOCAL lock_timeout = '5s';

-- The common route already exists. Finishing OFs may still be in preparation.
ALTER TABLE public.of_symmetric_split_members
  ALTER COLUMN operation_id DROP NOT NULL,
  ADD CONSTRAINT of_symmetric_split_common_operation_required
    CHECK (member_role <> 'COMMON' OR operation_id IS NOT NULL);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cerp_app') THEN
    GRANT UPDATE (operation_id) ON public.of_symmetric_split_members TO cerp_app;
  END IF;
END $$;

COMMIT;
