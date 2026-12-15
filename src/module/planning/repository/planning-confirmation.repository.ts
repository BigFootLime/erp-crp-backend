import { executionSources } from "../../commande-client/repository/commande-client-execution.sql";
import { readUnplannedAssemblyInputs } from "./assembly-schedule-inputs";
import { planningOwner } from "../../production/repository/machining-series.sql";
import { subcontractOperationSql } from "../../subcontract/subcontract-operation.sql";
import type { PoolClient } from "pg";
import { readOfDossierTx } from "../../production/repository/of-dossier.repository";

export const PLANNING_CONFIRMATION_ACTION = "planning.of_schedule.confirm";

type ScheduleConfirmationRow = {
  of_id: number;
  status: string;
  fingerprint: string;
  saved_fingerprint: string | null;
  changed_after_legacy_confirmation: boolean;
};

/** Compare canonical committed slots, independently of the visible window and the forecast. */
export async function readScheduleConfirmationStates(tx: Pick<PoolClient, "query">, ofIds: number[]) {
  const states = new Map<number, { fingerprint: string; required: boolean }>();
  if (!ofIds.length) return states;

  const { rows } = await tx.query<ScheduleConfirmationRow>(`
    WITH selected AS (
      SELECT o.id, o.statut::text AS status, o.technical_snapshot, c.planning_validated_at,
             previous.details->>'fingerprint' AS saved_fingerprint
      FROM public.ordres_fabrication o
      LEFT JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
      LEFT JOIN public.commande_client c ON c.id=COALESCE(o.commande_id,l.commande_id)
      LEFT JOIN LATERAL (
        SELECT a.details FROM public.erp_audit_logs a
        WHERE a.entity_type='of' AND a.entity_id=o.id::text AND a.action=$2
        ORDER BY a.created_at DESC,a.id DESC LIMIT 1
      ) previous ON true
      WHERE o.id=ANY($1::bigint[]) AND o.statut IN ('BROUILLON','PLANIFIE','EN_COURS','EN_PAUSE')
    ), legacy_confirmations AS (
      SELECT s.id, max(a.created_at) AS confirmed_at
      FROM public.erp_audit_logs a
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(a.details->'of_results')='array'
             THEN a.details->'of_results' ELSE '[]'::jsonb END
      ) result
      JOIN selected s ON s.id::text=result->>'of_id' AND s.saved_fingerprint IS NULL AND s.status<>'BROUILLON'
      WHERE a.action='planning.validate_for_ar' AND a.entity_type='planning' AND a.entity_id IS NULL
        AND result->>'kind' IN ('CONFIRMED','ALREADY_CONFIRMED')
      GROUP BY s.id
    ), slots AS (
      SELECT s.id,op.id AS operation_id,op.phase,events.committed,events.changed_at,
             ext.id AS external_task_id,ext.committed_start AS external_start,ext.committed_end AS external_end
      FROM selected s
      JOIN public.of_operations op ON op.of_id=s.id AND op.status::text<>'CANCELLED'
        AND (op.revision_id IS NULL OR EXISTS(
          SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'
        ))
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_array(
                 extract(epoch FROM e.start_ts),extract(epoch FROM e.end_ts),e.machine_id,e.poste_id,e.operator_id
               ) ORDER BY e.start_ts,e.end_ts,e.machine_id,e.poste_id,e.operator_id)
                 FILTER (WHERE e.archived_at IS NULL AND e.status<>'CANCELLED') AS committed,
               max(e.updated_at) AS changed_at
        FROM public.planning_events e WHERE e.of_operation_id=${planningOwner("op")}
      ) events ON true
      LEFT JOIN public.planning_tasks ext ON ext.operation_id=op.id AND events.committed IS NULL
        AND ${subcontractOperationSql("op", "s")}
    ), current_schedule AS (
      SELECT id, encode(sha256(convert_to(jsonb_agg(jsonb_build_array(
               operation_id,phase,committed,extract(epoch FROM external_start),extract(epoch FROM external_end)
             ) ORDER BY phase,operation_id)::text,'UTF8')),'hex') AS fingerprint,
             max(changed_at) AS changed_at,
             array_agg(external_task_id) FILTER (WHERE external_task_id IS NOT NULL AND external_start IS NOT NULL) AS external_tasks
      FROM slots GROUP BY id
    )
    SELECT s.id::int AS of_id,s.status,s.saved_fingerprint,
           COALESCE(current.fingerprint,encode(sha256('[]'::bytea),'hex')) AS fingerprint,
           CASE WHEN s.saved_fingerprint IS NULL AND s.status<>'BROUILLON' AND baseline.at IS NOT NULL THEN
             COALESCE(current.changed_at>baseline.at,false) OR EXISTS (
               SELECT 1 FROM public.planning_simulations simulation
               CROSS JOIN LATERAL jsonb_array_elements(
                 CASE WHEN jsonb_typeof(simulation.result->'changes')='array'
                      THEN simulation.result->'changes' ELSE '[]'::jsonb END
               ) change
               WHERE current.external_tasks IS NOT NULL AND simulation.status='APPLIED' AND simulation.applied_at>baseline.at
                 AND change->>'taskId'=ANY(current.external_tasks)
             )
           ELSE false END AS changed_after_legacy_confirmation
    FROM selected s LEFT JOIN current_schedule current ON current.id=s.id
    LEFT JOIN legacy_confirmations legacy ON legacy.id=s.id
    CROSS JOIN LATERAL (SELECT GREATEST(s.planning_validated_at,legacy.confirmed_at) AS at) baseline
  `, [ofIds, PLANNING_CONFIRMATION_ACTION]);
  for (const row of rows) {
    states.set(row.of_id, {
      fingerprint: row.fingerprint,
      required: row.status === "BROUILLON" || (row.saved_fingerprint === null
        ? row.changed_after_legacy_confirmation
        : row.saved_fingerprint !== row.fingerprint),
    });
  }
  return states;
}

