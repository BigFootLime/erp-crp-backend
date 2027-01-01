import { independentBlankEdges, plannedBlankPartners } from "../../production/repository/shared-blank.repository";
import { readPhysicalPhaseQuantities } from "../../production/repository/physical-route.repository";
import { frozenManualReworkSql } from "../../production/domain/manual-rework";
import { executionSources } from "../../commande-client/repository/commande-client-execution.sql";
import { assemblyEdgesSql } from "./assembly-schedule-inputs";
import { materialDelays, type MaterialSignals } from '../domain/material-delay';
import { applyMaterialForecast, materialDelaySchedule } from '../domain/material-delay-schedule';
import { dependencyClosure } from '../domain/central-dependencies';
import { computeSchedule } from '../services/central-compute';
import { activeSeriesLinks, readSeriesPhases } from "../../production/repository/machining-series.repository";
import { planningOwner } from "../../production/repository/machining-series.sql";
import { attachCuttingSurplus, readCuttingSurplusProofs } from './cutting-surplus.repository';
import { resolvePlanningClientColor } from "../domain/planning-client-color";
import { readOperationQualifications } from "./planning-operation-resources.repository";
import { readWorkshopPresence, WORKSHOP_STAFFING_KEY } from "./workshop-presence.repository";
import { hydratePlanningSupply } from './planning-supply-state';
import type { PoolClient } from "pg";
import { createHash } from "node:crypto";
import { MACHINE_DISPLAY_WINDOW, machineProductionShifts, machineWorkingMinutes, RESOURCE_WORKING_HOURS_KEY, resourceWorkingHoursSchema } from "../domain/resource-working-hours";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { estimateDuration, type DurationObservation } from "../domain/central-estimation";
import { expandCalendar, type CalendarDefinition } from "../domain/central-calendar";
import type { CapacityBooking, CentralSnapshot, CentralTask, Dependency, Resource } from "../types/planning-central.types";
import type { CentralWindow } from "../validators/planning-central.validators";
import {readForecastState} from './planning-forecast.repository';
import {readSymmetricPlanningLinksTx} from '../../production/repository/symmetric-of-split.repository';
import {hydrateDurationEstimates,readLearningState} from './duration-learning.repository';
import {readPlanningCoverageTx, type SnapshotCoverage} from './planning-coverage.repository';
import {emptyPlanningCoverage} from '../domain/planning-material-coverage';
import {hydrateExternalPlanning} from './planning-external.repository';
import {earliestReplenishmentTarget,readReplenishmentPlanningTargets} from './planning-replenishment-targets.repository';
import { readPlanningEligibleOfIds } from './planning-of-eligibility.repository';
import { readScheduleConfirmationStates } from './planning-confirmation.repository';
import { readWorkstationDefaults } from '../../production/repository/workstation-defaults.repository';
import { WORKSTATION_TYPES, WORKSTATION_LABELS, resolveDefaultPoste, isWorkstationType } from '../../production/domain/workstation-defaults';

export type CentralQuery = Pick<PoolClient, "query">;
type Row = Record<string, unknown>;
const str = (v: unknown): string | null => v === null || v === undefined ? null : String(v);
const num = (v: unknown): number => Number(v ?? 0);
const instant = (v: unknown): string | null => v == null ? null :
  (v instanceof Date ? v : new Date(String(v))).toISOString();
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const interval = (a: unknown, b: unknown) => a && b ? { start: instant(a)!, end: instant(b)! } : null;
export async function readCentralSettings(tx: CentralQuery = pool) {
  const { rows } = await tx.query<{ activation: CentralSnapshot["activation"]; revision: string }>(
    "SELECT activation,revision::text FROM public.planning_central_settings WHERE singleton");
  if (!rows[0]) throw new HttpError(503, "PLANNING_NOT_CONFIGURED", "Le planning central n'est pas configuré.");
  return rows[0];
}

const TASK_PIECE_IDENTITY = `
   COALESCE(NULLIF(btrim(o.technical_snapshot#>>'{version,plan_reference}'),''), NULLIF(btrim(v.plan_reference),'')) AS plan_reference,
   COALESCE(NULLIF(btrim(o.technical_snapshot#>>'{version,indice_externe}'),''), NULLIF(btrim(v.indice_externe_original),''), NULLIF(btrim(v.indice),'')) AS piece_index,
   COALESCE(NULLIF(btrim(o.technical_snapshot#>>'{piece,designation}'),''), NULLIF(btrim(pt.designation),'')) AS piece_designation
`;

const PRIMARY_OPERATION_EVENT = `
  FROM public.planning_events WHERE of_operation_id=${planningOwner("op")} AND archived_at IS NULL
    AND status<>'CANCELLED' ORDER BY start_ts,id LIMIT 1
`;

