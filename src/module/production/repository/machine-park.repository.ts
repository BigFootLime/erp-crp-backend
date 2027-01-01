import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { PoolClient } from "pg";

import pool from "../../../config/database";
import {validatedMachineMaintenancePlanBody} from "../validators/machine-park.validators";
import {maintenanceEvidenceTx} from "./operator-maintenance-read.repository";
import { HttpError } from "../../../utils/httpError";
import { ensureDocumentStoragePath } from "../../../utils/cerpStorage";
import {
  assertDocumentUploadAllowed,
  sha256DocumentFile,
  toPosixStoragePath,
} from "../../../shared/documents/document-upload";
import {
  cleanupIncomingUploadStaging,
  transferSecureUploadToDestination,
} from "../../../shared/uploads/secure-upload";
import { withUploadTransaction } from "../../../shared/uploads/upload-transaction";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import type { CreateAuditLogBodyDTO } from "../../audit-logs/validators/audit-logs.validators";
import type { AuditContext } from "./production.repository";
import type {
  MachineMaintenanceEvent,
  MachineMaintenancePlan,
  MachineParkContext,
  MachineUnavailability,
} from "../types/machine-park.types";
import type { MachineDocument } from "../types/machine-intelligence.types";
import type {
  CreateMachineDocumentBodyDTO,
  CreateMachineMaintenanceEventBodyDTO,
  CreateMachineMaintenancePlanBodyDTO,
  CreateMachineUnavailabilityBodyDTO,
  ListMachineUnavailabilityQueryDTO,
  UpdateMachineMaintenancePlanBodyDTO,
  UploadMachineDocumentBodyDTO,
} from "../validators/machine-park.validators";

type DbQueryer = Pick<PoolClient, "query">;

export type MachineDocumentDownload = {
  storage_path: string;
  mime_type: string;
  original_name: string;
};

async function audit(tx: DbQueryer, context: AuditContext, input: {
  action: string;
  entityType: string;
  entityId: string;
  details?: Record<string, unknown>;
}) {
  const body: CreateAuditLogBodyDTO = {
    event_type: "ACTION",
    action: input.action,
    page_key: context.page_key,
    entity_type: input.entityType,
    entity_id: input.entityId,
    path: context.path,
    client_session_id: context.client_session_id,
    details: input.details ?? null,
  };
  await repoInsertAuditLog({
    user_id: context.user_id,
    body,
    ip: context.ip,
    user_agent: context.user_agent,
    device_type: context.device_type,
    os: context.os,
    browser: context.browser,
    tx,
  });
}

function isExclusionViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "23P01";
}

async function requireActiveMachine(tx: DbQueryer, machineId: string) {
  const result = await tx.query<{ id: string; status: string; scheduling_enabled: boolean; archived_at: string | null }>(
    `SELECT id::text AS id, status::text AS status, scheduling_enabled, archived_at::text AS archived_at
       FROM public.machines WHERE id = $1::uuid FOR UPDATE`,
    [machineId]
  );
  const machine = result.rows[0];
  if (!machine) throw new HttpError(404, "MACHINE_NOT_FOUND", "Machine introuvable.");
  if (machine.archived_at) throw new HttpError(409, "MACHINE_ARCHIVED", "Cette machine est archivée. Choisissez une machine active.");
  return machine;
}

const MACHINE_CAUSES: Record<MachineUnavailability["cause"], string> = {
  PREVENTIVE_MAINTENANCE: "Maintenance préventive",
  BREAKDOWN: "Panne",
  QUALIFICATION: "Qualification",
  RESERVATION: "Réservation",
  WORKSHOP_CLOSURE: "Fermeture de l’atelier",
  OPERATOR_ABSENCE: "Absence opérateur",
  OTHER: "Autre",
};

const CURRENT_MACHINE_OPERATION = `
  op.status <> 'DONE' AND o.statut NOT IN ('TERMINE','CLOTURE','ANNULE')
  AND (op.revision_id IS NULL OR EXISTS (
    SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'
  ))`;

const UNAVAILABILITY_SELECT = `
  SELECT
    u.id::text AS id,
    u.machine_id::text AS machine_id,
    u.planning_event_id::text AS planning_event_id,
    u.cause,
    u.comment,
    u.source,
    u.maintenance_plan_id::text AS maintenance_plan_id,
    e.start_ts::text AS start_ts,
    e.end_ts::text AS end_ts,
    e.status::text AS status,
    u.created_at::text AS created_at,
    u.created_by,
    u.archived_at::text AS archived_at
  FROM public.production_machine_unavailability u
  JOIN public.planning_events e ON e.id = u.planning_event_id
`;

