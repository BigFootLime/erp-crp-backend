import { componentSupplyIds } from "../../production/repository/component-supply.sql";
import { orderExecutionIds } from "../../commande-client/repository/commande-client-execution.sql";
import type { PoolClient } from "pg";
import { COMMITTED_OPERATION_JOINS } from "../../production/repository/of-operation-progress.sql";

/** A partial stock allocation leaves a child OF only for the shortage. All
 * active phases of that child must finish before the first assembly, even on a
 * partially or manually planned route. A covered requirement has no such edge.
 * Source OFs in a consolidation are represented by their actual producer. */
export function assemblyEdgesSql(scope: "all" | "order" | "of") {
  const predicate = scope === "all" ? "" : scope === "of"
    ? "AND parent.id=$1::bigint"
    : `AND parent.id IN (${orderExecutionIds})`;
  return `SELECT DISTINCT parent.id AS parent_id, mount.id AS mounting, mount.phase AS mounting_phase,
           upstream.id AS supplier_id, step.id AS required_step
    FROM public.of_component_requirements need
    JOIN public.ordres_fabrication parent ON parent.id=need.consuming_of_id
    JOIN LATERAL (${componentSupplyIds}) supplier ON true
    LEFT JOIN public.production_consolidation_allocations alloc ON alloc.source_of_id=supplier.id AND alloc.state='ACTIVE'
    LEFT JOIN public.production_consolidations grouped ON grouped.id=alloc.consolidation_id AND grouped.state='ACTIVE'
    JOIN public.ordres_fabrication upstream ON upstream.id=COALESCE(grouped.producer_of_id,supplier.id)
    JOIN LATERAL (
      SELECT op.id,op.phase,op.status FROM public.of_operations op
      WHERE op.of_id=parent.id AND op.status::text<>'CANCELLED'
        AND (op.revision_id IS NULL OR EXISTS(
          SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'))
        AND EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(parent.technical_snapshot->'operations','[]'::jsonb)) definition
          WHERE definition->>'phase'=op.phase::text AND definition->>'type_operation'='ASSEMBLAGE')
      ORDER BY op.phase,op.id LIMIT 1
    ) mount ON true
    LEFT JOIN public.of_operations step ON step.of_id=upstream.id AND upstream.statut<>'ANNULE'
      AND step.status::text<>'CANCELLED' AND (step.revision_id IS NULL OR EXISTS(
        SELECT 1 FROM public.of_revisions rev WHERE rev.id=step.revision_id AND rev.statut='ACTIVE'))
   WHERE need.status NOT IN ('CANCELLED','COVERED') AND need.component_kind='FABRICATED'
     AND need.component_of_id IS NOT NULL AND parent.statut NOT IN ('ANNULE','TERMINE','CLOTURE')
     AND mount.status::text<>'DONE' ${predicate}`;
}

/** Last line of defense for old schedules and edits made outside the central
 * scheduler. A forecast alone is never a confirmed source of components. */
export async function readUnplannedAssemblyInputs(
  tx: Pick<PoolClient, "query">, scope: "of" | "order", id: number,
) {
  return (await tx.query<{ phase: number; supplier: number }>(`
    WITH links AS (${assemblyEdgesSql(scope)}), windows AS (
      SELECT p.id,COALESCE(p.started_at,e.start_ts,ext.committed_start) AS start_at,
        COALESCE(CASE WHEN p.status='DONE' THEN p.ended_at END,e.end_ts,ext.committed_end) AS available_at
      FROM public.of_operations p
      ${COMMITTED_OPERATION_JOINS}
      WHERE p.id IN (SELECT mounting FROM links UNION SELECT required_step FROM links)
    )
    SELECT DISTINCT l.mounting_phase::int AS phase,l.supplier_id::int AS supplier
    FROM links l LEFT JOIN windows assembly ON assembly.id=l.mounting
    LEFT JOIN windows child ON child.id=l.required_step
    WHERE child.available_at IS NULL OR assembly.start_at IS NULL OR child.available_at>assembly.start_at
    ORDER BY phase,supplier`, [id])).rows;
}