/** Read-only adapters: committed machine slots still belong to planning_events; quantities to production. */
const TASK_QUERY = `
WITH operation_rows AS (
 SELECT t.id,t.operation_id::text,t.programming_id::text,t.draft_of_id,
   t.version,t.envelope_minutes,t.earliest_start,t.forecast_start,t.forecast_end,t.forecast_resource_ids,t.locked,t.blockers,t.configuration_key,
   o.id AS of_id,o.commande_id AS order_id,o.numero AS of_number,pt.code_piece AS reference,
   o.piece_technique_version_id::text AS revision,op.designation AS label,op.phase,
   CASE routing.kind WHEN 'DECOUPE' THEN 'cutting' WHEN 'SOUS_TRAITANCE' THEN 'external' ELSE 'machines' END AS view,
   cc.order_type='INTERNE' AS internal,cc.internal_order_purpose AS internal_purpose,
   o.quantite_lancee AS quantity,COALESCE(q.good,0) AS good,COALESCE(q.scrap,0) AS scrap,COALESCE(q.rework,0) AS rework,
   0::numeric AS released,
   CASE WHEN e.machine_id IS NOT NULL THEN 'machine:'||e.machine_id::text
        WHEN e.poste_id IS NOT NULL THEN 'poste:'||e.poste_id::text
        WHEN op.machine_id IS NOT NULL THEN 'machine:'||op.machine_id::text
        WHEN op.poste_id IS NOT NULL THEN 'poste:'||op.poste_id::text END AS resource_id,
   COALESCE(e.start_ts,CASE WHEN routing.kind='SOUS_TRAITANCE' THEN t.committed_start END) AS committed_start,
   COALESCE(e.end_ts,CASE WHEN routing.kind='SOUS_TRAITANCE' THEN t.committed_end END) AS committed_end,op.started_at AS actual_start,op.ended_at AS actual_end,
   op.status::text AS status,CASE WHEN o.preparation_rules_version>=2 AND NOT EXISTS(
     SELECT 1 FROM public.of_dossier_validations v WHERE v.of_id=o.id AND v.invalidated_at IS NULL)
     THEN 'INCOMPLETE' ELSE o.technical_readiness END AS readiness,
   CASE WHEN cc.order_type='INTERNE' THEN COALESCE(cl.delai_interne,cl.delai_client)::text ELSE cl.delai_client::text END AS due,
   CASE o.priority::text WHEN 'CRITICAL' THEN 3 WHEN 'HIGH' THEN 2 WHEN 'LOW' THEN 0 ELSE 1 END AS priority,
   op.created_at,op.updated_at,op.tp*60 AS setup_minutes,op.tf_unit*op.qte*op.coef*60 AS unit_minutes,
   'OPERATION'::text AS source,${TASK_PIECE_IDENTITY},
   COALESCE(NULLIF(btrim(op.numero_programme),''), NULLIF(btrim(frozen.value->>'numero_programme'),'')) AS program_number
 FROM public.planning_tasks t
 JOIN public.of_operations op ON op.id=t.operation_id
 JOIN public.ordres_fabrication o ON o.id=op.of_id
 LEFT JOIN public.pieces_techniques_operations source ON source.id=op.source_piece_operation_id
 JOIN public.pieces_techniques pt ON pt.id=o.piece_technique_id
 LEFT JOIN public.piece_technique_versions v ON v.id=o.piece_technique_version_id
 LEFT JOIN public.commande_client cc ON cc.id=o.commande_id
 LEFT JOIN public.commande_ligne cl ON cl.id=o.commande_ligne_id
 LEFT JOIN LATERAL (SELECT value FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb))
   WHERE value->>'phase'=op.phase::text LIMIT 1) frozen ON true
 CROSS JOIN LATERAL (SELECT COALESCE(NULLIF(frozen.value->>'type_operation',''),
   CASE WHEN source.type_operation='SOUS_TRAITANCE' THEN 'SOUS_TRAITANCE' END) AS kind) routing
 LEFT JOIN LATERAL (SELECT * ${PRIMARY_OPERATION_EVENT}) e ON true
 LEFT JOIN public.production_operation_quantities q ON q.operation_id=op.id
 WHERE o.statut<>'ANNULE' AND op.status::text<>'CANCELLED'
   AND(op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
   AND NOT EXISTS(SELECT 1 FROM public.production_consolidation_allocations a WHERE a.source_of_id=o.id AND a.state='ACTIVE')
), legacy_program_rows AS (
 SELECT t.id,NULL::text AS operation_id,pr.id::text AS programming_id,NULL::bigint AS draft_of_id,
   t.version,t.envelope_minutes,t.earliest_start,t.forecast_start,t.forecast_end,t.forecast_resource_ids,t.locked,t.blockers,t.configuration_key,
   op.of_id,o.commande_id,o.numero,pt.code_piece,o.piece_technique_version_id::text,'Préparer le programme'::text,0::int,
   'programming'::text,cc.order_type='INTERNE',cc.internal_order_purpose,1::numeric,0::numeric,0::numeric,0::numeric,0::numeric,
   'person:'||pr.programmer_user_id::text,
   pr.date_commencement::timestamp AT TIME ZONE COALESCE(cal.timezone,'Europe/Paris'),
   (pr.date_fin+1)::timestamp AT TIME ZONE COALESCE(cal.timezone,'Europe/Paris'),
   NULL::timestamptz,NULL::timestamptz,'TODO'::text,'VALIDATED'::text,pr.date_fin::text,1::int,
   pr.created_at,pr.updated_at,0::numeric,t.envelope_minutes,'PROGRAMMING'::text,${TASK_PIECE_IDENTITY},NULL::text
 FROM public.planning_tasks t JOIN public.programmations pr ON pr.id=t.programming_id
 JOIN public.pieces_techniques pt ON pt.id=pr.piece_technique_id
 LEFT JOIN public.of_operations op ON op.id=pr.of_operation_id
 LEFT JOIN public.ordres_fabrication o ON o.id=op.of_id
 LEFT JOIN public.piece_technique_versions v ON v.id=o.piece_technique_version_id
 LEFT JOIN public.commande_client cc ON cc.id=o.commande_id
 LEFT JOIN public.programmation_calendars cal ON cal.id=pr.calendar_id
 WHERE pr.archived_at IS NULL
), version_program_rows AS (
 SELECT t.id,NULL::text AS operation_id,pr.id::text AS programming_id,NULL::bigint AS draft_of_id,
   t.version,t.envelope_minutes,t.earliest_start,t.forecast_start,t.forecast_end,t.forecast_resource_ids,t.locked,t.blockers,t.configuration_key,
    o.id,o.commande_id,o.numero,pt.code_piece,v.id::text,
   'Préparer le programme · indice '||v.indice||COALESCE(' · version du plan '||v.plan_version,''),0::int,
    'programming'::text,COALESCE(cc.order_type='INTERNE',false),cc.internal_order_purpose,1::numeric,
    COALESCE((to_jsonb(pr)->>'progress_percent')::numeric,CASE WHEN pr.status='DONE' THEN 100 ELSE 0 END)/100,
   0::numeric,0::numeric,0::numeric,'person:'||pr.assignee_id::text,t.committed_start,t.committed_end,
    NULL::timestamptz,pr.completed_at,CASE WHEN pr.status='DONE' THEN 'DONE' WHEN COALESCE((to_jsonb(pr)->>'progress_percent')::int,0)>0 THEN 'RUNNING' ELSE pr.status END,'VALIDATED'::text,NULL::text,1::int,
   pr.updated_at,pr.updated_at,0::numeric,pr.estimated_hours*60,'PROGRAMMING'::text,${TASK_PIECE_IDENTITY},NULL::text
 FROM public.planning_tasks t JOIN public.piece_version_programming_tasks pr ON pr.id=t.version_programming_id
 JOIN public.piece_technique_versions v ON v.id=pr.piece_technique_version_id
  JOIN public.pieces_techniques pt ON pt.id=v.piece_technique_id
  LEFT JOIN public.ordres_fabrication o ON o.id=pr.of_id
  LEFT JOIN public.commande_client cc ON cc.id=o.commande_id
 WHERE v.statut<>'OBSOLETE' OR t.locked OR t.committed_start IS NOT NULL OR pr.status<>'TODO'
   OR EXISTS(SELECT 1 FROM public.ordres_fabrication consumer
     WHERE consumer.piece_technique_version_id=v.id AND consumer.statut::text NOT IN ('ANNULE','TERMINE'))
), tasks AS (SELECT * FROM operation_rows UNION ALL
 SELECT * FROM legacy_program_rows UNION ALL SELECT * FROM version_program_rows), filtered AS (
SELECT tasks.*,owner.client_id,customer.company_name AS client_name,
  COALESCE(NULLIF(btrim(to_jsonb(customer)->>'client_code'), ''), NULLIF(btrim(to_jsonb(customer)->>'code_client'), '')) AS client_code,
  (to_jsonb(customer)->>'planning_dependency_current_pct')::float8 AS client_dependency_current_pct,
  (to_jsonb(customer)->>'planning_dependency_target_pct')::float8 AS client_dependency_target_pct,
  (SELECT max(addition.created_at) FROM public.production_recovery_consolidation_additions addition
    WHERE addition.producer_of_id=tasks.of_id AND addition.evidence->'resumptions'
      @> jsonb_build_array(jsonb_build_object('operation_id',tasks.operation_id))) AS cycle_started_at,
  CASE WHEN to_jsonb(customer) ? 'planning_color_hex' THEN to_jsonb(customer)->>'planning_color_hex'
       ELSE COALESCE(to_jsonb(customer)->>'color_hex',to_jsonb(customer)->>'color') END AS client_color,
  LEAST(COALESCE(promise.due::text,tasks.due),sources.due::text) AS commercial_due
  FROM tasks LEFT JOIN public.ordres_fabrication owner ON owner.id=tasks.of_id
  LEFT JOIN public.clients customer ON customer.client_id=owner.client_id
  LEFT JOIN LATERAL (SELECT min(p.due_date) AS due FROM public.delivery_promise_roots r
    JOIN public.delivery_promise_parts p ON p.root_id=r.id AND p.retired_at IS NULL
    WHERE r.line_id=owner.commande_ligne_id AND p.quantity>COALESCE((SELECT sum(s.quantity) FROM public.delivery_promise_shipments s WHERE s.part_id=p.id),0)) promise ON true
  LEFT JOIN (SELECT producer_id,min(due) AS due FROM (${executionSources}) src GROUP BY producer_id) sources
    ON sources.producer_id=tasks.of_id
 WHERE (tasks.of_id IS NULL OR tasks.of_id=ANY($13::bigint[]))
 AND ($3::bigint IS NULL OR of_id=$3)
 AND ($4::text IS NULL OR reference ILIKE '%'||$4||'%' OR of_number ILIKE '%'||$4||'%' OR label ILIKE '%'||$4||'%')
   AND ($5::text IS NULL OR resource_id=$5 OR (committed_start IS NULL AND $5=ANY(forecast_resource_ids)))
  AND ($12::text IS NULL OR owner.client_id=$12)
  AND (NOT $10::boolean OR tasks.id=ANY($8::text[]))
  AND (NOT $15::boolean OR committed_start IS NOT NULL OR tasks.id=ANY($8::text[]))
  AND ($11::text[] IS NULL OR resource_id=ANY($11::text[]) OR tasks.id=ANY($8::text[])
    OR (committed_start IS NULL AND forecast_resource_ids && $11::text[]))
 AND ($9::text IS NULL OR $9 IN ('all','board') OR ($9='backlog' AND committed_start IS NULL)
      OR ($9='placed' AND (committed_start IS NOT NULL OR forecast_start IS NOT NULL)))
  AND (($14::boolean AND tasks.of_id=$3) OR $9='backlog' OR ($9='board' AND committed_start IS NULL) OR tasks.id=ANY($8::text[]) OR COALESCE(forecast_start,committed_start) IS NULL OR
      (committed_start<$2::timestamptz AND committed_end>$1::timestamptz) OR
      (forecast_start<$2::timestamptz AND forecast_end>$1::timestamptz))
)
SELECT *, (SELECT count(*)::int FROM filtered) AS total FROM filtered
 WHERE ($6::text IS NULL OR id>$6)
 ORDER BY id LIMIT $7::int
`;