export async function repoListMachineUnavailability(machineId: string, query: ListMachineUnavailabilityQueryDTO): Promise<MachineUnavailability[]> {
  const values: unknown[] = [machineId];
  const where = ["u.machine_id = $1::uuid"];
  if (!query.include_archived) where.push("u.archived_at IS NULL", "e.archived_at IS NULL");
  if (query.from && query.to) {
    values.push(query.from, query.to);
    where.push(`tstzrange(e.start_ts, e.end_ts, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)')`);
  }
  const result = await pool.query<MachineUnavailability>(
    `${UNAVAILABILITY_SELECT} WHERE ${where.join(" AND ")} ORDER BY e.start_ts ASC`,
    values
  );
  return result.rows;
}

export async function repoGetMachineParkContext(machineId: string): Promise<MachineParkContext | null> {
  const machineResult = await pool.query<{ breakdown: MachineParkContext["breakdown"]; status: string; is_available:boolean; maintenance_hold:boolean; scheduling_enabled: boolean; archived_at: string | null }>(
    `SELECT status::text AS status,is_available,EXISTS(SELECT 1 FROM public.production_maintenance_holds h WHERE h.machine_id=machines.id AND h.resolved_at IS NULL) AS maintenance_hold, scheduling_enabled, archived_at::text AS archived_at
       , CASE WHEN status='OUT_OF_SERVICE' THEN (
         WITH events AS MATERIALIZED (
           SELECT a.created_at, a.details->'breakdown' AS point,
             CASE WHEN a.action='production.machines.breakdown' THEN 'STOP'
                  ELSE a.details->'breakdown'->>'event' END AS kind
           FROM public.erp_audit_logs a
           WHERE a.entity_type='machines' AND a.entity_id=machines.id::text
             AND (a.action='production.machines.breakdown' OR
               (a.action='production.machines.update' AND a.details ? 'breakdown'))
         ), current_stop AS (
           SELECT created_at,kind FROM events WHERE kind IN ('STOP','CLOSE')
           ORDER BY created_at DESC LIMIT 1
         )
         SELECT jsonb_build_object(
           'started_at',(SELECT created_at FROM current_stop WHERE kind='STOP'),
           'review_at', e.point->>'review_at', 'expected_restart_at', e.point->>'expected_restart_at',
           'contact', e.point->>'contact',
           'review_count', count(*) FILTER(WHERE kind='REVIEW') OVER()
         ) FROM events e WHERE e.kind IN ('STOP','REVIEW')
           AND e.created_at >= COALESCE((SELECT created_at FROM current_stop), '-infinity'::timestamptz)
         ORDER BY e.created_at DESC LIMIT 1
       ) END AS breakdown
       FROM public.machines WHERE id = $1::uuid`,
    [machineId]
  );
  const machine = machineResult.rows[0];
  if (!machine) return null;

  const [unavailabilityResult, dueResult, loadResult, ofsResult] = await Promise.all([
    pool.query<MachineUnavailability>(
      `${UNAVAILABILITY_SELECT}
       WHERE u.machine_id = $1::uuid AND u.archived_at IS NULL AND e.archived_at IS NULL
         AND e.status NOT IN ('DONE', 'CANCELLED') AND e.end_ts > now()
       ORDER BY e.start_ts ASC LIMIT 25`,
      [machineId]
    ),
    pool.query<MachineMaintenancePlan>(
      `SELECT id::text AS id, machine_id::text AS machine_id, title, status,
               frequency_days, frequency_counter::float8 AS frequency_counter, counter_unit,counter_value::float8,next_due_counter::float8,
              next_due_at::text AS next_due_at, responsible_user_id, checklist,
              document_id::text AS document_id, source, notes, version,
              created_at::text AS created_at, updated_at::text AS updated_at,
              archived_at::text AS archived_at
         FROM public.production_machine_maintenance_plans
        WHERE machine_id = $1::uuid AND archived_at IS NULL AND status = 'ACTIVE'
           AND ((next_due_at IS NOT NULL AND next_due_at <= (statement_timestamp() AT TIME ZONE 'Europe/Paris')::date + 30) OR (frequency_counter IS NOT NULL AND (next_due_counter IS NULL OR counter_value IS NULL OR counter_value >= next_due_counter)))
        ORDER BY next_due_at ASC`,
      [machineId]
    ),
    pool.query<{ planned_minutes: number }>(
      `SELECT COALESCE(SUM(EXTRACT(EPOCH FROM (LEAST(e.end_ts, now() + interval '7 days') - GREATEST(e.start_ts, now()))) / 60), 0)::int AS planned_minutes
         FROM public.planning_events e
         LEFT JOIN public.of_operations op ON op.id=e.of_operation_id
         LEFT JOIN public.ordres_fabrication o ON o.id=op.of_id
        WHERE e.machine_id=$1::uuid AND e.archived_at IS NULL AND e.status NOT IN ('DONE','CANCELLED')
          AND e.end_ts > now() AND e.start_ts < now() + interval '7 days'
          AND (e.of_operation_id IS NULL OR (${CURRENT_MACHINE_OPERATION}))`,
      [machineId]
    ),
    pool.query<{ id: number; numero: string; statut: string; operation_count: number }>(
      `SELECT o.id::int AS id, o.numero, o.statut::text AS statut, count(op.id)::int AS operation_count
         FROM public.ordres_fabrication o
         JOIN public.of_operations op ON op.of_id = o.id
        WHERE op.machine_id=$1::uuid AND ${CURRENT_MACHINE_OPERATION}
        GROUP BY o.id, o.numero, o.statut ORDER BY o.updated_at DESC LIMIT 20`,
      [machineId]
    ),
  ]);

  const now = Date.now();
  const active = unavailabilityResult.rows.find((item) => Date.parse(item.start_ts) <= now && Date.parse(item.end_ts) > now) ?? null;
  let availableNow = true;
  let reason = "Aucun arrêt en cours.";
  if (machine.archived_at) {
    availableNow = false;
    reason = "Machine archivée.";
  } else if (machine.status !== "ACTIVE") {
    availableNow = false;
    reason = machine.status === "IN_MAINTENANCE" ? "Machine en maintenance." : "Machine hors service.";
  } else if (!machine.scheduling_enabled) {
    availableNow = false;
    reason = "Planification désactivée pour cette machine.";
  } else if (machine.is_available===false || machine.maintenance_hold) {
    availableNow=false;
    reason=machine.maintenance_hold?"Arrêt requis par une anomalie de maintenance non levée.":"Machine déclarée indisponible.";
  } else if (active) {
    availableNow = false;
    reason = MACHINE_CAUSES[active.cause] ?? "Arrêt en cours.";
  }

  return {
    available_now: availableNow,
    breakdown: machine.breakdown ?? null,
    availability_reason: reason,
    active_unavailability: active,
    upcoming_unavailability: unavailabilityResult.rows.filter((item) => Date.parse(item.start_ts) > now),
    maintenance_due: dueResult.rows,
    planned_minutes_next_7d: Number(loadResult.rows[0]?.planned_minutes ?? 0),
    capacity_minutes_next_7d: null,
    capacity_reason: "Non calculée pour cette machine.",
    linked_open_ofs: ofsResult.rows,
  };
}

