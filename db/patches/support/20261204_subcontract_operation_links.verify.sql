DO $$
BEGIN
  IF position('PURCHASE_SUBCONTRACT_ARTICLE_INVALID' in pg_get_functiondef(
    'public.fn_guard_version_purchase_712()'::regprocedure
  )) = 0 THEN
    RAISE EXCEPTION 'Subcontract purchase link validation missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.pieces_techniques_operations'::regclass
      AND tgname = 'sync_purchase_operation_1833' AND tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'Operation link trigger disabled or missing';
  END IF;
END $$;