export function taskFromRow(row: Row, observations: DurationObservation[] = []): CentralTask {
  const { total: _total, plan_reference, piece_index, piece_designation, ...versionFields } = row;
  const resourceIds = row.resource_id ? [String(row.resource_id)] : [];
  const contextKey = [row.reference,row.revision,row.phase,row.resource_id,row.configuration_key].join("|");
  const quantity = num(row.quantity), good = num(row.good), scrap = num(row.scrap), rework = num(row.rework);
  let estimate = row.unit_minutes == null ? null : estimateDuration({
    contextKey,routingSetupMinutes:num(row.setup_minutes),routingUnitMinutes:num(row.unit_minutes),
    quantity,good,scrap,rework,observations });
  if (row.source === "DRAFT" && row.envelope_minutes != null) estimate = estimateDuration({
    contextKey,routingSetupMinutes:0,routingUnitMinutes:num(row.envelope_minutes),quantity:1,good:0,scrap:0,rework:0,observations:[] });
  const committed = interval(row.committed_start,row.committed_end);
  return { id:String(row.id),source:row.source as CentralTask["source"],operationId:str(row.operation_id),
    programmingId:str(row.programming_id),ofId:row.of_id == null ? null : num(row.of_id),orderId:row.order_id == null ? null : num(row.order_id),clientId:str(row.client_id),
    clientCode:str(row.client_code),clientColor:resolvePlanningClientColor(str(row.client_id),str(row.client_name),str(row.client_color)),cycleStartedAt:instant(row.cycle_started_at),
    ofNumber:str(row.of_number),reference:String(row.reference),revision:str(row.revision),label:String(row.label),
    planReference:str(plan_reference),pieceIndex:str(piece_index),pieceDesignation:str(piece_designation),
    programNumber:str(row.program_number),
    clientDependencyCurrentPct:row.client_dependency_current_pct == null ? null : num(row.client_dependency_current_pct),
    clientDependencyTargetPct:row.client_dependency_target_pct == null ? null : num(row.client_dependency_target_pct),
    phase:row.source==="OPERATION" && row.phase != null ? num(row.phase) : null,
    view:row.view as CentralTask["view"],internal:row.internal===true,internalPurpose:str(row.internal_purpose),quantity,good,scrap,rework,
    ...(row.blank === true ? { quantityUnit:"BLANK" as const } : {}),
    ...(row.order_quantity != null ? { orderQuantity:num(row.order_quantity) } : {}),
    released:num(row.released),resourceIds,eligibleResourceIds:resourceIds,
    ...(row.source==='PROGRAMMING'?{progressPercent:Math.round(good/Math.max(quantity,1)*100)}:{}),
    forecastResourceIds:row.forecast_resource_ids == null ? null : strings(row.forecast_resource_ids),
    committed,forecast:interval(row.forecast_start,row.forecast_end),actual:row.actual_start || row.actual_end ?
      { ...(row.actual_start ? {start:instant(row.actual_start)!}:{}), ...(row.actual_end ? {end:instant(row.actual_end)!}:{}) } : null,
    commitment:row.status==="DONE" ? "DONE" : row.status==="RUNNING" ? "STARTED" : committed ? "COMMITTED" : "FORECAST",
    locked:row.locked===true,readiness:row.readiness==="VALIDATED" ? "READY" : row.source==="DRAFT" ? "DRAFT" : "MISSING",
    blockers:strings(row.blockers),earliestStart:instant(row.earliest_start),due:instant(row.commercial_due??row.due),
    priority:num(row.priority),createdAt:instant(row.created_at)!,
    version:createHash("sha256").update(JSON.stringify(versionFields)).digest("hex"),estimate };
}