type CreateMachineUnavailabilityParams = {
  machineId: string;
  body: CreateMachineUnavailabilityBodyDTO;
  audit: AuditContext;
};

/** One canonical event/availability pair, also reusable by a transactional schedule batch. */
export async function createMachineUnavailabilityTx(
  client: PoolClient,
  params: CreateMachineUnavailabilityParams
): Promise<string> {
  await requireActiveMachine(client, params.machineId);
  if (params.body.maintenance_plan_id) {
    const plan = await client.query(`SELECT 1 FROM public.production_machine_maintenance_plans WHERE id = $1::uuid AND machine_id = $2::uuid AND archived_at IS NULL`, [params.body.maintenance_plan_id, params.machineId]);
    if (!plan.rowCount) throw new HttpError(422, "MAINTENANCE_PLAN_INVALID", "Choisissez un plan de maintenance de cette machine.");
  }

  const planningEventId = crypto.randomUUID();
  await client.query(
    `INSERT INTO public.planning_events (
       id, kind, status, priority, machine_id, title, description,
       start_ts, end_ts, allow_overlap, created_by, updated_by
     ) VALUES ($1::uuid, $2::planning_event_kind, 'PLANNED', $3::planning_priority, $4::uuid, $5, $6, $7::timestamptz, $8::timestamptz, false, $9, $9)`,
    [
      planningEventId,
      params.body.cause === "PREVENTIVE_MAINTENANCE" || params.body.cause === "BREAKDOWN" ? "MAINTENANCE" : "CUSTOM",
      params.body.cause === "BREAKDOWN" ? "CRITICAL" : "NORMAL",
      params.machineId,
      `Machine indisponible · ${MACHINE_CAUSES[params.body.cause]}`,
      params.body.comment ?? null,
      params.body.start_ts,
      params.body.end_ts,
      params.audit.user_id,
    ]
  );

  const id = crypto.randomUUID();
  await client.query(
    `INSERT INTO public.production_machine_unavailability (
       id, machine_id, planning_event_id, cause, comment, source, maintenance_plan_id, created_by, updated_by
     ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid, $8, $8)`,
    [id, params.machineId, planningEventId, params.body.cause, params.body.comment ?? null, params.body.source, params.body.maintenance_plan_id ?? null, params.audit.user_id]
  );
  await audit(client, params.audit, {
    action: "production.machines.unavailability.create",
    entityType: "production_machine_unavailability",
    entityId: id,
    details: { machine_id: params.machineId, planning_event_id: planningEventId, cause: params.body.cause, start_ts: params.body.start_ts, end_ts: params.body.end_ts },
  });
  return id;
}

