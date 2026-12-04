-- Validation changes the catalog status only. The companion suffix rollback
-- owns the constraint definition and checks existing references.
SELECT to_regclass('public.pieces_techniques') AS pieces_techniques;