/** Reserve the exclusive events that the operation projection does not already represent. */
export async function readAdditionalCapacityBookings(
  tx: CentralQuery, from: string, to: string, resourceIds: string[], tasks: CentralTask[],
): Promise<CapacityBooking[]> {
  const machines = resourceIds.filter(id => id.startsWith("machine:")).map(id => id.slice("machine:".length));
  const postes = resourceIds.filter(id => id.startsWith("poste:")).map(id => id.slice("poste:".length));
  if (!machines.length && !postes.length) return [];
  // The scheduler already reserves the displayed event, or frees it when moving its operation.
  const representedOperations = tasks.flatMap(task =>
    task.operationId && task.committed && !task.external ? [task.machiningSeries?.leader ?? task.operationId] : []);
  const { rows } = await tx.query<{ resource_id: string; start_ts: Date; end_ts: Date }>(`
    WITH represented_events AS (
      SELECT event.id FROM unnest($5::uuid[]) op(id)
      CROSS JOIN LATERAL (SELECT id ${PRIMARY_OPERATION_EVENT}) event
    )
    SELECT COALESCE('machine:'||e.machine_id::text,'poste:'||e.poste_id::text) AS resource_id, e.start_ts, e.end_ts
    FROM public.planning_events e
    WHERE e.archived_at IS NULL AND e.allow_overlap IS NOT TRUE
      AND (e.machine_id=ANY($3::uuid[]) OR e.poste_id=ANY($4::uuid[]))
      AND tstzrange(e.start_ts,e.end_ts,'[)') && tstzrange($1::timestamptz,$2::timestamptz,'[)')
      AND NOT EXISTS (SELECT 1 FROM represented_events event WHERE event.id=e.id)
  `, [from, to, machines, postes, representedOperations]);
  return rows.map(row => ({ resourceId: row.resource_id, start: row.start_ts.toISOString(), end: row.end_ts.toISOString() }));
}

/** Extra details for the capacity report only. They are never exposed on a planning resource. */
export type MachineCalendarBasis = { openings: Resource["availability"]; updatedAt: string | null };

