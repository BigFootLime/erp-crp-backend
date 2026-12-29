import { CLIENT_CODE_SQL } from "../../client/repository/client-code.sql";
import { frozenManualReworkSql } from "../../production/domain/manual-rework";
import { guardIndividualPlanning } from "../../production/repository/machining-series.repository"
import { executionSources, orderExecutionIds } from "../../commande-client/repository/commande-client-execution.sql";
import { planningOwner } from "../../production/repository/machining-series.sql";
import { resolvePlanningClientColor } from "../domain/planning-client-color";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import type { PoolClient } from "pg";

import pool from "../../../config/database";
import { readWorkstationDefaults } from '../../production/repository/workstation-defaults.repository';
import { isWorkstationType, resolveDefaultPoste } from '../../production/domain/workstation-defaults';
import { readPlanningEligibleOfIds } from "./planning-of-eligibility.repository";
import { confirmOfScheduleTx, PLANNING_CONFIRMATION_ACTION, readScheduleConfirmationStates } from "./planning-confirmation.repository";
import { ROUTING_ALLOWED_MACHINES_SQL } from "./planning-operation-resources.repository";
import {assertMaintenanceMachineUnblockedTx} from "../../production/repository/operator-maintenance-read.repository";
import { transferSecureUploadToDestination } from "../../../shared/uploads/secure-upload";
import { classifyUploadReconciliation, withUploadTransaction } from "../../../shared/uploads/upload-transaction";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import {
  enqueueAppNotificationCreated,
  enqueueEntityChanged,
} from "../../../shared/realtime/realtime-outbox.service";
import { ensureDocumentStoragePath } from "../../../utils/cerpStorage";
import { HttpError } from "../../../utils/httpError";
import { PLANNED_OPERATION_DURATION_MINUTES_SQL } from "../../production/domain/planned-operation-duration";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import type { CreateAuditLogBodyDTO } from "../../audit-logs/validators/audit-logs.validators";
import { advanceUrgentStockOrder, repoApplyCommandeWorkflowMilestone } from "../../commande-client/repository/commande-client.repository";
import { canActOnCommandeWorkflowCheckpoint } from "../../commande-client/domain/commande-client-rbac";
import { assertOrderManufacturingPlanned, assertOrderBlankPromise } from "../../commande-client/repository/commande-ar-readiness.repository";
import type { AppNotification } from "../../notifications/types/notifications.types";
import { roleCanForcePlanningOverlap } from "../domain/planning-rbac";
import type {
  Paginated,
  PlanningEventComment,
  PlanningEventDetail,
  PlanningEventDocument,
  PlanningEventListItem,
  PlanningMachineResource,
  PlanningPosteResource,
  PlanningResources,
  PlanningValidationResult,
} from "../types/planning.types";
import type {
  CreatePlanningEventBodyDTO,
  CreatePlanningEventCommentBodyDTO,
  ListPlanningEventsQueryDTO,
  ListPlanningResourcesQueryDTO,
  PatchPlanningEventBodyDTO,
  ValidatePlanningForArBodyDTO,
} from "../validators/planning.validators";

export type AuditContext = {
  user_id: number;
  role?: string | null;
  ip: string | null;
  user_agent: string | null;
  device_type: string | null;
  os: string | null;
  browser: string | null;
  path: string | null;
  page_key: string | null;
  client_session_id: string | null;
};

type DbQueryer = Pick<PoolClient, "query">;

async function insertAuditLog(
  tx: DbQueryer,
  audit: AuditContext,
  entry: {
    action: string;
    entity_type: string | null;
    entity_id: string | null;
    details?: Record<string, unknown> | null;
  }
) {
  const body: CreateAuditLogBodyDTO = {
    event_type: "ACTION",
    action: entry.action,
    page_key: audit.page_key,
    entity_type: entry.entity_type,
    entity_id: entry.entity_id,
    path: audit.path,
    client_session_id: audit.client_session_id,
    details: entry.details ?? null,
  };

  return repoInsertAuditLog({
    user_id: audit.user_id,
    body,
    ip: audit.ip,
    user_agent: audit.user_agent,
    device_type: audit.device_type,
    os: audit.os,
    browser: audit.browser,
    tx,
  });
}

function isPgExclusionViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "23P01";
}

function toInt(value: unknown, label = "id"): number {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number.parseInt(value, 10);
  throw new Error(`Invalid ${label}: ${String(value)}`);
}

function toNullableInt(value: unknown, label = "id"): number | null {
  if (value === null || value === undefined) return null;
  return toInt(value, label);
}

function toNullableBoolean(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : null;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "true" || v === "t" || v === "1" || v === "yes" || v === "y") return true;
    if (v === "false" || v === "f" || v === "0" || v === "no" || v === "n") return false;
  }
  return null;
}

function durationMinutes(start: string, end: string): number | null {
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.round((endMs - startMs) / 60_000);
}

function toStringArray(value: unknown): string[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value
      .filter((x): x is string => typeof x === "string")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .filter((x): x is string => typeof x === "string")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
      }
    } catch {
      // ignore
    }
  }
  return [];
}

function normalizeStatusText(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\s_-]+/g, "");
}

function isMachineBlockedStatus(status: unknown): boolean {
  const s = normalizeStatusText(status);
  if (!s) return false;
  return (
    s.includes("maintenance") ||
    s.includes("panne") ||
    s.includes("offline") ||
    s.includes("blocked") ||
    s.includes("bloque") ||
    s.includes("outofservice") ||
    s.includes("indisponible")
  );
}

function machineBlockedReason(params: {
  status: string | null;
  is_available: boolean | null;
  scheduling_enabled?: boolean | null;
}): string | null {
  const status = normalizeStatusText(params.status);
  if (status.includes("maintenance")) return "Machine en maintenance";
  if (
    status.includes("panne") ||
    status.includes("offline") ||
    status.includes("blocked") ||
    status.includes("bloque") ||
    status.includes("outofservice") ||
    status.includes("indisponible")
  ) {
    return "Machine en panne / indisponible";
  }
  if (params.is_available === false) return "Machine en panne / indisponible";
  if (params.scheduling_enabled === false) return "Machine non planifiable";
  return null;
}

export async function assertResourceSchedulable(
  q: DbQueryer,
  resource: { machine_id: string | null; poste_id: string | null }
): Promise<void> {
  if (resource.machine_id) {
    const res = await q.query<{
      id: string;
      code: string;
      status: string | null;
      is_available: boolean | null;
      scheduling_enabled: boolean | null;
    }>(
      `
        SELECT
          m.id::text AS id,
          m.code,
          m.status::text AS status,
          m.is_available,
          COALESCE((to_jsonb(m)->>'scheduling_enabled')::boolean, TRUE) AS scheduling_enabled
        FROM public.machines m
         WHERE m.id = $1::uuid
         LIMIT 1 FOR SHARE OF m
      `,
      [resource.machine_id]
    );
    const row = res.rows[0] ?? null;
    if (!row) throw new HttpError(404, "MACHINE_NOT_FOUND", "Machine not found");
    await assertMaintenanceMachineUnblockedTx(q,row.id);
    const reason = machineBlockedReason(row);
    if (reason) {
      throw new HttpError(409, "PLANNING_RESOURCE_BLOCKED", reason, {
        resource_type: "MACHINE",
        machine_id: row.id,
        machine_code: row.code,
        status: row.status,
        is_available: row.is_available,
        scheduling_enabled: row.scheduling_enabled,
        reason,
      });
    }
    return;
  }

  if (resource.poste_id) {
    const res = await q.query<{
      poste_id: string;
      poste_code: string;
      poste_active: boolean | null;
      machine_id: string | null;
      machine_code: string | null;
      status: string | null;
      is_available: boolean | null;
      scheduling_enabled: boolean | null;
    }>(
      `
        SELECT
          p.id::text AS poste_id,
          p.code AS poste_code,
          p.is_active AS poste_active,
          m.id::text AS machine_id,
          m.code AS machine_code,
          m.status::text AS status,
          m.is_available,
          COALESCE((to_jsonb(m)->>'scheduling_enabled')::boolean, TRUE) AS scheduling_enabled
        FROM public.postes p
        LEFT JOIN public.machines m ON m.id = p.machine_id
        WHERE p.id = $1::uuid
        LIMIT 1
      `,
      [resource.poste_id]
    );
    const row = res.rows[0] ?? null;
    if (!row) throw new HttpError(404, "POSTE_NOT_FOUND", "Poste not found");
    if (row.poste_active === false) {
      throw new HttpError(409, "PLANNING_RESOURCE_BLOCKED", "Poste non planifiable", {
        resource_type: "POSTE",
        poste_id: row.poste_id,
        poste_code: row.poste_code,
        reason: "Poste non planifiable",
      });
    }
    if (!row.machine_id) return;
    await q.query("SELECT id FROM public.machines WHERE id=$1::uuid FOR SHARE",[row.machine_id]);
    await assertMaintenanceMachineUnblockedTx(q,row.machine_id);
    const reason = machineBlockedReason(row);
    if (reason) {
      throw new HttpError(409, "PLANNING_RESOURCE_BLOCKED", reason, {
        resource_type: "POSTE",
        poste_id: row.poste_id,
        poste_code: row.poste_code,
        machine_id: row.machine_id,
        machine_code: row.machine_code,
        status: row.status,
        is_available: row.is_available,
        scheduling_enabled: row.scheduling_enabled,
        reason,
      });
    }
  }
}

type UploadedDocument = {
  originalname: string;
  path: string;
  mimetype: string;
  size?: number;
};

async function selectPlanningEventListItemById(q: DbQueryer, id: string): Promise<PlanningEventListItem | null> {
  type Row = {
    id: string;
    kind: PlanningEventListItem["kind"];
    status: PlanningEventListItem["status"];
    priority: PlanningEventListItem["priority"];
    of_id: string | null;
    of_operation_id: string | null;
    machine_id: string | null;
    poste_id: string | null;
    operator_id: number | null;
    title: string;
    description: string | null;
    start_ts: string;
    end_ts: string;
    allow_overlap: boolean;
    created_at: string;
    updated_at: string;
    archived_at: string | null;
    of_numero: string | null;
    client_id: string | null;
    client_code: string | null;
    client_company_name: string | null;
    client_color: string | null;
    client_blocked: unknown;
    client_block_reason: string | null;
    piece_code: string | null;
    piece_designation: string | null;
    operation_phase: number | null;
    operation_designation: string | null;
    machine_code: string | null;
    machine_name: string | null;
    poste_code: string | null;
    poste_label: string | null;
    operator_name: string | null;
    operation_started_at: string | null;
    operation_ended_at: string | null;

    production_group_id: string | null;
    production_group_code: string | null;

    of_date_fin_prevue: string | null;
    deadline_ts: string | null;
    stop_reason: string | null;
    blockers: unknown;
  };

  const res = await q.query<Row>(
    `
      SELECT
        e.id::text AS id,
        e.kind::text AS kind,
        CASE
          WHEN e.kind = 'OF_OPERATION'::planning_event_kind AND e.of_operation_id IS NOT NULL THEN
            CASE op.status::text
              WHEN 'DONE' THEN 'DONE'
              WHEN 'RUNNING' THEN 'IN_PROGRESS'
              WHEN 'BLOCKED' THEN 'BLOCKED'
              ELSE 'PLANNED'
            END
          ELSE e.status::text
        END AS status,
        e.priority::text AS priority,
        COALESCE(e.of_id, op.of_id)::text AS of_id,
        e.of_operation_id::text AS of_operation_id,
        e.machine_id::text AS machine_id,
        e.poste_id::text AS poste_id,
        e.operator_id::int AS operator_id,
        e.title,
        e.description,
        e.start_ts::text AS start_ts,
        e.end_ts::text AS end_ts,
        e.allow_overlap,
        e.created_at::text AS created_at,
        e.updated_at::text AS updated_at,
        e.archived_at::text AS archived_at,

        o.numero AS of_numero,
        o.client_id::text AS client_id,
        ${CLIENT_CODE_SQL} AS client_code, c.company_name AS client_company_name,
        CASE WHEN to_jsonb(c) ? 'planning_color_hex' THEN to_jsonb(c)->>'planning_color_hex'
             ELSE COALESCE(to_jsonb(c)->>'color_hex', to_jsonb(c)->>'color') END AS client_color,
        c.blocked AS client_blocked,
        c.reason AS client_block_reason,
        pt.code_piece AS piece_code,
        pt.designation AS piece_designation,
        op.phase::int AS operation_phase,
        op.designation AS operation_designation,
        m.code AS machine_code,
        m.name AS machine_name,
        p.code AS poste_code,
        p.label AS poste_label,
        u.username AS operator_name,
        op.started_at::text AS operation_started_at,
        op.ended_at::text AS operation_ended_at,

        o.production_group_id::text AS production_group_id,
        pg.code AS production_group_code,

        o.date_fin_prevue::text AS of_date_fin_prevue,
        to_jsonb(e)->>'deadline_ts' AS deadline_ts,
        to_jsonb(e)->>'stop_reason' AS stop_reason,
        COALESCE(to_jsonb(e)->'blockers', '[]'::jsonb) AS blockers
      FROM public.planning_events e
      LEFT JOIN public.of_operations op ON op.id = e.of_operation_id
      LEFT JOIN public.ordres_fabrication o ON o.id = COALESCE(e.of_id, op.of_id)
      LEFT JOIN public.pieces_techniques pt ON pt.id = o.piece_technique_id
      LEFT JOIN public.clients c ON c.client_id = o.client_id
      LEFT JOIN public.production_group pg ON pg.id = o.production_group_id
      LEFT JOIN public.machines m ON m.id = e.machine_id
      LEFT JOIN public.postes p ON p.id = e.poste_id
      LEFT JOIN public.users u ON u.id = e.operator_id
      WHERE e.id = $1::uuid
      LIMIT 1
    `,
    [id]
  );

  const row = res.rows[0];
  if (!row) return null;

  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    priority: row.priority,
    of_id: toNullableInt(row.of_id, "planning_events.of_id"),
    of_operation_id: row.of_operation_id,
    machine_id: row.machine_id,
    poste_id: row.poste_id,
    operator_id: row.operator_id,
    title: row.title,
    description: row.description,
    start_ts: row.start_ts,
    end_ts: row.end_ts,
    allow_overlap: row.allow_overlap,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at,
    of_numero: row.of_numero,
    client_id: row.client_id,
    client_code: row.client_code,
    client_company_name: null,
    client_color: resolvePlanningClientColor(row.client_id, row.client_company_name, row.client_color),
    client_blocked: toNullableBoolean(row.client_blocked),
    client_block_reason: row.client_block_reason,
    piece_code: row.piece_code,
    piece_designation: row.piece_designation,
    operation_phase: row.operation_phase,
    operation_designation: row.operation_designation,
    machine_code: row.machine_code,
    machine_name: row.machine_name,
    poste_code: row.poste_code,
    poste_label: row.poste_label,
    operator_name: row.operator_name,
    operation_started_at: row.operation_started_at,
    operation_ended_at: row.operation_ended_at,

    production_group_id: row.production_group_id,
    production_group_code: row.production_group_code,

    of_date_fin_prevue: row.of_date_fin_prevue,
    deadline_ts: row.deadline_ts,
    stop_reason: row.stop_reason,
    blockers: toStringArray(row.blockers),
  };
}

