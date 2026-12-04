DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.pieces_techniques'::regclass
      AND conname = 'pieces_techniques_commercial_scope_ck'
      AND position('R[1-9][0-9]?' IN pg_get_constraintdef(oid)) > 0
  ) THEN
    RAISE EXCEPTION 'The CRP scope constraint must accept R1 through R99 as inherited suffixes';
  END IF;
END $$;