export async function readCentralResources(
  tx: CentralQuery, from: string, to: string, includeAvailability = true,
  machineCalendars?: Map<string, MachineCalendarBasis>,
): Promise<Resource[]> {
  const {rows} = await tx.query<Row>(`
    WITH resources AS (
      SELECT 'machine:'||m.id::text AS id,'MACHINE'::text AS kind,m.name AS label,'machine:'||m.id::text AS capacity_id,
        m.status::text='ACTIVE' AND m.is_available IS NOT FALSE AND COALESCE((to_jsonb(m)->>'scheduling_enabled')::boolean,true)
          AND NOT EXISTS(SELECT 1 FROM public.production_maintenance_holds h WHERE h.machine_id=m.id AND h.resolved_at IS NULL) AS capacity_enabled
        FROM public.machines m WHERE m.archived_at IS NULL
      UNION ALL SELECT 'poste:'||id::text,'POSTE',code||' · '||label,COALESCE('machine:'||machine_id::text,'poste:'||id::text),true FROM public.postes WHERE is_active AND archived_at IS NULL
      UNION ALL SELECT 'person:'||u.id::text,'PERSON',COALESCE(rc.display_label,u.username),'person:'||u.id::text,true
        FROM public.users u LEFT JOIN public.planning_resource_calendars rc ON rc.user_id=u.id
        WHERE rc.user_id IS NOT NULL OR EXISTS(SELECT 1 FROM public.programmations p WHERE p.programmer_user_id=u.id AND p.archived_at IS NULL)
          OR EXISTS(SELECT 1 FROM public.piece_version_programming_tasks p WHERE p.assignee_id=u.id)
          OR EXISTS(SELECT 1 FROM public.erp_settings s WHERE s.key='production.workstation_defaults'
            AND s.value_json->'programmer_user_ids' @> jsonb_build_array(u.id))
    )
    SELECT r.*, m.code AS machine_code,
      CASE WHEN r.capacity_id LIKE 'machine:%' THEN COALESCE(physical.capacity_enabled,false)
           ELSE r.capacity_enabled END AS physical_enabled,
      CASE WHEN m.status::text IN ('OUT_OF_SERVICE','IN_MAINTENANCE') OR incident.machine_id IS NOT NULL
        THEN jsonb_build_object(
           'state',CASE WHEN m.status::text='OUT_OF_SERVICE' THEN 'OUT_OF_SERVICE'
                        WHEN m.status::text='IN_MAINTENANCE' THEN 'MAINTENANCE'
                        WHEN incident.activity_code='BREAKDOWN' THEN 'BREAKDOWN' ELSE 'INCIDENT' END,
           'since',CASE WHEN m.status::text IN ('OUT_OF_SERVICE','IN_MAINTENANCE') THEN m.updated_at ELSE incident.start_ts END,
           'operationId',incident.operation_id)
        END AS workshop_issue, to_jsonb(m)->>'type' AS machine_type, c.timezone,c.working_days,c.day_start::text,c.day_end::text,c.id IS NOT NULL AS calendar_configured, c.updated_at::text AS calendar_updated_at,
      (SELECT s.value_json FROM public.erp_settings s WHERE s.key=$3) AS working_hours,
      (SELECT (s.value_json->>'expectedPeople')::int FROM public.erp_settings s WHERE s.key=$4) AS expected_people,
      COALESCE(rc.version,mc.version,0)::text||':'||c.updated_at::text AS version,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('start',start_ts,'end',end_ts))
        FROM public.planning_resource_absences a JOIN resources ar ON ar.id=a.resource_id
        WHERE ar.capacity_id=r.capacity_id AND start_ts<$2::timestamptz AND end_ts>$1::timestamptz),'[]') ||
      COALESCE((SELECT jsonb_agg(jsonb_build_object('start',e.start_ts,'end',e.end_ts))
        FROM public.planning_events e LEFT JOIN public.postes ep ON ep.id=e.poste_id
        WHERE COALESCE('machine:'||COALESCE(e.machine_id,ep.machine_id)::text,'poste:'||e.poste_id::text)=r.capacity_id
          AND e.archived_at IS NULL AND e.status<>'CANCELLED'
          AND (e.of_operation_id IS NULL OR e.kind<>'OF_OPERATION')
          AND e.start_ts<$2::timestamptz AND e.end_ts>$1::timestamptz),'[]') AS absences,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('id',e.id,'start',e.start_ts,'end',e.end_ts,'title',e.title,'description',e.description,'kind',e.kind) ORDER BY e.start_ts,e.id)
         FROM public.planning_events e LEFT JOIN public.postes ep ON ep.id=e.poste_id
         WHERE COALESCE('machine:'||COALESCE(e.machine_id,ep.machine_id)::text,'poste:'||e.poste_id::text)=r.capacity_id
           AND e.archived_at IS NULL AND e.status<>'CANCELLED'
           AND (e.of_operation_id IS NULL OR e.kind<>'OF_OPERATION')
           AND e.start_ts<$2::timestamptz AND e.end_ts>$1::timestamptz),'[]') AS unavailability,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('start',start_date::text,'end',end_date::text))
        FROM public.programmation_calendar_closures cl WHERE cl.calendar_id=c.id),'[]') AS closures
    FROM resources r LEFT JOIN public.machines m ON m.id::text=split_part(r.capacity_id,':',2) AND r.capacity_id LIKE 'machine:%'
    LEFT JOIN resources physical ON physical.id=r.capacity_id AND physical.kind='MACHINE'
    LEFT JOIN (
      SELECT DISTINCT ON (p.machine_id) p.machine_id, p.activity_code, p.start_ts, p.operation_id
      FROM public.production_pointages p
      WHERE p.status='RUNNING' AND p.machine_id IS NOT NULL AND (
        p.activity_code='BREAKDOWN' OR EXISTS (
          SELECT 1 FROM public.production_pointage_events e
          WHERE e.pointage_id=p.previous_segment_id AND e.event_type='INCIDENT'
        )
      )
      ORDER BY p.machine_id, (p.activity_code='BREAKDOWN') DESC, p.start_ts DESC, p.id
    ) incident ON incident.machine_id=m.id
    LEFT JOIN public.planning_resource_calendars rc ON rc.resource_id=r.id
    LEFT JOIN public.planning_resource_calendars mc ON mc.resource_id=r.capacity_id AND r.capacity_id<>r.id
    LEFT JOIN public.programmation_calendars c ON c.id=COALESCE(rc.calendar_id,mc.calendar_id,
      (SELECT workshop_calendar_id FROM public.planning_central_settings WHERE singleton),
      (SELECT id FROM public.programmation_calendars WHERE active AND (SELECT count(*) FROM public.programmation_calendars WHERE active)=1)) AND c.active
    ORDER BY r.kind,r.label,r.id`,[from,to,RESOURCE_WORKING_HOURS_KEY,WORKSHOP_STAFFING_KEY]);
  const overrides = resourceWorkingHoursSchema.safeParse(rows[0]?.working_hours ?? {});
  if (!overrides.success) throw new HttpError(409, "PLANNING_RESOURCE_HOURS_INVALID", "Les horaires des ressources du planning sont invalides.");
  const posteIds = new Set<string>();
  if (overrides.data.postes) {
    const { defaults, postes } = await readWorkstationDefaults(tx);
    for (const type of overrides.data.postes.categories) {
      const poste = resolveDefaultPoste(type, defaults, postes);
      if (poste) posteIds.add(`poste:${poste.id}`);
    }
  }
  const now = new Date();
  now.setUTCSeconds(0,0);
  const expectedPeople = num(rows[0]?.expected_people);
  const crew = expectedPeople > 0 && !machineCalendars && includeAvailability && Date.parse(to) > now.getTime() && Date.parse(from) < now.getTime() + 26 * 3600000
    ? await readWorkshopPresence(tx) : null;
  const staffing = crew?.known && crew.people.length < expectedPeople
    ? { start: now.toISOString(), end: crew.validUntil, effectiveRate: crew.people.length / expectedPeople }
    : undefined;
  const cache = new Map<string, Resource["availability"]>();
  return rows.map(row => {
    const hours = (s: unknown) => { const parts = String(s).split(":").map(Number); return parts[0]*60+parts[1]; };
    // A workstation linked to a machine shares its operating hours but retains its own calendar.
    const override = String(row.capacity_id).startsWith("machine:")
      ? overrides.data.machines
      : posteIds.has(String(row.id)) ? overrides.data.postes?.hours : undefined;
    const machineCode = str(row.machine_code)?.trim().toUpperCase();
    const startMinute = hours(override?.start ?? row.day_start);
    const normalEnd = hours(override?.end ?? row.day_end);
    const dailyMinutes = machineCode ? machineWorkingMinutes(machineCode,String(row.machine_type),overrides.data.machineCapacity,str(row.label) ?? "") : undefined;
    const shifts = dailyMinutes === undefined ? [{startMinute,endMinute:normalEnd}] : machineProductionShifts(dailyMinutes);
    const machineGroup = row.machine_type === "MILLING" || row.machine_type === "TURNING" ? row.machine_type : "OTHER";
    const closures = Array.isArray(row.closures) ? row.closures as Array<{start:string;end:string}> : [];
    const closedDates: string[] = [];
    for (const closure of closures) for (let t=Date.parse(closure.start);t<=Date.parse(closure.end);t+=86400000)
      closedDates.push(new Date(t).toISOString().slice(0,10));
    const calendar: CalendarDefinition = {
      timezone:str(row.timezone) ?? "Europe/Paris",
      shifts:Array.isArray(row.working_days) ? row.working_days.flatMap(day => shifts.map(shift => ({
        weekday:Number(day)%7,...shift }))) : [],
      closures:Array.isArray(row.absences) ? row.absences as CalendarDefinition["closures"] : [],closedDates };
    const intervals = (source: CalendarDefinition) => {
      const key = JSON.stringify(source);
      if (!cache.has(key)) cache.set(key,includeAvailability && source.shifts.length ? expandCalendar(source,from,to) : []);
      return cache.get(key)!;
    };
    if (machineCalendars && row.kind === 'MACHINE' && row.calendar_configured === true) {
      machineCalendars.set(String(row.id), {
        openings: intervals({ ...calendar, closures: [] }),
        updatedAt: str(row.calendar_updated_at),
      });
    }
    const display = !machineCalendars && machineCode && Array.isArray(row.working_days) ? intervals({
      ...calendar,
      shifts: row.working_days.map(day => ({ weekday:Number(day)%7, ...MACHINE_DISPLAY_WINDOW })),
      closures: [],
    }) : undefined;
    return {id:String(row.id),kind:row.kind as Resource["kind"],label:String(row.label),timezone:calendar.timezone,
       capacityId:String(row.capacity_id),calendarConfigured:row.calendar_configured===true,capacityEnabled:(row.physical_enabled ?? row.capacity_enabled)===true,availability:intervals(calendar),
       ...(row.workshop_issue ? { workshopIssue:row.workshop_issue as Resource['workshopIssue'] } : {}),
       ...(machineCode && staffing ? { staffing } : {}),
       ...(row.kind === "MACHINE" ? {
         machineGroup, dailyWorkingMinutes: calendar.shifts.length ? dailyMinutes : undefined, displayAvailability: display,
       } : {}),
       version:String(row.version ?? "unconfigured") + (calendar.shifts.length ? `:${shifts.map(shift => shift.startMinute + "-" + shift.endMinute).join(",")}` : ""),
       unavailability:Array.isArray(row.unavailability)?row.unavailability as NonNullable<Resource['unavailability']>:[]};
  });
}

