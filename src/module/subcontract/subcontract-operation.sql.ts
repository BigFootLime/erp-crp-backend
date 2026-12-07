// A frozen routing takes precedence. Older OFs may only carry the source phase.
export function subcontractOperationSql(operation: string, order: string) {
  return `COALESCE((
    SELECT NULLIF(frozen.value->>'type_operation','')='SOUS_TRAITANCE'
    FROM jsonb_array_elements(COALESCE(${order}.technical_snapshot->'operations','[]'::jsonb)) frozen(value)
    WHERE frozen.value->>'phase'=${operation}.phase::text LIMIT 1
  ), EXISTS (
    SELECT 1 FROM public.pieces_techniques_operations source
    WHERE source.id=${operation}.source_piece_operation_id AND source.type_operation='SOUS_TRAITANCE'
  ))`;
}