export async function repoCreateMachineUnavailability(params: CreateMachineUnavailabilityParams): Promise<MachineUnavailability> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    const id = await createMachineUnavailabilityTx(client, params);
    await client.query("COMMIT");
    const rows = await repoListMachineUnavailability(params.machineId, { include_archived: false });
    const created = rows.find((row) => row.id === id);
    if (!created) throw new Error("Failed to reload machine unavailability");
    return created;
  } catch (error) {
    await client.query("ROLLBACK");
    if (isExclusionViolation(error)) {
      throw new HttpError(409, "MACHINE_UNAVAILABILITY_OVERLAP", "Cette machine est déjà planifiée sur cette période. Vérifiez le planning ou choisissez un autre créneau.");
    }
    throw error;
  } finally {
    client.release();
  }
}

type ArchiveMachineUnavailabilityParams = {
  machineId: string;
  unavailabilityId: string;
  audit: AuditContext;
  expected?: { start_ts: string; end_ts: string };
};

/** Cancel the canonical pair inside the caller's transaction; keep its audit history. */
export async function archiveMachineUnavailabilityTx(
  client: PoolClient,
  params: ArchiveMachineUnavailabilityParams
): Promise<void> {
  const row = await client.query<{ planning_event_id: string }>(
    `SELECT planning_event_id::text AS planning_event_id FROM public.production_machine_unavailability
      WHERE id = $1::uuid AND machine_id = $2::uuid AND archived_at IS NULL FOR UPDATE`,
    [params.unavailabilityId, params.machineId]
  );
  const existing = row.rows[0];
  if (!existing) throw new HttpError(404, "MACHINE_UNAVAILABILITY_NOT_FOUND", "Cette indisponibilité est introuvable.");
  await client.query(`UPDATE public.production_machine_unavailability SET archived_at = now(), archived_by = $3, updated_at = now(), updated_by = $3 WHERE id = $1::uuid AND machine_id = $2::uuid`, [params.unavailabilityId, params.machineId, params.audit.user_id]);
  await client.query(`UPDATE public.planning_events SET status = 'CANCELLED', archived_at = now(), archived_by = $2, updated_at = now(), updated_by = $2 WHERE id = $1::uuid`, [existing.planning_event_id, params.audit.user_id]);
  await audit(client, params.audit, { action: "production.machines.unavailability.archive", entityType: "production_machine_unavailability", entityId: params.unavailabilityId, details: { machine_id: params.machineId, planning_event_id: existing.planning_event_id } });
}

export async function repoArchiveMachineUnavailability(params: ArchiveMachineUnavailabilityParams): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    await client.query("SELECT id FROM public.machines WHERE id=$1::uuid FOR UPDATE", [params.machineId]);
    // Publication of a calendar rule has its own audited, locked path. A
    // single manual cancellation cannot detach an occurrence from that rule.
    const { rows: [slot] } = await client.query<{ managed: boolean; matches: boolean }>(
      `SELECT u.source='maintenance_schedule' OR EXISTS (
                SELECT 1 FROM public.production_maintenance_schedule_occurrences occ
                WHERE occ.unavailability_id=u.id
              ) AS managed,
              (u.source='machine_park' AND u.maintenance_plan_id IS NULL AND e.status='PLANNED'
                AND e.start_ts > clock_timestamp()
                AND e.start_ts=$3::timestamptz AND e.end_ts=$4::timestamptz) AS matches
         FROM public.production_machine_unavailability u
         JOIN public.planning_events e ON e.id=u.planning_event_id AND e.machine_id=u.machine_id
        WHERE u.id=$1::uuid AND u.machine_id=$2::uuid AND u.archived_at IS NULL AND e.archived_at IS NULL
        FOR UPDATE OF u,e`,
      [params.unavailabilityId, params.machineId, params.expected?.start_ts ?? null, params.expected?.end_ts ?? null]
    );
    if (!slot) throw new HttpError(404, "MACHINE_UNAVAILABILITY_NOT_FOUND", "Cette indisponibilité est introuvable.");
    if (slot.managed) throw new HttpError(409, "MACHINE_SCHEDULE_MANAGED", "Modifiez la règle d’entretien dans le planning.");
    if (params.expected && !slot.matches) {
      throw new HttpError(409, "MACHINE_SLOT_CHANGED", "Le créneau a changé ou a déjà commencé. Vérifiez le planning de la machine.");
    }
    await archiveMachineUnavailabilityTx(client, params);
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function repoListMachineMaintenancePlans(machineId: string,queryer:DbQueryer=pool): Promise<MachineMaintenancePlan[]> {
  const result = await queryer.query<MachineMaintenancePlan>(
    `SELECT id::text AS id, machine_id::text AS machine_id, title, status,
            frequency_days, frequency_counter::float8 AS frequency_counter, counter_unit,counter_value::float8,next_due_counter::float8,
            next_due_at::text AS next_due_at, responsible_user_id, checklist,
            document_id::text AS document_id, source, notes, version,
            created_at::text AS created_at, updated_at::text AS updated_at,
            archived_at::text AS archived_at
       FROM public.production_machine_maintenance_plans
      WHERE machine_id = $1::uuid AND archived_at IS NULL ORDER BY next_due_at NULLS LAST, title`,
    [machineId]
  );
  return result.rows;
}