async function selectPlanningEventConflicts(
  q: DbQueryer,
  params: {
    start_ts: string;
    end_ts: string;
    machine_id?: string | null;
    poste_id?: string | null;
    exclude_id?: string | null;
  }
): Promise<Array<Pick<PlanningEventListItem, "id" | "start_ts" | "end_ts" | "title" | "of_numero">>> {
  const values: unknown[] = [];
  const push = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };

  const startP = push(params.start_ts);
  const endP = push(params.end_ts);

  const where: string[] = [
    "e.archived_at IS NULL",
    "e.allow_overlap IS NOT TRUE",
    `tstzrange(e.start_ts, e.end_ts, '[)') && tstzrange(${startP}::timestamptz, ${endP}::timestamptz, '[)')`,
  ];

  if (params.machine_id) {
    where.push(`e.machine_id = ${push(params.machine_id)}::uuid`);
  }
  if (params.poste_id) {
    where.push(`e.poste_id = ${push(params.poste_id)}::uuid`);
  }
  if (params.exclude_id) {
    where.push(`e.id <> ${push(params.exclude_id)}::uuid`);
  }

  type Row = {
    id: string;
    start_ts: string;
    end_ts: string;
    title: string;
    of_numero: string | null;
  };

  const res = await q.query<Row>(
    `
      SELECT
        e.id::text AS id,
        e.start_ts::text AS start_ts,
        e.end_ts::text AS end_ts,
        e.title,
        o.numero AS of_numero
      FROM public.planning_events e
      LEFT JOIN public.of_operations op ON op.id = e.of_operation_id
      LEFT JOIN public.ordres_fabrication o ON o.id = COALESCE(e.of_id, op.of_id)
      WHERE ${where.join(" AND ")}
      ORDER BY e.start_ts ASC, e.id ASC
      LIMIT 25
    `,
    values
  );

  return res.rows.map((r) => ({
    id: r.id,
    start_ts: r.start_ts,
    end_ts: r.end_ts,
    title: r.title,
    of_numero: r.of_numero,
  }));
}

async function selectOfOperationDefaults(q: DbQueryer, opId: string): Promise<{
  of_id: number;
  phase: number;
  designation: string;
  machine_id: string | null;
  poste_id: string | null;
  machine_family_code: string | null;
} | null> {
  type Row = {
    of_id: string;
    phase: number;
    designation: string;
    machine_id: string | null;
    poste_id: string | null;
    machine_family_code: string | null;
  };

  const res = await q.query<Row>(
    `
      SELECT
        op.of_id::text AS of_id,
        op.phase::int AS phase,
        op.designation,
        op.machine_id::text AS machine_id,
        op.poste_id::text AS poste_id,
        NULLIF(btrim(op.machine_family_code), '') AS machine_family_code
      FROM public.of_operations op
      WHERE op.id = $1::uuid
      LIMIT 1
    `,
    [opId]
  );

  const row = res.rows[0];
  if (!row) return null;

  return {
    of_id: toInt(row.of_id, "of_operations.of_id"),
    phase: row.phase,
    designation: row.designation,
    machine_id: row.machine_id,
    poste_id: row.poste_id,
    machine_family_code: row.machine_family_code,
  };
}

function deriveTitleFromOperation(op: { phase: number; designation: string } | null): string {
  if (!op) return "Planning";
  const phase = Number.isFinite(op.phase) ? op.phase : 0;
  return phase > 0 ? `P${phase} - ${op.designation}` : op.designation;
}

function resolveResource(params: {
  machine_id?: string | null;
  poste_id?: string | null;
  op?: { machine_id: string | null; poste_id: string | null } | null;
}): { machine_id: string | null; poste_id: string | null } {
  if (params.machine_id && params.poste_id) {
    throw new HttpError(400, "INVALID_RESOURCE", "Provide either machine_id or poste_id (not both)");
  }
  if (params.machine_id || params.poste_id) {
    return { machine_id: params.machine_id ?? null, poste_id: params.poste_id ?? null };
  }

  const op = params.op;
  if (!op) {
    throw new HttpError(400, "MISSING_RESOURCE", "machine_id or poste_id is required");
  }

  // Prefer poste when available (more granular), fallback to machine.
  if (op.poste_id) return { machine_id: null, poste_id: op.poste_id };
  if (op.machine_id) return { machine_id: op.machine_id, poste_id: null };

  throw new HttpError(400, "MISSING_RESOURCE", "Operation has no machine/poste assigned; choose a resource");
}

/**
 * CNC requirements match an explicitly qualified machine family. Manual work
 * without a family uses its explicitly assigned autonomous workstation instead.
 * No qualification is inferred from labels or historical activity.
 */
export async function assertOperationResourceCompatible(params: {
  tx: DbQueryer;
  of_operation_id: string | null;
  resource: { machine_id: string | null; poste_id: string | null };
}): Promise<void> {
  if (!params.of_operation_id) return;

  const res = await params.tx.query<{
    operation_id: string;
    piece_technique_id: string;
    required_machine_family_code: string | null;
    machine_id: string | null;
    machine_code: string | null;
    machine_family_code: string | null;
    operation_type?: string | null;
    manual_rework?: boolean;
    assigned_poste_id?: string | null;
    selected_poste_id?: string | null;
    poste_active?: boolean;
    operation_machine_id?: string | null;
    allowed_machine_ids?: string[] | null;
  }>(
    `
      SELECT
        op.id::text AS operation_id,
        o.piece_technique_id::text AS piece_technique_id,
        NULLIF(btrim(op.machine_family_code), '') AS required_machine_family_code,
        m.id::text AS machine_id,
        m.code AS machine_code,
        NULLIF(btrim(m.machine_family_code), '') AS machine_family_code,
        (SELECT value->>'type_operation' FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb))
          WHERE value->>'phase'=op.phase::text LIMIT 1) AS operation_type,
        (SELECT ${ROUTING_ALLOWED_MACHINES_SQL} FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb))
          WHERE value->>'phase'=op.phase::text LIMIT 1) AS allowed_machine_ids,
        (SELECT ${frozenManualReworkSql("value")} FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb))
          WHERE value->>'phase'=op.phase::text LIMIT 1) AS manual_rework,
        op.poste_id::text AS assigned_poste_id,p.id::text AS selected_poste_id,op.machine_id::text AS operation_machine_id,
        p.is_active AND p.archived_at IS NULL AS poste_active
      FROM public.of_operations op
      JOIN public.ordres_fabrication o ON o.id = op.of_id
      LEFT JOIN public.postes p ON p.id = $3::uuid
      LEFT JOIN public.machines m ON m.id = COALESCE($2::uuid, p.machine_id)
      WHERE op.id = $1::uuid
      LIMIT 1
    `,
    [params.of_operation_id, params.resource.machine_id, params.resource.poste_id]
  );
  const row = res.rows[0] ?? null;
  if (!row) throw new HttpError(404, "OF_OPERATION_NOT_FOUND", "OF operation not found");
  // A manual route explicitly assigns its autonomous workstation on the OF.
  // Never infer a qualification from a label or accept an arbitrary workstation.
  if (row.operation_type === "REPRISE" && row.manual_rework && !row.required_machine_family_code
      && !row.allowed_machine_ids?.length && !row.machine_id && !row.operation_machine_id && !params.resource.machine_id
      && row.poste_active && row.assigned_poste_id && row.assigned_poste_id === row.selected_poste_id) return;
  if (isWorkstationType(row.operation_type) && !row.machine_id && !params.resource.machine_id) {
    if (!row.machine_id && !row.operation_machine_id && !params.resource.machine_id && row.poste_active &&
        row.assigned_poste_id && row.assigned_poste_id === row.selected_poste_id) return;
    if(!row.operation_machine_id&&!row.assigned_poste_id&&row.poste_active){
      const setup=await readWorkstationDefaults(params.tx);
      if(resolveDefaultPoste(row.operation_type,setup.defaults,setup.postes)?.id===row.selected_poste_id)return;
    }
    throw new HttpError(422, "PLANNING_MANUAL_POSTE_REQUIRED",
      "Aucun poste de travail utilisable : sélectionnez le poste habituel du configurateur ERP ou le poste affecté à cet OF.",
      { operation_id: row.operation_id });
  }
  if (!row.required_machine_family_code && !row.allowed_machine_ids?.length) {
    throw new HttpError(
      422,
      "PLANNING_OPERATION_FAMILY_REQUIRED",
      "L’opération n’a pas de famille machine qualifiée. Complétez la gamme avant de la planifier.",
      {
        operation_id: row.operation_id,
        piece_technique_id: row.piece_technique_id,
        remediation_path: `/pieces-techniques/${encodeURIComponent(row.piece_technique_id)}/edit`,
        action: "Renseignez la famille requise dans la gamme validée, puis relancez la planification.",
      }
    );
  }
  if (!row.machine_id) {
    throw new HttpError(422, "PLANNING_MACHINE_QUALIFICATION_REQUIRED", "Cette opération exige une machine qualifiée ; affectez une machine ou un poste rattaché à une machine.", {
      operation_id: row.operation_id,
      required_machine_family_code: row.required_machine_family_code,
      remediation_path: "/methodes/parc-machines",
      action: "Renseignez une ressource machine qualifiée pour la famille requise.",
    });
  }
  if (row.allowed_machine_ids?.length && !row.allowed_machine_ids.includes(row.machine_id)) {
    throw new HttpError(422, "PLANNING_MACHINE_NOT_SELECTED", "Choisissez une des machines sélectionnées dans la gamme.",
      { operation_id: row.operation_id, machine_id: row.machine_id });
  }
  if (!row.required_machine_family_code) return;
  if (!row.machine_family_code) {
    throw new HttpError(422, "PLANNING_MACHINE_QUALIFICATION_REQUIRED", "La machine sélectionnée n'a pas de famille qualifiée. Qualifiez-la avant de planifier cette opération.", {
      operation_id: row.operation_id,
      machine_id: row.machine_id,
      machine_code: row.machine_code,
      required_machine_family_code: row.required_machine_family_code,
      remediation_path: "/methodes/parc-machines",
      action: "Renseignez la qualification/famille de la machine dans le référentiel Méthodes.",
    });
  }
  if (row.machine_family_code.toLocaleUpperCase("fr-FR") !== row.required_machine_family_code.toLocaleUpperCase("fr-FR")) {
    throw new HttpError(422, "PLANNING_MACHINE_FAMILY_INCOMPATIBLE", "La famille de la machine est incompatible avec l'opération à planifier.", {
      operation_id: row.operation_id,
      machine_id: row.machine_id,
      machine_code: row.machine_code,
      required_machine_family_code: row.required_machine_family_code,
      machine_family_code: row.machine_family_code,
      remediation_path: "/methodes/parc-machines",
      action: "Choisissez une machine qualifiée pour la famille requise ou corrigez la gamme validée.",
    });
  }
}

export async function assertCommandePlanningResourcesCompatible(params: {
  tx: DbQueryer;
  commande_id: number;
}): Promise<void> {
  const events = await params.tx.query<{
    of_operation_id: string;
    machine_id: string | null;
    poste_id: string | null;
  }>(
    `
      SELECT
        op.id::text AS of_operation_id,
        e.machine_id::text AS machine_id,
        e.poste_id::text AS poste_id
      FROM public.planning_events e
      JOIN public.of_operations op ON ${planningOwner("op")} = e.of_operation_id
      JOIN public.ordres_fabrication o ON o.id = op.of_id
      WHERE o.id IN (${orderExecutionIds})
        AND e.archived_at IS NULL
        AND e.status <> 'CANCELLED'::planning_event_status
      ORDER BY e.start_ts ASC, e.id ASC
    `,
    [params.commande_id]
  );

  for (const event of events.rows) {
    await assertOperationResourceCompatible({
      tx: params.tx,
      of_operation_id: event.of_operation_id,
      resource: { machine_id: event.machine_id, poste_id: event.poste_id },
    });
  }
}

