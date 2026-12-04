BEGIN READ ONLY;
SELECT 'public.ordres_fabrication'::regclass, 'public.of_operations'::regclass,
  'public.production_operation_quantities'::regclass, 'public.ged_document_versions'::regclass;
ROLLBACK;