export type PlanningConfirmation =
  | { kind: "CONFIRMED" | "ALREADY_CONFIRMED" }
  | { kind: "BLOCKED"; reason: "OF_INACTIVE" | "DOSSIER_INCOMPLETE" | "OPERATIONS_NOT_FULLY_PLANNED"; missingPhases: number[] };

/** The caller locks the planning revision, then the related order before confirming its OFs. */
export async function confirmOfScheduleTx(tx: PoolClient, ofId: number, actorId: number): Promise<PlanningConfirmation> {
  const locked = await tx.query<{ status: string }>(
    "SELECT statut::text AS status FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE",
    [ofId],
  );
  const status = locked.rows[0]?.status;
  if (status === "TERMINE" || status === "CLOTURE") {
    // Reconcile legacy demand after a consolidated OF has already finished.
    // No reopening, re-planning or early closure of its remaining sources.
    const allDone = (await tx.query(`
      SELECT 1 FROM (${executionSources}) s WHERE producer_id=$1
      AND EXISTS(SELECT 1 FROM public.of_operations op WHERE op.of_id=$1 AND op.status='DONE')
      AND NOT EXISTS(SELECT 1 FROM public.of_operations op WHERE op.of_id=$1
        AND op.status::text NOT IN ('DONE','CANCELLED') AND (op.revision_id IS NULL OR EXISTS(
          SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE')))
      LIMIT 1`,[ofId])).rows.length;
    if(allDone) return {kind:"ALREADY_CONFIRMED"};
  }
  if (!status || !["BROUILLON", "PLANIFIE", "EN_COURS", "EN_PAUSE"].includes(status)) {
    return { kind: "BLOCKED", reason: "OF_INACTIVE", missingPhases: [] };
  }

  const dossier = await readOfDossierTx(tx, ofId);
  if (dossier.status !== "COMPLETE") {
    return { kind: "BLOCKED", reason: "DOSSIER_INCOMPLETE", missingPhases: [] };
  }

  const operations = dossier.operations.filter(operation => operation.status !== "CANCELLED");
  const missingPhases = operations.filter(operation => {
    if (operation.status === "DONE" || operation.status === "RUNNING") return false;
    return !operation.planned || !operation.start || !operation.end || !(Date.parse(operation.end) > Date.parse(operation.start));
  })
    .map(operation => operation.phase);
  if (operations.length && !missingPhases.length) {
    const issues = await readUnplannedAssemblyInputs(tx, "of", ofId);
    missingPhases.push(...new Set(issues.map(issue => issue.phase)));
  }
  if (!operations.length || missingPhases.length) {
    return { kind: "BLOCKED", reason: "OPERATIONS_NOT_FULLY_PLANNED", missingPhases };
  }

  if (status !== "BROUILLON") return { kind: "ALREADY_CONFIRMED" };
  await tx.query(`UPDATE public.ordres_fabrication
    SET statut='PLANIFIE',updated_at=clock_timestamp(),updated_by=$2::int WHERE id=$1`, [ofId, actorId]);
  return { kind: "CONFIRMED" };
}