export async function readCentralDependencies(tx: CentralQuery): Promise<Dependency[]> {
  const {rows} = await tx.query<Row>(`
    WITH route AS (
      SELECT 'op:'||id::text AS successor_id,'op:'||lag(id) OVER(PARTITION BY of_id ORDER BY phase,id)::text AS predecessor_id
      FROM public.of_operations op WHERE status::text<>'CANCELLED'
        AND(op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
    )
    SELECT predecessor_id,successor_id,transfer_quantity,lag_minutes,
      COALESCE((SELECT sum(b.released_quantity) FROM public.production_transfer_batches b
        WHERE 'op:'||b.operation_id::text=d.predecessor_id AND 'op:'||b.successor_operation_id::text=d.successor_id),0) AS released_quantity,
      false AS route_sequence,false AS component_supply
    FROM public.planning_operation_dependencies d
    UNION ALL
    SELECT predecessor_id,successor_id,NULL::numeric,0::numeric,0::numeric,true,false FROM route r
    WHERE predecessor_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.planning_operation_dependencies d
      WHERE d.successor_id=r.successor_id AND d.predecessor_id LIKE 'op:%')
    UNION ALL
    SELECT COALESCE('op:'||inputs.required_step::text,'component-of:'||inputs.supplier_id::text),
      'op:'||inputs.mounting::text,NULL::numeric,0::numeric,0::numeric,false,true
    FROM (${assemblyEdgesSql("all")}) inputs
    UNION ALL
    SELECT 'program:'||pr.id::text,'op:'||pr.of_operation_id::text,NULL::numeric,0::numeric,0::numeric,false,false
    FROM public.programmations pr WHERE pr.of_operation_id IS NOT NULL AND pr.archived_at IS NULL
    UNION ALL
    SELECT DISTINCT 'version-program:'||pr.id::text,'op:'||op.id::text,NULL::numeric,0::numeric,0::numeric,false,false
    FROM public.piece_version_programming_tasks pr
    JOIN public.ordres_fabrication o ON o.piece_technique_version_id=pr.piece_technique_version_id
    JOIN public.of_operations op ON op.of_id=o.id
    CROSS JOIN LATERAL(SELECT COALESCE(o.technical_preparation->'execution_programming',o.technical_snapshot->'preparation_decisions'->'programming') AS value) programming
    WHERE programming.value->>'mode'='TASK'
      AND pr.id::text=programming.value->>'task_id' AND (pr.of_id IS NULL OR pr.of_id=o.id)
      AND(op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]')) value
      WHERE value->>'phase'=op.phase::text AND value->>'type_operation' IN ('FRAISAGE','TOURNAGE','REPRISE')
        AND NOT ${frozenManualReworkSql("value")})`);
  const dependencies = rows.map(r => ({ predecessorId:String(r.predecessor_id),successorId:String(r.successor_id),
    transferQuantity:r.transfer_quantity == null ? null : num(r.transfer_quantity),
    releasedQuantity:num(r.released_quantity),lagMinutes:num(r.lag_minutes), ...(r.route_sequence === true ? { routeSequence: true } : {}),
    ...(r.component_supply === true ? { componentSupply: true } : {}) }));
  const symmetric = [...await readSymmetricPlanningLinksTx(tx), ...await independentBlankEdges(tx)];
  if (!symmetric.length) return dependencies;
  const indexByPair = new Map(dependencies.map((link,index)=>[`${link.predecessorId}/${link.successorId}`,index]));
  for (const {predecessor, successor, quantity, released} of symmetric) {
    const predecessorId = `op:${predecessor}`, successorId = `op:${successor}`;
    const previous = indexByPair.get(`${predecessorId}/${successorId}`);
    const link = {predecessorId, successorId, transferQuantity:quantity, releasedQuantity:released, lagMinutes:0};
    if (previous === undefined) dependencies.push(link);
    else dependencies[previous] = link;
  }
  return dependencies;
}

type MaterialInspection = {signals: MaterialSignals; graph: Dependency[]};

