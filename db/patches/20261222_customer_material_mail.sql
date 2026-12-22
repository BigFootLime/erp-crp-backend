BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- One immutable intent per attempt. An uncertain handoff must be reconciled
-- before anyone can send a second request or cancel the material call.
CREATE TABLE public.of_customer_material_mail (
  id uuid PRIMARY KEY,
  call_id uuid NOT NULL REFERENCES public.of_customer_material_calls(id) ON DELETE RESTRICT,
  actor_id integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  recipient text NOT NULL CHECK (char_length(recipient) BETWEEN 3 AND 254),
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 180),
  message text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 8000),
  state text NOT NULL DEFAULT 'SENDING' CHECK (state IN ('SENDING','FAILED','UNKNOWN','SENT')),
  provider_id text,
  transport_started_at timestamptz,
  requested_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK ((state = 'SENDING') = (resolved_at IS NULL)),
  CHECK ((state = 'SENT') = (provider_id IS NOT NULL))
);
CREATE UNIQUE INDEX of_customer_material_mail_claim ON public.of_customer_material_mail(call_id)
  WHERE state <> 'FAILED';
CREATE INDEX of_customer_material_mail_history ON public.of_customer_material_mail(call_id, requested_at DESC);
DO $grant$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cerp_app') THEN
    GRANT SELECT, INSERT ON public.of_customer_material_mail TO cerp_app;
    GRANT UPDATE(state,provider_id,resolved_at,transport_started_at) ON public.of_customer_material_mail TO cerp_app;
  END IF;
END;
$grant$;
COMMIT;
