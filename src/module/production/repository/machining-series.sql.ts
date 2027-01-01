/** The optional pointer is absent on installations with simple links only.
 * Resolve it on the operation, never on planning_events, so event lookups remain indexed. */
export function planningOwner(alias: "op" | "op2" | "p" | "phase" | "peer" | "operation") {
  return `COALESCE((to_jsonb(${alias})->>'machining_series_leader_id')::uuid,${alias}.id)`
}

// When the second dossier is frozen its first operation receives the clock
// owner. A draft pairing must never appear as an executable series.
export const ACTIVE_SERIES_PAIRS = `
    FROM public.production_machining_groups g
    CROSS JOIN LATERAL (
      SELECT value AS pair FROM jsonb_array_elements(g.evidence->'operations')
      WHERE g.evidence->>'mode'='SERIES'
      UNION ALL
      SELECT jsonb_build_object('base_operation_id',leader.id,'additional_operation_id',child.id,'phase',leader.phase)
      FROM public.of_operations leader JOIN public.of_operations child ON child.of_id=g.additional_of_id
       AND to_jsonb(child)->>'machining_series_leader_id'=leader.id::text
      WHERE g.evidence->>'mode'='SHARED_CYCLE' AND leader.of_id=g.base_of_id
        AND leader.id=(g.evidence #>> '{shared_blank,source_operation}')::uuid
        AND to_jsonb(leader)->>'machining_series_leader_id'=leader.id::text
        AND child.status::text<>'CANCELLED' AND leader.status::text<>'CANCELLED'
        AND (child.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=child.revision_id AND r.statut='ACTIVE'))
        AND (leader.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=leader.revision_id AND r.statut='ACTIVE'))
    ) link
    WHERE g.unlinked_at IS NULL AND g.evidence->>'mode' IN ('SERIES','SHARED_CYCLE')`
