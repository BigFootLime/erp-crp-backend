BEGIN;

CREATE TABLE IF NOT EXISTS public.material_purchase_needs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  need_id uuid REFERENCES public.of_material_needs(id),
  of_id bigint NOT NULL REFERENCES public.ordres_fabrication(id),
  source_ref uuid NOT NULL,
  article_id uuid NOT NULL REFERENCES public.articles(id),
  supplier_id uuid REFERENCES public.fournisseurs(id),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RFQ', 'ORDERED', 'WITHDRAWN')),
  order_id uuid REFERENCES public.commande_fournisseur(id),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  created_by integer NOT NULL REFERENCES public.users(id),
  updated_by integer NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'ORDERED') = (order_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS material_purchase_needs_active_source
  ON public.material_purchase_needs(of_id, source_ref) WHERE status IN ('OPEN', 'RFQ');
CREATE INDEX IF NOT EXISTS material_purchase_needs_status ON public.material_purchase_needs(status, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS public.material_rfqs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  currency text NOT NULL REFERENCES public.currencies(code),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'AWARDED', 'CANCELLED')),
  awarded_supplier_id uuid REFERENCES public.fournisseurs(id),
  order_id uuid REFERENCES public.commande_fournisseur(id),
  award_tier_ids uuid[],
  award_snapshot jsonb,
  frozen_pdf bytea,
  created_by integer NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CHECK ((status = 'AWARDED') = (order_id IS NOT NULL AND awarded_supplier_id IS NOT NULL AND award_tier_ids IS NOT NULL AND award_snapshot IS NOT NULL)),
  CHECK ((status = 'OPEN') = (closed_at IS NULL))
);
CREATE INDEX IF NOT EXISTS material_rfqs_created ON public.material_rfqs(created_at DESC, id);

CREATE TABLE IF NOT EXISTS public.material_rfq_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rfq_id uuid NOT NULL REFERENCES public.material_rfqs(id),
  need_id uuid NOT NULL REFERENCES public.material_purchase_needs(id),
  position integer NOT NULL CHECK (position > 0),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  UNIQUE (rfq_id, need_id),
  UNIQUE (rfq_id, position),
  UNIQUE (rfq_id, id)
);
CREATE TABLE IF NOT EXISTS public.material_rfq_tiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rfq_id uuid NOT NULL REFERENCES public.material_rfqs(id),
  line_id uuid NOT NULL,
  quantity numeric(18,3) NOT NULL CHECK (quantity > 0),
  FOREIGN KEY (rfq_id, line_id) REFERENCES public.material_rfq_lines(rfq_id, id),
  UNIQUE (line_id, quantity),
  UNIQUE (rfq_id, id)
);
CREATE TABLE IF NOT EXISTS public.material_rfq_suppliers (
  rfq_id uuid NOT NULL REFERENCES public.material_rfqs(id),
  supplier_id uuid NOT NULL REFERENCES public.fournisseurs(id),
  supplier_name text NOT NULL,
  send_status text NOT NULL DEFAULT 'PENDING' CHECK (send_status IN ('PENDING', 'SENT', 'FAILED')),
  email text,
  dispatch_recipient text,
  dispatch_mode text CHECK (dispatch_mode IN ('test','production')),
  dispatch_issue text,
  dispatch_started_at timestamptz,
  dispatch_claimed_at timestamptz,
  dispatch_claim_id uuid,
  provider_id text,
  sent_at timestamptz,
  responded_at timestamptz,
  PRIMARY KEY (rfq_id, supplier_id),
  CHECK ((send_status = 'SENT') = (sent_at IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS public.material_rfq_offers (
  rfq_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  tier_id uuid NOT NULL,
  price numeric(18,6) NOT NULL CHECK (price >= 0),
  delay_days integer NOT NULL CHECK (delay_days >= 0),
  supplier_reference text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (rfq_id, supplier_id, tier_id),
  FOREIGN KEY (rfq_id, supplier_id) REFERENCES public.material_rfq_suppliers(rfq_id, supplier_id),
  FOREIGN KEY (rfq_id, tier_id) REFERENCES public.material_rfq_tiers(rfq_id, id)
);
CREATE TABLE IF NOT EXISTS public.material_rfq_response_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rfq_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  filename text NOT NULL,
  mime_type text NOT NULL CHECK (mime_type IN ('application/pdf', 'image/png', 'image/jpeg', 'image/webp')),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 10485760),
  created_by integer NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (rfq_id, supplier_id) REFERENCES public.material_rfq_suppliers(rfq_id, supplier_id),
  UNIQUE (rfq_id, supplier_id, sha256)
);
CREATE INDEX IF NOT EXISTS material_rfq_attachments_supplier
  ON public.material_rfq_response_attachments(rfq_id, supplier_id, created_at DESC, id);

CREATE OR REPLACE TRIGGER material_purchase_needs_no_delete
  BEFORE DELETE ON public.material_purchase_needs
  FOR EACH ROW EXECUTE FUNCTION public.prevent_material_debit_rewrite();
CREATE OR REPLACE TRIGGER material_rfq_response_attachments_immutable
  BEFORE UPDATE OR DELETE ON public.material_rfq_response_attachments
  FOR EACH ROW EXECUTE FUNCTION public.prevent_material_debit_rewrite();

GRANT SELECT, INSERT, UPDATE ON public.material_purchase_needs, public.material_rfqs,
  public.material_rfq_suppliers, public.material_rfq_offers TO cerp_app;
GRANT SELECT, INSERT ON public.material_rfq_lines, public.material_rfq_tiers,
  public.material_rfq_response_attachments TO cerp_app;
COMMIT;
