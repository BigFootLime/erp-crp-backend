BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.of_symmetric_splits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key uuid NOT NULL UNIQUE,
  created_by integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.of_symmetric_split_members (
  split_id uuid NOT NULL REFERENCES public.of_symmetric_splits(id) ON DELETE RESTRICT,
  member_role text NOT NULL CHECK (member_role IN ('COMMON', 'LEFT', 'RIGHT')),
  of_id bigint NOT NULL UNIQUE REFERENCES public.ordres_fabrication(id) ON DELETE RESTRICT,
  operation_id uuid NOT NULL UNIQUE REFERENCES public.of_operations(id) ON DELETE RESTRICT,
  PRIMARY KEY (split_id, member_role)
);

CREATE TABLE public.of_symmetric_split_releases (
  split_id uuid PRIMARY KEY REFERENCES public.of_symmetric_splits(id) ON DELETE RESTRICT,
  quantity integer NOT NULL CHECK (quantity > 0),
  inspection_version_id uuid NOT NULL REFERENCES public.ged_document_versions(id) ON DELETE RESTRICT,
  created_by integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cerp_app') THEN
    GRANT SELECT, INSERT ON public.of_symmetric_splits, public.of_symmetric_split_members,
      public.of_symmetric_split_releases TO cerp_app;
  END IF;
END $$;

COMMIT;