export async function readCentralSnapshot(query: Omit<CentralWindow,'include_coverage'> & {
  includeTaskIds?: string[]; include_coverage?: boolean; taskIdsOnly?:boolean; capacityResourceIds?:string[];
  completeOf?: boolean; committedCapacityOnly?: boolean;
  includeResourceAvailability?: boolean
}, tx?: CentralQuery, includeCoverage = true, inspection?: MaterialInspection): Promise<CentralSnapshot> {
  if (!tx) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const observed: MaterialInspection = {signals: new Map(), graph: []};
      const out = await readCentralSnapshot(query,client,includeCoverage,observed);
      if (observed.signals.size) await refreshMaterialForecast(client, out, observed, query);
      await client.query("COMMIT");return out;
    } catch(e) {await client.query("ROLLBACK");throw e;} finally {client.release();}
  }
  const settings = await readCentralSettings(tx);
  if (query.snapshot_revision && query.snapshot_revision !== settings.revision)
    throw new HttpError(409,'PLANNING_SNAPSHOT_OBSOLETE','Le planning a changé. Actualisez la liste.');
  const eligibleOfIds = await readPlanningEligibleOfIds(tx, query.of_id ? [query.of_id] : undefined);
  const { rows } = await tx.query<Row>(TASK_QUERY,[query.from,query.to,query.of_id ?? null,query.search ?? null,
    query.resource_id ?? null,query.cursor ?? null,query.limit+1,query.includeTaskIds ?? [],query.placement ?? null,
    query.taskIdsOnly??false,query.capacityResourceIds??null,query.client_id??null,eligibleOfIds,query.completeOf??false,query.committedCapacityOnly??false]);
  const more = rows.length > query.limit;
  const visible = more ? rows.slice(0,query.limit) : rows;
  const targets=await readReplenishmentPlanningTargets(tx,visible.flatMap(row=>row.of_id==null?[]:[num(row.of_id)]));
  const quantities = await readPhysicalPhaseQuantities(tx,visible.flatMap(row =>
    row.source === "OPERATION" && row.of_id != null ? [num(row.of_id)] : []));
  for(const row of visible) {
    const phase = row.operation_id ? quantities.get(String(row.operation_id)) : undefined;
    if (phase) {
      if (phase.blank) row.blank = true;
      if (phase.target !== num(row.quantity)) {
        row.order_quantity = row.quantity;
        row.quantity = phase.target;
      }
    }
    const target=targets.get(num(row.of_id));
    if(target)row.commercial_due=earliestReplenishmentTarget(str(row.commercial_due??row.due),target);
  }
  const tasks = visible.map(row => taskFromRow(row));
  const operationIds = tasks.flatMap(task => task.operationId ? [task.operationId] : []);
  if (operationIds.length) {
    const setup = await readWorkstationDefaults(tx);
    const defaultPostes = Object.fromEntries(WORKSTATION_TYPES.map(type => [type,resolveDefaultPoste(type,setup.defaults,setup.postes)?.id ?? null]));
    const qualifications = await readOperationQualifications(tx,operationIds,defaultPostes);
    const byId = new Map(qualifications.map(row => [row.id,row]));
    for (const task of tasks) if (task.operationId && task.view!=='external') {
      const qualification = byId.get(task.operationId);
      task.operationType = str(qualification?.operation_type);
      task.eligibleResourceIds = qualification?.eligible ?? [];
      const type = qualification?.operation_type;
      if (type === 'REPRISE' && !qualification?.family && task.eligibleResourceIds.length===1
          && task.eligibleResourceIds[0].startsWith('poste:') && !task.resourceIds.length && !task.committed) {
        task.resourceIds=[task.eligibleResourceIds[0]];
      } else if (isWorkstationType(type)) {
        if (!task.eligibleResourceIds.length) {
          const issue={code:"WORKSTATION_NOT_CONFIGURED",message:`Aucun poste de travail utilisable pour ${WORKSTATION_LABELS[type]} (phase ${task.phase ?? '-'}). Configurez un poste autonome actif ou vérifiez l’affectation de cet OF.`,actionPath:"/administration/erp-settings?setup=machines&view=postes"};
          task.resourceIssues=[issue];task.blockers.push(issue.message);
        } else if (!task.resourceIds.length && !task.committed && task.eligibleResourceIds.length===1) {
          // Resolve the reusable default without writing an assignment or a slot.
          task.resourceIds=[task.eligibleResourceIds[0]];
        }
      } else if (!task.eligibleResourceIds.length) {
        const message = qualification?.restricted
          ? "Aucune machine autorisée par cette gamme n’est disponible. Vérifiez le parc ou la liste des machines dans le dossier technique."
          : !qualification?.family ? "Famille machine à définir dans la gamme." : `Aucune machine active qualifiée pour la famille ${qualification.family}.`;
        task.resourceIssues=[{code:"MACHINE_QUALIFICATION_MISSING",message,actionPath:"/production/machines"}];task.blockers.push(message);
      }
      task.version = createHash("sha256").update(task.version+JSON.stringify([task.eligibleResourceIds,task.operationType])).digest("hex");
    }
    for (const task of tasks) if (task.operationId && task.view==='external')
      task.operationType = "SOUS_TRAITANCE";
  }
  const resources = await readCentralResources(tx,query.from,query.to,query.includeResourceAvailability);
  const calendars = new Map(resources.map(resource => [resource.id, resource.calendarConfigured]));
  for (const task of tasks) if (task.view!=='external' && task.eligibleResourceIds.length &&
    task.eligibleResourceIds.every(id=>calendars.get(id)!==true)) {
    const issue={code:"RESOURCE_CALENDAR_MISSING",message:`Aucun calendrier de travail actif pour ${task.label}. Configurez les horaires de l’atelier ou de la ressource.`,actionPath:"/administration/erp-settings?setup=workshop"};
    task.resourceIssues=[...(task.resourceIssues??[]),issue];task.blockers.push(issue.message);
  }
  await hydrateDurationEstimates(tx,tasks,resources,settings.activation==='LEARN');
  if(settings.activation==='LEARN') for(const task of tasks) task.version=createHash('sha256')
    .update(task.version+JSON.stringify(task.estimate)+JSON.stringify(task.resourceEstimates)).digest('hex');
  const taskIds = new Set(tasks.map(task=>task.id));
  // Keep boundary edges for the inspector and scheduler, without sending the complete graph on every UI page.
  const graph = await readCentralDependencies(tx);
  if (inspection) inspection.graph = graph;
  const dependencies = graph.filter(d=>taskIds.has(d.predecessorId)||taskIds.has(d.successorId));
  await hydrateExternalPlanning(tx,tasks,resources,dependencies,query.from,query.to);
  const ofIds = [...new Set(tasks.flatMap(task => task.ofId !== null && task.source === 'OPERATION' ? [task.ofId] : []))];
  const paired = new Map((await readSeriesPhases(tx, ofIds)).flatMap(phase =>
    [phase.leader, phase.follower].map(id => [id, phase] as const)))
  for (const task of tasks) {
    const phase = task.operationId ? paired.get(task.operationId) : undefined
    if (!phase) continue
    task.machiningSeries = phase
    task.version = createHash("sha256").update(task.version + JSON.stringify(phase)).digest("hex")
  }
  if (query.placement === "placed" || query.placement === "board") {
    const placed = tasks.filter(task => task.source === "OPERATION" && task.committed && task.ofId !== null);
    const placedIds = [...new Set(placed.map(task => task.ofId!))];
    const partners = await plannedBlankPartners(tx, placedIds);
    const confirmationIds = [...new Set([...placedIds, ...[...partners.values()].map(peer=>peer.id)])];
    const confirmations = await readScheduleConfirmationStates(tx, confirmationIds);
    const pending = new Set((await tx.query<{ id:number }>(`
      SELECT DISTINCT src.producer_id::int AS id FROM (${executionSources}) src
      JOIN public.commande_client c ON c.id=src.order_id
      JOIN public.commande_client_workflow_checkpoint cp ON cp.commande_id=c.id AND cp.checkpoint_code='planning_validation'
      WHERE src.producer_id=ANY($1::bigint[]) AND c.planning_validated_at IS NULL AND cp.status='active'
    `, [confirmationIds])).rows.map(row=>row.id));
    const needsConfirmation = (id: number) => pending.has(id) || (confirmations.get(id)?.required ?? false);
    for (const task of placed) {
      task.requiresPlanningConfirmation = needsConfirmation(task.ofId!);
      const peer = partners.get(task.ofId!);
      if (peer && needsConfirmation(peer.id)) task.sharedBlankConfirmation = peer;
    }
  }
  attachCuttingSurplus(tasks, await readCuttingSurplusProofs(tx, ofIds));
  const projection: SnapshotCoverage | undefined = includeCoverage && query.include_coverage !== false
    ? { now: new Date().toISOString(), byOrder: new Map() } : undefined;
  await hydratePlanningSupply(tx, tasks, inspection?.signals, projection);
  // Historical transfers covered the previous cycle. A restarted successor
  // must wait for the newly added pieces when forecasting the complete batch.
  const byTaskId=new Map(tasks.map(task=>[task.id,task]));
  for(const edge of dependencies) {
    const successor=byTaskId.get(edge.successorId),predecessor=byTaskId.get(edge.predecessorId);
    if(successor?.cycleStartedAt&&predecessor?.ofId===successor.ofId) {
      edge.transferQuantity=null;edge.releasedQuantity=0;
    }
  }
  const coverage = projection ? await readPlanningCoverageTx(tx, tasks, projection.now, projection) : emptyPlanningCoverage();
  return {apiVersion:2,revision:settings.revision,generatedAt:new Date().toISOString(),stale:false,activation:settings.activation,
    tasks,resources,dependencies,...coverage,forecastState:await readForecastState(tx),
    ...(settings.activation==='LEARN'?{learningState:await readLearningState(tx)}:{}),total:num(rows[0]?.total),
    nextCursor:more ? String(visible[visible.length-1].id) : null};
}

