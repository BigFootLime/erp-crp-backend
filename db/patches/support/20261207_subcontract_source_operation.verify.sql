SELECT md5(replace(prosrc,chr(13),''))='8b7cdeb79bde9351dd78d80e5c1d5d4b' AS source_operation_guard_installed
FROM pg_proc WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure;
