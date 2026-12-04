DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.pieces_techniques'::regclass
      AND conname = 'pieces_techniques_commercial_scope_ck'
      AND convalidated
  ) THEN
    RAISE EXCEPTION 'The existing CRP scope constraint must be validated before widening the rank suffix';
  END IF;
END $$;