export async function syncPlanningCoordinates(params: {
  tx: DbQueryer;
  of_operation_id: string | null;
  of_id: number | null;
}): Promise<void> {
  if (params.of_operation_id) {
    await params.tx.query(
      `
        WITH source AS (
          SELECT
            (ARRAY_AGG(e.machine_id ORDER BY e.updated_at DESC, e.id DESC))[1] AS machine_id,
            (ARRAY_AGG(e.poste_id ORDER BY e.updated_at DESC, e.id DESC))[1] AS poste_id
          FROM public.planning_events e
          WHERE e.of_operation_id = (SELECT ${planningOwner("op")} FROM public.of_operations op WHERE op.id=$1::uuid)
            AND e.archived_at IS NULL
            AND e.status <> 'CANCELLED'::planning_event_status
        )
        UPDATE public.of_operations op
        SET machine_id = source.machine_id,
            poste_id = source.poste_id,
            updated_at = now()
        FROM source
        WHERE op.id = $1::uuid
          AND (op.machine_id, op.poste_id) IS DISTINCT FROM (source.machine_id, source.poste_id)
      `,
      [params.of_operation_id]
    );
  }

  if (typeof params.of_id === "number") {
    await params.tx.query(
      `
        WITH schedule AS (
          SELECT
            (MIN(e.start_ts) AT TIME ZONE (
              SELECT pc.timezone
              FROM public.programmation_calendars pc
              WHERE pc.active
              ORDER BY pc.updated_at DESC, pc.id
              LIMIT 1
            ))::date AS start_date,
            (MAX(e.end_ts) AT TIME ZONE (
              SELECT pc.timezone
              FROM public.programmation_calendars pc
              WHERE pc.active
              ORDER BY pc.updated_at DESC, pc.id
              LIMIT 1
            ))::date AS end_date
          FROM public.planning_events e
          LEFT JOIN public.of_operations op ON op.id = e.of_operation_id
          WHERE e.archived_at IS NULL
            AND e.status <> 'CANCELLED'::planning_event_status
            AND (COALESCE(e.of_id, op.of_id) = $1::bigint OR e.of_operation_id IN (
              SELECT ${planningOwner("op2")} FROM public.of_operations op2 WHERE op2.of_id=$1::bigint))
        )
        UPDATE public.ordres_fabrication o
        SET date_lancement_prevue = schedule.start_date,
            date_fin_prevue = schedule.end_date,
            updated_at = now()
        FROM schedule
        WHERE o.id = $1::bigint
          AND (o.date_lancement_prevue, o.date_fin_prevue) IS DISTINCT FROM (schedule.start_date, schedule.end_date)
      `,
      [params.of_id]
    );
  }
}

function mapOfOperationStatusToPlanningStatus(status: string | null | undefined): PlanningEventListItem["status"] {
  const normalized = typeof status === "string" ? status.trim().toUpperCase() : "";
  if (normalized === "DONE") return "DONE";
  if (normalized === "RUNNING") return "IN_PROGRESS";
  if (normalized === "BLOCKED") return "BLOCKED";
  return "PLANNED";
}

async function ensurePlanningOperationTransitionAllowed(params: {
  tx: DbQueryer;
  of_operation_id: string;
  target_status: PlanningEventListItem["status"];
}) {
  const res = await params.tx.query<{
    open_time_log_count: number;
  }>(
    `
      SELECT COUNT(*)::int AS open_time_log_count
      FROM public.of_time_logs
      WHERE of_operation_id = $1::uuid
        AND ended_at IS NULL
    `,
    [params.of_operation_id]
  );

  const openTimeLogs = res.rows[0]?.open_time_log_count ?? 0;
  if (openTimeLogs <= 0) return;
  if (params.target_status === "IN_PROGRESS") return;

  throw new HttpError(
    409,
    "PLANNING_OPERATION_RUNNING",
    "Stop the running time log before cancelling or completing this planned operation"
  );
}

async function syncLinkedOfOperationFromPlanning(params: {
  tx: DbQueryer;
  of_operation_id: string;
  user_id: number;
  user_role: string | null | undefined;
  promoteOf?: boolean;
}): Promise<{ of_id: number | null; notifications: AppNotification[] }> {
  const summary = await params.tx.query<{
    of_id: string;
    current_status: string;
    has_done: boolean;
    has_in_progress: boolean;
    has_blocked: boolean;
    has_planned: boolean;
  }>(
    `
      SELECT
        op.of_id::text AS of_id,
        op.status::text AS current_status,
        COALESCE(BOOL_OR(e.status = 'DONE'::planning_event_status), FALSE) AS has_done,
        COALESCE(BOOL_OR(e.status = 'IN_PROGRESS'::planning_event_status), FALSE) AS has_in_progress,
        COALESCE(BOOL_OR(e.status = 'BLOCKED'::planning_event_status), FALSE) AS has_blocked,
        COALESCE(BOOL_OR(e.status = 'PLANNED'::planning_event_status), FALSE) AS has_planned
      FROM public.of_operations op
      LEFT JOIN public.planning_events e
        ON e.of_operation_id = ${planningOwner("op")}
       AND e.archived_at IS NULL
       AND e.status <> 'CANCELLED'::planning_event_status
      WHERE op.id = $1::uuid
      GROUP BY op.of_id, op.status
      LIMIT 1
    `,
    [params.of_operation_id]
  );

  const row = summary.rows[0] ?? null;
  if (!row) return { of_id: null, notifications: [] };

  const nextStatus = row.has_done
    ? "DONE"
    : row.has_in_progress
      ? "RUNNING"
      : row.has_blocked
        ? "BLOCKED"
        : row.has_planned
          ? "READY"
          : "TODO";

  await params.tx.query(
    `
      UPDATE public.of_operations
      SET
        status = $2::of_operation_status,
        started_at = CASE
          WHEN $2::of_operation_status = 'RUNNING'::of_operation_status THEN COALESCE(started_at, now())
          ELSE started_at
        END,
        ended_at = CASE
          WHEN $2::of_operation_status = 'DONE'::of_operation_status THEN COALESCE(ended_at, now())
          WHEN $2::of_operation_status <> 'DONE'::of_operation_status THEN NULL
          ELSE ended_at
        END,
        updated_at = now()
      WHERE id = $1::uuid
    `,
    [params.of_operation_id, nextStatus]
  );

  const ofId = toInt(row.of_id, "of_operations.of_id");
  const notifications = params.promoteOf === false ? [] : await maybePromoteOfAndCommandeAfterPlanning({
    tx: params.tx,
    of_id: ofId,
    user_id: params.user_id,
    user_role: params.user_role,
  });

  return { of_id: ofId, notifications };
}

async function maybePromoteOfAndCommandeAfterPlanning(params: {
  tx: DbQueryer;
  of_id: number;
  user_id: number;
  user_role: string | null | undefined;
}): Promise<AppNotification[]> {
  const statusRes = await params.tx.query<{
    statut: string;
    commande_id: string | null;
    numero: string;
    total_ops: number;
    done_ops: number;
    running_ops: number;
    active_events: number;
    order_type: string | null;
    confirm_explicitly: boolean;
  }>(
    `
      SELECT
        o.statut::text AS statut,
        o.commande_id::text AS commande_id,
        o.numero,
        cc.order_type,
        (o.preparation_rules_version IS NOT NULL OR EXISTS (
          SELECT 1 FROM public.of_dossier_validations v WHERE v.of_id=o.id
        )) AS confirm_explicitly,
        COUNT(op.id)::int AS total_ops,
        COUNT(op.id) FILTER (WHERE op.status = 'DONE'::of_operation_status)::int AS done_ops,
        COUNT(op.id) FILTER (WHERE op.status = 'RUNNING'::of_operation_status)::int AS running_ops,
        (
          SELECT COUNT(*)::int
          FROM public.planning_events pe
          WHERE pe.archived_at IS NULL
            AND pe.status <> 'CANCELLED'::planning_event_status
            AND (
              pe.of_id = o.id
              OR pe.of_operation_id IN (SELECT ${planningOwner("op2")} FROM public.of_operations op2 WHERE op2.of_id = o.id)
            )
        ) AS active_events
      FROM public.ordres_fabrication o
      -- Opérations de la révision APPLICABLE uniquement (#370).
      --
      -- Depuis le versioning d'OF, un OF peut porter plusieurs jeux d'opérations :
      -- un par révision. Joindre sur le seul of_id compterait R00 ET R01, et
      -- l'avancement afficherait « 6 phases sur 12 » sur un OF qui n'en a que 6.
      -- Le repli sur revision_id IS NULL couvre les lignes historiques que le
      -- backfill n'aurait pas rattachées.
      -- (Pas de guillemet oblique dans ce commentaire : le SQL vit dans un
      --  gabarit JavaScript, un backtick y terminerait la chaîne.)
      LEFT JOIN public.of_operations op
             ON op.of_id = o.id
            AND (
              op.revision_id IS NULL
              OR op.revision_id = (
                SELECT r.id FROM public.of_revisions r
                 WHERE r.of_id = o.id AND r.statut = 'ACTIVE'
              )
            )
      LEFT JOIN public.commande_client cc ON cc.id = o.commande_id
      WHERE o.id = $1::bigint
      GROUP BY o.id, o.statut, o.commande_id, o.numero, cc.order_type
      LIMIT 1
    `,
    [params.of_id]
  );

  const row = statusRes.rows[0] ?? null;
  if (!row) return [];

  const currentStatus = typeof row.statut === "string" ? row.statut.trim().toUpperCase() : "BROUILLON";
  let nextStatus: string | null = null;

  if (currentStatus !== "ANNULE" && currentStatus !== "CLOTURE") {
    if (row.total_ops > 0 && row.done_ops === row.total_ops) nextStatus = "TERMINE";
    else if (row.running_ops > 0) nextStatus = "EN_COURS";
    else if (!row.confirm_explicitly && row.active_events > 0 && currentStatus === "BROUILLON") nextStatus = "PLANIFIE";
  }

  if (nextStatus && nextStatus !== currentStatus) {
    await params.tx.query(
      `
        UPDATE public.ordres_fabrication
        SET
          statut = $2::of_status,
          date_lancement_reelle = CASE
            WHEN $2::of_status = 'EN_COURS'::of_status THEN COALESCE(date_lancement_reelle, CURRENT_DATE)
            ELSE date_lancement_reelle
          END,
          date_fin_reelle = CASE
            WHEN $2::of_status = 'TERMINE'::of_status THEN COALESCE(date_fin_reelle, CURRENT_DATE)
            ELSE date_fin_reelle
          END,
          updated_at = now(),
          updated_by = $3::int
        WHERE id = $1::bigint
      `,
      [params.of_id, nextStatus, params.user_id]
    );
  }

  const commandeId = toNullableInt(row.commande_id, "ordres_fabrication.commande_id");
  if (row.confirm_explicitly || !commandeId || row.active_events <= 0) return [];
  const internalOrder = String(row.order_type ?? "").toUpperCase() === "INTERNE";

  // Scheduling an operation is durable on its own. Do not roll it back or
  // promote the order when another active operation is still missing a valid
  // slot; a later planning event will retry the promotion from fresh evidence.
  try {
    await assertOrderManufacturingPlanned(params.tx, commandeId);
    if (!internalOrder) await assertOrderBlankPromise(params.tx,commandeId);
  } catch (error) {
    if (error instanceof HttpError && ["PLANNING_REQUIRES_OF", "PLANNING_REQUIRES_PLANNED_OF", "COMMAND_AR_BLANK_SHORTFALL"].includes(error.code)) {
      return [];
    }
    throw error;
  }

  await repoAssertPlanningCheckpointAccess({
    tx: params.tx,
    commande_id: commandeId,
    user_id: params.user_id,
    user_role: params.user_role,
  });

  const workflow = await repoApplyCommandeWorkflowMilestone({
    tx: params.tx,
    commande_id: commandeId,
    nouveau_statut: "PLANNING_VALIDE",
    cause: internalOrder ? "internal_planning_validation" : "planning_sync",
    commentaire: `Commande automatiquement planifiée à partir de l'OF ${row.numero}`,
    user_id: params.user_id,
    completed_checkpoint_codes: ["planning_validation"],
    active_checkpoint_code: internalOrder ? "production_launch" : "ar_preparation",
  });

  return workflow.notifications;
}

export async function repoAssertPlanningCheckpointAccess(params: {
  allowStockReplay?: boolean;
  tx: DbQueryer;
  commande_id: number;
  user_id: number;
  user_role: string | null | undefined;
}): Promise<void> {
  // Global workflow lock order is commande_client -> checkpoint. Keeping the
  // same order as generic workflow actions prevents a command/checkpoint
  // inversion when planning auto-promotion runs concurrently.
  const commande = await params.tx.query<{ id: number }>(
    `SELECT id::int AS id FROM public.commande_client WHERE id = $1::bigint FOR UPDATE`,
    [params.commande_id]
  );
  if (!commande.rows[0]) throw new HttpError(404, "COMMANDE_NOT_FOUND", "Commande introuvable.");
  const checkpoint = await params.tx.query<{
    status: string; stock_only: boolean;
    responsible_role: string;
    assigned_user_id: number | null;
  }>(
    `
      SELECT status, responsible_role, assigned_user_id::int AS assigned_user_id,
        metadata @> '{"stock_only_flow":true}'::jsonb AS stock_only
      FROM public.commande_client_workflow_checkpoint
      WHERE commande_id = $1::bigint AND checkpoint_code = 'planning_validation'
      FOR UPDATE
    `,
    [params.commande_id]
  );
  const row = checkpoint.rows[0];
  if (!row) throw new HttpError(409, "COMMAND_CHECKPOINT_MISSING", "Le checkpoint planning est absent.");
  if (!canActOnCommandeWorkflowCheckpoint({
    user_id: params.user_id,
    user_role: params.user_role,
    responsible_role: row.responsible_role,
    assigned_user_id: row.assigned_user_id,
  })) {
    throw new HttpError(403, "WORKFLOW_CHECKPOINT_FORBIDDEN", "Le planning est attribué à un autre rôle ou utilisateur.");
  }
  if (row.status !== "active" && row.status !== "done" && !(row.status === "skipped" && row.stock_only && params.allowStockReplay)) {
    throw new HttpError(409, "CHECKPOINT_NOT_ACTIVE", "Le checkpoint planning n'est pas actif.");
  }
}

