// Aliases op (of_operations) and o (ordres_fabrication). This is only a
// candidate filter. Start also rechecks the dossier and all readiness gates.
export const EMPTY_CUT_CANDIDATE_SQL = `(
  op.status='DONE' AND o.statut IN ('EN_COURS','EN_PAUSE')
  AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.technical_snapshot->'operations')='array'
    THEN o.technical_snapshot->'operations' ELSE '[]'::jsonb END) f
    WHERE f->>'phase'=op.phase::text AND f->>'type_operation'='DECOUPE')
  AND NOT EXISTS (SELECT 1 FROM public.production_quantity_declarations WHERE operation_id=op.id)
  AND NOT EXISTS (SELECT 1 FROM public.production_transfer_batches WHERE operation_id=op.id)
  AND NOT EXISTS (SELECT 1 FROM public.of_receipts WHERE of_id=o.id)
  AND NOT EXISTS (SELECT 1 FROM public.of_operations n WHERE n.of_id=o.id AND n.phase>op.phase
    AND n.status::text<>'CANCELLED' AND (n.started_at IS NOT NULL OR n.status IN ('RUNNING','DONE')
      OR EXISTS (SELECT 1 FROM public.production_quantity_declarations qn WHERE qn.operation_id=n.id)))
)`;
