import { planningOwner } from "./machining-series.sql";
import { subcontractOperationSql } from "../../subcontract/subcontract-operation.sql";
import type { PoolClient } from "pg";

// Keep the same committed windows and explicit/fallback edges as the dossier
// and the execution gate. Forecasts are not commitments.
export const COMMITTED_OPERATION_JOINS = `
  LEFT JOIN public.planning_tasks ext ON ext.operation_id=p.id AND EXISTS(
    SELECT 1 FROM public.ordres_fabrication owner
    WHERE owner.id=p.of_id AND ${subcontractOperationSql("p", "owner")}
  )
  LEFT JOIN LATERAL(
    SELECT count(*) AS count,min(e.start_ts) AS start_ts,max(e.end_ts) AS end_ts,
      string_agg(DISTINCT COALESCE(m.name,s.label),' · ') AS resource
    FROM public.planning_events e
    LEFT JOIN public.machines m ON m.id=e.machine_id LEFT JOIN public.postes s ON s.id=e.poste_id
    WHERE e.of_operation_id=${planningOwner("p")} AND e.archived_at IS NULL AND e.status<>'CANCELLED' AND e.end_ts>e.start_ts
      AND (e.machine_id IS NOT NULL OR e.poste_id IS NOT NULL)
  ) e ON true
`;

export const OPERATION_DEPENDENCY_EDGES = `
  SELECT r.id AS successor,substring(d.predecessor_id from 4)::uuid AS predecessor,d.transfer_quantity AS minimum
  FROM route r JOIN public.planning_operation_dependencies d ON d.successor_id='op:'||r.id::text
  WHERE d.predecessor_id LIKE 'op:%'
  UNION ALL
  SELECT r.id,r.predecessor,NULL::numeric FROM route r
  WHERE r.predecessor IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM public.planning_operation_dependencies d
    WHERE d.successor_id='op:'||r.id::text AND d.predecessor_id LIKE 'op:%'
  )
`;

type OperationProgress = {
  id: string;
  phase: number;
  designation: string;
  status: string;
  predecessor_ids: string[];
  qty_good: number;
  qty_scrap: number;
  qty_pending_control: number;
  qty_rework: number;
  qty_potential_good: number;
  qty_potential_scrap: number;
  started_at: string | null;
  ended_at: string | null;
  active_since: string | null;
  planned_start_at: string | null;
  planned_end_at: string | null;
};

/** JSON scalar reused in already-authorized reads. Parameter 1 is the OF ID. */
export const OPERATION_PROGRESS_SQL = `(
  WITH route AS (
    SELECT p.id,p.of_id,p.phase,p.source_piece_operation_id,p.designation,p.status,p.started_at,p.ended_at,
      lag(p.id) OVER (ORDER BY p.phase,p.id) AS predecessor
    FROM public.of_operations p
    WHERE p.of_id=$1 AND (p.revision_id IS NULL OR EXISTS(
      SELECT 1 FROM public.of_revisions r WHERE r.id=p.revision_id AND r.statut='ACTIVE'
    ))
  ), edges AS (${OPERATION_DEPENDENCY_EDGES}), progress AS (
    SELECT p.id,p.phase,p.designation,p.status,
      ARRAY(
        SELECT DISTINCT predecessor.id
        FROM edges d JOIN public.of_operations predecessor ON predecessor.id=d.predecessor
        WHERE d.successor=p.id ORDER BY predecessor.id
      ) AS predecessor_ids,
      COALESCE(q.good,0)-COALESCE(potential.good,0) AS qty_good,
      COALESCE(q.scrap,0)-COALESCE(potential.scrap,0) AS qty_scrap,
      COALESCE(q.pending,0) AS qty_pending_control,COALESCE(q.rework,0) AS qty_rework,
      COALESCE(potential.good,0) AS qty_potential_good,COALESCE(potential.scrap,0) AS qty_potential_scrap,
      p.started_at,p.ended_at,
      (SELECT min(seg.start_ts) FROM public.production_pointages seg
       WHERE seg.operation_id=p.id AND seg.status='RUNNING') AS active_since,
      COALESCE(e.start_ts,ext.committed_start) AS planned_start_at,
      COALESCE(e.end_ts,ext.committed_end) AS planned_end_at
    FROM route p
    LEFT JOIN public.production_operation_quantities q ON q.operation_id=p.id
    LEFT JOIN LATERAL(
      SELECT sum(d.qty_good) AS good,sum(d.qty_scrap) AS scrap
      FROM public.production_material_debits b
      JOIN public.production_quantity_declarations d ON d.id=b.declaration_id
      WHERE b.operation_id=p.id AND b.quantity_kind='POTENTIAL'
    ) potential ON true
    ${COMMITTED_OPERATION_JOINS}
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(progress) ORDER BY phase,id),'[]'::jsonb) FROM progress
)`;

export async function readOperationProgress(tx: Pick<PoolClient, "query">, ofId: number) {
  const { rows } = await tx.query<{ progress: OperationProgress[] }>(
    `SELECT ${OPERATION_PROGRESS_SQL} AS progress`, [ofId]
  );
  return rows[0]!.progress;
}