async function loadCommandeIdForOf(tx: DbQueryer, ofId: number): Promise<number | null> {
  const res = await tx.query<{ commande_id: string | null }>(
    `SELECT commande_id::text AS commande_id FROM public.ordres_fabrication WHERE id = $1::bigint LIMIT 1`,
    [ofId]
  );
  return toNullableInt(res.rows[0]?.commande_id ?? null, "ordres_fabrication.commande_id");
}

export async function enqueuePlanningRealtime(tx: DbQueryer, params: {
  event_id: string;
  of_id?: number | null;
  commande_id?: number | null;
  action: "created" | "updated" | "deleted" | "status_changed";
  mutation_key: string;
}) {
  await enqueueEntityChanged(tx, {
    entityType: "PLANNING_EVENTS",
    entityId: params.event_id,
    action: params.action,
    module: "production",
    at: new Date().toISOString(),
    invalidateKeys: [
      "planning:events",
      `planning:event:${params.event_id}`,
      "production:ofs",
      ...(typeof params.of_id === "number" ? [`production:of:${params.of_id}`] : []),
      ...(typeof params.commande_id === "number" ? ["commandes:list", `commandes:detail:${params.commande_id}`] : []),
    ],
  }, {
    deduplicationKey: `planning:${params.event_id}:${params.mutation_key}`,
  });
}

export async function repoValidatePlanningForAr(params: {
  body: ValidatePlanningForArBodyDTO;
  audit: AuditContext;
}): Promise<PlanningValidationResult> {
  const client = await pool.connect();
  const notifications: AppNotification[] = [];
  const validated: PlanningValidationResult["validated_commandes"] = [];
  const skipped: PlanningValidationResult["skipped_commandes"] = [];

  return withRealtimeOutboxTransaction(client, async () => {
    const confirmed: NonNullable<PlanningValidationResult["of_results"]> = [];
    let requestedOrders = params.body.commande_ids;
    const settings = (await client.query<{ revision: string; activation: string }>(
      "SELECT revision::text,activation FROM public.planning_central_settings WHERE singleton FOR UPDATE",
    )).rows[0];
    if (params.body.of_ids) {
      if (settings?.revision !== params.body.expected_planning_revision) {
        throw new HttpError(409, "PLANNING_REVISION_CONFLICT", "Le planning a changé. Actualisez avant de le valider.");
      }
      if (!settings || !["COMMIT", "EXECUTE", "LEARN"].includes(settings.activation)) {
        throw new HttpError(409, "PLANNING_NOT_COMMITTABLE", "La validation du planning n’est pas disponible.");
      }
      const selected = [...new Set(params.body.of_ids)];
      // Resolve the actual schedule once. A producer may carry several orders;
      // a selected source must never create a second set of operations.
      const orders = (await client.query<{
        id: string; numero: string; commande_id: string | null; source_orders: string[];
      }>(`
        WITH sources AS (${executionSources})
        SELECT COALESCE(executing.id,o.id)::text AS id,COALESCE(executing.numero,o.numero) AS numero,
          COALESCE(o.commande_id,l.commande_id)::text AS commande_id,
          ARRAY(SELECT DISTINCT src.order_id::text FROM sources src
            WHERE src.producer_id=o.id AND src.order_id IS NOT NULL) AS source_orders
        FROM public.ordres_fabrication o LEFT JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
        LEFT JOIN sources own ON own.source_id=o.id
        LEFT JOIN public.ordres_fabrication executing ON executing.id=own.producer_id
        WHERE o.id=ANY($1::bigint[]) ORDER BY o.id`, [selected])).rows;
      if (selected.length !== orders.length) throw new HttpError(404, "PLANNING_OF_NOT_FOUND", "Un OF sélectionné est introuvable.");
      requestedOrders = [...new Set(orders.flatMap(row => [
        ...(row.commande_id ? [toInt(row.commande_id, "commande_client.id")] : []),
        ...(row.source_orders ?? []).map(orderId => toInt(orderId, "commande_client.id")),
      ]))].sort((a,b) => a-b);
      for (const commande_id of requestedOrders) {
        await repoAssertPlanningCheckpointAccess({ tx: client, commande_id, allowStockReplay: true, user_id: params.audit.user_id, user_role: params.audit.role });
      }
      const executions = [...new Map(orders.map(row=>[row.id,row])).values()];
      const schedules = await readScheduleConfirmationStates(client, executions.map(row=>Number(row.id)));
      let reconfirmed = false;
      for (const row of executions) {
        const of_id = toInt(row.id, "ordres_fabrication.id");
        const schedule = schedules.get(of_id);
        const decision = await confirmOfScheduleTx(client, of_id, params.audit.user_id);
        const isReconfirmation = decision.kind === "ALREADY_CONFIRMED" && schedule?.required === true;
        const result = isReconfirmation ? { kind: "CONFIRMED" as const } : decision;
        confirmed.push({ of_id, numero: row.numero, ...result });
        if (result.kind === "CONFIRMED") {
          if (!schedule) throw new Error("PLANNING_CONFIRMATION_SCHEDULE_MISSING");
          const validation = await insertAuditLog(client, params.audit, {
            action: PLANNING_CONFIRMATION_ACTION,
            entity_type: "of",
            entity_id: row.id,
            details: { fingerprint: schedule.fingerprint },
          });
          if (!validation?.id) throw new Error("PLANNING_CONFIRMATION_AUDIT_FAILED");
          reconfirmed ||= isReconfirmation;
          await enqueueEntityChanged(client, {
            entityType: "OF", entityId: row.id, action: "updated", module: "production", at: new Date().toISOString(),
            invalidateKeys: ["planning:events", "production:ofs", `production:of:${of_id}`],
          }, { deduplicationKey: `planning-confirmation:${settings.revision}:${of_id}` });
        }
      }
      // Initial confirmation already invalidates the snapshot through the OF update trigger.
      if (reconfirmed) await client.query(
        "UPDATE public.planning_central_settings SET revision=revision+1,updated_at=clock_timestamp() WHERE singleton",
      );
    }
    const where: string[] = [
      "e.archived_at IS NULL",
      "e.status <> 'CANCELLED'::planning_event_status",
      "o.commande_id IS NOT NULL",
    ];
    const values: unknown[] = [];
    const push = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };

    if (params.body.event_ids?.length) {
      where.push(`e.id = ANY(${push(params.body.event_ids)}::uuid[])`);
    }
    if (!params.body.of_ids && requestedOrders) {
      where.push(`o.commande_id = ANY(${push(requestedOrders)}::bigint[])`);
    }
    if (params.body.from && params.body.to) {
      const fromP = push(params.body.from);
      const toP = push(params.body.to);
      where.push(`tstzrange(e.start_ts, e.end_ts, '[)') && tstzrange(${fromP}::timestamptz, ${toP}::timestamptz, '[)')`);
    }

    type CandidateRow = {
      stock_only_ready: boolean;
      commande_id: string;
      numero: string;
      client_id: string | null;
      planning_validated_at: string | null;
      ar_sent_at: string | null;
      order_type: string | null;
    };

    const chosen = params.body.of_ids
      ? `SELECT unnest(${push(requestedOrders ?? [])}::bigint[]) AS commande_id`
      : `SELECT DISTINCT o.commande_id
          FROM public.planning_events e
          LEFT JOIN public.of_operations op ON op.id=e.of_operation_id
          JOIN public.ordres_fabrication o ON o.id=COALESCE(e.of_id,op.of_id)
          WHERE ${where.join(" AND ")}
          ${requestedOrders?.length && !params.body.event_ids?.length && !params.body.from && !params.body.to
            ? `UNION SELECT DISTINCT allocation.commande_id FROM public.commande_ligne_affaire_allocation allocation
                JOIN public.delivery_urgency_requests req ON req.beneficiary_allocation_id=allocation.id
                WHERE allocation.commande_id=ANY(${push(requestedOrders)}::bigint[])
                  AND req.status='WITHDRAWN' AND req.restitution_id IS NULL` : ""}`;
    const candidatesRes = await client.query<CandidateRow>(
      `
        WITH candidate_ids AS (
          ${chosen}
        )
        SELECT
          cc.id::text AS commande_id,
          cc.numero,
          cc.client_id::text AS client_id,
          cc.planning_validated_at::text AS planning_validated_at,
          cc.ar_sent_at::text AS ar_sent_at
          ,cc.order_type,
          EXISTS(SELECT 1 FROM public.commande_client_workflow_checkpoint cp
            WHERE cp.commande_id=cc.id AND cp.checkpoint_code='planning_validation' AND cp.status='skipped'
              AND cp.metadata @> '{"stock_only_flow":true}'::jsonb
              AND (SELECT h.nouveau_statut FROM public.commande_historique h WHERE h.commande_id=cc.id
                   ORDER BY h.date_action DESC,h.id DESC LIMIT 1)='AR_PRET') AS stock_only_ready
        FROM public.commande_client cc
        JOIN candidate_ids ci ON ci.commande_id = cc.id
        ORDER BY cc.numero ASC, cc.id ASC
        FOR UPDATE
      `,
      values
    );

    const candidates = candidatesRes.rows;
    const candidateIds = new Set(candidates.map((row) => toInt(row.commande_id, "commande_client.id")));

    if (requestedOrders?.length) {
      const requested = Array.from(new Set(requestedOrders));
      const missing = requested.filter((id) => !candidateIds.has(id));
      if (missing.length) {
        const missingRes = await client.query<{ id: string; numero: string }>(
          `
            SELECT id::text AS id, numero
            FROM public.commande_client
            WHERE id = ANY($1::bigint[])
            ORDER BY numero ASC, id ASC
          `,
          [missing]
        );
        for (const row of missingRes.rows) {
          skipped.push({
            commande_id: toInt(row.id, "commande_client.id"),
            numero: row.numero,
            reason: "NO_PLANNED_OF",
            message: "Aucun OF planifie actif pour cette commande.",
          });
        }
      }
    }

    const commentaire =
      params.body.commentaire?.trim() ||
      "Planning validé depuis le planning atelier ; AR à préparer manuellement.";

    for (const row of candidates) {
      const commandeId = toInt(row.commande_id, "commande_client.id");
      const internalOrder = String(row.order_type ?? "").toUpperCase() === "INTERNE";
      if (row.ar_sent_at) {
        const deliveryAffaires = params.body.of_ids ? (await client.query<{ id: number; reference: string }>(`
          SELECT DISTINCT a.id::int AS id,a.reference
          FROM public.delivery_promise_roots r JOIN public.affaire a ON a.id=r.affaire_id
          WHERE r.commande_id=$1 ORDER BY a.reference,a.id::int`, [commandeId])).rows : undefined;
        skipped.push({
          commande_id: commandeId,
          numero: row.numero,
          reason: "AR_ALREADY_SENT",
          message: params.body.of_ids
            ? "Un AR a déjà été envoyé. Révisez l’engagement de livraison de l’affaire si la date client a changé."
            : "AR deja envoye; planning verrouille.",
          ...(deliveryAffaires?.length ? {delivery_affaires: deliveryAffaires} : {}),
        });
        continue;
      }

      if (row.stock_only_ready) {
        skipped.push({ commande_id: commandeId, numero: row.numero, reason: "ALREADY_READY",
          message: "Commande couverte par le stock. L’accusé de réception reste à envoyer." });
        continue;
      }
      if (row.planning_validated_at) {
        skipped.push({
          commande_id: commandeId,
          numero: row.numero,
          reason: "ALREADY_READY",
          message: "Planning déjà validé ; AR à préparer.",
        });
        continue;
      }

      try {
        await assertCommandePlanningResourcesCompatible({ tx: client, commande_id: commandeId });
      } catch (err) {
        if (err instanceof HttpError && err.status === 422) {
          skipped.push({
            commande_id: commandeId,
            numero: row.numero,
            reason: "RESOURCE_QUALIFICATION_REQUIRED",
            message: err.message,
          });
          continue;
        }
        throw err;
      }

      await client.query("SAVEPOINT planning_validate_commande");
      let transition;
      await repoAssertPlanningCheckpointAccess({
        tx: client,
        commande_id: commandeId,
        user_id: params.audit.user_id,
        user_role: params.audit.role,
      });
      try {
        if (!params.body.of_ids) {
          const prepared = (await client.query<{id: string}>(`
            SELECT o.id::text FROM public.ordres_fabrication o LEFT JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
            WHERE o.id IN (${orderExecutionIds}) AND o.statut='BROUILLON'
              AND EXISTS(SELECT 1 FROM public.of_dossier_validations v WHERE v.of_id=o.id AND v.invalidated_at IS NULL)
            ORDER BY o.id`, [commandeId])).rows;
          for (const of of prepared) await confirmOfScheduleTx(client, Number(of.id), params.audit.user_id);
        }
        // A withdrawal may have cancelled the only OF before this confirmation.
        // Never validate the cancelled OF or stamp a fictional planning date.
        if (!internalOrder && (params.body.commande_ids?.length ||
              confirmed.some(of => of.kind === "BLOCKED" && of.reason === "OF_INACTIVE")) &&
            await advanceUrgentStockOrder(client, commandeId, params.audit.user_id)) {
          await client.query("RELEASE SAVEPOINT planning_validate_commande");
          validated.push({ commande_id: commandeId, numero: row.numero, client_id: row.client_id,
            ar_required: true, planning_validated_at: null, workflow_status: "AR_PRET" });
          continue;
        }
        await assertOrderManufacturingPlanned(client, commandeId);
        if (!internalOrder) {
          try { await assertOrderBlankPromise(client,commandeId); }
          catch (error) {
            if (!(error instanceof HttpError) || error.code !== "COMMAND_AR_BLANK_SHORTFALL") throw error;
            // Keep the approved schedule for the physically covered part.
            // Neither the commercial milestone nor an AR prompt is authorised.
            await client.query("RELEASE SAVEPOINT planning_validate_commande");
            skipped.push({commande_id:commandeId,numero:row.numero,reason:"WORKFLOW_NOT_ADVANCED",message:error.message});
            continue;
          }
        }
        transition = await repoApplyCommandeWorkflowMilestone({
          tx: client,
          commande_id: commandeId,
          nouveau_statut: "PLANNING_VALIDE",
          cause: internalOrder ? "internal_planning_validation" : "planning_sync",
          commentaire,
          user_id: params.audit.user_id,
          completed_checkpoint_codes: ["planning_validation"],
          active_checkpoint_code: internalOrder ? "production_launch" : "ar_preparation",
        });
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT planning_validate_commande");
        if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
          skipped.push({
            commande_id: commandeId,
            numero: row.numero,
            reason: err.code === "PLANNING_REQUIRES_PLANNED_OF" ? "OPERATIONS_NOT_FULLY_PLANNED" : "WORKFLOW_NOT_ADVANCED",
            message: err.message,
          });
          continue;
        }
        throw err;
      }
      await client.query("RELEASE SAVEPOINT planning_validate_commande");
      notifications.push(...transition.notifications);

      const milestone = await client.query<{ planning_validated_at: string | null }>(
        `SELECT planning_validated_at::text AS planning_validated_at FROM public.commande_client WHERE id = $1::bigint LIMIT 1`,
        [commandeId]
      );

      validated.push({
        commande_id: commandeId,
        numero: row.numero,
        client_id: row.client_id,
        ar_required: !internalOrder && !!row.client_id,
        planning_validated_at: milestone.rows[0]?.planning_validated_at ?? row.planning_validated_at ?? null,
        workflow_status: "PLANNING_VALIDE",
      });
    }

    const realtimeAudit = await insertAuditLog(client, params.audit, {
      action: "planning.validate_for_ar",
      entity_type: "planning",
      entity_id: null,
      details: {
        event_ids: params.body.event_ids ?? null,
        commande_ids: params.body.commande_ids ?? null,
        of_results: params.body.of_ids ? confirmed : null,
        from: params.body.from ?? null,
        to: params.body.to ?? null,
        validated_commandes: validated.map((item) => item.commande_id),
        skipped_commandes: skipped,
      },
    });
    if (!realtimeAudit?.id) throw new Error("PLANNING_AUDIT_INSERT_FAILED");
    for (const notification of notifications) {
      await enqueueAppNotificationCreated(client, notification.user_id, notification, {
        deduplicationKey: `notification:${notification.id}`,
      });
    }
    for (const item of validated) {
      await enqueueEntityChanged(client, {
        entityType: "COMMANDE_CLIENT",
        entityId: String(item.commande_id),
        action: "updated",
        module: "commandes-clients",
        at: new Date().toISOString(),
        invalidateKeys: ["commandes:list", `commandes:detail:${item.commande_id}`, `commandes:workflow:${item.commande_id}`],
      }, {
        deduplicationKey: `planning-validation:${realtimeAudit.id}:commande:${item.commande_id}`,
      });
    }
    const commandeIds = validated.filter(item=>item.ar_required).map((item) => item.commande_id);
    return {
      ...(params.body.of_ids ? { of_results: confirmed } : {}),
      validated_commandes: validated,
      skipped_commandes: skipped,
      ar_prompt: {
        should_prompt: commandeIds.length > 0,
        commande_ids: commandeIds,
        primary_commande_id: commandeIds[0] ?? null,
      },
    };
  });
}