async function replayMaintenancePlan(tx:DbQueryer,machineId:string,key:string|undefined,hash:string){
 if(!key)return null;
 await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[`maintenance-command:${key}`]);
 const replay=(await tx.query("SELECT request_hash,result FROM public.production_maintenance_commands WHERE idempotency_key=$1::uuid",[key])).rows[0];
 if(!replay)return null;
 if(replay.request_hash!==hash)throw new HttpError(409,"MAINTENANCE_REQUEST_CONFLICT","Cette demande a déjà été utilisée avec un autre contenu.");
 const prior=(await repoListMachineMaintenancePlans(machineId,tx)).find(row=>row.id===replay.result.plan_id);
 if(!prior)throw new HttpError(409,"MAINTENANCE_PLAN_CHANGED","Le plan a changé. Rechargez la maintenance.");
 return prior;
}
async function rememberMaintenancePlan(tx:DbQueryer,key:string|undefined,hash:string,actor:number|null,id:string){
 if(key)await tx.query("INSERT INTO public.production_maintenance_commands(idempotency_key,actor_id,request_hash,result)VALUES($1::uuid,$2,$3,$4::jsonb)",[key,actor,hash,JSON.stringify({plan_id:id})]);
}
async function assertMaintenanceResponsible(tx:DbQueryer,userId:number|null|undefined){
 if(userId!=null&&!(await tx.query("SELECT id FROM public.users WHERE id=$1 AND COALESCE(NULLIF(lower(trim(status)),''),'active') NOT IN ('inactive','blocked','suspended') FOR SHARE",[userId])).rows.length)throw new HttpError(422,"MAINTENANCE_RESPONSIBLE_INVALID","Choisissez un responsable actif.");
}