/** A plan is often opened one day or one machine at a time. Resolve the
 * dependency chain and the future calendar inside the same read transaction.
 * Command snapshots and the asynchronous worker never use this decoration. */
async function refreshMaterialForecast(tx: CentralQuery, view: CentralSnapshot, inspection: MaterialInspection,
  window: {from: string; to: string}) {
  const {signals, graph} = inspection;
  const seen = new Set(view.tasks.map(task => task.id));
  const roots = [...materialDelays(view.tasks, signals).keys(), ...[...signals.keys()].filter(id => !seen.has(id))];
  if (!roots.length) return;
  for (const {leader, follower} of await activeSeriesLinks(tx)) {
    const link = {transferQuantity: null, releasedQuantity: 0, lagMinutes: 0};
    graph.push({...link, predecessorId: leader, successorId: follower}, {...link, predecessorId: follower, successorId: leader});
  }
  const bound = graph.length + roots.length;
  const route = dependencyClosure(graph, roots, 'downstream', bound);
  const scope = dependencyClosure(graph, [...route], 'upstream', bound);
  const now = view.generatedAt;
  // Same horizon as the forecast worker. Never extrapolate a shift outside
  // a loaded calendar, including when a supplier's promise is beyond it.
  let to = new Date(Date.parse(now) + 180 * 86400000).toISOString();
  let selected = {...view, tasks: view.tasks.filter(task => scope.has(task.id))};
  if (scope.size > 10000) {
    for (const task of selected.tasks) if (route.has(task.id) && task.commitment !== 'DONE') {
      task.forecast = null;
      task.forecastResourceIds = null;
      task.blockers = [...task.blockers, 'Le calcul du report matière dépasse 10 000 opérations. Vérifiez les dépendances.'];
    }
    return;
  }
  const extend = Date.parse(window.from) > Date.parse(now) || Date.parse(window.to) < Date.parse(to);
  if (selected.tasks.length < scope.size || (extend && selected.tasks.some(task => task.external))) {
    selected = await readCentralSnapshot({from: now, to, limit: 10000, taskIdsOnly: true,
      includeTaskIds: [...scope]}, tx, false, {signals, graph: []});
  } else if (extend) {
    // All operations are already in memory. Only the shifts are missing.
    selected.resources = await readCentralResources(tx, now, to);
  } else to = window.to;
  const delays = materialDelays(selected.tasks, signals);
  if (!delays.size) return;
  const input = materialDelaySchedule(selected, delays, now);
  const ids = new Set(input.tasks.flatMap(task => [...task.resourceIds, ...task.eligibleResourceIds]));
  const capacities = new Set(input.resources.filter(r => ids.has(r.id)).map(r => r.capacityId ?? r.id));
  const aliases = input.resources.filter(r => capacities.has(r.capacityId ?? r.id)).map(r => r.id);
  input.capacityBookings = await readAdditionalCapacityBookings(tx, now, to, aliases, input.tasks);
  // A busy calculator must not take the read-only planning view down or
  // resurrect an earlier date while the shop waits for a new calculation.
  const result = await computeSchedule(input).catch((error: unknown) => {
    if (!(error instanceof HttpError) || error.status !== 503) throw error;
    return {feasible: false, changes: [], conflicts: [], forecasts: {}, affected: []};
  });
  applyMaterialForecast(view.tasks, input, delays, result);
}