export async function repoListPlanningResources(query: ListPlanningResourcesQueryDTO): Promise<PlanningResources> {
  const machinesWhere = query.include_archived ? "" : "WHERE m.archived_at IS NULL";
  const postesWhere = query.include_archived ? "" : "WHERE p.archived_at IS NULL";

  type MachineRow = {
    id: string;
    code: string;
    name: string;
    type: string;
    status: string;
    is_available: boolean;
    scheduling_enabled: boolean;
    archived_at: string | null;
  };

  const machinesRes = await pool.query<MachineRow>(
    `
      SELECT
        m.id::text AS id,
        m.code,
        m.name,
        m.type::text AS type,
        m.status::text AS status,
        m.is_available,
        COALESCE((to_jsonb(m)->>'scheduling_enabled')::boolean, TRUE) AS scheduling_enabled,
        m.archived_at::text AS archived_at
      FROM public.machines m
      ${machinesWhere}
      ORDER BY m.code ASC, m.id ASC
    `
  );

  const machines: PlanningMachineResource[] = machinesRes.rows.map((r) => ({
    resource_type: "MACHINE",
    id: r.id,
    code: r.code,
    name: r.name,
    type: r.type,
    status: r.status,
    is_available: r.is_available,
    scheduling_enabled: r.scheduling_enabled,
    archived_at: r.archived_at,
  }));

  type PosteRow = {
    id: string;
    code: string;
    label: string;
    machine_id: string | null;
    machine_code: string | null;
    machine_name: string | null;
    is_active: boolean;
    archived_at: string | null;
  };

  const postesRes = await pool.query<PosteRow>(
    `
      SELECT
        p.id::text AS id,
        p.code,
        p.label,
        p.machine_id::text AS machine_id,
        m.code AS machine_code,
        m.name AS machine_name,
        p.is_active,
        p.archived_at::text AS archived_at
      FROM public.postes p
      LEFT JOIN public.machines m ON m.id = p.machine_id
      ${postesWhere}
      ORDER BY p.code ASC, p.id ASC
    `
  );

  const postes: PlanningPosteResource[] = postesRes.rows.map((r) => ({
    resource_type: "POSTE",
    id: r.id,
    code: r.code,
    label: r.label,
    machine_id: r.machine_id,
    machine_code: r.machine_code,
    machine_name: r.machine_name,
    is_active: r.is_active,
    archived_at: r.archived_at,
  }));

  return { machines, postes };
}

export async function repoListPlanningEvents(filters: ListPlanningEventsQueryDTO): Promise<Paginated<PlanningEventListItem>> {
  const where: string[] = [];
  const values: unknown[] = [];
  const push = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };

  if (!filters.include_archived) {
    where.push("e.archived_at IS NULL");
    where.push(`(op.revision_id IS NULL OR EXISTS (
      SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'
    ))`);
  }

  const fromP = push(filters.from);
  const toP = push(filters.to);
  where.push(`tstzrange(e.start_ts, e.end_ts, '[)') && tstzrange(${fromP}::timestamptz, ${toP}::timestamptz, '[)')`);
  const eligibleOfIds = await readPlanningEligibleOfIds(pool, filters.of_id ? [filters.of_id] : undefined);
  where.push(`(COALESCE(e.of_id,op.of_id) IS NULL OR COALESCE(e.of_id,op.of_id)=ANY(${push(eligibleOfIds)}::bigint[]))`);

  if (filters.machine_id) where.push(`e.machine_id = ${push(filters.machine_id)}::uuid`);
  if (filters.poste_id) where.push(`e.poste_id = ${push(filters.poste_id)}::uuid`);
  if (typeof filters.of_id === "number") where.push(`COALESCE(e.of_id, op.of_id) = ${push(filters.of_id)}::bigint`);
  if (filters.of_operation_id) where.push(`e.of_operation_id = ${push(filters.of_operation_id)}::uuid`);
  if (filters.kind) where.push(`e.kind = ${push(filters.kind)}::planning_event_kind`);
  if (filters.status) where.push(`e.status = ${push(filters.status)}::planning_event_status`);
  if (filters.priority) where.push(`e.priority = ${push(filters.priority)}::planning_priority`);

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const countRes = await pool.query<{ total: number }>(
    `
      SELECT COUNT(*)::int AS total
      FROM public.planning_events e
      LEFT JOIN public.of_operations op ON op.id = e.of_operation_id
      ${whereSql}
    `,
    values
  );
  const total = countRes.rows[0]?.total ?? 0;

  type Row = {
    id: string;
    kind: PlanningEventListItem["kind"];
    machine_unavailable: boolean;
    status: PlanningEventListItem["status"];
    priority: PlanningEventListItem["priority"];
    of_id: string | null;
    of_operation_id: string | null;
    machine_id: string | null;
    poste_id: string | null;
    operator_id: number | null;
    title: string;
    description: string | null;
    start_ts: string;
    end_ts: string;
    allow_overlap: boolean;
    created_at: string;
    updated_at: string;
    archived_at: string | null;
    of_numero: string | null;
    client_id: string | null;
    client_code: string | null;
    client_company_name: string | null;
    client_color: string | null;
    client_blocked: unknown;
    client_block_reason: string | null;
    piece_code: string | null;
    piece_designation: string | null;
    operation_phase: number | null;
    operation_designation: string | null;
    machine_code: string | null;
    machine_name: string | null;
    poste_code: string | null;
    poste_label: string | null;
    operator_name: string | null;
    operation_started_at: string | null;
    operation_ended_at: string | null;

    production_group_id: string | null;
    production_group_code: string | null;

    of_date_fin_prevue: string | null;
    deadline_ts: string | null;
    stop_reason: string | null;
    blockers: unknown;
  };

  const dataRes = await pool.query<Row>(
    `
      SELECT
        e.id::text AS id,
        e.kind::text AS kind,
        EXISTS (
          SELECT 1 FROM public.production_machine_unavailability u
           WHERE u.planning_event_id=e.id AND u.machine_id=e.machine_id AND u.archived_at IS NULL
        ) AS machine_unavailable,
        CASE
          WHEN e.status='CANCELLED' THEN 'CANCELLED'
          WHEN e.kind = 'OF_OPERATION'::planning_event_kind AND e.of_operation_id IS NOT NULL THEN
            CASE op.status::text
              WHEN 'DONE' THEN 'DONE'
              WHEN 'RUNNING' THEN 'IN_PROGRESS'
              WHEN 'BLOCKED' THEN 'BLOCKED'
              ELSE 'PLANNED'
            END
          ELSE e.status::text
        END AS status,
        e.priority::text AS priority,
        COALESCE(e.of_id, op.of_id)::text AS of_id,
        e.of_operation_id::text AS of_operation_id,
        e.machine_id::text AS machine_id,
        e.poste_id::text AS poste_id,
        e.operator_id::int AS operator_id,
        e.title,
        e.description,
        e.start_ts::text AS start_ts,
        e.end_ts::text AS end_ts,
        e.allow_overlap,
        e.created_at::text AS created_at,
        e.updated_at::text AS updated_at,
        e.archived_at::text AS archived_at,

        o.numero AS of_numero,
        o.client_id::text AS client_id,
        ${CLIENT_CODE_SQL} AS client_code, c.company_name AS client_company_name,
        CASE WHEN to_jsonb(c) ? 'planning_color_hex' THEN to_jsonb(c)->>'planning_color_hex'
             ELSE COALESCE(to_jsonb(c)->>'color_hex', to_jsonb(c)->>'color') END AS client_color,
        c.blocked AS client_blocked,
        c.reason AS client_block_reason,
        pt.code_piece AS piece_code,
        pt.designation AS piece_designation,
        op.phase::int AS operation_phase,
        op.designation AS operation_designation,
        m.code AS machine_code,
        m.name AS machine_name,
        p.code AS poste_code,
        p.label AS poste_label,
        u.username AS operator_name,
        op.started_at::text AS operation_started_at,
        op.ended_at::text AS operation_ended_at,

        o.production_group_id::text AS production_group_id,
        pg.code AS production_group_code,

        o.date_fin_prevue::text AS of_date_fin_prevue,
        to_jsonb(e)->>'deadline_ts' AS deadline_ts,
        to_jsonb(e)->>'stop_reason' AS stop_reason,
        COALESCE(to_jsonb(e)->'blockers', '[]'::jsonb) AS blockers
      FROM public.planning_events e
      LEFT JOIN public.of_operations op ON op.id = e.of_operation_id
      LEFT JOIN public.ordres_fabrication o ON o.id = COALESCE(e.of_id, op.of_id)
      LEFT JOIN public.pieces_techniques pt ON pt.id = o.piece_technique_id
      LEFT JOIN public.clients c ON c.client_id = o.client_id
      LEFT JOIN public.production_group pg ON pg.id = o.production_group_id
      LEFT JOIN public.machines m ON m.id = e.machine_id
      LEFT JOIN public.postes p ON p.id = e.poste_id
      LEFT JOIN public.users u ON u.id = e.operator_id
      ${whereSql}
      ORDER BY e.start_ts ASC, e.id ASC
      LIMIT $${values.length + 1} OFFSET $${values.length + 2}
    `,
    [...values, filters.limit, filters.offset]
  );

  const items: PlanningEventListItem[] = dataRes.rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    ...(row.machine_unavailable ? { machine_unavailable: true } : {}),
    status: row.status,
    priority: row.priority,
    of_id: toNullableInt(row.of_id, "planning_events.of_id"),
    of_operation_id: row.of_operation_id,
    machine_id: row.machine_id,
    poste_id: row.poste_id,
    operator_id: row.operator_id,
    title: row.title,
    description: row.description,
    start_ts: row.start_ts,
    end_ts: row.end_ts,
    allow_overlap: row.allow_overlap,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at,
    of_numero: row.of_numero,
    client_id: row.client_id,
    client_code: row.client_code,
    client_company_name: null,
    client_color: resolvePlanningClientColor(row.client_id, row.client_company_name, row.client_color),
    client_blocked: toNullableBoolean(row.client_blocked),
    client_block_reason: row.client_block_reason,
    piece_code: row.piece_code,
    piece_designation: row.piece_designation,
    operation_phase: row.operation_phase,
    operation_designation: row.operation_designation,
    machine_code: row.machine_code,
    machine_name: row.machine_name,
    poste_code: row.poste_code,
    poste_label: row.poste_label,
    operator_name: row.operator_name,
    operation_started_at: row.operation_started_at,
    operation_ended_at: row.operation_ended_at,

    production_group_id: row.production_group_id,
    production_group_code: row.production_group_code,

    of_date_fin_prevue: row.of_date_fin_prevue,
    deadline_ts: row.deadline_ts,
    stop_reason: row.stop_reason,
    blockers: toStringArray(row.blockers),
  }));

  return { items, total };
}

