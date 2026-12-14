-- URG-1412-ATELIER. New rows only. A PT override is independent from a published
-- routing. An OF override is an explicit adoption by a not-started phase.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
CREATE TABLE IF NOT EXISTS public.workshop_operation_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  piece_operation_id uuid UNIQUE REFERENCES public.pieces_techniques_operations(id) ON DELETE CASCADE,
  of_operation_id uuid UNIQUE REFERENCES public.of_operations(id) ON DELETE CASCADE,
  settings jsonb NOT NULL,
  reason text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by bigint NOT NULL REFERENCES public.users(id),
  CONSTRAINT workshop_settings_one_target CHECK (num_nonnulls(piece_operation_id, of_operation_id) = 1),
  CONSTRAINT workshop_settings_object CHECK (jsonb_typeof(settings)='object' AND length(btrim(reason)) BETWEEN 1 AND 1000)
);
CREATE INDEX IF NOT EXISTS workshop_operation_settings_actor_idx
  ON public.workshop_operation_settings(updated_by);
-- Immutable receipt of an operator's confirmed preview. Records the exact selection.
CREATE TABLE IF NOT EXISTS public.workshop_operation_commands (
  id uuid PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES public.users(id),
  command_hash text NOT NULL CHECK (command_hash ~ '^[0-9a-f]{64}$'),
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS workshop_operation_commands_actor_idx
  ON public.workshop_operation_commands(user_id,created_at);
DO $permissions$
BEGIN
  IF to_regrole('cerp_app') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON public.workshop_operation_settings TO cerp_app;
    GRANT SELECT, INSERT ON public.workshop_operation_commands TO cerp_app;
  END IF;
END
$permissions$;
COMMIT;
