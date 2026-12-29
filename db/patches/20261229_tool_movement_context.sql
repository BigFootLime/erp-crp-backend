-- Sidecar of the existing movement. Quantities remain exclusively in
-- gestion_outils_stock and gestion_outils_mouvement_stock. No historical guess.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='12s';

CREATE TABLE IF NOT EXISTS public.outillage_movement_context (
  movement_id integer PRIMARY KEY
    REFERENCES public.gestion_outils_mouvement_stock(id_mouvement) ON DELETE RESTRICT,
  actor_id integer NOT NULL,
  request_key uuid,
  request_hash text,
  machine_id uuid REFERENCES public.machines(id) ON DELETE RESTRICT,
  machine_code text,
  affaire_id bigint REFERENCES public.affaire(id) ON DELETE RESTRICT,
  affaire_numero text,
  of_id bigint REFERENCES public.ordres_fabrication(id) ON DELETE RESTRICT,
  of_numero text,
  allocation_id uuid REFERENCES public.outillage_allocations(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (actor_id > 0),
  CHECK ((request_key IS NULL) = (request_hash IS NULL)),
  CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$'),
  CHECK ((machine_id IS NULL) = (machine_code IS NULL)),
  CHECK ((affaire_id IS NULL) = (affaire_numero IS NULL)),
  CHECK ((of_id IS NULL) = (of_numero IS NULL)),
  CHECK (num_nonnulls(request_key,machine_id,affaire_id,of_id,allocation_id)>0)
);

CREATE UNIQUE INDEX IF NOT EXISTS outillage_movement_request_key
  ON public.outillage_movement_context(actor_id,request_key) WHERE request_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS outillage_movement_machine
  ON public.outillage_movement_context(machine_id,movement_id DESC) WHERE machine_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS outillage_movement_affaire
  ON public.outillage_movement_context(affaire_id,movement_id DESC) WHERE affaire_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS outillage_movement_of
  ON public.outillage_movement_context(of_id,movement_id DESC) WHERE of_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS outillage_movement_allocation
  ON public.outillage_movement_context(allocation_id,movement_id DESC) WHERE allocation_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cerp_app') THEN
    REVOKE ALL ON public.outillage_movement_context FROM cerp_app;
    GRANT SELECT, INSERT ON public.outillage_movement_context TO cerp_app;
  END IF;
END $$;
COMMIT;
