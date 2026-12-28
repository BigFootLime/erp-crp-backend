DO $verify$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.cerp_schema_migrations
    WHERE filename = '20261228_legacy_assembly_component_requirements.sql'
  ) OR NOT EXISTS (
    SELECT FROM pg_index
    WHERE indexrelid = 'public.of_component_requirements_batch_path_uq'::regclass
      AND indisvalid AND indisunique
  ) OR NOT EXISTS (
    SELECT FROM pg_index
    WHERE indexrelid = 'public.stock_reservations_active_of_component_batch_uq'::regclass
      AND indisvalid AND indisunique
  ) THEN
    RAISE EXCEPTION 'LEGACY_ASSEMBLY_COMPONENT_REQUIREMENTS_VERIFICATION_FAILED';
  END IF;
END $verify$;