export async function repoListOfOperationsForAutoplan(params: {
  of_ids: number[];
  include_done?: boolean;
}): Promise<
  Array<{
    of_id: number;
    of_numero: string;
    of_priority: PlanningEventListItem["priority"] | null;
    of_operation_id: string;
    phase: number;
    designation: string;
    planned_duration_minutes: number | null;
    status: string;
    machine_id: string | null;
    poste_id: string | null;
  }>
> {
  const includeDone = params.include_done === true;

  type Row = {
    of_id: string;
    of_numero: string;
    of_priority: string | null;
    of_operation_id: string;
    phase: number;
    designation: string;
    planned_duration_minutes: number | string | null;
    status: string;
    machine_id: string | null;
    poste_id: string | null;
  };

  const res = await pool.query<Row>(
    `
      SELECT
        o.id::text AS of_id,
        o.numero AS of_numero,
        o.priority::text AS of_priority,
        op.id::text AS of_operation_id,
        op.phase::int AS phase,
        op.designation,
        -- Unit times remain frozen on the OF in decimal hours.  The scheduling
        -- charge is recomputed from those snapshots and the launched quantity,
        -- then converted once to minutes (30 min + 12 min x 2 = 54 min).
        ${PLANNED_OPERATION_DURATION_MINUTES_SQL} AS planned_duration_minutes,
        op.status::text AS status,
        op.machine_id::text AS machine_id,
        op.poste_id::text AS poste_id
      FROM public.ordres_fabrication o
      JOIN public.of_operations op ON op.of_id = o.id
      WHERE o.id = ANY($1::bigint[])
        AND NOT EXISTS(SELECT 1 FROM public.production_consolidation_allocations coverage WHERE coverage.source_of_id=o.id AND coverage.state='ACTIVE')
        ${includeDone ? "" : "AND op.status::text <> 'DONE'"}
      ORDER BY o.id ASC, op.phase ASC, op.id ASC
    `,
    [params.of_ids]
  );

  const prioritySet = new Set(["LOW", "NORMAL", "HIGH", "CRITICAL"]);
  return res.rows.map((r) => {
    const raw = r.planned_duration_minutes;
    const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    const ofPriority = typeof r.of_priority === "string" && prioritySet.has(r.of_priority) ? (r.of_priority as PlanningEventListItem["priority"]) : null;

    return {
      of_id: toInt(r.of_id, "of_operations.of_id"),
      of_numero: r.of_numero,
      of_priority: ofPriority,
      of_operation_id: r.of_operation_id,
      phase: r.phase,
      designation: r.designation,
      planned_duration_minutes: Number.isFinite(n) ? n : null,
      status: r.status,
      machine_id: r.machine_id,
      poste_id: r.poste_id,
    };
  });
}

export async function repoGetActivePlanningEventForOfOperation(opId: string): Promise<{
  id: string;
  start_ts: string;
  end_ts: string;
} | null> {
  const res = await pool.query<{ id: string; start_ts: string; end_ts: string }>(
    `
      SELECT
        e.id::text AS id,
        e.start_ts::text AS start_ts,
        e.end_ts::text AS end_ts
      FROM public.planning_events e
      WHERE e.of_operation_id = $1::uuid
        AND e.archived_at IS NULL
        AND e.status::text <> 'CANCELLED'
      ORDER BY e.end_ts DESC, e.id ASC
      LIMIT 1
    `,
    [opId]
  );

  return res.rows[0] ?? null;
}

export async function repoGetPlanningEventDetail(id: string): Promise<PlanningEventDetail | null> {
  const event = await selectPlanningEventListItemById(pool, id);
  if (!event) return null;

  type CommentRow = {
    id: string;
    event_id: string;
    body: string;
    created_by: number | null;
    created_by_username: string | null;
    created_at: string;
  };

  const commentsRes = await pool.query<CommentRow>(
    `
      SELECT
        c.id::text AS id,
        c.event_id::text AS event_id,
        c.body,
        c.created_by,
        u.username AS created_by_username,
        c.created_at::text AS created_at
      FROM public.planning_event_comments c
      LEFT JOIN public.users u ON u.id = c.created_by
      WHERE c.event_id = $1::uuid
      ORDER BY c.created_at ASC, c.id ASC
    `,
    [id]
  );

  const comments: PlanningEventComment[] = commentsRes.rows.map((r) => ({
    id: r.id,
    event_id: r.event_id,
    body: r.body,
    created_by: r.created_by,
    created_by_username: r.created_by_username,
    created_at: r.created_at,
  }));

  type DocRow = {
    document_id: string;
    document_name: string;
    type: string | null;
  };

  const docsRes = await pool.query<DocRow>(
    `
      SELECT
        ped.document_id::text AS document_id,
        dc.document_name,
        dc.type
      FROM public.planning_event_documents ped
      JOIN public.documents_clients dc ON dc.id = ped.document_id
      WHERE ped.event_id = $1::uuid
      ORDER BY dc.document_name ASC, ped.document_id ASC
    `,
    [id]
  );

  const documents: PlanningEventDocument[] = docsRes.rows.map((r) => ({
    document_id: r.document_id,
    document_name: r.document_name,
    type: r.type,
  }));

  return { event, comments, documents };
}

export async function repoCreatePlanningEvent(params: {
  body: CreatePlanningEventBodyDTO;
  audit: AuditContext;
}): Promise<PlanningEventListItem> {
  const client = await pool.connect();
  try {
    const eventId = await withRealtimeOutboxTransaction(client, async () => {
      const b = params.body;

    await guardIndividualPlanning(client,b.of_operation_id)
    const op = b.of_operation_id ? await selectOfOperationDefaults(client, b.of_operation_id) : null;
    if (b.of_operation_id && !op) {
      throw new HttpError(404, "OF_OPERATION_NOT_FOUND", "OF operation not found");
    }
    if (b.of_operation_id) {
      await ensurePlanningOperationTransitionAllowed({
        tx: client,
        of_operation_id: b.of_operation_id,
        target_status: b.status,
      });
    }

    const finalOfId = typeof b.of_id === "number" ? b.of_id : op?.of_id ?? null;
    if (typeof b.of_id === "number" && op && op.of_id !== b.of_id) {
      throw new HttpError(400, "OF_OPERATION_MISMATCH", "Operation does not belong to the provided OF");
    }

    if (typeof finalOfId === "number") {
      const lock = await client.query<{ ar_sent_at: string | null }>(
        `
          SELECT cc.ar_sent_at::text AS ar_sent_at
          FROM public.ordres_fabrication o
          LEFT JOIN public.commande_client cc ON cc.id = o.commande_id
          WHERE o.id = $1::bigint
          LIMIT 1
        `,
        [finalOfId]
      );
      const lockedAfterAr = Boolean(lock.rows[0]?.ar_sent_at);
      if (lockedAfterAr) {
        throw new HttpError(409, "PLANNING_LOCKED_AFTER_AR", "Planning is locked after AR has been sent");
      }
    }

    const title = b.title ?? deriveTitleFromOperation(op);
    const resource = resolveResource({ machine_id: b.machine_id ?? null, poste_id: b.poste_id ?? null, op });

    await assertResourceSchedulable(client, resource);
    await assertOperationResourceCompatible({
      tx: client,
      of_operation_id: b.of_operation_id ?? null,
      resource,
    });

    if (b.allow_overlap && !roleCanForcePlanningOverlap(params.audit.role)) {
      throw new HttpError(403, "PLANNING_FORCE_OVERLAP_FORBIDDEN", "Only admin or responsable atelier can force overlaps");
    }

    const conflicts = await selectPlanningEventConflicts(client, {
      start_ts: b.start_ts,
      end_ts: b.end_ts,
      machine_id: resource.machine_id,
      poste_id: resource.poste_id,
    });
    if (conflicts.length && !b.allow_overlap) {
      throw new HttpError(409, "PLANNING_CONFLICT", "Resource has conflicting events", {
        conflicts,
      });
    }

    const eventId = crypto.randomUUID();

    await client.query(
      `
        INSERT INTO public.planning_events (
          id,
          kind,
          status,
          priority,
          of_id,
          of_operation_id,
          machine_id,
          poste_id,
          operator_id,
          title,
          description,
          start_ts,
          end_ts,
          allow_overlap,
          created_by,
          updated_by
        )
        VALUES (
          $1,
          $2::planning_event_kind,
          $3::planning_event_status,
          $4::planning_priority,
          $5::bigint,
          $6::uuid,
          $7::uuid,
          $8::uuid,
          $9::int,
          $10,
          $11,
          $12::timestamptz,
          $13::timestamptz,
          $14,
          $15,
          $16
        )
      `,
      [
        eventId,
        b.kind,
        b.status,
        b.priority,
        finalOfId,
        b.of_operation_id ?? null,
        resource.machine_id,
        resource.poste_id,
        b.operator_id ?? null,
        title,
        b.description ?? null,
        b.start_ts,
        b.end_ts,
        b.allow_overlap,
        params.audit.user_id,
        params.audit.user_id,
      ]
    );

    let synchronizedOfId = finalOfId;
    let notifications: AppNotification[] = [];
    if (b.of_operation_id) {
      await syncPlanningCoordinates({ tx: client, of_operation_id: b.of_operation_id, of_id: finalOfId });
      const sync = await syncLinkedOfOperationFromPlanning({
        tx: client,
        of_operation_id: b.of_operation_id,
        user_id: params.audit.user_id,
        user_role: params.audit.role,
      });
      synchronizedOfId = sync.of_id ?? synchronizedOfId;
      notifications = sync.notifications;
    } else if (typeof synchronizedOfId === "number") {
      notifications = await maybePromoteOfAndCommandeAfterPlanning({
        tx: client,
        of_id: synchronizedOfId,
        user_id: params.audit.user_id,
        user_role: params.audit.role,
      });
    }

    const commandeId = typeof synchronizedOfId === "number" ? await loadCommandeIdForOf(client, synchronizedOfId) : null;

    const realtimeAudit = await insertAuditLog(client, params.audit, {
      action: "planning.events.create",
      entity_type: "planning_events",
      entity_id: eventId,
      details: {
        kind: b.kind,
        status: b.status,
        priority: b.priority,
        of_id: finalOfId,
        of_operation_id: b.of_operation_id ?? null,
        machine_id: resource.machine_id,
        poste_id: resource.poste_id,
        operator_id: b.operator_id ?? null,
        start_ts: b.start_ts,
        end_ts: b.end_ts,
        allow_overlap: b.allow_overlap,
        force_overlap: b.allow_overlap && conflicts.length > 0,
        conflicts: b.allow_overlap && conflicts.length > 0 ? conflicts : undefined,
      },
    });
    if (!realtimeAudit?.id) throw new Error("PLANNING_AUDIT_INSERT_FAILED");
    for (const notification of notifications) {
      await enqueueAppNotificationCreated(client, notification.user_id, notification, {
        deduplicationKey: `notification:${notification.id}`,
      });
    }
    await enqueuePlanningRealtime(client, {
      event_id: eventId,
      of_id: synchronizedOfId,
      commande_id: commandeId,
      action: b.status === "DONE" || b.status === "BLOCKED" ? "status_changed" : "created",
      mutation_key: realtimeAudit.id,
    });
      return eventId;
    });

    const out = await selectPlanningEventListItemById(pool, eventId);
    if (!out) throw new Error("Failed to reload created planning event");
    return out;
  } catch (err) {
    if (isPgExclusionViolation(err)) {
      throw new HttpError(409, "PLANNING_CONFLICT", "Resource has conflicting events");
    }
    throw err;
  }
}

