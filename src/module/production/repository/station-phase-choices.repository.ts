import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { planningOwner } from "./machining-series.sql";
import { readOperationReadinessTx, usesOperationReadiness } from "./operation-readiness.repository";
import type { StationPhaseChoice } from "./station.repository";

type Place = {
  id:string; machine_id:string | null; station:string | null; machine:string | null;
  planned:number; active:boolean;
};

// Only the operations already admitted by the station scan may be returned.
// A split assignment or a default from the routing does not prove which machine is planned.
export async function describeStationChoices(ofId:number, choices:StationPhaseChoice[], machine:string | null, fixed:boolean) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows } = await tx.query<Place>(`
      SELECT op.id::text, m.id::text AS machine_id, coalesce(nullif(trim(m.name),''),m.code) AS machine,
             coalesce(nullif(trim(p.label),''),p.code) AS station,
             planned.count AS planned, m.status='ACTIVE' AS active
        FROM public.of_operations op
        LEFT JOIN LATERAL (
          SELECT count(DISTINCT e.machine_id)::int AS count, min(e.machine_id::text)::uuid AS machine_id
            FROM public.planning_events e
           WHERE e.of_operation_id=${planningOwner("op")} AND e.archived_at IS NULL
             AND e.status<>'CANCELLED' AND e.end_ts>e.start_ts AND e.machine_id IS NOT NULL
             AND ($3::uuid IS NULL OR e.machine_id=$3::uuid)
        ) planned ON true
        LEFT JOIN public.machines m ON m.id=CASE WHEN planned.count=1 THEN planned.machine_id WHEN planned.count=0 THEN op.machine_id END
        LEFT JOIN public.postes p ON p.id=op.poste_id AND p.archived_at IS NULL AND p.is_active
       WHERE op.of_id=$1 AND op.id=ANY($2::uuid[])
         AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))`,
      [ofId,choices.map(c=>c.operation_id),fixed?machine:null]);
    if (rows.length!==choices.length || (fixed && rows.some(r=>r.machine_id!==machine || r.planned!==1)))
      throw new HttpError(409,"STATION_SCAN_CHANGED","Le planning ou la gamme a changé. Scannez l’OF à nouveau.");
    const places = new Map(rows.map(row=>[row.id,row]));
    const readiness = await usesOperationReadiness(tx,ofId) ? await readOperationReadinessTx(tx,ofId) : null;
    const steps = new Map(readiness?.operations.map(step=>[step.id,step]));
    const result = choices.map(choice=>{
      const place = places.get(choice.operation_id);
      const step = steps.get(choice.operation_id);
      const units = step?.cuttingOperation && !step.blanks?.mixedCut ? "blank" : "piece";
      return {
        ...choice,
        work_center: place?.planned && place.planned > 1 ? "Plusieurs machines" : place?.machine || place?.station || null,
        on_this_machine: !!machine && place?.machine_id===machine && place.planned===1 && place.active,
        available_quantity: step && !(step.blanks && "pendingRule" in step.blanks && step.blanks.pendingRule) ? step.availableQuantity : null,
        quantity_unit: units,
        can_start: step?.canStart ?? null,
      };
    });
    await tx.query("COMMIT");
    return result;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
}
