-- Roll back the application while retaining the additive database functions.
-- Replacing the functions with their preflight definitions is safe only when
-- no generic subcontract link is in use, with application writers suspended.
DO $$ BEGIN
  RAISE EXCEPTION 'Retain the additive functions or use controlled rollback with saved preflight definitions after verifying no subcontract links exist';
END $$;