export async function repoPatchPlanningEvent(params: {
  id: string;
  patch: PatchPlanningEventBodyDTO;
  audit: AuditContext;
}): Promise<PlanningEventListItem | null> {
  const client = await pool.connect();
  try {
    const changed = await withRealtimeOutboxTransaction(client, async () => {
      const beforeRes = await client.query<{
      id: string;
      kind: PlanningEventListItem["kind"];
      status: PlanningEventListItem["status"];
      priority: PlanningEventListItem["priority"];
      of_id: string | null;
      of_operation_id: string | null;
      machine_id: string | null;
      poste_id: string | null;
      operator_id: number | null;
      title: string;
      description: string | null;
      start_ts: string;
      end_ts: string;
      allow_overlap: boolean;
      archived_at: string | null;
      updated_at: string;
    }>(
      `
        SELECT
          id::text AS id,
          kind::text AS kind,
          status::text AS status,
          priority::text AS priority,
          of_id::text AS of_id,
          of_operation_id::text AS of_operation_id,
          machine_id::text AS machine_id,
          poste_id::text AS poste_id,
          operator_id::int AS operator_id,
          title,
          description,
          start_ts::text AS start_ts,
          end_ts::text AS end_ts,
          allow_overlap,
          archived_at::text AS archived_at,
          updated_at::text AS updated_at
        FROM public.planning_events
        WHERE id = $1::uuid
        FOR UPDATE
      `,
      [params.id]
    );

    const before = beforeRes.rows[0];
    if (!before) {
      return false;
    }
    if (before.archived_at) {
      throw new HttpError(409, "PLANNING_EVENT_ARCHIVED", "Archived event cannot be edited");
    }

    const p = params.patch;

    await guardIndividualPlanning(client,before.of_operation_id,p.of_operation_id)
    const op = p.of_operation_id ? await selectOfOperationDefaults(client, p.of_operation_id) : null;
    if (p.of_operation_id && !op) {
      throw new HttpError(404, "OF_OPERATION_NOT_FOUND", "OF operation not found");
    }

    const nextOfId = p.of_id !== undefined ? p.of_id : toNullableInt(before.of_id, "planning_events.of_id");
    const nextOfOperationId = p.of_operation_id !== undefined ? p.of_operation_id : before.of_operation_id;
    const nextStatus = p.status !== undefined ? p.status : before.status;

    if (typeof nextOfId === "number" && op && op.of_id !== nextOfId) {
      throw new HttpError(400, "OF_OPERATION_MISMATCH", "Operation does not belong to the provided OF");
    }
    if (nextOfOperationId) {
      await ensurePlanningOperationTransitionAllowed({
        tx: client,
        of_operation_id: nextOfOperationId,
        target_status: nextStatus,
      });
    }

    let lockOfId: number | null = typeof nextOfId === "number" ? nextOfId : op?.of_id ?? null;
    if (lockOfId === null && nextOfOperationId) {
      const opForLock = await selectOfOperationDefaults(client, nextOfOperationId);
      lockOfId = opForLock?.of_id ?? null;
    }

    if (typeof lockOfId === "number") {
      const lock = await client.query<{ ar_sent_at: string | null }>(
        `
          SELECT cc.ar_sent_at::text AS ar_sent_at
          FROM public.ordres_fabrication o
          LEFT JOIN public.commande_client cc ON cc.id = o.commande_id
          WHERE o.id = $1::bigint
          LIMIT 1
        `,
        [lockOfId]
      );
      const lockedAfterAr = Boolean(lock.rows[0]?.ar_sent_at);
      if (lockedAfterAr) {
        throw new HttpError(409, "PLANNING_LOCKED_AFTER_AR", "Planning is locked after AR has been sent");
      }
    }

    const nextStart = p.start_ts !== undefined ? p.start_ts : before.start_ts;
    const nextEnd = p.end_ts !== undefined ? p.end_ts : before.end_ts;

    const resource = resolveResource({
      machine_id: p.machine_id !== undefined ? p.machine_id : before.machine_id,
      poste_id: p.poste_id !== undefined ? p.poste_id : before.poste_id,
      op,
    });

    const touchesSchedule =
      p.machine_id !== undefined ||
      p.poste_id !== undefined ||
      p.start_ts !== undefined ||
      p.end_ts !== undefined ||
      p.of_operation_id !== undefined;
    if (touchesSchedule) {
      await assertResourceSchedulable(client, resource);
      await assertOperationResourceCompatible({
        tx: client,
        of_operation_id: nextOfOperationId,
        resource,
      });
    }

    const nextAllowOverlap = p.allow_overlap !== undefined ? p.allow_overlap : before.allow_overlap;
    if (nextAllowOverlap && !roleCanForcePlanningOverlap(params.audit.role)) {
      throw new HttpError(403, "PLANNING_FORCE_OVERLAP_FORBIDDEN", "Only admin or responsable atelier can force overlaps");
    }

    const conflicts = await selectPlanningEventConflicts(client, {
      start_ts: nextStart,
      end_ts: nextEnd,
      machine_id: resource.machine_id,
      poste_id: resource.poste_id,
      exclude_id: params.id,
    });
    if (conflicts.length && !nextAllowOverlap) {
      throw new HttpError(409, "PLANNING_CONFLICT", "Resource has conflicting events", {
        conflicts,
      });
    }

    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };

    const idP = push(params.id);
    let whereSql = `id = ${idP}::uuid`;
    if (p.expected_updated_at) {
      whereSql += ` AND updated_at = ${push(p.expected_updated_at)}::timestamptz`;
    }

    if (p.kind !== undefined) sets.push(`kind = ${push(p.kind)}::planning_event_kind`);
    if (p.status !== undefined) sets.push(`status = ${push(p.status)}::planning_event_status`);
    if (p.priority !== undefined) sets.push(`priority = ${push(p.priority)}::planning_priority`);
    if (p.of_id !== undefined) sets.push(`of_id = ${push(nextOfId)}::bigint`);
    if (p.of_operation_id !== undefined) sets.push(`of_operation_id = ${push(nextOfOperationId)}::uuid`);
    if (p.machine_id !== undefined || p.poste_id !== undefined) {
      sets.push(`machine_id = ${push(resource.machine_id)}::uuid`);
      sets.push(`poste_id = ${push(resource.poste_id)}::uuid`);
    }
    if (p.operator_id !== undefined) sets.push(`operator_id = ${push(p.operator_id ?? null)}::int`);
    if (p.title !== undefined) sets.push(`title = ${push(p.title)}`);
    if (p.description !== undefined) sets.push(`description = ${push(p.description ?? null)}`);
    if (p.start_ts !== undefined) sets.push(`start_ts = ${push(nextStart)}::timestamptz`);
    if (p.end_ts !== undefined) sets.push(`end_ts = ${push(nextEnd)}::timestamptz`);
    if (p.allow_overlap !== undefined) sets.push(`allow_overlap = ${push(nextAllowOverlap)}`);

    sets.push(`updated_by = ${push(params.audit.user_id)}`);
    sets.push(`updated_at = now()`);

    const upd = await client.query<{ id: string }>(
      `
        UPDATE public.planning_events
        SET ${sets.join(", ")}
        WHERE ${whereSql}
        RETURNING id::text AS id
      `,
      values
    );

    const updated = upd.rows[0];
    if (!updated) {
      throw new HttpError(409, "PLANNING_STALE", "Event has been modified by another user", {
        event_id: params.id,
        expected_updated_at: p.expected_updated_at ?? null,
        current_updated_at: before.updated_at,
      });
    }

    const beforeDurationMinutes = durationMinutes(before.start_ts, before.end_ts);
    const nextDurationMinutes = durationMinutes(nextStart, nextEnd);
    const changes = {
      machine_id: before.machine_id !== resource.machine_id ? { from: before.machine_id, to: resource.machine_id } : undefined,
      poste_id: before.poste_id !== resource.poste_id ? { from: before.poste_id, to: resource.poste_id } : undefined,
      start_ts: before.start_ts !== nextStart ? { from: before.start_ts, to: nextStart } : undefined,
      end_ts: before.end_ts !== nextEnd ? { from: before.end_ts, to: nextEnd } : undefined,
      duration_minutes:
        beforeDurationMinutes !== nextDurationMinutes
          ? { from: beforeDurationMinutes, to: nextDurationMinutes }
          : undefined,
      allow_overlap: before.allow_overlap !== nextAllowOverlap ? { from: before.allow_overlap, to: nextAllowOverlap } : undefined,
    };

    const realtimeAudit = await insertAuditLog(client, params.audit, {
      action: "planning.events.update",
      entity_type: "planning_events",
      entity_id: params.id,
      details: {
        patch: p,
        before: {
          of_id: toNullableInt(before.of_id, "planning_events.of_id"),
          of_operation_id: before.of_operation_id,
          machine_id: before.machine_id,
          poste_id: before.poste_id,
          operator_id: before.operator_id,
          start_ts: before.start_ts,
          end_ts: before.end_ts,
          duration_minutes: beforeDurationMinutes,
          allow_overlap: before.allow_overlap,
        },
        next: {
          of_id: nextOfId,
          of_operation_id: nextOfOperationId,
          machine_id: resource.machine_id,
          poste_id: resource.poste_id,
          operator_id: p.operator_id !== undefined ? p.operator_id : before.operator_id,
          start_ts: nextStart,
          end_ts: nextEnd,
          duration_minutes: nextDurationMinutes,
          allow_overlap: nextAllowOverlap,
          force_overlap: nextAllowOverlap && conflicts.length > 0,
          conflicts: nextAllowOverlap && conflicts.length > 0 ? conflicts : undefined,
        },
        changes,
      },
    });

    let synchronizedOfId = nextOfId;
    let notifications: AppNotification[] = [];
    if (before.of_operation_id && before.of_operation_id !== nextOfOperationId) {
      await syncPlanningCoordinates({
        tx: client,
        of_operation_id: before.of_operation_id,
        of_id: toNullableInt(before.of_id, "planning_events.of_id"),
      });
      const previousSync = await syncLinkedOfOperationFromPlanning({
        tx: client,
        of_operation_id: before.of_operation_id,
        user_id: params.audit.user_id,
        user_role: params.audit.role,
      });
      synchronizedOfId = previousSync.of_id ?? synchronizedOfId;
    }

    if (nextOfOperationId) {
      await syncPlanningCoordinates({ tx: client, of_operation_id: nextOfOperationId, of_id: nextOfId });
      const sync = await syncLinkedOfOperationFromPlanning({
        tx: client,
        of_operation_id: nextOfOperationId,
        user_id: params.audit.user_id,
        user_role: params.audit.role,
      });
      synchronizedOfId = sync.of_id ?? synchronizedOfId;
      notifications = sync.notifications;
    } else if (typeof synchronizedOfId === "number") {
      notifications = await maybePromoteOfAndCommandeAfterPlanning({
        tx: client,
        of_id: synchronizedOfId,
        user_id: params.audit.user_id,
        user_role: params.audit.role,
      });
    }

    const commandeId = typeof synchronizedOfId === "number" ? await loadCommandeIdForOf(client, synchronizedOfId) : null;

    if (!realtimeAudit?.id) throw new Error("PLANNING_AUDIT_INSERT_FAILED");
    for (const notification of notifications) {
      await enqueueAppNotificationCreated(client, notification.user_id, notification, {
        deduplicationKey: `notification:${notification.id}`,
      });
    }
    await enqueuePlanningRealtime(client, {
      event_id: params.id,
      of_id: synchronizedOfId,
      commande_id: commandeId,
      action: p.status !== undefined ? "status_changed" : "updated",
      mutation_key: realtimeAudit.id,
    });
      return true;
    });
    if (!changed) return null;

    const out = await selectPlanningEventListItemById(pool, params.id);
    if (!out) throw new Error("Failed to reload patched planning event");
    return out;
  } catch (err) {
    if (isPgExclusionViolation(err)) {
      throw new HttpError(409, "PLANNING_CONFLICT", "Resource has conflicting events");
    }
    throw err;
  }
}