export async function repoCreateMachineMaintenancePlan(params: { machineId: string; body: CreateMachineMaintenancePlanBodyDTO; audit: AuditContext }): Promise<MachineMaintenancePlan> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const hash=crypto.createHash("sha256").update(JSON.stringify({kind:"create",machineId:params.machineId,body:params.body,actor:params.audit.user_id})).digest("hex");
    const replay=await replayMaintenancePlan(client,params.machineId,params.body.idempotency_key,hash);
    if(replay){await client.query("COMMIT");return replay;}
    await requireActiveMachine(client, params.machineId);
    const id = crypto.randomUUID();
    const b = params.body;
    if(b.document_id)await maintenanceEvidenceTx(client,params.machineId,b.document_id);
    await assertMaintenanceResponsible(client,b.responsible_user_id);
    await client.query(
      `INSERT INTO public.production_machine_maintenance_plans (
         id, machine_id, title, status, frequency_days, frequency_counter, counter_unit,
         next_due_at, responsible_user_id, checklist, document_id, source, notes, created_by, updated_by,next_due_counter
       ) VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8::date,$9,$10::jsonb,$11::uuid,$12,$13,$14,$14,$15)`,
      [id, params.machineId, b.title, b.status, b.frequency_days ?? null, b.frequency_counter ?? null, b.counter_unit ?? null, b.next_due_at ?? null, b.responsible_user_id ?? null, JSON.stringify(b.checklist), b.document_id ?? null, b.source, b.notes ?? null, params.audit.user_id,b.next_due_counter??null]
    );
    await audit(client, params.audit, { action: "production.machines.maintenance-plan.create", entityType: "production_machine_maintenance_plans", entityId: id, details: { machine_id: params.machineId, title: b.title, next_due_at: b.next_due_at } });
    await rememberMaintenancePlan(client,params.body.idempotency_key,hash,params.audit.user_id,id);
    await client.query("COMMIT");
    const created = (await repoListMachineMaintenancePlans(params.machineId)).find((row) => row.id === id);
    if (!created) throw new Error("Failed to reload maintenance plan");
    return created;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function repoUpdateMachineMaintenancePlan(params: { machineId: string; planId: string; body: UpdateMachineMaintenancePlanBodyDTO; audit: AuditContext }): Promise<MachineMaintenancePlan> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const hash=crypto.createHash("sha256").update(JSON.stringify({kind:"update",machineId:params.machineId,planId:params.planId,body:params.body,actor:params.audit.user_id})).digest("hex");
    const replay=await replayMaintenancePlan(client,params.machineId,params.body.idempotency_key,hash);
    if(replay){await client.query("COMMIT");return replay;}
    await requireActiveMachine(client,params.machineId);
    const currentResult = await client.query<MachineMaintenancePlan>(
      `SELECT id::text AS id, machine_id::text AS machine_id, title, status, frequency_days,
              frequency_counter::float8 AS frequency_counter, counter_unit,counter_value::float8,next_due_counter::float8, next_due_at::text AS next_due_at,
              responsible_user_id, checklist, document_id::text AS document_id, source, notes, version,
              created_at::text AS created_at, updated_at::text AS updated_at, archived_at::text AS archived_at
         FROM public.production_machine_maintenance_plans
        WHERE id = $1::uuid AND machine_id = $2::uuid AND archived_at IS NULL FOR UPDATE`,
      [params.planId, params.machineId]
    );
    const current = currentResult.rows[0];
    if (!current) throw new HttpError(404, "MAINTENANCE_PLAN_NOT_FOUND", "Plan de maintenance introuvable.");
    if (Date.parse(current.updated_at) !== Date.parse(params.body.expected_updated_at)) throw new HttpError(409, "CONCURRENT_MODIFICATION", "Le plan de maintenance a changé. Rechargez avant de modifier.");
    const b = params.body;
    const next = {
      title: b.title ?? current.title,
      status: b.status ?? current.status,
      frequency_days: b.frequency_days === undefined ? current.frequency_days : b.frequency_days,
      frequency_counter: b.frequency_counter === undefined ? current.frequency_counter : b.frequency_counter,
      counter_unit: b.counter_unit === undefined ? current.counter_unit : b.counter_unit,
      next_due_at: b.next_due_at === undefined ? current.next_due_at : b.next_due_at,
      responsible_user_id: b.responsible_user_id === undefined ? current.responsible_user_id : b.responsible_user_id,
      checklist: b.checklist ?? current.checklist,
      document_id: b.document_id === undefined ? current.document_id : b.document_id,
      source: b.source ?? current.source,
      notes: b.notes === undefined ? current.notes : b.notes,
      next_due_counter:b.next_due_counter===undefined?current.next_due_counter:b.next_due_counter,
    };
    const validation=validatedMachineMaintenancePlanBody.safeParse(next);
    if(!validation.success)throw new HttpError(422,"MAINTENANCE_PLAN_INVALID","Complétez les contrôles et les échéances du plan.",{issues:validation.error.issues});
    await assertMaintenanceResponsible(client,next.responsible_user_id);
    if(b.document_id)await maintenanceEvidenceTx(client,params.machineId,b.document_id);
    const changed=await client.query(
      `UPDATE public.production_machine_maintenance_plans SET
         title=$3,status=$4,frequency_days=$5,frequency_counter=$6,counter_unit=$7,next_due_at=$8::date,
         responsible_user_id=$9,checklist=$10::jsonb,document_id=$11::uuid,source=$12,notes=$13,
         version=version+1,updated_at=now(),updated_by=$14,next_due_counter=$16
        WHERE id=$1::uuid AND machine_id=$2::uuid AND updated_at=$15::timestamptz`,
      [params.planId, params.machineId, next.title, next.status, next.frequency_days, next.frequency_counter, next.counter_unit, next.next_due_at, next.responsible_user_id, JSON.stringify(next.checklist), next.document_id, next.source, next.notes, params.audit.user_id, params.body.expected_updated_at,next.next_due_counter]
    );
    if(changed.rowCount!==1)throw new HttpError(409,"CONCURRENT_MODIFICATION","Le plan de maintenance a changé. Rechargez avant de modifier.");
    await audit(client, params.audit, { action: "production.machines.maintenance-plan.update", entityType: "production_machine_maintenance_plans", entityId: params.planId, details: { before: current, after: next } });
    await rememberMaintenancePlan(client,params.body.idempotency_key,hash,params.audit.user_id,params.planId);
    await client.query("COMMIT");
    const updated = (await repoListMachineMaintenancePlans(params.machineId)).find((row) => row.id === params.planId);
    if (!updated) throw new Error("Failed to reload maintenance plan");
    return updated;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function repoListMachineMaintenanceEvents(machineId: string): Promise<MachineMaintenanceEvent[]> {
  const result = await pool.query<MachineMaintenanceEvent>(
    `SELECT id::text AS id, machine_id::text AS machine_id, maintenance_plan_id::text AS maintenance_plan_id,
            event_type, occurred_at::text AS occurred_at, due_at::text AS due_at,
            planning_event_id::text AS planning_event_id, unavailability_id::text AS unavailability_id,
            checklist_result, notes, created_at::text AS created_at, created_by
       FROM public.production_machine_maintenance_events
      WHERE machine_id = $1::uuid ORDER BY occurred_at DESC, created_at DESC LIMIT 500`,
    [machineId]
  );
  return result.rows;
}

