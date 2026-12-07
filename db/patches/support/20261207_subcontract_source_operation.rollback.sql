BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- Keep the installed quantity, supplier evidence and custody checks intact.
DO $guard$
DECLARE
  installed text;
  anchor text := $old$COALESCE((SELECT NULLIF(frozen->>'type_operation','')='SOUS_TRAITANCE'
        FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb)) frozen
        WHERE frozen->>'phase'=op.phase::text LIMIT 1), EXISTS(
          SELECT 1 FROM public.pieces_techniques_operations source
          WHERE source.id=op.source_piece_operation_id AND source.type_operation='SOUS_TRAITANCE'))$old$;
  replacement text := $new$EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb)) frozen
        WHERE frozen->>'phase'=op.phase::text AND frozen->>'type_operation'='SOUS_TRAITANCE')$new$;
BEGIN
  anchor := replace(anchor, E'\r', '');
  replacement := replace(replacement, E'\r', '');
  SELECT replace(pg_get_functiondef(oid), E'\r', '') INTO installed FROM pg_proc
    WHERE oid='public.guard_subcontract_completion_1273()'::regprocedure
      AND md5(replace(prosrc,E'\r',''))='8b7cdeb79bde9351dd78d80e5c1d5d4b';
  IF installed IS NULL OR strpos(installed, anchor)=0 THEN
    RAISE EXCEPTION 'SUBCONTRACT_COMPLETION_GUARD_DRIFT' USING ERRCODE='55000';
  END IF;
  EXECUTE replace(installed,anchor,replacement);
END $guard$;
COMMIT;