export async function repoArchivePlanningEvent(params: { id: string; audit: AuditContext; tx?: PoolClient }): Promise<boolean | null> {
  const archive = async (client: PoolClient) => {
    const beforeRes = await client.query<{ id: string; archived_at: string | null; of_id: string | null; of_operation_id: string | null }>(
      `
        SELECT
          id::text AS id,
          archived_at::text AS archived_at,
          of_id::text AS of_id,
          of_operation_id::text AS of_operation_id
        FROM public.planning_events
        WHERE id = $1::uuid
        FOR UPDATE
      `,
      [params.id]
    );
    const before = beforeRes.rows[0];
    if (!before) {
      return null;
    }
    if (before.archived_at) {
      return false;
    }
    if(!params.tx) await guardIndividualPlanning(client,before.of_operation_id)
    if (before.of_operation_id) {
      await ensurePlanningOperationTransitionAllowed({
        tx: client,
        of_operation_id: before.of_operation_id,
        target_status: "CANCELLED",
      });
    }

    let lockOfId = toNullableInt(before.of_id, "planning_events.of_id");
    if (lockOfId === null && before.of_operation_id) {
      const opForLock = await selectOfOperationDefaults(client, before.of_operation_id);
      lockOfId = opForLock?.of_id ?? null;
    }

    if (typeof lockOfId === "number") {
      const lock = await client.query<{ ar_sent_at: string | null }>(
        `
          SELECT cc.ar_sent_at::text AS ar_sent_at
          FROM public.ordres_fabrication o
          LEFT JOIN public.commande_client cc ON cc.id = o.commande_id
          WHERE o.id = $1::bigint
          LIMIT 1
        `,
        [lockOfId]
      );
      const lockedAfterAr = Boolean(lock.rows[0]?.ar_sent_at);
      if (lockedAfterAr) {
        throw new HttpError(409, "PLANNING_LOCKED_AFTER_AR", "Planning is locked after AR has been sent");
      }
    }

    await client.query(
      `
        UPDATE public.planning_events
        SET
          archived_at = now(),
          archived_by = $2,
          status = 'CANCELLED'::planning_event_status,
          updated_at = now(),
          updated_by = $2
        WHERE id = $1::uuid
      `,
      [params.id, params.audit.user_id]
    );

    const realtimeAudit = await insertAuditLog(client, params.audit, {
      action: "planning.events.archive",
      entity_type: "planning_events",
      entity_id: params.id,
      details: null,
    });
    if (!realtimeAudit?.id) throw new Error("PLANNING_AUDIT_INSERT_FAILED");

    let synchronizedOfId = toNullableInt(before.of_id, "planning_events.of_id");
    let notifications: AppNotification[] = [];
    if (before.of_operation_id) {
      await syncPlanningCoordinates({
        tx: client,
        of_operation_id: before.of_operation_id,
        of_id: lockOfId,
      });
      const sync = await syncLinkedOfOperationFromPlanning({
        tx: client,
        of_operation_id: before.of_operation_id,
        user_id: params.audit.user_id,
        user_role: params.audit.role,
        // Removing a slot must never advance the OF or its commercial workflow.
        promoteOf: false,
      });
      synchronizedOfId = sync.of_id ?? synchronizedOfId;
      notifications = sync.notifications;
    }

    const commandeId = typeof synchronizedOfId === "number" ? await loadCommandeIdForOf(client, synchronizedOfId) : null;

    for (const notification of notifications) {
      await enqueueAppNotificationCreated(client, notification.user_id, notification, {
        deduplicationKey: `notification:${notification.id}`,
      });
    }
    await enqueuePlanningRealtime(client, {
      event_id: params.id,
      of_id: synchronizedOfId,
      commande_id: commandeId,
      action: "deleted",
      mutation_key: realtimeAudit.id,
    });
    return true;
  };
  return params.tx ? archive(params.tx) : withRealtimeOutboxTransaction(await pool.connect(), archive);
}

export async function repoRestorePlanningEvent(params: {
  id: string;
  audit: AuditContext;
}): Promise<PlanningEventListItem | false | null> {
  const client = await pool.connect();
  try {
    const changed = await withRealtimeOutboxTransaction(client, async () => {
      const beforeRes = await client.query<{
      id: string;
      archived_at: string | null;
      of_id: string | null;
      of_operation_id: string | null;
      machine_id: string | null;
      poste_id: string | null;
      start_ts: string;
      end_ts: string;
      allow_overlap: boolean;
    }>(
      `
        SELECT
          id::text AS id,
          archived_at::text AS archived_at,
          of_id::text AS of_id,
          of_operation_id::text AS of_operation_id,
          machine_id::text AS machine_id,
          poste_id::text AS poste_id,
          start_ts::text AS start_ts,
          end_ts::text AS end_ts,
          allow_overlap
        FROM public.planning_events
        WHERE id = $1::uuid
        FOR UPDATE
      `,
      [params.id]
    );

    const before = beforeRes.rows[0];
    if (!before) {
      return null;
    }
    if (!before.archived_at) {
      return false;
    }

    await guardIndividualPlanning(client,before.of_operation_id)
    if (before.of_operation_id) {
      await ensurePlanningOperationTransitionAllowed({
        tx: client,
        of_operation_id: before.of_operation_id,
        target_status: "PLANNED",
      });
    }

    let synchronizedOfId = toNullableInt(before.of_id, "planning_events.of_id");
    if (synchronizedOfId === null && before.of_operation_id) {
      const op = await selectOfOperationDefaults(client, before.of_operation_id);
      synchronizedOfId = op?.of_id ?? null;
    }

    if (typeof synchronizedOfId === "number") {
      const lock = await client.query<{ ar_sent_at: string | null }>(
        `
          SELECT cc.ar_sent_at::text AS ar_sent_at
          FROM public.ordres_fabrication o
          LEFT JOIN public.commande_client cc ON cc.id = o.commande_id
          WHERE o.id = $1::bigint
          LIMIT 1
        `,
        [synchronizedOfId]
      );
      if (lock.rows[0]?.ar_sent_at) {
        throw new HttpError(409, "PLANNING_LOCKED_AFTER_AR", "Planning is locked after AR has been sent");
      }
    }

    const resource = { machine_id: before.machine_id, poste_id: before.poste_id };
    await assertResourceSchedulable(client, resource);
    await assertOperationResourceCompatible({
      tx: client,
      of_operation_id: before.of_operation_id,
      resource,
    });

    const conflicts = await selectPlanningEventConflicts(client, {
      start_ts: before.start_ts,
      end_ts: before.end_ts,
      machine_id: before.machine_id,
      poste_id: before.poste_id,
      exclude_id: params.id,
    });
    if (conflicts.length && !before.allow_overlap) {
      throw new HttpError(409, "PLANNING_CONFLICT", "Resource has conflicting events", { conflicts });
    }

    await client.query(
      `
        UPDATE public.planning_events
        SET
          archived_at = NULL,
          archived_by = NULL,
          status = 'PLANNED'::planning_event_status,
          updated_at = now(),
          updated_by = $2
        WHERE id = $1::uuid
      `,
      [params.id, params.audit.user_id]
    );

    const realtimeAudit = await insertAuditLog(client, params.audit, {
      action: "planning.events.restore",
      entity_type: "planning_events",
      entity_id: params.id,
      details: { restored_status: "PLANNED", archived_at: before.archived_at },
    });
    if (!realtimeAudit?.id) throw new Error("PLANNING_AUDIT_INSERT_FAILED");

    let notifications: AppNotification[] = [];
    if (before.of_operation_id) {
      await syncPlanningCoordinates({
        tx: client,
        of_operation_id: before.of_operation_id,
        of_id: synchronizedOfId,
      });
      const sync = await syncLinkedOfOperationFromPlanning({
        tx: client,
        of_operation_id: before.of_operation_id,
        user_id: params.audit.user_id,
        user_role: params.audit.role,
      });
      synchronizedOfId = sync.of_id ?? synchronizedOfId;
      notifications = sync.notifications;
    }

    const commandeId =
      typeof synchronizedOfId === "number" ? await loadCommandeIdForOf(client, synchronizedOfId) : null;

    for (const notification of notifications) {
      await enqueueAppNotificationCreated(client, notification.user_id, notification, {
        deduplicationKey: `notification:${notification.id}`,
      });
    }
    await enqueuePlanningRealtime(client, {
      event_id: params.id,
      of_id: synchronizedOfId,
      commande_id: commandeId,
      action: "updated",
      mutation_key: realtimeAudit.id,
    });
      return true as const;
    });
    if (changed !== true) return changed;

    const out = await selectPlanningEventListItemById(pool, params.id);
    if (!out) throw new Error("Failed to reload restored planning event");
    return out;
  } catch (err) {
    if (isPgExclusionViolation(err)) {
      throw new HttpError(409, "PLANNING_CONFLICT", "Resource has conflicting events");
    }
    throw err;
  }
}

export async function repoCreatePlanningEventComment(params: {
  event_id: string;
  body: CreatePlanningEventCommentBodyDTO;
  audit: AuditContext;
}): Promise<PlanningEventComment> {
  const client = await pool.connect();
  return withRealtimeOutboxTransaction(client, async () => {
    const exists = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM public.planning_events WHERE id = $1::uuid AND archived_at IS NULL LIMIT 1`,
      [params.event_id]
    );
    if (!exists.rows[0]) {
      throw new HttpError(404, "PLANNING_EVENT_NOT_FOUND", "Event not found");
    }

    const commentId = crypto.randomUUID();
    const ins = await client.query<{
      id: string;
      event_id: string;
      body: string;
      created_by: number | null;
      created_at: string;
      username: string | null;
    }>(
      `
        INSERT INTO public.planning_event_comments (id, event_id, body, created_by)
        VALUES ($1, $2::uuid, $3, $4)
        RETURNING
          id::text AS id,
          event_id::text AS event_id,
          body,
          created_by,
          created_at::text AS created_at,
          (SELECT u.username FROM public.users u WHERE u.id = $4) AS username
      `,
      [commentId, params.event_id, params.body.body, params.audit.user_id]
    );

    const row = ins.rows[0];
    if (!row) throw new Error("Failed to create comment");

    await insertAuditLog(client, params.audit, {
      action: "planning.events.comment.create",
      entity_type: "planning_events",
      entity_id: params.event_id,
      details: { comment_id: commentId },
    });

    return {
      id: row.id,
      event_id: row.event_id,
      body: row.body,
      created_by: row.created_by,
      created_by_username: row.username,
      created_at: row.created_at,
    };
  });
}

async function insertPlanningEventDocuments(tx: PoolClient, params: {
  event_id: string;
  documents: UploadedDocument[];
  user_id: number;
}): Promise<Array<{ id: string; key: string; absolutePath: string }>> {
  const expected: Array<{ id: string; key: string; absolutePath: string }> = [];
  if (!params.documents.length) return expected;

  for (const doc of params.documents) {
    const documentId = crypto.randomUUID();
    const isPdf = doc.originalname.toLowerCase().endsWith(".pdf") || doc.mimetype.toLowerCase().includes("pdf");
    const docType = isPdf ? "PDF" : doc.mimetype;

    const extCandidate = path.extname(doc.originalname).toLowerCase();
    const safeExt = /^\.[a-z0-9]+$/.test(extCandidate) && extCandidate.length <= 10 ? extCandidate : "";

    const uploadDir = ensureDocumentStoragePath();
    const finalPath = path.join(uploadDir, `${documentId}${safeExt}`);

    await transferSecureUploadToDestination(doc, finalPath);

    await tx.query(
      `INSERT INTO public.documents_clients (id, document_name, type) VALUES ($1, $2, $3)`,
      [documentId, doc.originalname, docType]
    );

    await tx.query(
      `
        INSERT INTO public.planning_event_documents (event_id, document_id, type, created_by)
        VALUES ($1::uuid, $2::uuid, $3, $4)
      `,
      [params.event_id, documentId, isPdf ? "PDF" : null, params.user_id]
    );
    expected.push({
      id: documentId,
      key: `${params.event_id}|${documentId}|${doc.originalname}|${docType}`,
      absolutePath: finalPath,
    });
  }
  return expected;
}

export async function repoUploadPlanningEventDocuments(params: {
  event_id: string;
  documents: UploadedDocument[];
  audit: AuditContext;
}): Promise<PlanningEventDocument[]> {
  const client = await pool.connect();
  let expected: Array<{ id: string; key: string; absolutePath: string }> = [];
  return withUploadTransaction({
    client,
    files: params.documents,
    context: "planning.events.documents.upload",
    work: async () => {

    const exists = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM public.planning_events WHERE id = $1::uuid AND archived_at IS NULL LIMIT 1`,
      [params.event_id]
    );
    if (!exists.rows[0]) {
      throw new HttpError(404, "PLANNING_EVENT_NOT_FOUND", "Event not found");
    }

    expected = await insertPlanningEventDocuments(client, {
      event_id: params.event_id,
      documents: params.documents,
      user_id: params.audit.user_id,
    });

    await insertAuditLog(client, params.audit, {
      action: "planning.events.documents.upload",
      entity_type: "planning_events",
      entity_id: params.event_id,
      details: { count: params.documents.length },
    });

    const docsRes = await client.query<{ document_id: string; document_name: string; type: string | null }>(
      `
        SELECT
          ped.document_id::text AS document_id,
          dc.document_name,
          dc.type
        FROM public.planning_event_documents ped
        JOIN public.documents_clients dc ON dc.id = ped.document_id
        WHERE ped.event_id = $1::uuid
        ORDER BY dc.document_name ASC, ped.document_id ASC
      `,
      [params.event_id]
    );

    return docsRes.rows.map((r) => ({
      document_id: r.document_id,
      document_name: r.document_name,
      type: r.type,
    }));
    },
    reconcile: async () => {
      if (expected.length === 0) return "committed";
      const { rows } = await pool.query<{ event_id: string | null; document_id: string; document_name: string; type: string | null }>(
        `SELECT ped.event_id::text AS event_id, dc.id::text AS document_id, dc.document_name, dc.type
           FROM public.documents_clients dc
           LEFT JOIN public.planning_event_documents ped
             ON ped.document_id = dc.id AND ped.event_id = $1::uuid
          WHERE dc.id = ANY($2::uuid[])`,
        [params.event_id, expected.map((entry) => entry.id)]
      );
      const status = classifyUploadReconciliation(
        expected.map((entry) => entry.key),
        rows.map((row) => `${row.event_id ?? ""}|${row.document_id}|${row.document_name}|${row.type ?? ""}`)
      );
      if (status !== "committed") return status;
      const filesPresent = await Promise.all(
        expected.map((entry) => fs.stat(entry.absolutePath).then((stat) => stat.isFile()).catch(() => false))
      );
      return filesPresent.every(Boolean) ? "committed" : "uncertain";
    },
  });
}

export async function repoGetPlanningEventDocumentFileMeta(params: {
  event_id: string;
  document_id: string;
}): Promise<{ id: string; document_name: string; type: string | null } | null> {
  const res = await pool.query<{ id: string; document_name: string; type: string | null }>(
    `
      SELECT
        dc.id::text AS id,
        dc.document_name,
        dc.type
      FROM public.planning_event_documents ped
      JOIN public.documents_clients dc ON dc.id = ped.document_id
      WHERE ped.event_id = $1::uuid AND ped.document_id = $2::uuid
      LIMIT 1
    `,
    [params.event_id, params.document_id]
  );
  return res.rows[0] ?? null;
}