export async function repoCreateMachineMaintenanceEvent(params: { machineId: string; body: CreateMachineMaintenanceEventBodyDTO; audit: AuditContext }): Promise<MachineMaintenanceEvent> {
  if(params.body.event_type==="COMPLETED")throw new HttpError(409,"MAINTENANCE_CONTROL_REQUIRED","Validez les contrôles, l’habilitation et la preuve dans l’espace Maintenance opérateur.");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await requireActiveMachine(client, params.machineId);
    if (params.body.maintenance_plan_id) {
      const plan = await client.query<{ frequency_days: number | null }>(`SELECT frequency_days FROM public.production_machine_maintenance_plans WHERE id=$1::uuid AND machine_id=$2::uuid AND archived_at IS NULL FOR UPDATE`, [params.body.maintenance_plan_id, params.machineId]);
      if (!plan.rows[0]) throw new HttpError(422, "MAINTENANCE_PLAN_INVALID", "Choisissez un plan de maintenance de cette machine.");
    }
    const id = crypto.randomUUID();
    const b = params.body;
    await client.query(
      `INSERT INTO public.production_machine_maintenance_events (
         id,machine_id,maintenance_plan_id,event_type,occurred_at,due_at,checklist_result,notes,created_by
       ) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,COALESCE($5::timestamptz,now()),$6::timestamptz,$7::jsonb,$8,$9)`,
      [id, params.machineId, b.maintenance_plan_id ?? null, b.event_type, b.occurred_at ?? null, b.due_at ?? null, JSON.stringify(b.checklist_result), b.notes ?? null, params.audit.user_id]
    );
    await audit(client, params.audit, { action: "production.machines.maintenance-event.create", entityType: "production_machine_maintenance_events", entityId: id, details: { machine_id: params.machineId, maintenance_plan_id: b.maintenance_plan_id, event_type: b.event_type } });
    await client.query("COMMIT");
    const created = (await repoListMachineMaintenanceEvents(params.machineId)).find((row) => row.id === id);
    if (!created) throw new Error("Failed to reload maintenance event");
    return created;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function repoReactivateMachine(params: { machineId: string; expectedUpdatedAt: string; audit: AuditContext }): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE public.machines SET archived_at=NULL,archived_by=NULL,status='ACTIVE',is_available=true,updated_at=now(),updated_by=$3
        WHERE id=$1::uuid AND archived_at IS NOT NULL AND updated_at::text=$2`,
      [params.machineId, params.expectedUpdatedAt, params.audit.user_id]
    );
    if (!updated.rowCount) throw new HttpError(409, "CONCURRENT_MODIFICATION", "La fiche machine a changé. Rechargez-la avant de réactiver la machine.");
    await audit(client, params.audit, { action: "production.machines.reactivate", entityType: "machines", entityId: params.machineId });
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function repoCreateMachineDocument(params: { machineId: string; body: CreateMachineDocumentBodyDTO; audit: AuditContext }): Promise<MachineDocument> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await requireActiveMachine(client, params.machineId);
    const id = crypto.randomUUID();
    const b = params.body;
    const result = await client.query<MachineDocument>(
      `INSERT INTO public.production_machine_documents (
         id,machine_id,title,document_type,url,revision,sha256,mime_type,size_bytes,authored_at,
         source_type,source_confidence,source_notes,retrieved_at,created_by
       ) VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11,$12,$13,now(),$14)
       RETURNING id::text AS id,machine_model_id::text AS machine_model_id,machine_id::text AS machine_id,
         title,document_type,url,revision,sha256,mime_type,size_bytes::float8 AS size_bytes,
         authored_at::text AS authored_at,source_type,source_confidence,source_notes,
         retrieved_at::text AS retrieved_at,removed_at::text AS removed_at`,
      [id, params.machineId, b.title, b.document_type, b.url, b.revision ?? null, b.sha256 ?? null, b.mime_type ?? null, b.size_bytes ?? null, b.authored_at ?? null, b.source_type, b.source_confidence, b.source_notes ?? null, params.audit.user_id]
    );
    const created = result.rows[0];
    if (!created) throw new Error("Failed to create machine document");
    await audit(client, params.audit, { action: "production.machines.document.create", entityType: "production_machine_documents", entityId: id, details: { machine_id: params.machineId, document_type: b.document_type, revision: b.revision, sha256: b.sha256 } });
    await client.query("COMMIT");
    return created;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function repoUploadMachineDocument(params: {
  machineId: string;
  body: UploadMachineDocumentBodyDTO;
  file: Express.Multer.File;
  audit: AuditContext;
}): Promise<MachineDocument> {
  let extension: string;
  try {
    extension = await assertDocumentUploadAllowed(params.file);
  } catch (error) {
    await cleanupIncomingUploadStaging([params.file]);
    throw error;
  }

  const documentsDirectory = ensureDocumentStoragePath("machines");
  const client = await pool.connect();
  const id = crypto.randomUUID();
  const finalPath = path.join(documentsDirectory, `${id}${extension}`);
  let expectedSha256: string | null = null;
  const storagePath = toPosixStoragePath(finalPath);
  return withUploadTransaction({
    client,
    files: [params.file],
    context: "production.machines.document.upload",
    work: async () => {
    await requireActiveMachine(client, params.machineId);
    await transferSecureUploadToDestination(params.file, finalPath);
    const sha256 = await sha256DocumentFile(finalPath);
    expectedSha256 = sha256;
    const b = params.body;
    const result = await client.query<MachineDocument>(
      `INSERT INTO public.production_machine_documents (
         id,machine_id,title,document_type,url,storage_path,revision,sha256,mime_type,size_bytes,authored_at,
         source_type,source_confidence,source_notes,retrieved_at,created_by
       ) VALUES ($1::uuid,$2::uuid,$3,$4,NULL,$5,$6,$7,$8,$9,$10::timestamptz,$11,$12,$13,now(),$14)
       RETURNING id::text AS id,machine_model_id::text AS machine_model_id,machine_id::text AS machine_id,
         title,document_type,url,revision,sha256,mime_type,size_bytes::float8 AS size_bytes,
         authored_at::text AS authored_at,source_type,source_confidence,source_notes,
         retrieved_at::text AS retrieved_at,removed_at::text AS removed_at`,
      [
        id,
        params.machineId,
        b.title,
        b.document_type,
        storagePath,
        b.revision ?? null,
        sha256,
        params.file.mimetype,
        params.file.size,
        b.authored_at ?? null,
        b.source_type,
        b.source_confidence,
        b.source_notes ?? null,
        params.audit.user_id,
      ]
    );
    const created = result.rows[0];
    if (!created) throw new Error("Failed to upload machine document");
    await audit(client, params.audit, {
      action: "production.machines.document.upload",
      entityType: "production_machine_documents",
      entityId: id,
      details: {
        machine_id: params.machineId,
        title: b.title,
        document_type: b.document_type,
        mime_type: params.file.mimetype,
        size_bytes: params.file.size,
        sha256,
      },
    });
    return created;
    },
    reconcile: async () => {
      if (!expectedSha256) return "uncertain";
      const { rows } = await pool.query<{ machine_id: string; sha256: string | null; storage_path: string | null }>(
        `SELECT machine_id::text AS machine_id, sha256, storage_path
           FROM public.production_machine_documents
          WHERE id = $1::uuid`,
        [id]
      );
      const row = rows[0];
      if (!row) return "not-committed";
      if (row.machine_id !== params.machineId || row.sha256 !== expectedSha256 || row.storage_path !== storagePath) return "uncertain";
      const filePresent = await fs.stat(finalPath).then((stat) => stat.isFile()).catch(() => false);
      return filePresent ? "committed" : "uncertain";
    },
  });
}

export async function repoGetMachineDocumentForDownload(params: {
  machineId: string;
  documentId: string;
  audit: AuditContext;
}): Promise<MachineDocumentDownload | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{ storage_path: string | null; mime_type: string | null; title: string }>(
      `SELECT storage_path, mime_type, title
         FROM public.production_machine_documents
        WHERE id=$1::uuid AND machine_id=$2::uuid AND removed_at IS NULL
        LIMIT 1`,
      [params.documentId, params.machineId]
    );
    const document = result.rows[0];
    if (!document?.storage_path) {
      await client.query("ROLLBACK");
      return null;
    }
    await audit(client, params.audit, {
      action: "production.machines.document.download",
      entityType: "production_machine_documents",
      entityId: params.documentId,
      details: { machine_id: params.machineId, title: document.title },
    });
    await client.query("COMMIT");
    return {
      storage_path: document.storage_path,
      mime_type: document.mime_type ?? "application/octet-stream",
      original_name: document.title,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function repoRemoveMachineDocument(params: { machineId: string; documentId: string; audit: AuditContext }): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE public.production_machine_documents SET removed_at=now(),removed_by=$3,updated_at=now()
        WHERE id=$1::uuid AND machine_id=$2::uuid AND removed_at IS NULL`,
      [params.documentId, params.machineId, params.audit.user_id]
    );
    if (!updated.rowCount) throw new HttpError(404, "MACHINE_DOCUMENT_NOT_FOUND", "Document de la machine introuvable.");
    await audit(client, params.audit, { action: "production.machines.document.remove", entityType: "production_machine_documents", entityId: params.documentId, details: { machine_id: params.machineId } });
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
