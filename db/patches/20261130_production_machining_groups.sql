-- Pair machining runs while the source OFs keep their own stock, operations and delivery.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ISSUE must use the same planning revision lock as group confirmation.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'production_transfer_batches'
      AND column_name = 'subcontract_origin_id'
  ) THEN
    RAISE EXCEPTION 'PRODUCTION_MACHINING_GROUP_SUBCONTRACT_FLOW_REQUIRED';
  END IF;
END $$;

CREATE TABLE public.production_machining_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  base_of_id bigint NOT NULL REFERENCES public.ordres_fabrication(id) ON DELETE RESTRICT,
  additional_of_id bigint NOT NULL REFERENCES public.ordres_fabrication(id) ON DELETE RESTRICT,
  expected_version text NOT NULL CHECK (expected_version ~ '^[0-9a-f]{64}$'),
  idempotency_key uuid NOT NULL UNIQUE,
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  unlinked_at timestamptz,
  unlinked_by integer REFERENCES public.users(id) ON DELETE RESTRICT,
  CHECK (base_of_id <> additional_of_id),
  CHECK ((unlinked_at IS NULL) = (unlinked_by IS NULL))
);

CREATE TABLE public.production_machining_group_members (
  group_id uuid NOT NULL REFERENCES public.production_machining_groups(id) ON DELETE RESTRICT,
  of_id bigint NOT NULL REFERENCES public.ordres_fabrication(id) ON DELETE RESTRICT,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (group_id, of_id)
);
CREATE UNIQUE INDEX production_machining_group_member_active_uq
  ON public.production_machining_group_members(of_id) WHERE active;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cerp_app') THEN
    GRANT SELECT, INSERT ON public.production_machining_groups, public.production_machining_group_members TO cerp_app;
    GRANT UPDATE (unlinked_at, unlinked_by) ON public.production_machining_groups TO cerp_app;
    GRANT UPDATE (active) ON public.production_machining_group_members TO cerp_app;
  END IF;
END $$;

COMMIT;
