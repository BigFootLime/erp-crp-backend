-- Track decisions and physical fulfilment without rewriting OFs, offers or reservations.
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE TABLE public.production_shortfall_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  finished_of_id bigint NOT NULL REFERENCES public.ordres_fabrication(id),
  demand_of_id bigint NOT NULL REFERENCES public.ordres_fabrication(id),
  target_of_id bigint NOT NULL REFERENCES public.ordres_fabrication(id),
  allocation_id bigint NOT NULL REFERENCES public.commande_ligne_affaire_allocation(id),
  mode text NOT NULL CHECK (mode IN ('DRAFT','TRANSFER')),
  quantity integer NOT NULL CHECK (quantity>0),
  request_key uuid NOT NULL UNIQUE,
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence)='object'),
  created_by integer NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (target_of_id<>finished_of_id AND target_of_id<>demand_of_id)
);
CREATE INDEX production_shortfall_assignments_target_idx ON public.production_shortfall_assignments(target_of_id);
CREATE INDEX production_shortfall_assignments_allocation_idx ON public.production_shortfall_assignments(allocation_id);
CREATE INDEX production_shortfall_assignments_finished_idx ON public.production_shortfall_assignments(finished_of_id);
CREATE TABLE public.production_shortfall_receipt_credits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id uuid NOT NULL REFERENCES public.production_shortfall_assignments(id),
  movement_id uuid NOT NULL REFERENCES public.stock_movements(id),
  release_offset numeric(18,3) NOT NULL CHECK (release_offset>=0),
  reservation_id uuid NOT NULL REFERENCES public.stock_reservations(id),
  lot_id uuid NOT NULL REFERENCES public.lots(id),
  quantity numeric(18,3) NOT NULL CHECK (quantity>0),
  created_by integer NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assignment_id,movement_id,release_offset)
);
CREATE INDEX production_shortfall_receipt_credits_assignment_idx ON public.production_shortfall_receipt_credits(assignment_id);
CREATE TRIGGER production_shortfall_assignments_immutable BEFORE UPDATE OR DELETE
  ON public.production_shortfall_assignments FOR EACH ROW EXECUTE FUNCTION public.fn_protect_stock_immutable_evidence();
CREATE TRIGGER production_shortfall_receipt_credits_immutable BEFORE UPDATE OR DELETE
  ON public.production_shortfall_receipt_credits FOR EACH ROW EXECUTE FUNCTION public.fn_protect_stock_immutable_evidence();
GRANT SELECT,INSERT ON public.production_shortfall_assignments,public.production_shortfall_receipt_credits TO cerp_app;
COMMIT;
