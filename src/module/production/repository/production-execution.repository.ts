import { OPERATION_IDENTITY_SQL, OPERATION_IDENTITY_JOINS, phaseIdentity } from "./operation-identity.sql";
import {reopenReviewedOperation, requireLocalOutputReview, type LocalOutputReview} from "../../subcontract/subcontract-local-output.repository";
import { readSeriesPhases, individualOperationConflict, type SeriesPhase } from "./machining-series.repository"
import { assertCommonClosure, assertCommonCycles } from "../domain/shared-blank"
import { readSharedFeed, readSharedLink } from "./shared-blank.repository"
import { previewCutClosure } from "../domain/blank-coverage";
import {assertAssemblyFinish} from "../domain/assembly-output"
import { resumablePauseSql } from "./execution-pause.sql";
import { INDEPENDENT_OF_SQL } from "./independent-of.sql";
import { subcontractOperationSql } from "../../subcontract/subcontract-operation.sql";
import {syncProvisionalSubcontractDraftsTx} from '../../subcontract/subcontract-draft-sync.repository';
import { reconcileCommandeForOf } from "../../commande-client/repository/commande-production-milestone.repository";
// Repository du suivi et pointage de production (#274).
//
// Règles structurantes appliquées ici et nulle part ailleurs :
//   * TOUTE commande à effet s'exécute dans UNE transaction, avec verrouillage
//     explicite des ressources concernées (OF, opération, segments de
//     l'opérateur, machine). Aucun état partiel n'est possible.
//   * Le TEMPS est posé par la base (`now()`), jamais par le navigateur.
//   * `of_operations.temps_total_real` est recalculé par la fonction SQL unique
//     `fn_production_recompute_operation_real_time`, jamais incrémenté à la
//     main : une minute ne peut donc pas être comptée deux fois.
//   * Le pointage n'écrit JAMAIS dans le stock, les lots, les BL ou les
//     factures. La chaîne autoritaire reste déclaration → qualité → réception
//     de production (#223) → lot → mouvement.

import type { PoolClient } from "pg";

import pool from "../../../config/database";
import {assertMaintenanceMachineUnblockedTx} from "./operator-maintenance-read.repository";
import { PLANNED_OPERATION_HOURS_SQL } from '../domain/planned-operation-duration';
import {assertMaterialOperationStartTx,usesOperationReadiness,lockMaterialExecutionTx,assertMaterialQuantityTx,syncMaterialOfQuantitiesTx} from "./operation-readiness.repository";
import { readSymmetricOfMemberTx } from "./symmetric-of-split.repository";
import {workshopQuantityTolerance} from '../domain/operation-readiness';
import {readWipOpeningCheckpointForOperationTx} from "../wip-opening/wip-opening-read.repository";
import { resolveExecutionWorkstation, assertManualWorkstationUnchanged } from "./execution-workstation.repository";
import { HttpError } from "../../../utils/httpError";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import type { CreateAuditLogBodyDTO } from "../../audit-logs/validators/audit-logs.validators";

import {
  assertActivityUsable,
  assertExecutionTransition,
  assertFiniteQuantities,
  assertIdempotencyMatch,
  assertMutable,
  assertOwnershipOrSupervision,
  assertPlausibleDuration,
  assertReasonProvided,
  assertRetroactiveAllowed,
  assertSeparationOfDuties,
  assertWithinRemaining,
  computeDurationMinutes,
  fingerprintPayload,
  LONG_RUNNING_ALERT_MINUTES,
  type ActivityCategory,
  type ExecutionEventType,
} from "../domain/production-execution";
import type { AuditContext } from "./production.repository";
import type {
  ChangeExecutionBodyDTO,
  DeclareQuantityBodyDTO,
  FinishOperationBodyDTO,
  FinishOperationPreviewBodyDTO,
  IncidentExecutionBodyDTO,
  ListExecutionsQueryDTO,
  OperatorBoardQueryDTO,
  PauseExecutionBodyDTO,
  ResumeExecutionBodyDTO,
  StartExecutionBodyDTO,
  StopExecutionBodyDTO,
} from "../validators/production-execution.validators";

type DbQueryer = Pick<PoolClient, "query">;

/** Compensation changes only the declaration ledger, never downstream stock or quality decisions. */
export async function repoCompensateQuantity(params:{id:string;reason:string;idempotencyKey:string;audit:AuditContext;review?:LocalOutputReview}){
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    if (params.review) await client.query('SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE');
    const replay=await reserveIdempotencyKey<{id:string}>(client,{key:params.idempotencyKey,scope:'compensate-quantity',
      payload:{id:params.id,reason:params.reason,...(params.review ? {review:params.review} : {})},user_id:params.audit.user_id});
    if(replay.replayed){await client.query('COMMIT');return replay.body;}
    const hint=(await client.query<{of_id:number;operation_id:string|null}>(
      'SELECT of_id,operation_id FROM public.production_quantity_declarations WHERE id=$1::uuid',[params.id])).rows[0];
    if(!hint)throw new HttpError(404,'PRODUCTION_QUANTITY_NOT_FOUND','Déclaration introuvable.');
    if(params.review){
      if (params.review.operation_id!==hint.operation_id || params.review.of_id!==Number(hint.of_id))
        throw new HttpError(409,'SUBCONTRACT_REVIEW_CHANGED','La déclaration ne correspond plus à la phase choisie.');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[hint.operation_id]);
    }
    const material=await lockMaterialExecutionTx(client,Number(hint.of_id));
    await client.query('SELECT id FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE',[hint.of_id]);
    const split = await readSymmetricOfMemberTx(client, Number(hint.of_id));
    if (split?.member_role === "COMMON" && split.released_quantity !== null)
      throw new HttpError(409, "SYMMETRIC_SPLIT_SOURCE_LOCKED", "Les deux références utilisent déjà les quantités de cet OF commun.");
    if(hint.operation_id)await client.query('SELECT id FROM public.of_operations WHERE id=$1 FOR UPDATE',[hint.operation_id]);
    // The journal is append-only. Concurrent corrections serialize on the OF row
    // above, with production_quantity_declarations_compensates_uniq as a backstop.
    const original=(await client.query<{id:string;pointage_id:string|null;compensates_id:string|null;non_conformity_id:string|null}>(
      'SELECT id,pointage_id,compensates_id,non_conformity_id FROM public.production_quantity_declarations WHERE id=$1 AND of_id=$2 AND operation_id IS NOT DISTINCT FROM $3::uuid',
      [params.id,hint.of_id,hint.operation_id])).rows[0];
    if(!original)throw new HttpError(409,'PRODUCTION_QUANTITY_CHANGED','La déclaration a changé. Actualisez le dossier.');
    if(original.compensates_id || (await client.query('SELECT 1 FROM public.production_quantity_declarations WHERE compensates_id=$1',[params.id])).rowCount)
      throw new HttpError(409,'PRODUCTION_QUANTITY_ALREADY_COMPENSATED','Cette déclaration est déjà compensée.');
    const review=params.review ? await requireLocalOutputReview(client,params.id,params.review) : undefined;
    const downstream=await client.query(`SELECT 1 WHERE
      EXISTS(SELECT 1 FROM public.of_receipts WHERE of_id=$1)
      OR EXISTS(SELECT 1 FROM public.production_material_debits WHERE declaration_id=$3::uuid)
      OR EXISTS(SELECT 1 FROM public.quality_control WHERE of_id=$1 AND (operation_id IS NULL OR operation_id=$2::uuid))
      OR EXISTS(SELECT 1 FROM public.quality_release_decision
        WHERE (object_type='OF' AND object_id=$1::text) OR (object_type='OF_OPERATION' AND object_id=$2::text))
      OR EXISTS(SELECT 1 FROM public.of_quality_logs WHERE of_id=$1 AND (of_operation_id IS NULL OR of_operation_id=$2::uuid))
      OR EXISTS(SELECT 1 FROM public.ordres_fabrication WHERE id=$1 AND statut::text IN ('CLOTURE','ANNULE'))
      OR EXISTS(SELECT 1 FROM public.production_transfer_batches WHERE operation_id=$2::uuid AND released_quantity>0)
      OR EXISTS(SELECT 1 FROM public.of_operations next JOIN public.of_operations current ON current.id=$2::uuid
        WHERE next.of_id=current.of_id AND next.phase>current.phase
          AND (next.started_at IS NOT NULL OR EXISTS(SELECT 1 FROM public.production_quantity_declarations d WHERE d.operation_id=next.id)))`,
      [hint.of_id,hint.operation_id,params.id]);
    if(original.non_conformity_id || downstream.rowCount)
      throw new HttpError(409,'PRODUCTION_QUANTITY_DOWNSTREAM_LOCKED','Une réception, un débit matière, un contrôle ou un transfert utilise ce contexte. Réconciliez cet usage dans son circuit avant de corriger les quantités.');
    if((await client.query(`SELECT 1 FROM public.production_loss_complements c JOIN public.ordres_fabrication f ON f.id=c.complement_of_id
      WHERE c.source_operation_id=$1::uuid AND f.statut::text<>'ANNULE' LIMIT 1`,[hint.operation_id])).rowCount)
      throw new HttpError(409,'PRODUCTION_LOSS_ALREADY_COVERED','Un OF de complément couvre ces pertes. Annulez son brouillon inutilisé avant de corriger la déclaration.');
    const inserted=await client.query<{id:string}>(`INSERT INTO public.production_quantity_declarations(
      pointage_id,of_id,operation_id,qty_good,qty_scrap,qty_rework,qty_pending_control,unite,
      compensates_id,compensation_reason,note,idempotency_key,declared_by)
      SELECT pointage_id,of_id,operation_id,-qty_good,-qty_scrap,-qty_rework,-qty_pending_control,unite,
        id,$2,$2,$3,$4 FROM public.production_quantity_declarations WHERE id=$1 RETURNING id`,
      [params.id,params.reason,params.idempotencyKey,params.audit.user_id]);
    // A reviewed intermediate supplier declaration has no output on the OF.
    // In particular it must never subtract intermediate goods from the header.
    if(!review && material)await syncMaterialOfQuantitiesTx(client,Number(hint.of_id),params.audit.user_id);
    else if(!review)await client.query(`UPDATE public.ordres_fabrication o SET quantite_bonne=o.quantite_bonne-d.qty_good,
      quantite_rebut=o.quantite_rebut-d.qty_scrap,updated_at=now(),updated_by=$2
      FROM public.production_quantity_declarations d WHERE d.id=$1 AND o.id=d.of_id`,[params.id,params.audit.user_id]);
    await insertAuditLog(client,params.audit,{action:'production.execution.compensate-quantity',
      entity_type:'production_quantity_declarations',entity_id:params.id,details:{compensation_id:inserted.rows[0].id,reason:params.reason,...review}});
    if(original.pointage_id)await insertExecutionEvent(client,{pointage_id:original.pointage_id,event_type:'DECLARE_QUANTITY',
      user_id:params.audit.user_id,new_values:{compensates:params.id,declaration_id:inserted.rows[0].id,...review},note:params.reason});
    if (review) {
      await reopenReviewedOperation(client,review);
    }
    await syncProvisionalSubcontractDraftsTx(client,Number(hint.of_id),params.audit);
    await storeIdempotentResponse(client,params.idempotencyKey,inserted.rows[0]);
    await client.query('COMMIT');return inserted.rows[0];
  }catch(error){await client.query('ROLLBACK');return translateConcurrencyError(error);}finally{client.release();}
}

export type ProductionExecutionTransactionHooks<T extends { id: string | null }> = {
  beforeEffect: (tx: PoolClient) => Promise<void>;
  beforeCommit: (tx: PoolClient, result: T) => Promise<void>;
};

/** Contexte fiable ajouté par la reprise offline, jamais lu dans le payload client. */
export type ProductionQuantitySourceContext = {
  operatorUserId: number;
  machineId: string | null;
  executionSessionId: string | null;
};

/* -------------------------------------------------------------------------- */
/* Utilitaires                                                                */
/* -------------------------------------------------------------------------- */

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
  await repoInsertAuditLog({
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

/** Journal append-only propre au pointage, en plus de l'audit transverse. */
async function insertExecutionEvent(
  tx: DbQueryer,
  params: {
    pointage_id: string;
    event_type: ExecutionEventType;
    user_id: number;
    old_values?: Record<string, unknown> | null;
    new_values?: Record<string, unknown> | null;
    note?: string | null;
  }
) {
  await tx.query(
    `
      INSERT INTO public.production_pointage_events
        (pointage_id, event_type, old_values, new_values, user_id, note)
      VALUES ($1::uuid, $2::text, $3::jsonb, $4::jsonb, $5::int, $6)
    `,
    [
      params.pointage_id,
      params.event_type,
      params.old_values ? JSON.stringify(params.old_values) : null,
      params.new_values ? JSON.stringify(params.new_values) : null,
      params.user_id,
      params.note ?? null,
    ]
  );
}

function isPgUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "23505";
}

function isPgExclusionViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "23P01";
}

/**
 * Traduit les violations de contrainte en erreurs métier lisibles. Sans cela,
 * une course entre deux onglets remonterait une erreur SQL brute à l'atelier.
 */
function translateConcurrencyError(err: unknown): never {
  if (isPgUniqueViolation(err)) {
    const constraint = String((err as { constraint?: unknown }).constraint ?? "");
    if (constraint.includes("running_operator")) {
      throw new HttpError(
        409,
        "PRODUCTION_EXECUTION_OPERATOR_BUSY",
        "Cet opérateur a déjà un pointage en cours. Arrêtez-le avant d'en démarrer un autre."
      );
    }
    if (constraint.includes("running_machine")) {
      throw new HttpError(
        409,
        "PRODUCTION_EXECUTION_MACHINE_BUSY",
        "Cette machine est déjà occupée par un pointage en cours."
      );
    }
    if (constraint.includes("idempotency")) {
      throw new HttpError(
        409,
        "PRODUCTION_EXECUTION_IDEMPOTENCY_CONFLICT",
        "Cette clé d'idempotence a déjà été utilisée avec une charge utile différente."
      );
    }
  }
  if (isPgExclusionViolation(err)) {
    throw new HttpError(
      409,
      "PRODUCTION_EXECUTION_OVERLAP",
      "Ce pointage chevauche une période déjà déclarée pour cet opérateur ou cette machine."
    );
  }
  throw err as Error;
}

/* -------------------------------------------------------------------------- */
/* Idempotence                                                                */
/* -------------------------------------------------------------------------- */

type IdempotentReplay<T> = { replayed: true; body: T } | { replayed: false };

/**
 * Réservation de la clé AVANT l'effet, dans la même transaction. Si l'effet
 * échoue, la réservation disparaît avec le ROLLBACK et un retry est possible.
 */
async function reserveIdempotencyKey<T>(
  tx: DbQueryer,
  params: { key: string; scope: string; payload: unknown; user_id: number }
): Promise<IdempotentReplay<T>> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`production-execution:${params.key}`]);
  const fingerprint = fingerprintPayload(params.scope, params.payload);

  const existing = await tx.query<{
    request_fingerprint: string;
    response_body: T | null;
    user_id: number;
  }>(
    `
      SELECT request_fingerprint, response_body, user_id
      FROM public.production_execution_idempotency
      WHERE idempotency_key = $1
      FOR UPDATE
    `,
    [params.key]
  );

  const row = existing.rows[0];
  if (row) {
    if (row.user_id !== params.user_id) {
      throw new HttpError(
        409,
        "PRODUCTION_EXECUTION_IDEMPOTENCY_ACTOR_CONFLICT",
        "Cette clé d'idempotence appartient à un autre utilisateur."
      );
    }
    assertIdempotencyMatch({
      key: params.key,
      storedFingerprint: row.request_fingerprint,
      incomingFingerprint: fingerprint,
    });
    return { replayed: true, body: row.response_body as T };
  }

  await tx.query(
    `
      INSERT INTO public.production_execution_idempotency
        (idempotency_key, scope, request_fingerprint, response_status, response_body, user_id)
      VALUES ($1, $2, $3, 200, NULL, $4)
    `,
    [params.key, params.scope, fingerprint, params.user_id]
  );

  return { replayed: false };
}

async function storeIdempotentResponse(tx: DbQueryer, key: string, body: unknown) {
  await tx.query(
    `UPDATE public.production_execution_idempotency SET response_body = $2::jsonb WHERE idempotency_key = $1`,
    [key, JSON.stringify(body ?? null)]
  );
}

/* -------------------------------------------------------------------------- */
/* Référentiel d'activités                                                    */
/* -------------------------------------------------------------------------- */

const ACTIVITY_COLUMNS = `
  code, label, description,
  counts_operator_time, counts_machine_time, is_productive,
  requires_reason, criticality,
  signals_planning, signals_maintenance, signals_quality,
  legacy_time_type::text AS legacy_time_type,
  legacy_of_time_log_type::text AS legacy_of_time_log_type,
  required_capability, sort_order,
  effective_from::text AS effective_from,
  disabled_at
`;

export async function repoListActivityCategories(params: {
  include_disabled?: boolean;
}): Promise<ActivityCategory[]> {
  const res = await pool.query<ActivityCategory>(
    `
      SELECT ${ACTIVITY_COLUMNS}
      FROM public.production_activity_categories
      WHERE ($1::boolean IS TRUE OR disabled_at IS NULL)
        AND effective_from <= CURRENT_DATE
      ORDER BY sort_order, code
    `,
    [Boolean(params.include_disabled)]
  );
  return res.rows;
}

async function loadActivity(tx: DbQueryer, code: string): Promise<ActivityCategory> {
  const res = await tx.query<ActivityCategory>(
    `SELECT ${ACTIVITY_COLUMNS} FROM public.production_activity_categories WHERE code = $1`,
    [code]
  );
  const row = res.rows[0];
  assertActivityUsable(row, code);
  return row;
}

/* -------------------------------------------------------------------------- */
/* Lecture des exécutions                                                     */
/* -------------------------------------------------------------------------- */

const EXECUTION_SELECT = `
  SELECT
    p.id::text                        AS id,
    p.status::text                    AS status,
    p.time_type::text                 AS time_type,
    p.activity_code,
    COALESCE(c.label, p.time_type::text) AS activity_label,
    COALESCE(c.is_productive, false)  AS activity_is_productive,
    COALESCE(c.criticality, 'NORMAL') AS activity_criticality,
    p.session_id::text                AS session_id,
    p.segment_index,
    p.source,
    p.start_ts,
    p.end_ts,
    p.duration_minutes,
    CASE
      WHEN p.status = 'RUNNING'
      THEN GREATEST(0, ROUND(EXTRACT(EPOCH FROM (now() - p.start_ts)) / 60.0)::int)
      ELSE p.duration_minutes
    END                               AS elapsed_minutes,
    p.comment,
    p.correction_reason,
    p.is_retroactive,
    p.submitted_at,
    p.validated_at,
    p.rejected_at,
    p.rejection_reason,
    p.created_at,
    p.updated_at,
    p.of_id,
    o.numero                          AS of_numero,
    o.statut::text                    AS of_statut,
    p.operation_id::text              AS operation_id,
    op.phase                          AS operation_phase,
    to_jsonb(op)->>'machining_series_leader_id' AS series_owner,
    op.designation                    AS operation_designation,
    op.status::text                   AS operation_status,
    ${PLANNED_OPERATION_HOURS_SQL}::float8 AS operation_temps_planned,
    op.temps_total_real::float8       AS operation_temps_real,
    p.affaire_id,
    a.reference                       AS affaire_reference,
    p.piece_technique_id::text        AS piece_technique_id,
    pt.code_piece                     AS piece_code,
    pt.designation                    AS piece_designation,
    p.machine_id::text                AS machine_id,
    m.code                            AS machine_code,
    m.name                            AS machine_name,
    p.poste_id::text                  AS poste_id,
    po.code                           AS poste_code,
    po.label                          AS poste_label,
    p.operator_user_id,
    u.username                        AS operator_username,
    u.name                            AS operator_name,
    u.surname                         AS operator_surname
  FROM public.production_pointages p
  JOIN public.ordres_fabrication o ON o.id = p.of_id
  LEFT JOIN public.of_operations op ON op.id = p.operation_id
  LEFT JOIN public.affaire a ON a.id = p.affaire_id
  LEFT JOIN public.pieces_techniques pt ON pt.id = p.piece_technique_id
  LEFT JOIN public.machines m ON m.id = p.machine_id
  LEFT JOIN public.postes po ON po.id = p.poste_id
  LEFT JOIN public.production_activity_categories c ON c.code = p.activity_code
  JOIN public.users u ON u.id = p.operator_user_id
`;

function operatorLabel(row: {
  operator_username: string;
  operator_name: string | null;
  operator_surname: string | null;
}): string {
  const full = [row.operator_name, row.operator_surname]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean)
    .join(" ");
  return full ? `${full} (${row.operator_username})` : row.operator_username;
}

function mapExecutionRow(row: Record<string, any>) {
  return {
    id: row.id as string,
    ...(row.series_owner ? {series_owner:String(row.series_owner)} : {}),
    status: row.status as string,
    time_type: row.time_type as string,
    activity: {
      code: (row.activity_code as string | null) ?? null,
      label: row.activity_label as string,
      is_productive: Boolean(row.activity_is_productive),
      criticality: row.activity_criticality as string,
    },
    session_id: (row.session_id as string | null) ?? null,
    segment_index: Number(row.segment_index ?? 1),
    source: row.source as string,
    start_ts: row.start_ts as string,
    end_ts: (row.end_ts as string | null) ?? null,
    duration_minutes: row.duration_minutes === null ? null : Number(row.duration_minutes),
    elapsed_minutes: row.elapsed_minutes === null ? null : Number(row.elapsed_minutes),
    comment: (row.comment as string | null) ?? null,
    correction_reason: (row.correction_reason as string | null) ?? null,
    is_retroactive: Boolean(row.is_retroactive),
    submitted_at: (row.submitted_at as string | null) ?? null,
    validated_at: (row.validated_at as string | null) ?? null,
    rejected_at: (row.rejected_at as string | null) ?? null,
    rejection_reason: (row.rejection_reason as string | null) ?? null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    of: {
      id: Number(row.of_id),
      numero: row.of_numero as string,
      statut: row.of_statut as string,
    },
    operation: row.operation_id
      ? {
          id: row.operation_id as string,
          phase: Number(row.operation_phase),
          designation: row.operation_designation as string,
          status: row.operation_status as string,
          temps_total_planned: Number(row.operation_temps_planned ?? 0),
          temps_total_real: Number(row.operation_temps_real ?? 0),
        }
      : null,
    affaire: row.affaire_id
      ? { id: Number(row.affaire_id), reference: row.affaire_reference as string }
      : null,
    piece_technique: row.piece_technique_id
      ? {
          id: row.piece_technique_id as string,
          code_piece: row.piece_code as string,
          designation: row.piece_designation as string,
        }
      : null,
    machine: row.machine_id
      ? { id: row.machine_id as string, code: row.machine_code as string, name: row.machine_name as string }
      : null,
    poste: row.poste_id
      ? { id: row.poste_id as string, code: row.poste_code as string, label: row.poste_label as string }
      : null,
    operator: {
      id: Number(row.operator_user_id),
      username: row.operator_username as string,
      name: (row.operator_name as string | null) ?? null,
      surname: (row.operator_surname as string | null) ?? null,
      label: operatorLabel(row as any),
    },
  };
}

export type ExecutionListItem = ReturnType<typeof mapExecutionRow>;

/**
 * Files opérationnelles : ce sont des filtres SERVEUR. Un KPI ou un segment
 * calculé sur la page courante mentirait dès la deuxième page.
 */
function segmentClause(segment: string, values: unknown[]): string {
  switch (segment) {
    case "running":
      return `AND p.status = 'RUNNING'`;
    case "long_running":
      values.push(LONG_RUNNING_ALERT_MINUTES);
      return `AND p.status = 'RUNNING' AND EXTRACT(EPOCH FROM (now() - p.start_ts)) / 60.0 > $${values.length}`;
    case "to_validate":
      return `AND p.status = 'DONE' AND p.validated_at IS NULL AND p.rejected_at IS NULL`;
    case "rejected":
      return `AND p.rejected_at IS NOT NULL`;
    case "incidents":
      return `AND c.criticality IN ('HIGH','CRITICAL')`;
    case "scrap":
      return `AND EXISTS (
                SELECT 1 FROM public.production_quantity_declarations d
                WHERE d.pointage_id = p.id AND d.qty_scrap > 0
              )`;
    case "overrun":
      return `AND ${PLANNED_OPERATION_HOURS_SQL} > 0 AND op.temps_total_real > ${PLANNED_OPERATION_HOURS_SQL}`;
    default:
      return "";
  }
}

export async function repoListExecutions(params: {
  query: ListExecutionsQueryDTO;
  scopeOperatorUserId: number | null;
}): Promise<{ items: ExecutionListItem[]; total: number }> {
  const values: unknown[] = [];
  const where: string[] = [];

  // Anti-IDOR : quand l'appelant n'a pas de droit de supervision, le service
  // impose ici son propre identifiant. Le filtre n'est pas contournable par un
  // paramètre de requête.
  if (params.scopeOperatorUserId !== null) {
    values.push(params.scopeOperatorUserId);
    where.push(`p.operator_user_id = $${values.length}`);
  } else if (params.query.operator_user_id) {
    values.push(params.query.operator_user_id);
    where.push(`p.operator_user_id = $${values.length}`);
  }

  if (params.query.date_from) {
    values.push(params.query.date_from);
    where.push(`p.start_ts >= $${values.length}::date`);
  }
  if (params.query.date_to) {
    values.push(params.query.date_to);
    where.push(`p.start_ts < ($${values.length}::date + INTERVAL '1 day')`);
  }
  if (params.query.of_id) {
    values.push(params.query.of_id);
    where.push(`p.of_id = $${values.length}::bigint`);
  }
  if (params.query.operation_id) {
    values.push(params.query.operation_id);
    where.push(`p.operation_id = $${values.length}::uuid`);
  }
  if (params.query.machine_id) {
    values.push(params.query.machine_id);
    where.push(`p.machine_id = $${values.length}::uuid`);
  }
  if (params.query.poste_id) {
    values.push(params.query.poste_id);
    where.push(`p.poste_id = $${values.length}::uuid`);
  }
  if (params.query.activity_code) {
    values.push(params.query.activity_code);
    where.push(`p.activity_code = $${values.length}`);
  }
  if (params.query.status) {
    values.push(params.query.status);
    where.push(`p.status = $${values.length}::production_pointage_status`);
  }
  if (params.query.q) {
    values.push(`%${params.query.q}%`);
    const i = values.length;
    where.push(
      `(o.numero ILIKE $${i} OR op.designation ILIKE $${i} OR m.code ILIKE $${i} OR m.name ILIKE $${i} OR u.username ILIKE $${i})`
    );
  }

  const segment = segmentClause(params.query.segment ?? "all", values);
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "WHERE TRUE";

  const sortColumn =
    { start_ts: "p.start_ts", end_ts: "p.end_ts", duration_minutes: "p.duration_minutes", updated_at: "p.updated_at" }[
      params.query.sortBy ?? "start_ts"
    ] ?? "p.start_ts";
  const sortDir = params.query.sortDir === "asc" ? "ASC" : "DESC";

  const countRes = await pool.query<{ total: string }>(
    `
      SELECT count(*)::text AS total
      FROM public.production_pointages p
      JOIN public.ordres_fabrication o ON o.id = p.of_id
      LEFT JOIN public.of_operations op ON op.id = p.operation_id
      LEFT JOIN public.machines m ON m.id = p.machine_id
      LEFT JOIN public.production_activity_categories c ON c.code = p.activity_code
      JOIN public.users u ON u.id = p.operator_user_id
      ${whereSql} ${segment}
    `,
    values
  );

  const page = params.query.page ?? 1;
  const pageSize = params.query.pageSize ?? 50;
  values.push(pageSize, (page - 1) * pageSize);

  const res = await pool.query(
    `
      ${EXECUTION_SELECT}
      ${whereSql} ${segment}
      ORDER BY ${sortColumn} ${sortDir} NULLS LAST, p.id
      LIMIT $${values.length - 1} OFFSET $${values.length}
    `,
    values
  );

  return {
    items: res.rows.map(mapExecutionRow),
    total: Number(countRes.rows[0]?.total ?? 0),
  };
}

export async function repoGetExecution(params: {
  id: string;
}): Promise<(ExecutionListItem & { events: unknown[]; declarations: unknown[] }) | null> {
  const res = await pool.query(`${EXECUTION_SELECT} WHERE p.id = $1::uuid`, [params.id]);
  const row = res.rows[0];
  if (!row) return null;

  const events = await pool.query(
    `
      SELECT e.id, e.event_type, e.old_values, e.new_values, e.created_at, e.note,
             u.id AS user_id, u.username, u.name, u.surname
      FROM public.production_pointage_events e
      JOIN public.users u ON u.id = e.user_id
      WHERE e.pointage_id = $1::uuid
      ORDER BY e.created_at, e.id
    `,
    [params.id]
  );

  const declarations = await pool.query(
    `
      WITH RECURSIVE lineage AS (
        SELECT id,corrects_pointage_id FROM public.production_pointages WHERE id=$1::uuid
        UNION
        SELECT p.id,p.corrects_pointage_id FROM public.production_pointages p JOIN lineage l ON p.id=l.corrects_pointage_id
      )
      SELECT d.id::text AS id, d.qty_good::float8 AS qty_good, d.qty_scrap::float8 AS qty_scrap,
             d.qty_rework::float8 AS qty_rework, d.qty_pending_control::float8 AS qty_pending_control,
             d.unite, d.scrap_reason_code, d.rework_reason_code, d.note,
             d.non_conformity_id::text AS non_conformity_id,
             d.compensates_id::text AS compensates_id, d.compensation_reason,
             d.declared_at, u.username AS declared_by_username
      FROM public.production_quantity_declarations d
      JOIN public.users u ON u.id = d.declared_by
      WHERE d.pointage_id IN (SELECT id FROM lineage)
      ORDER BY d.declared_at, d.id
    `,
    [params.id]
  );

  return {
    ...mapExecutionRow(row),
    events: events.rows.map((e) => ({
      id: Number(e.id),
      event_type: e.event_type as string,
      old_values: e.old_values ?? null,
      new_values: e.new_values ?? null,
      created_at: e.created_at as string,
      note: (e.note as string | null) ?? null,
      user: {
        id: Number(e.user_id),
        username: e.username as string,
        name: e.name ?? null,
        surname: e.surname ?? null,
        label: operatorLabel({
          operator_username: e.username,
          operator_name: e.name,
          operator_surname: e.surname,
        }),
      },
    })),
    declarations: declarations.rows,
  };
}

/* -------------------------------------------------------------------------- */
/* Command center — KPI calculés par le serveur                               */
/* -------------------------------------------------------------------------- */

export async function repoExecutionCenter(params: {
  date_from: string;
  date_to: string;
  scopeOperatorUserId: number | null;
}) {
  const scope = params.scopeOperatorUserId;
  const res = await pool.query(
    `
      WITH scoped AS (
        SELECT p.*, c.criticality, c.is_productive
        FROM public.production_pointages p
        LEFT JOIN public.production_activity_categories c ON c.code = p.activity_code
        WHERE p.start_ts >= $1::date
          AND p.start_ts < ($2::date + INTERVAL '1 day')
          AND ($3::int IS NULL OR p.operator_user_id = $3::int)
      )
      SELECT
        count(*) FILTER (WHERE status = 'RUNNING')                               AS running,
        count(*) FILTER (
          WHERE status = 'RUNNING'
            AND EXTRACT(EPOCH FROM (now() - start_ts)) / 60.0 > $4::int
        )                                                                         AS long_running,
        count(*) FILTER (WHERE status = 'DONE' AND validated_at IS NULL AND rejected_at IS NULL) AS to_validate,
        count(*) FILTER (WHERE rejected_at IS NOT NULL)                           AS rejected,
        count(*) FILTER (WHERE criticality IN ('HIGH','CRITICAL'))                AS incidents,
        COALESCE(SUM(duration_minutes) FILTER (WHERE status = 'DONE'), 0)::int    AS total_minutes,
        COALESCE(SUM(duration_minutes) FILTER (WHERE status = 'DONE' AND is_productive), 0)::int AS productive_minutes
      FROM scoped
    `,
    [params.date_from, params.date_to, scope, LONG_RUNNING_ALERT_MINUTES]
  );

  const byActivity = await pool.query(
    `
      SELECT COALESCE(p.activity_code, 'NON_CATEGORISE') AS activity_code,
             COALESCE(c.label, 'Non catégorisé')          AS label,
             COALESCE(SUM(p.duration_minutes), 0)::int     AS minutes,
             count(*)::int                                 AS segments
      FROM public.production_pointages p
      LEFT JOIN public.production_activity_categories c ON c.code = p.activity_code
      WHERE p.status = 'DONE'
        AND p.start_ts >= $1::date
        AND p.start_ts < ($2::date + INTERVAL '1 day')
        AND ($3::int IS NULL OR p.operator_user_id = $3::int)
      GROUP BY 1, 2
      ORDER BY minutes DESC
    `,
    [params.date_from, params.date_to, scope]
  );

  const quantities = await pool.query(
    `
      SELECT
        COALESCE(SUM(d.qty_good), 0)::float8            AS qty_good,
        COALESCE(SUM(d.qty_scrap), 0)::float8           AS qty_scrap,
        COALESCE(SUM(d.qty_rework), 0)::float8          AS qty_rework,
        COALESCE(SUM(d.qty_pending_control), 0)::float8 AS qty_pending_control
      FROM public.production_quantity_declarations d
      WHERE d.declared_at >= $1::date
        AND d.declared_at < ($2::date + INTERVAL '1 day')
        AND ($3::int IS NULL OR d.declared_by = $3::int)
    `,
    [params.date_from, params.date_to, scope]
  );

  const k = res.rows[0] ?? {};
  return {
    range: { from: params.date_from, to: params.date_to },
    kpis: {
      running: Number(k.running ?? 0),
      long_running: Number(k.long_running ?? 0),
      to_validate: Number(k.to_validate ?? 0),
      rejected: Number(k.rejected ?? 0),
      incidents: Number(k.incidents ?? 0),
      total_minutes: Number(k.total_minutes ?? 0),
      productive_minutes: Number(k.productive_minutes ?? 0),
    },
    by_activity: byActivity.rows.map((r) => ({
      activity_code: r.activity_code as string,
      label: r.label as string,
      minutes: Number(r.minutes),
      segments: Number(r.segments),
    })),
    quantities: {
      qty_good: Number(quantities.rows[0]?.qty_good ?? 0),
      qty_scrap: Number(quantities.rows[0]?.qty_scrap ?? 0),
      qty_rework: Number(quantities.rows[0]?.qty_rework ?? 0),
      qty_pending_control: Number(quantities.rows[0]?.qty_pending_control ?? 0),
    },
    // Coûts et TRS/OEE : voir `repoExecutionIndicators`. Ils ne sont JAMAIS
    // remplacés par zéro quand la donnée manque.
  };
}

/**
 * Indicateurs dérivés. Rien n'est inventé : chaque indicateur non calculable
 * dit précisément ce qui manque, plutôt que d'afficher un zéro trompeur.
 */
export async function repoExecutionIndicators(params: { date_from: string; date_to: string }) {
  const res = await pool.query(
    `
      SELECT
        count(*)                                                     AS operations,
        count(*) FILTER (WHERE ${PLANNED_OPERATION_HOURS_SQL} > 0)           AS with_planned,
        COALESCE(SUM(${PLANNED_OPERATION_HOURS_SQL}), 0)::float8             AS planned_hours,
        COALESCE(SUM(op.temps_total_real), 0)::float8                AS real_hours,
        count(*) FILTER (WHERE op.hourly_rate_applied > 0)           AS with_rate
      FROM public.of_operations op
      JOIN public.ordres_fabrication o ON o.id=op.of_id
      WHERE (op.revision_id IS NULL OR EXISTS (
        SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'
      ))
        AND op.updated_at >= $1::date AND op.updated_at < ($2::date + INTERVAL '1 day')
    `,
    [params.date_from, params.date_to]
  );

  const row = res.rows[0] ?? {};
  const operations = Number(row.operations ?? 0);
  const withPlanned = Number(row.with_planned ?? 0);
  const plannedHours = Number(row.planned_hours ?? 0);
  const realHours = Number(row.real_hours ?? 0);
  const withRate = Number(row.with_rate ?? 0);

  const missingForCost: string[] = [];
  if (withRate === 0) missingForCost.push("taux horaire machine/main-d'œuvre renseigné");
  missingForCost.push("règles de temps indirect et de multi-opérateur validées");
  missingForCost.push("période de validité des taux");

  // Le TRS exige un calendrier de capacité théorique et une cadence nominale
  // versionnée : aucun des deux n'existe aujourd'hui dans le modèle.
  const missingForOee = [
    "calendrier / capacité théorique par machine",
    "temps planifié d'ouverture",
    "cadence nominale versionnée par opération",
  ];

  return {
    range: { from: params.date_from, to: params.date_to },
    time: {
      operations,
      operations_with_planned: withPlanned,
      planned_hours: Number(plannedHours.toFixed(3)),
      real_hours: Number(realHours.toFixed(3)),
      variance_hours: Number((realHours - plannedHours).toFixed(3)),
      computable: withPlanned > 0,
      missing: withPlanned > 0 ? [] : ["temps prévu renseigné sur les opérations"],
    },
    cost: { computable: false, value: null, missing: missingForCost },
    oee: { computable: false, value: null, missing: missingForOee },
  };
}

/* -------------------------------------------------------------------------- */
/* Poste opérateur                                                            */
/* -------------------------------------------------------------------------- */

export async function repoOperatorBoard(params: {
  operatorUserId: number;
  query: OperatorBoardQueryDTO;
}) {
  const materialEnabled=await usesOperationReadiness(pool,params.query.of_id??0);
  const active = await pool.query(`${EXECUTION_SELECT} WHERE p.operator_user_id = $1::int AND p.status = 'RUNNING'`, [
    params.operatorUserId,
  ]);
  const paused=await pool.query(`${EXECUTION_SELECT} WHERE p.operator_user_id=$1::int AND ${resumablePauseSql}
    AND ($2::bigint IS NULL OR p.of_id=$2::bigint) AND ($3::uuid IS NULL OR p.operation_id=$3::uuid)
    ORDER BY p.end_ts DESC,p.id LIMIT 25`,[params.operatorUserId,params.query.of_id??null,params.query.operation_id??null]);

  // Opérations réellement pointables : OF exécutable, opération non terminée
  // ni bloquée. La liste est bornée côté serveur, jamais filtrée côté page.
  const values: unknown[] = [params.operatorUserId];
  let filter = "";
  if(params.query.operation_id){values.push(params.query.operation_id);filter+=` AND op.id=$${values.length}::uuid`;}
  if (params.query.of_id) {
    values.push(params.query.of_id);
    filter += ` AND o.id = $${values.length}::bigint`;
  }
  if (params.query.q) {
    values.push(`%${params.query.q}%`);
    filter += ` AND (o.numero ILIKE $${values.length} OR op.designation ILIKE $${values.length})`;
  }
  values.push(params.query.limit ?? 25);

  const candidates = await pool.query(
    `
      SELECT
        ${OPERATION_IDENTITY_SQL}, op.programme_ponctuel,
        op.id::text                     AS operation_id,
        to_jsonb(op)->>'machining_series_leader_id' AS series_owner,
        op.phase,
        op.designation,
        op.status::text                 AS status,
        ${PLANNED_OPERATION_HOURS_SQL}::float8 AS temps_total_planned,
        op.temps_total_real::float8     AS temps_total_real,
        GREATEST(0,o.quantite_lancee-COALESCE((SELECT q.good+q.scrap+q.pending+q.rework FROM public.production_operation_quantities q WHERE q.operation_id=op.id),0))::float8 AS remaining_quantity,
        o.id                            AS of_id,
        o.numero                        AS of_numero,
        o.statut::text                  AS of_statut,
        o.quantite_lancee::float8       AS quantite_lancee,
        o.quantite_bonne::float8        AS quantite_bonne,
        o.quantite_rebut::float8        AS quantite_rebut,
        m.id::text                      AS machine_id,
        m.code                          AS machine_code,
        m.name                          AS machine_name,
        -- Une opération dont une phase antérieure n'est pas terminée est
        -- signalée, mais le blocage effectif est décidé par le service.
        EXISTS (
          SELECT 1 FROM public.of_operations prev
          WHERE prev.of_id = op.of_id AND prev.phase < op.phase AND prev.status <> 'DONE'
        )                               AS has_pending_predecessor,
        EXISTS (
          SELECT 1 FROM public.production_pointages act
          WHERE act.operation_id = COALESCE((to_jsonb(op)->>'machining_series_leader_id')::uuid,op.id) AND act.status = 'RUNNING'
        )                               AS has_active_execution
      FROM public.of_operations op
      JOIN public.ordres_fabrication o ON o.id = op.of_id
      ${OPERATION_IDENTITY_JOINS}
      LEFT JOIN public.machines m ON m.id = op.machine_id
      WHERE (o.statut IN ('EN_COURS', 'EN_PAUSE') ${materialEnabled?"OR (o.statut IN ('BROUILLON','PLANIFIE') AND EXISTS(SELECT 1 FROM public.of_dossier_validations v WHERE v.of_id=o.id AND v.invalidated_at IS NULL))":""})
        AND op.status <> 'DONE'
        AND ${INDEPENDENT_OF_SQL}
        AND NOT ${subcontractOperationSql("op", "o")}
        AND(op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
        AND $1::int IS NOT NULL
        ${filter}
      ORDER BY o.numero, op.phase
      LIMIT $${values.length}
    `,
    values
  );

  return {
    operator_user_id: params.operatorUserId,
    active: active.rows.map(mapExecutionRow),
    paused:paused.rows.map(mapExecutionRow),
    candidates: candidates.rows.map((r) => ({
      ...phaseIdentity(r),programme_ponctuel:r.programme_ponctuel ?? null,
      operation_id: r.operation_id as string,
      ...(r.series_owner ? {series_owner:String(r.series_owner)} : {}),
      phase: Number(r.phase),
      designation: r.designation as string,
      status: r.status as string,
      temps_total_planned: Number(r.temps_total_planned ?? 0),
      temps_total_real: Number(r.temps_total_real ?? 0),
      remaining_quantity:Number(r.remaining_quantity??0),
      of: {
        id: Number(r.of_id),
        numero: r.of_numero as string,
        statut: r.of_statut as string,
        quantite_lancee: Number(r.quantite_lancee ?? 0),
        quantite_bonne: Number(r.quantite_bonne ?? 0),
        quantite_rebut: Number(r.quantite_rebut ?? 0),
      },
      machine: r.machine_id
        ? { id: r.machine_id as string, code: r.machine_code as string, name: r.machine_name as string }
        : null,
      has_pending_predecessor: Boolean(r.has_pending_predecessor),
      has_active_execution: Boolean(r.has_active_execution),
    })),
  };
}

/* -------------------------------------------------------------------------- */
/* Verrouillage — ordre stable pour éviter les interblocages                   */
/* -------------------------------------------------------------------------- */

/**
 * Verrouille toujours dans le même ordre : OF, puis opération, puis segments de
 * l'opérateur, puis machine. Deux requêtes concurrentes prennent donc les
 * verrous dans la même séquence et ne peuvent pas s'interbloquer.
 */
async function lockExecutionContext(
  tx: DbQueryer,
  params: { of_id: number; operation_id?: string | null; operator_user_id: number; machine_id?: string | null; expectedSeriesOwner?:string }
) {
  const ofRes = await tx.query<{ id: string; statut: string; quantite_lancee: number }>(
    `SELECT id::text AS id, statut::text AS statut, quantite_lancee::float8 AS quantite_lancee
       FROM public.ordres_fabrication o WHERE o.id = $1::bigint AND ${INDEPENDENT_OF_SQL} FOR UPDATE`,
    [params.of_id]
  );
  const of = ofRes.rows[0];
  if (!of) {
    throw new HttpError(404, "OF_NOT_FOUND", "Ordre de fabrication introuvable.", { of_id: params.of_id });
  }

  let operation: { id: string; status: string; phase: number; of_id: string; poste_id:string|null; machine_id:string|null } | null = null;
  if (params.operation_id) {
    const opRes = await tx.query<{ id: string; status: string; phase: number; of_id: string; poste_id:string|null; machine_id:string|null; external: boolean; series_owner:string|null }>(
      `
        SELECT op.id::text AS id, op.status::text AS status, op.phase, op.of_id::text AS of_id, op.machine_id::text AS machine_id, op.poste_id::text AS poste_id,
        to_jsonb(op)->>'machining_series_leader_id' AS series_owner,
               ${subcontractOperationSql("op", "o")} AS external
        FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id
        WHERE op.id = $1::uuid
        FOR UPDATE OF op
      `,
      [params.operation_id]
    );
    operation = opRes.rows[0] ?? null;
    if (!operation) {
      throw new HttpError(404, "OF_OPERATION_NOT_FOUND", "Opération introuvable.", {
        operation_id: params.operation_id,
      });
    }
    // Cohérence opération/OF : refuse un rattachement croisé.
    if (Number(operation.of_id) !== Number(params.of_id)) {
      throw new HttpError(
        422,
        "PRODUCTION_EXECUTION_OPERATION_MISMATCH",
        "Cette opération n'appartient pas à l'ordre de fabrication indiqué."
      );
    }
    if((opRes.rows[0].series_owner ?? null)!==(params.expectedSeriesOwner ?? null)) individualOperationConflict();
    if (opRes.rows[0].external) {
      throw new HttpError(409, "SUBCONTRACT_ORDER_MANAGED",
        "Les quantités et la fin de cette opération sont enregistrées par la commande de traitement.");
    }
  }

  // Verrou sur les segments actifs de l'opérateur : deux onglets ne peuvent pas
  // démarrer simultanément.
  await tx.query(
    `SELECT id FROM public.production_pointages WHERE operator_user_id = $1::int AND of_id=$2 AND status = 'RUNNING' FOR UPDATE`,
    [params.operator_user_id,params.of_id]
  );

  if (params.machine_id) {
    await tx.query(
      `SELECT id FROM public.production_pointages WHERE machine_id = $1::uuid AND of_id=$2 AND status = 'RUNNING' FOR UPDATE`,
      [params.machine_id,params.of_id]
    );
  }

  return { of, operation };
}

/** L'OF doit être dans un état exécutable — on ne pointe pas sur un OF clos. */
function assertOfExecutable(statut: string) {
  const executable = ["EN_COURS", "EN_PAUSE"];
  if (!executable.includes(statut)) {
    throw new HttpError(
      422,
      "PRODUCTION_EXECUTION_OF_NOT_EXECUTABLE",
      `Cet ordre de fabrication est en statut ${statut} : il n'accepte plus de pointage.`
    );
  }
}

function assertOperationExecutable(operation: { status: string } | null) {
  if (!operation) return;
  if (operation.status === "DONE") {
    throw new HttpError(
      409,
      "OF_OPERATION_ALREADY_DONE",
      "Cette opération est déclarée terminée : rouvrez-la avant de pointer."
    );
  }
  if (operation.status === "BLOCKED") {
    throw new HttpError(
      409,
      "OF_OPERATION_BLOCKED",
      "Cette opération est suspendue : débloquez-la avant de pointer."
    );
  }
}

async function incrementLegacyOfQuantities(
  tx: DbQueryer,
  ofId: number,
  operationId: string | null,
  delta: { qty_good: number; qty_scrap: number },
  actorId: number,
) {
  // Preserve the historical baseline on the OF. Only a declaration on
  // the final active phase adds finished parts to it.
  await tx.query(
    `UPDATE public.ordres_fabrication
     SET quantite_bonne = quantite_bonne + CASE WHEN $5::uuid IS NULL OR $5::uuid = (
       SELECT op.id FROM public.of_operations op
       WHERE op.of_id = $1::bigint AND op.status::text <> 'CANCELLED'
         AND (op.revision_id IS NULL OR EXISTS (
           SELECT 1 FROM public.of_revisions r WHERE r.id = op.revision_id AND r.statut = 'ACTIVE'
         ))
       ORDER BY op.phase DESC, op.id DESC LIMIT 1
     ) THEN $2 ELSE 0 END,
     quantite_rebut = quantite_rebut + $3, updated_at = now(), updated_by = $4::int
     WHERE id = $1::bigint`,
    [ofId, delta.qty_good, delta.qty_scrap, actorId, operationId],
  );
}

/** Une maintenance bloquante interdit le démarrage : elle n'est pas contournable. */
async function assertMachineAvailable(tx: DbQueryer, machineId: string | null | undefined) {
  if (!machineId) return;
  const res = await tx.query<{ status: string | null; is_available: boolean; archived_at: string | null }>(
    `SELECT status::text AS status,is_available,archived_at::text FROM public.machines WHERE id = $1::uuid FOR SHARE`,
    [machineId]
  );
  const row = res.rows[0];
  if (!row) {
    throw new HttpError(404, "MACHINE_NOT_FOUND", "Machine introuvable.", { machine_id: machineId });
  }
  const blocking = [
    "HORS_SERVICE",
    "OUT_OF_SERVICE",
    "MAINTENANCE",
    "EN_MAINTENANCE",
    "IN_MAINTENANCE",
    "INDISPONIBLE",
  ];
  if (row.archived_at || row.is_available===false || (row.status && blocking.includes(row.status))) {
    throw new HttpError(
      409,
      "PRODUCTION_EXECUTION_MACHINE_UNAVAILABLE",
      `Cette machine est en statut ${row.status} : le pointage est refusé.`,
      { machine_id: machineId, statut: row.status }
    );
  }
  await assertMaintenanceMachineUnblockedTx(tx,machineId);
  if((await tx.query(`SELECT u.id FROM public.production_machine_unavailability u JOIN public.planning_events e ON e.id=u.planning_event_id WHERE u.machine_id=$1::uuid AND u.archived_at IS NULL AND e.archived_at IS NULL AND e.status NOT IN ('DONE','CANCELLED') AND e.start_ts<=statement_timestamp() AND e.end_ts>statement_timestamp() LIMIT 1`,[machineId])).rows.length) {
    throw new HttpError(409,"PRODUCTION_EXECUTION_MACHINE_UNAVAILABLE","Une indisponibilité est en cours dans le planning de cette machine.",{machine_id:machineId});
  }
}

async function resolveSeries(tx: DbQueryer, ofId:number, operationId:string | null | undefined, groupId:string) {
  const phase = (await readSeriesPhases(tx,[ofId])).find(row => row.groupId===groupId &&
    row.baseOfId===ofId && row.leader===operationId)
  if(!phase) throw new HttpError(409,"MACHINING_SERIES_CHANGED","La série a changé. Actualisez les deux OF.")
  return phase
}

async function checkSeriesClock(tx:DbQueryer, phase:SeriesPhase, machineId:string|null, starting:boolean) {
  const current = (await tx.query<{available:boolean; open_clock:boolean}>(`
    SELECT EXISTS (
      SELECT 1 FROM public.planning_events e JOIN public.of_operations a ON a.id=e.of_operation_id
      JOIN public.of_operations b ON b.id=$2::uuid
      WHERE e.of_operation_id=$1::uuid AND e.archived_at IS NULL AND e.status NOT IN ('DONE','CANCELLED')
        AND e.machine_id=$3::uuid AND a.machine_id=e.machine_id AND b.machine_id=e.machine_id
        AND (to_jsonb(a)->>'machining_series_leader_id')::uuid=a.id
        AND (to_jsonb(b)->>'machining_series_leader_id')::uuid=a.id
        AND a.status IN ('TODO','RUNNING') AND b.status IN ('TODO','RUNNING')
    ) AS available, EXISTS (
      SELECT 1 FROM public.production_pointages p
      WHERE p.operation_id IN ($1::uuid,$2::uuid) AND (p.status='RUNNING' OR (${resumablePauseSql}))
    ) AS open_clock`,[phase.leader,phase.follower,machineId])).rows[0]
  if (!current?.available) throw new HttpError(409,"MACHINING_SERIES_NOT_PLANNED","Planifiez les deux OF sur le même créneau et la même machine.")
  if(starting && current.open_clock) throw new HttpError(409,"MACHINING_SERIES_CLOCK_EXISTS","La série a déjà un pointage en cours ou en pause.")
}

async function authorizeSecondOperation(
  tx:PoolClient, phase:SeriesPhase, operatorId:number, machineId:string|null, warnings:string[]|undefined, starting:boolean
) {
  const authorization=await assertMaterialOperationStartTx(tx,phase.additionalOfId,phase.follower,undefined,machineId,warnings)
  const {of,operation}=await lockExecutionContext(tx,{
    of_id:phase.additionalOfId,operation_id:phase.follower,operator_user_id:operatorId,machine_id:machineId,
    expectedSeriesOwner:phase.leader,
  })
  if(!authorization) assertOfExecutable(of.statut)
  assertOperationExecutable(operation)
  await checkSeriesClock(tx,phase,machineId,starting)
  return {ofId:phase.additionalOfId,operation,authorization}
}

/* -------------------------------------------------------------------------- */
/* Démarrage d'un segment                                                     */
/* -------------------------------------------------------------------------- */

export async function repoStartExecution(params: {
  body: StartExecutionBodyDTO;
  operatorUserId: number;
  idempotencyKey: string;
  audit: AuditContext;
  sessionId?: string | null;
  previousSegmentId?: string | null;
  segmentIndex?: number;
  source?: string;
  transactionHooks?: ProductionExecutionTransactionHooks<{ id: string }>;
}): Promise<ExecutionListItem> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await params.transactionHooks?.beforeEffect(client);

    const replay = await reserveIdempotencyKey<{ id: string }>(client, {
      key: params.idempotencyKey,
      scope: "production.execution.start",
      payload: { ...params.body, operator_user_id: params.operatorUserId },
      user_id: params.audit.user_id,
    });
    if (replay.replayed) {
      await params.transactionHooks?.beforeCommit(client, replay.body);
      await client.query("COMMIT");
      const existing = await repoGetExecution({ id: replay.body.id });
      if (!existing) throw new HttpError(409, "PRODUCTION_EXECUTION_REPLAY_LOST", "Rejeu impossible.");
      return existing;
    }

    if(params.body.machining_group_id) await client.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE")
    const phase=params.body.machining_group_id
      ? await resolveSeries(client,params.body.of_id,params.body.operation_id,params.body.machining_group_id)
      : null
    if(phase && (params.body.start_ts||params.body.reopen_empty_operation||!["SETUP","PRODUCTION"].includes(params.body.activity_code))) individualOperationConflict()
    const reopen = params.body.reopen_empty_operation === true;
    if (reopen && (params.body.activity_code !== "PRODUCTION" || params.body.start_ts))
      throw new HttpError(409, "OPERATION_REOPEN_UNAVAILABLE", "Reprenez cette découpe en production à l’heure actuelle.");
    const materialAuthorization = await assertMaterialOperationStartTx(client,params.body.of_id,params.body.operation_id,
      params.body.expected_readiness_version,params.body.machine_id,params.body.acknowledged_warning_codes??[],reopen,undefined,{
        operatorId: params.operatorUserId, sessionId: params.sessionId ?? null, workstation: params.body.poste_id ?? null,
        expected: params.body.expected_partial_warning_version,
      });
    const assignedMachine = params.body.machine_id ?? materialAuthorization?.operation.machineId ?? null;
    if (reopen && !materialAuthorization)
      throw new HttpError(409, "OPERATION_REOPEN_UNAVAILABLE", "La disponibilité de cette découpe doit être vérifiée.");
    const { of, operation } = await lockExecutionContext(client, {
      of_id: params.body.of_id,
      operation_id: params.body.operation_id ?? null,
      operator_user_id: params.operatorUserId,
      machine_id: assignedMachine,
      expectedSeriesOwner:phase?.leader,
    });

    const assignedPoste = await resolveExecutionWorkstation(client, operation, assignedMachine, params.body.poste_id);
    if (!materialAuthorization) assertOfExecutable(of.statut);
    if (reopen && operation?.status !== "DONE")
      throw new HttpError(409, "OPERATION_REOPEN_UNAVAILABLE", "Cette découpe a déjà changé d’état.");
    if (!reopen) assertOperationExecutable(operation);
    await assertMachineAvailable(client, params.body.machine_id??operation?.machine_id);
    const second=phase ? await authorizeSecondOperation(client,phase,params.operatorUserId,assignedMachine,
      params.body.acknowledged_warning_codes??[],true) : null;

    const activity = await loadActivity(client, params.body.activity_code);
    assertReasonProvided(activity, params.body.comment ?? params.body.retroactive_reason ?? null);

    // Saisie rétroactive : bornée et motivée. Sans motif, on refuse plutôt que
    // d'accepter silencieusement un horodatage fourni par le client.
    const isRetroactive = Boolean(params.body.start_ts);
    if (isRetroactive && materialAuthorization && ["BROUILLON","PLANIFIE"].includes(of.statut)) {
      throw new HttpError(409,"OPERATION_FIRST_START_REQUIRED","Le premier démarrage de fabrication doit être enregistré au moment de l’action. Les corrections restent disponibles après démarrage.");
    }
    if (isRetroactive) {
      if (!params.body.retroactive_reason) {
        throw new HttpError(
          422,
          "PRODUCTION_EXECUTION_RETROACTIVE_REASON_REQUIRED",
          "Une saisie rétroactive doit être motivée."
        );
      }
      assertRetroactiveAllowed(params.body.start_ts as string, new Date().toISOString());
    }

    // Le type de ressource suit la catégorie si l'appelant ne l'impose pas :
    // le référentiel gouverne, le client ne devine pas.
    const timeType =
      params.body.time_type ?? activity.legacy_time_type ?? ("OPERATEUR" as const);

    // Contexte technique figé : la gamme peut être révisée pendant l'exécution,
    // la déclaration doit rester lisible telle qu'elle a été faite.
    const snapshot = {
      captured_at: new Date().toISOString(),
      of_numero: null as string | null,
      operation_phase: operation?.phase ?? null,
      activity_code: activity.code,
      activity_label: activity.label,
      material_authorization: materialAuthorization,
      ...(phase ? {machining_series:phase,additional_authorization:second?.authorization} : {}),
    };

    const sessionId = params.sessionId ?? null;

    const inserted = await client.query<{ id: string }>(
      `
        INSERT INTO public.production_pointages (
          of_id, operation_id, affaire_id, piece_technique_id,
          machine_id, poste_id, operator_user_id,
          time_type, activity_code,
          start_ts, status,
          comment, session_id, previous_segment_id, segment_index,
          source, idempotency_key, context_snapshot, is_retroactive,
          created_for_other_reason,
          created_by, updated_by
        )
        SELECT
          $1::bigint,
          $2::uuid,
          o.affaire_id,
          o.piece_technique_id,
          $3::uuid, $4::uuid, $5::int,
          $6::production_pointage_time_type, $7::text,
          COALESCE($8::timestamptz, now()), 'RUNNING'::production_pointage_status,
          $9, COALESCE($10::uuid, gen_random_uuid()), $11::uuid, $12::int,
          $13::text, $14::text, $15::jsonb, $16::boolean,
          $17,
          $18::int, $18::int
        FROM public.ordres_fabrication o
        WHERE o.id = $1::bigint
        RETURNING id::text AS id
      `,
      [
        params.body.of_id,
        params.body.operation_id ?? null,
        assignedMachine,
        assignedPoste,
        params.operatorUserId,
        timeType,
        activity.code,
        params.body.start_ts ?? null,
        params.body.comment ?? null,
        sessionId,
        params.previousSegmentId ?? null,
        params.segmentIndex ?? 1,
        params.source ?? (isRetroactive ? "RETROACTIVE" : "CANONICAL"),
        params.idempotencyKey,
        JSON.stringify(snapshot),
        isRetroactive,
        params.body.for_other_reason ?? null,
        params.audit.user_id,
      ]
    );

    const id = inserted.rows[0]?.id;
    if (!id) {
      throw new HttpError(404, "OF_NOT_FOUND", "Ordre de fabrication introuvable.");
    }

    await insertExecutionEvent(client, {
      pointage_id: id,
      event_type: "START",
      user_id: params.audit.user_id,
      new_values: {
        of_id: params.body.of_id,
        operation_id: params.body.operation_id ?? null,
        ...(phase ? {machining_series:phase} : {}),
        machine_id: assignedMachine,
        activity_code: activity.code,
        operator_user_id: params.operatorUserId,
        is_retroactive: isRetroactive,
      },
      note: params.body.retroactive_reason ?? params.body.for_other_reason ?? null,
    });

    for(const entry of [{ofId:params.body.of_id,operation,authorization:materialAuthorization},...(second?[second]:[])]) {
      const {ofId,operation:target,authorization}=entry;
    // With the material workflow, Complet prepares the dossier and this real,
      // guarded operation start enters fabrication. Legacy dossiers keep their
      // previous explicit-release policy.
      if (authorization) {
        // Keep the existing immutable manufacturing-entry ledger. This decision
        // records the operator's first real start and its operation/quantity scope;
        // it does not authorize every later operation of the OF.
        await client.query(`INSERT INTO public.of_release_decisions(of_id,decision,override,evidence,decided_by)
          SELECT o.id,'RELEASED',false,jsonb_build_object('scope','OPERATION_START','pointage_id',$2::text,
            'operation_authorization',$3::jsonb,'dossier_validation_id',v.id::text),$4
          FROM public.ordres_fabrication o JOIN public.of_dossier_validations v ON v.of_id=o.id AND v.invalidated_at IS NULL
          WHERE o.id=$1 AND o.statut IN ('BROUILLON','PLANIFIE')
          ON CONFLICT(of_id) DO NOTHING`,[ofId,id,JSON.stringify(authorization),params.audit.user_id]);
        await client.query(`UPDATE public.ordres_fabrication
        SET statut='EN_COURS'::public.of_status,date_lancement_reelle=COALESCE(date_lancement_reelle,CURRENT_DATE),updated_at=now(),updated_by=$2
        WHERE id=$1 AND statut IN ('BROUILLON','PLANIFIE','EN_PAUSE')`,[ofId,params.audit.user_id]);
      }

      if (target && target.status !== "RUNNING") {
        await client.query(
          `
            UPDATE public.of_operations
            SET status = 'RUNNING'::of_operation_status,
                started_at = COALESCE(started_at, now()),
                ended_at = NULL,
                updated_at = now()
            WHERE id = $1::uuid
          `,
          [target.id]
        );
      }
    }

    await insertAuditLog(client, params.audit, {
      action: "production.execution.start",
      entity_type: "production_pointages",
      entity_id: id,
      details: {
        of_id: params.body.of_id,
        operation_id: params.body.operation_id ?? null,
        machine_id: assignedMachine,
        activity_code: activity.code,
        operator_user_id: params.operatorUserId,
        on_behalf: params.operatorUserId !== params.audit.user_id,
        ...(phase ? {machining_series:phase} : {}),
        ...(reopen ? { reopened_empty_cut: true, previous_status: "DONE" } : {}),
      },
    });

    await storeIdempotentResponse(client, params.idempotencyKey, { id });
    await params.transactionHooks?.beforeCommit(client, { id });
    if (materialAuthorization) await reconcileCommandeForOf(client, params.body.of_id, params.audit.user_id);
    if (second?.authorization) await reconcileCommandeForOf(client, second.ofId, params.audit.user_id);
    await client.query("COMMIT");

    const created = await repoGetExecution({ id });
    if (!created) throw new HttpError(500, "PRODUCTION_EXECUTION_READ_BACK_FAILED", "Relecture impossible.");
    return created;
  } catch (err) {
    await client.query("ROLLBACK");
    return translateConcurrencyError(err);
  } finally {
    client.release();
  }
}

/* -------------------------------------------------------------------------- */
/* Arrêt d'un segment                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Arrête le segment actif. NE TERMINE PAS l'opération et NE DÉCLARE AUCUNE
 * quantité : ces deux effets relèvent de la commande atomique de fin
 * d'opération, jamais d'un simple arrêt de timer.
 */
export async function repoStopExecution(params: {
  id: string;
  body: StopExecutionBodyDTO;
  idempotencyKey: string;
  actorRole: string | null | undefined;
  audit: AuditContext;
  eventType?: ExecutionEventType;
  transactionHooks?: ProductionExecutionTransactionHooks<{ id: string }>;
}): Promise<ExecutionListItem> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await params.transactionHooks?.beforeEffect(client);

    const replay = await reserveIdempotencyKey<{ id: string }>(client, {
      key: params.idempotencyKey,
      scope: "production.execution.stop",
      payload: { id: params.id, ...params.body },
      user_id: params.audit.user_id,
    });
    if (replay.replayed) {
      await params.transactionHooks?.beforeCommit(client, replay.body);
      await client.query("COMMIT");
      const existing = await repoGetExecution({ id: params.id });
      if (!existing) throw new HttpError(409, "PRODUCTION_EXECUTION_REPLAY_LOST", "Rejeu impossible.");
      return existing;
    }

    const current = await lockPointage(client, params.id);
    assertOwnershipOrSupervision({
      actorUserId: params.audit.user_id,
      actorRole: params.actorRole,
      ownerUserId: current.operator_user_id,
      action: "arrêt",
    });
    assertMutable(current);

    if (current.status !== "RUNNING") {
      throw new HttpError(
        409,
        "PRODUCTION_EXECUTION_NOT_RUNNING",
        "Ce pointage n'est pas en cours : il a déjà été arrêté."
      );
    }
    assertExecutionTransition("RUNNING", "DONE");

    if (params.body.end_ts && !params.body.retroactive_reason) {
      throw new HttpError(
        422,
        "PRODUCTION_EXECUTION_RETROACTIVE_REASON_REQUIRED",
        "Un horodatage d'arrêt imposé doit être motivé."
      );
    }
    if (params.body.end_ts) {
      const minutes = computeDurationMinutes(current.start_ts, params.body.end_ts);
      assertPlausibleDuration(minutes);
    }

    const stopped = await client.query<{ duration_minutes: number | null }>(
      `
        UPDATE public.production_pointages
        SET status = 'DONE'::production_pointage_status,
            end_ts = COALESCE($2::timestamptz, now()),
            comment = COALESCE($3, comment),
            updated_at = now(),
            updated_by = $4::int
        WHERE id = $1::uuid AND status = 'RUNNING'
        RETURNING duration_minutes
      `,
      [params.id, params.body.end_ts ?? null, params.body.comment ?? null, params.audit.user_id]
    );

    if (!stopped.rows[0]) {
      // Une autre requête a arrêté le pointage entre le verrou et l'UPDATE.
      throw new HttpError(
        409,
        "PRODUCTION_EXECUTION_ALREADY_STOPPED",
        "Ce pointage vient d'être arrêté par une autre action."
      );
    }

    await insertExecutionEvent(client, {
      pointage_id: params.id,
      event_type: params.eventType ?? "STOP",
      user_id: params.audit.user_id,
      old_values: { status: "RUNNING" },
      new_values: { status: "DONE", duration_minutes: stopped.rows[0].duration_minutes },
      note: params.body.retroactive_reason ?? null,
    });

    // Source unique du temps réel : recalcul complet, jamais incrémental.
    if (current.operation_id) {
      await client.query(`SELECT public.fn_production_recompute_operation_real_time($1::uuid)`, [
        current.operation_id,
      ]);
    }

    await insertAuditLog(client, params.audit, {
      action: "production.execution.stop",
      entity_type: "production_pointages",
      entity_id: params.id,
      details: {
        of_id: current.of_id,
        operation_id: current.operation_id,
        duration_minutes: stopped.rows[0].duration_minutes,
      },
    });

    await storeIdempotentResponse(client, params.idempotencyKey, { id: params.id });
    await params.transactionHooks?.beforeCommit(client, { id: params.id });
    await client.query("COMMIT");

    const updated = await repoGetExecution({ id: params.id });
    if (!updated) throw new HttpError(500, "PRODUCTION_EXECUTION_READ_BACK_FAILED", "Relecture impossible.");
    return updated;
  } catch (err) {
    await client.query("ROLLBACK");
    return translateConcurrencyError(err);
  } finally {
    client.release();
  }
}

type LockedPointage = {
  id: string;
  of_id: number;
  operation_id: string | null;
  machine_id: string | null;
  poste_id: string | null;
  operator_user_id: number;
  activity_code: string | null;
  time_type: string;
  status: "RUNNING" | "DONE" | "CANCELLED" | "CORRECTED";
  start_ts: string;
  end_ts: string | null;
  session_id: string | null;
  segment_index: number;
  validated_at: string | null;
  submitted_at: string | null;
  updated_at: string;
};

async function lockPointage(tx: DbQueryer, id: string): Promise<LockedPointage> {
  const res = await tx.query<LockedPointage>(
    `
      SELECT id::text AS id, of_id::int AS of_id, operation_id::text AS operation_id,
             machine_id::text AS machine_id, poste_id::text AS poste_id,
             operator_user_id, activity_code, time_type::text AS time_type,
             status::text AS status, start_ts, end_ts,
             session_id::text AS session_id, segment_index,
             validated_at, submitted_at, updated_at
      FROM public.production_pointages
      WHERE id = $1::uuid
      FOR UPDATE
    `,
    [id]
  );
  const row = res.rows[0];
  if (!row) {
    throw new HttpError(404, "PRODUCTION_EXECUTION_NOT_FOUND", "Pointage introuvable.", { id });
  }
  return row;
}

/* -------------------------------------------------------------------------- */
/* Pause / reprise / changement — segments immuables                          */
/* -------------------------------------------------------------------------- */

/**
 * Un changement (activité, machine, opérateur) ou une pause CLÔTURE le segment
 * courant et en OUVRE un nouveau. Aucun segment passé n'est réécrit : c'est ce
 * qui rend l'historique opposable.
 */
export async function repoTransitionSegment(params: {
  id: string;
  kind: "PAUSE" | "RESUME" | "CHANGE" | "INCIDENT";
  body: PauseExecutionBodyDTO | ResumeExecutionBodyDTO | ChangeExecutionBodyDTO | IncidentExecutionBodyDTO;
  idempotencyKey: string;
  actorRole: string | null | undefined;
  audit: AuditContext;
  transactionHooks?: ProductionExecutionTransactionHooks<{id:string}>;
}): Promise<ExecutionListItem> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await params.transactionHooks?.beforeEffect(client);

    const replay = await reserveIdempotencyKey<{ id: string }>(client, {
      key: params.idempotencyKey,
      scope: `production.execution.${params.kind.toLowerCase()}`,
      payload: { id: params.id, ...params.body },
      user_id: params.audit.user_id,
    });
    if (replay.replayed) {
      await client.query("COMMIT");
      const existing = await repoGetExecution({ id: replay.body.id });
      if (!existing) throw new HttpError(409, "PRODUCTION_EXECUTION_REPLAY_LOST", "Rejeu impossible.");
      return existing;
    }

    if(params.kind==='RESUME'||params.kind==='CHANGE'){
      const hint=(await client.query<{of_id:number;operation_id:string|null;machine_id:string|null;series_owner:string|null}>(
        "SELECT p.of_id::int,p.operation_id::text,p.machine_id::text,to_jsonb(op)->>'machining_series_leader_id' AS series_owner FROM public.production_pointages p LEFT JOIN public.of_operations op ON op.id=p.operation_id WHERE p.id=$1::uuid",[params.id])).rows[0];
      if(hint){
        const assigned='machine_id' in params.body && params.body.machine_id !== undefined ? params.body.machine_id : hint.machine_id;
        await assertMaterialOperationStartTx(client,hint.of_id,hint.operation_id,undefined,assigned);
        if(hint.series_owner) {
          const phase=(await readSeriesPhases(client,[hint.of_id])).find(p=>p.leader===hint.operation_id);
          if(!phase || assigned!==hint.machine_id) individualOperationConflict();
          await authorizeSecondOperation(client,phase,params.audit.user_id,assigned,undefined,false);
          if(params.kind==='RESUME' && (await client.query(
            "SELECT id FROM public.production_pointages WHERE operation_id=$1::uuid AND status='RUNNING' AND id<>$2::uuid",
            [phase.leader,params.id])).rowCount) individualOperationConflict();
        }
      }
    }
    const current = await lockPointage(client, params.id);
    assertOwnershipOrSupervision({
      actorUserId: params.audit.user_id,
      actorRole: params.actorRole,
      ownerUserId: current.operator_user_id,
      action: params.kind.toLowerCase(),
    });
    assertMutable(current);

    const resumingPause=params.kind==='RESUME'&&current.status==='DONE';
    if(resumingPause){
      const paused = await client.query(
        `SELECT p.id FROM public.production_pointages p WHERE p.id=$1::uuid AND ${resumablePauseSql}`,
        [params.id]
      )
      if (!paused.rows.length) throw new HttpError(
        409, "PRODUCTION_EXECUTION_PAUSE_CHANGED",
        "Cette pause a déjà été reprise ou ne peut plus être reprise. Actualisez l’opération."
      )
    }
    if (current.status !== "RUNNING"&&!resumingPause) {
      throw new HttpError(
        409,
        "PRODUCTION_EXECUTION_NOT_RUNNING",
        "Ce pointage n'est pas en cours : aucune transition possible."
      );
    }

    const body = params.body as ChangeExecutionBodyDTO & IncidentExecutionBodyDTO;

    if ((params.kind === "RESUME" || params.kind === "CHANGE") && current.operation_id && (current.poste_id || body.poste_id)) {
      await assertManualWorkstationUnchanged(client, current.operation_id, body.poste_id ?? current.poste_id!,
        body.machine_id === undefined ? current.machine_id : body.machine_id);
    }

    // 1) Clôture du segment courant. La convention [début, fin) garantit que la
    // minute de bascule n'est comptée qu'une fois.
    const closed = resumingPause?{rows:[{duration_minutes:null,end_ts:current.end_ts}]}:await client.query<{ duration_minutes: number | null; end_ts: string }>(
      `
        UPDATE public.production_pointages
        SET status = 'DONE'::production_pointage_status,
            end_ts = now(),
            updated_at = now(),
            updated_by = $2::int
        WHERE id = $1::uuid AND status = 'RUNNING'
        RETURNING duration_minutes, end_ts
      `,
      [params.id, params.audit.user_id]
    );
    if (!closed.rows[0]) {
      throw new HttpError(
        409,
        "PRODUCTION_EXECUTION_ALREADY_STOPPED",
        "Ce pointage vient d'être arrêté par une autre action."
      );
    }

    const eventType: ExecutionEventType =
      params.kind === "PAUSE"
        ? "PAUSE"
        : params.kind === "RESUME"
          ? "RESUME"
          : params.kind === "INCIDENT"
            ? "INCIDENT"
            : body.operator_user_id !== undefined
              ? "CHANGE_OPERATOR"
              : body.machine_id !== undefined
                ? "CHANGE_MACHINE"
                : "CHANGE_ACTIVITY";

    await insertExecutionEvent(client, {
      pointage_id: params.id,
      event_type: eventType,
      user_id: params.audit.user_id,
      old_values: {
        activity_code: current.activity_code,
        machine_id: current.machine_id,
        operator_user_id: current.operator_user_id,
      },
      new_values: {
        activity_code: body.activity_code ?? current.activity_code,
        machine_id: body.machine_id === undefined ? current.machine_id : body.machine_id,
        operator_user_id: body.operator_user_id ?? current.operator_user_id,
        closed_duration_minutes: closed.rows[0].duration_minutes,
      },
      note: body.reason ?? body.comment ?? null,
    });

    if (current.operation_id) {
      await client.query(`SELECT public.fn_production_recompute_operation_real_time($1::uuid)`, [
        current.operation_id,
      ]);
    }

    // 2) Une PAUSE n'ouvre pas de nouveau segment de travail : le temps
    // s'arrête. La reprise en ouvrira un.
    let nextId: string | null = null;
    if (params.kind !== "PAUSE") {
      const nextActivityCode = body.activity_code ?? current.activity_code ?? "PRODUCTION";
      const activity = await loadActivity(client, nextActivityCode);
      if (params.kind === "INCIDENT") {
        assertReasonProvided(activity, body.reason ?? null);
      }

      const nextOperator = body.operator_user_id ?? current.operator_user_id;
      const nextMachine = body.machine_id === undefined ? current.machine_id : body.machine_id;
      if (params.kind === "INCIDENT" && body.stops_machine) {
        if (!nextMachine) throw new HttpError(422, "PRODUCTION_INCIDENT_MACHINE_REQUIRED", "Ce pointage doit être associé à la machine arrêtée.");
        // Le statut du parc s'applique à l'atelier et à la capacité du planning.
        // Une remise en service relève de la commande de modification du parc.
        const changed = await client.query(
          `UPDATE public.machines SET status='OUT_OF_SERVICE',updated_at=now(),updated_by=$2
           WHERE id=$1::uuid AND status='ACTIVE' AND archived_at IS NULL RETURNING id`,
          [nextMachine, params.audit.user_id]
        );
        if (changed.rowCount) await insertAuditLog(client, params.audit, {
          action: "production.machines.breakdown", entity_type: "machines", entity_id: nextMachine,
          details: { pointage_id: params.id, of_id: current.of_id, reason: body.reason, status: "OUT_OF_SERVICE" },
        });
      } else {
        await assertMachineAvailable(client, nextMachine);
      }

      // Verrou sur le nouvel opérateur/nouvelle machine avant insertion.
      await client.query(
        `SELECT id FROM public.production_pointages WHERE operator_user_id = $1::int AND of_id=$2 AND status = 'RUNNING' FOR UPDATE`,
        [nextOperator,current.of_id]
      );

      const ins = await client.query<{ id: string }>(
        `
          INSERT INTO public.production_pointages (
            of_id, operation_id, affaire_id, piece_technique_id,
            machine_id, poste_id, operator_user_id,
            time_type, activity_code, start_ts, status, comment,
            session_id, previous_segment_id, segment_index, source,
            context_snapshot, created_by, updated_by
          )
          SELECT
            p.of_id, p.operation_id, p.affaire_id, p.piece_technique_id,
            $2::uuid, COALESCE($3::uuid, p.poste_id), $4::int,
            COALESCE($5::production_pointage_time_type, p.time_type),
            $6::text,
            now(),
            'RUNNING'::production_pointage_status,
            $7,
            COALESCE(p.session_id, p.id),
            p.id,
            p.segment_index + 1,
            'CANONICAL',
            p.context_snapshot,
            $8::int, $8::int
          FROM public.production_pointages p
          WHERE p.id = $1::uuid
          RETURNING id::text AS id
        `,
        [
          params.id,
          nextMachine,
          body.poste_id === undefined ? null : body.poste_id,
          nextOperator,
          activity.legacy_time_type,
          activity.code,
          body.comment ?? null,
          params.audit.user_id,
        ]
      );
      nextId = ins.rows[0]?.id ?? null;

      if (nextId) {
        await insertExecutionEvent(client, {
          pointage_id: nextId,
          event_type: params.kind === "RESUME" ? "RESUME" : "START",
          user_id: params.audit.user_id,
          new_values: {
            activity_code: activity.code,
            machine_id: nextMachine,
            operator_user_id: nextOperator,
            previous_segment_id: params.id,
          },
          note: body.reason ?? null,
        });
      }
    }

    await insertAuditLog(client, params.audit, {
      action: `production.execution.${params.kind.toLowerCase()}`,
      entity_type: "production_pointages",
      entity_id: params.id,
      details: {
        of_id: current.of_id,
        operation_id: current.operation_id,
        next_pointage_id: nextId,
        activity_code: body.activity_code ?? current.activity_code,
        stops_machine: Boolean(body.stops_machine),
        reason: body.reason ?? null,
      },
    });

    const responseId = nextId ?? params.id;
    await storeIdempotentResponse(client, params.idempotencyKey, { id: responseId });
    await client.query("COMMIT");

    const result = await repoGetExecution({ id: responseId });
    if (!result) throw new HttpError(500, "PRODUCTION_EXECUTION_READ_BACK_FAILED", "Relecture impossible.");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    return translateConcurrencyError(err);
  } finally {
    client.release();
  }
}

/* -------------------------------------------------------------------------- */
/* Fin d'opération — commande métier atomique                                 */
/* -------------------------------------------------------------------------- */

export type FinishOperationPreview = {
  series_preview?: { group_id: string; additional: FinishOperationPreview };
  of: { id: number; numero: string; quantite_lancee: number; quantite_bonne: number; quantite_rebut: number };
  operation: { id: string; phase: number; designation: string; status: string; temps_total_real: number; target_quantity: number };
  active_segment: { id: string; elapsed_minutes: number } | null;
  declared: { qty_good: number; qty_scrap: number; qty_rework: number; qty_pending_control: number };
  already_declared: { qty_good: number; qty_scrap: number; qty_rework: number; qty_pending_control: number };
  qty_good_total?: number;
  remaining_before: number;
  remaining_after: number;
  upstream_scrap_gap?: number;
  cut_shortfall?: { of_number: string; missing_pieces: number }[];
  will_stop_segment: boolean;
  will_complete_operation: boolean;
  simple_validation_allowed?: boolean;
  final_operation: boolean;
  stock_receipt_allowed?: false;
  requires_quality_decision: boolean;
  warnings: string[];
  /** Empreinte de l'aperçu : la confirmation doit la présenter à l'identique. */
  preview_hash: string;
};

function quantityAdded(body: { qty_good?: number; qty_good_total?: number }, alreadyGood: number): number {
  if (body.qty_good_total === undefined) return body.qty_good ?? 0;
  if (body.qty_good) {
    throw new HttpError(422, "PRODUCTION_QUANTITY_TOTAL_CONFLICT", "Saisissez soit le total de pièces bonnes, soit une quantité à ajouter.");
  }
  // Compare integer ten-thousandths to match the ledger's decimal precision.
  const added = Math.round(body.qty_good_total * 10_000) - Math.round(alreadyGood * 10_000);
  if (added < 0) {
    throw new HttpError(409, "PRODUCTION_QUANTITY_TOTAL_TOO_LOW",
      `Le total saisi est inférieur aux ${alreadyGood} pièces bonnes déjà déclarées. Actualisez le pointage ou utilisez la correction d’avancement.`,
      { current: alreadyGood, requested: body.qty_good_total });
  }
  return added / 10_000;
}

function assertOperationQuantityTotal(
  body: { qty_good_total?: number },
  operation: Awaited<ReturnType<typeof assertMaterialQuantityTx>>["operation"] | undefined,
  hasQuantities: boolean
) {
  if (body.qty_good_total === undefined) return;
  if (operation?.quantityKind === "POTENTIAL") {
    throw new HttpError(409, "PRODUCTION_QUANTITY_TOTAL_PHYSICAL_DEBIT_REQUIRED",
      "Déclarez les bruts de cette opération dans le débit matière pour conserver la traçabilité des barres.");
  }
  // On a READY operation, no segment has established that work could start.
  // An operator may report already executed work during a later incident.
  if (hasQuantities && operation?.status === "READY" && !operation.canStart) {
    throw new HttpError(409, "OPERATION_NOT_READY",
      "Cette opération n’est pas encore prête à recevoir des pièces. Vérifiez les blocages indiqués.", { operation });
  }
}

async function buildFinishPreview(
  tx: DbQueryer,
  params: { body: FinishOperationPreviewBodyDTO; operatorUserId: number }
  ,expectedSeriesOwner?:string
): Promise<FinishOperationPreview> {
  const ofRes = await tx.query(
    `
      SELECT o.id, o.numero, o.statut::text AS statut, o.quantite_lancee::float8 AS quantite_lancee,
             o.quantite_bonne::float8 AS quantite_bonne, o.quantite_rebut::float8 AS quantite_rebut
      FROM public.ordres_fabrication o WHERE o.id = $1::bigint
    `,
    [params.body.of_id]
  );
  const of = ofRes.rows[0];
  if (!of) throw new HttpError(404, "OF_NOT_FOUND", "Ordre de fabrication introuvable.");

  const opRes = await tx.query(
    `
      SELECT op.id::text AS id, op.phase, op.designation, op.status::text AS status,
        to_jsonb(op)->>'machining_series_leader_id' AS series_owner,
             op.temps_total_real::float8 AS temps_total_real, op.of_id::int AS of_id,
             NOT EXISTS (
               SELECT 1 FROM public.of_operations other
               WHERE other.of_id = op.of_id AND other.id <> op.id AND other.status::text <> 'CANCELLED'
                 AND (other.revision_id IS NULL OR EXISTS (
                   SELECT 1 FROM public.of_revisions r WHERE r.id = other.revision_id AND r.statut = 'ACTIVE'
                 ))
                 AND other.status::text <> 'DONE'
             ) AS final_operation
      FROM public.of_operations op WHERE op.id = $1::uuid
    `,
    [params.body.operation_id]
  );
  const operation = opRes.rows[0];
  if (!operation) throw new HttpError(404, "OF_OPERATION_NOT_FOUND", "Opération introuvable.");
  if((operation.series_owner ?? null)!==(expectedSeriesOwner ?? null)) individualOperationConflict();
  if (Number(operation.of_id) !== Number(params.body.of_id)) {
    throw new HttpError(
      422,
      "PRODUCTION_EXECUTION_OPERATION_MISMATCH",
      "Cette opération n'appartient pas à l'ordre de fabrication indiqué."
    );
  }

  const activeRes = await tx.query(
    `
      SELECT id::text AS id,
             GREATEST(0, ROUND(EXTRACT(EPOCH FROM (now() - start_ts)) / 60.0)::int) AS elapsed_minutes
      FROM public.production_pointages
      WHERE operation_id = $1::uuid AND operator_user_id = $2::int AND status = 'RUNNING'
      ORDER BY start_ts DESC LIMIT 1
    `,
    [params.body.operation_id, params.operatorUserId]
  );

  const declaredRes = await tx.query(
    `
      SELECT COALESCE(SUM(qty_good), 0)::float8 AS qty_good,
             COALESCE(SUM(qty_scrap), 0)::float8 AS qty_scrap,
             COALESCE(SUM(qty_rework), 0)::float8 AS qty_rework,
             COALESCE(SUM(qty_pending_control), 0)::float8 AS qty_pending_control
      FROM public.production_quantity_declarations
      WHERE operation_id = $1::uuid
    `,
    [params.body.operation_id]
  );

  const already = {
    qty_good: Number(declaredRes.rows[0]?.qty_good ?? 0),
    qty_scrap: Number(declaredRes.rows[0]?.qty_scrap ?? 0),
    qty_rework: Number(declaredRes.rows[0]?.qty_rework ?? 0),
    qty_pending_control: Number(declaredRes.rows[0]?.qty_pending_control ?? 0),
  };
  const declared = {
    qty_good: quantityAdded(params.body, already.qty_good),
    qty_scrap: params.body.qty_scrap ?? 0,
    qty_rework: params.body.qty_rework ?? 0,
    qty_pending_control: params.body.qty_pending_control ?? 0,
  };

  const guarded=await usesOperationReadiness(tx,params.body.of_id);
  if (!guarded) {
    assertOfExecutable(of.statut);
    assertOperationExecutable(operation);
  }
  const authorization=guarded?await assertMaterialQuantityTx(tx,params.body.of_id,params.body.operation_id,declared):null;
  assertOperationQuantityTotal(params.body, authorization?.operation, Object.values(declared).some(quantity => quantity > 0));
  if (params.body.complete_operation && authorization?.operation)
    assertAssemblyFinish(authorization.operation, Object.values(declared).reduce((sum,q)=>sum+q,0));
  if (params.body.complete_operation && authorization?.operation?.cuttingOperation
      && authorization.operation.processedQuantity === 0 && !Object.values(declared).some(qty => qty > 0)) {
    throw new HttpError(409, "CUTTING_QUANTITY_REQUIRED",
      "Déclarez les bruts bons ou rebutés avant de terminer la découpe. Pour interrompre le travail, utilisez Pause.");
  }
  const operationTarget = authorization?.operation?.targetQuantity ?? Number(of.quantite_lancee);
  const remainingBefore = operationTarget - already.qty_good - already.qty_scrap-(guarded?already.qty_rework+already.qty_pending_control:0);
  const remainingAfter = remainingBefore - declared.qty_good - declared.qty_scrap-(guarded?declared.qty_rework+declared.qty_pending_control:0);

  // Finishing with zero declared is correct only when the physical posts
  // already account for the whole unit-blank operation. Pausing and partial
  // material posts stay possible while the remaining blanks are reserved.
  if (params.body.complete_operation && authorization?.operation.precutUnits && remainingAfter > 0) {
    throw new HttpError(409, "PRECUT_MATERIAL_INCOMPLETE",
      "Enregistrez les pièces conformes et les rebuts avec leurs bruts avant de terminer. Pour interrompre le travail, utilisez Pause.",
      { remaining: remainingAfter });
  }

  const warnings: string[] = [];
  const cutShortfall: NonNullable<FinishOperationPreview["cut_shortfall"]> = [];
  if (params.body.complete_operation && authorization?.operation.blanks) {
    // Cutting yields are registered at the physical debit, including any
    // subsequent corrections. Without that debit a piece total is not proof.
    const coverage = authorization.operation.blanks;
    const shortfall = previewCutClosure(coverage);
    if (shortfall) {
      cutShortfall.push({ of_number: of.numero as string, missing_pieces: coverage.missingIfClosed });
      const link = await readSharedLink(tx, params.body.of_id);
      if (link?.base_of_id === params.body.of_id && link.shared_blank.source_cut === params.body.operation_id) {
        const secondGap = Math.max(0, link.additional_quantity - coverage.goodBlanks * link.shared_blank.additional_per_blank);
        if (secondGap) cutShortfall.push({ of_number: link.additional_number, missing_pieces: secondGap });
      }
      warnings.push(shortfall);
    }
  }
  if (declared.qty_scrap > 0) {
    warnings.push(
      "Le rebut déclaré sera transmis à la Qualité pour décision. Aucune non-conformité n'est créée automatiquement ici."
    );
  }
  if (declared.qty_pending_control > 0) {
    warnings.push("Les quantités en attente de contrôle ne sont pas disponibles en stock.");
  }
  if (remainingAfter < 0 && Object.values(declared).some(value => value > 0)) {
    assertWithinRemaining({
      declared:remainingBefore-remainingAfter, alreadyDeclared:operationTarget-remainingBefore,
      quantityTarget:operationTarget, overproductionTolerance:workshopQuantityTolerance(operationTarget),
      reason: "Tolérance atelier de 10 %",
    });
    warnings.push(`${-remainingAfter === 1 ? "1 pièce déclarée" : `${-remainingAfter} pièces déclarées`} au-delà du prévu. Tolérance atelier de 10 %.`);
  }
  const finalOperation = Boolean(params.body.complete_operation && operation.final_operation);
  const commonSplitOutput = finalOperation && (await readSymmetricOfMemberTx(tx, params.body.of_id))?.member_role === "COMMON";
  if (commonSplitOutput) {
    warnings.push("Confirmez la séparation depuis le dossier de l’OF commun.");
  } else if (finalOperation || !authorization?.operation.cuttingOperation) {
    warnings.push(finalOperation
      ? "Après validation de l’opération, la réception des pièces bonnes s’ouvre."
      : "Aucune entrée en stock avant la réception des pièces.");
  }

  const preview = {
    of: {
      id: Number(of.id),
      numero: of.numero as string,
      quantite_lancee: Number(of.quantite_lancee),
      quantite_bonne: Number(of.quantite_bonne),
      quantite_rebut: Number(of.quantite_rebut),
    },
    operation: {
      id: operation.id as string,
      phase: Number(operation.phase),
      designation: operation.designation as string,
      status: operation.status as string,
      temps_total_real: Number(operation.temps_total_real),
      target_quantity: operationTarget,
    },
    active_segment: activeRes.rows[0]
      ? { id: activeRes.rows[0].id as string, elapsed_minutes: Number(activeRes.rows[0].elapsed_minutes) }
      : null,
    declared,
    already_declared: already,
    ...(params.body.qty_good_total === undefined ? {} : { qty_good_total: params.body.qty_good_total }),
    remaining_before: remainingBefore,
    remaining_after: remainingAfter,
    ...(cutShortfall.length ? { cut_shortfall: cutShortfall } : {}),
    ...(remainingAfter > 0 && authorization?.operation.upstreamScrapGap === remainingAfter
      ? {upstream_scrap_gap: remainingAfter} : {}),
    will_stop_segment: Boolean(params.body.stop_active_segment) && Boolean(activeRes.rows[0]),
    will_complete_operation: Boolean(params.body.complete_operation),
    final_operation: finalOperation,
    ...(commonSplitOutput ? { stock_receipt_allowed: false as const } : {}),
    // The usual stock reminder is displayed on the quick form. Any
    // extra warning, quantity gap or exceptional routing needs explicit review.
    simple_validation_allowed: Boolean(params.body.complete_operation && params.body.stop_active_segment &&
      activeRes.rows[0] && remainingAfter === 0 && !commonSplitOutput && warnings.length === 1 &&
      params.body.qty_good_total !== undefined && declared.qty_scrap === 0 && declared.qty_rework === 0 &&
      declared.qty_pending_control === 0 && already.qty_pending_control === 0),
    requires_quality_decision: declared.qty_scrap > 0 || declared.qty_pending_control > 0,
    warnings,
  };

  // L'empreinte couvre l'état serveur ET l'intention : si l'un des deux bouge,
  // la confirmation est refusée plutôt qu'appliquée sur des données périmées.
  const preview_hash = fingerprintPayload("production.execution.finish", {
    of: preview.of,
    operation: preview.operation,
    declared: preview.declared,
    already_declared: preview.already_declared,
    ...(preview.cut_shortfall ? { cut_shortfall: preview.cut_shortfall } : {}),
    ...(preview.qty_good_total === undefined ? {} : { qty_good_total: preview.qty_good_total }),
    active_segment_id: preview.active_segment?.id ?? null,
    will_complete_operation: preview.will_complete_operation,
    ...(preview.final_operation ? { final_operation: true } : {}),
    ...(preview.stock_receipt_allowed === false ? { stock_receipt_allowed: false } : {}),
    ...(authorization?{authorization_version:authorization.version}:{}),
  });

  return { ...preview, preview_hash };
}

function secondaryFinishBody(body: FinishOperationPreviewBodyDTO, phase: SeriesPhase): FinishOperationPreviewBodyDTO {
  const split = body.series
  if (!split) individualOperationConflict()
  return {
    of_id: phase.additionalOfId, operation_id: phase.follower,
    qty_good_total:split.additional_qty_good_total, qty_good:0, qty_scrap:split.additional_qty_scrap,
    qty_rework:0, qty_pending_control:0, scrap_reason_code:split.additional_scrap_reason_code,
    unite:body.unite, note:body.note, complete_operation:body.complete_operation, stop_active_segment:false,
  }
}

async function pairedFinishPreview(tx:DbQueryer, params:{body:FinishOperationPreviewBodyDTO;operatorUserId:number}) {
  const {body, operatorUserId}=params
  if (!body.series || body.qty_good_total===undefined || body.qty_rework || body.qty_pending_control ||
    (body.complete_operation && !body.stop_active_segment))
    throw new HttpError(422,"MACHINING_SERIES_SPLIT_REQUIRED","Saisissez les bonnes et les rebuts de chaque OF avant de valider la série.")
  const phase=await resolveSeries(tx,body.of_id,body.operation_id,body.series.group_id)
  const additionalBody=secondaryFinishBody(body,phase)
  const base=await buildFinishPreview(tx,{body,operatorUserId},phase.leader)
  const additional=await buildFinishPreview(tx,{body:additionalBody,operatorUserId},phase.leader)
  if(!base.active_segment||additional.active_segment||base.operation.status!=="RUNNING"||additional.operation.status!=="RUNNING")
    throw new HttpError(409,"MACHINING_SERIES_NOT_RUNNING","Démarrez ou reprenez le pointage commun avant de répartir les quantités.")
  for(const item of [base,additional]){
    if(item.remaining_after < -0.00001)
      throw new HttpError(409,"MACHINING_SERIES_OVERFLOW","Le total dépasse la quantité de l’OF "+item.of.numero+".")
    if(item.declared.qty_scrap>0 && !(item===base?body.scrap_reason_code:additionalBody.scrap_reason_code))
      throw new HttpError(422,"PRODUCTION_QUANTITY_SCRAP_REASON_REQUIRED","Précisez le motif de rebut de l’OF "+item.of.numero+".")
  }
  if (phase.sharedBlank) {
    const processed = (item: FinishOperationPreview) => item.already_declared.qty_good + item.already_declared.qty_scrap +
      item.declared.qty_good + item.declared.qty_scrap
    const cycles = assertCommonCycles(phase.sharedBlank, processed(base), processed(additional))
    if (body.complete_operation && cycles < phase.sharedBlank.blanks) {
      const link = await readSharedLink(tx, phase.baseOfId)
      const feed = link && link.group_id === phase.groupId ? await readSharedFeed(tx, link) : null
      assertCommonClosure(phase.sharedBlank.blanks, cycles,
        feed?.source_current && feed.follower_current && feed.joint ? feed : null)
    }
  }
  const preview_hash=fingerprintPayload("production.execution.series.finish",{
    phase,base:base.preview_hash,additional:additional.preview_hash,stop:body.stop_active_segment,
    reason:body.scrap_reason_code??null,additional_reason:additionalBody.scrap_reason_code??null,
  })
  const preview:FinishOperationPreview={...base,preview_hash,series_preview:{group_id:phase.groupId,additional}}
  return {preview,phase,base,additional,additionalBody}
}

export async function repoPreviewFinishOperation(params: {
  body: FinishOperationPreviewBodyDTO;
  operatorUserId: number;
}): Promise<FinishOperationPreview> {
  const tx=await pool.connect();
  try{await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');const result=params.body.series ? (await pairedFinishPreview(tx,params)).preview : await buildFinishPreview(tx,params);await tx.query('COMMIT');return result;}
  catch(error){await tx.query('ROLLBACK');throw error;}finally{tx.release();}
}

/**
 * Fin d'opération en UNE transaction : verrous, arrêt du segment, validation
 * des quantités, déclaration immuable, progression, transition d'état, recalcul
 * du temps, audit. L'échec d'une étape n'en laisse aucune appliquée.
 */
type FinishResult = {
  preview:FinishOperationPreview;declaration_id:string|null;operation_status:string;
  additional_declaration_id?:string|null;additional_operation_status?:string;
}
type FinishParams = {
  body: FinishOperationBodyDTO;
  operatorUserId: number;
  idempotencyKey: string;
  actorRole: string | null | undefined;
  audit: AuditContext;
  transactionHooks?: Pick<ProductionExecutionTransactionHooks<{id: string}>, 'beforeEffect'>;
}
export async function repoFinishOperation(params:FinishParams):Promise<FinishResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await params.transactionHooks?.beforeEffect(client);

    const replay = await reserveIdempotencyKey<{
      preview: FinishOperationPreview;
      declaration_id: string | null;
      operation_status: string;
    }>(client, {
      key: params.idempotencyKey,
      scope: "production.execution.finish",
      payload: params.body,
      user_id: params.audit.user_id,
    });
    if (replay.replayed) {
      await client.query("COMMIT");
      return replay.body;
    }

    let result: FinishResult
    if (params.body.series) {
      // Same lock order as planning and release. No effect survives a failed second declaration.
      await client.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE")
      const phase=await resolveSeries(client,params.body.of_id,params.body.operation_id,params.body.series.group_id)
      const locked=await client.query(`SELECT op.id FROM public.ordres_fabrication o JOIN public.of_operations op ON op.of_id=o.id
        WHERE op.id=ANY($1::uuid[]) AND (to_jsonb(op)->>'machining_series_leader_id')::uuid=$2::uuid
        ORDER BY o.id,op.id FOR UPDATE OF o,op`,[[phase.leader,phase.follower],phase.leader])
      if (locked.rowCount!==2) individualOperationConflict()
      const split=await pairedFinishPreview(client,params)
      if (split.preview.preview_hash!==params.body.preview_hash)
        throw new HttpError(409,"PRODUCTION_EXECUTION_PREVIEW_STALE","Les quantités de la série ont changé. Vérifiez à nouveau les deux OF.")
      const primary=await finishOperationTx(client,{...params,body:{...params.body,preview_hash:split.base.preview_hash}},phase)
      const secondary=await finishOperationTx(client,{...params,
        idempotencyKey:params.idempotencyKey+":second",
        body:{...split.additionalBody,preview_hash:split.additional.preview_hash}},phase)
      const clock=split.base.active_segment!
      if(secondary.declaration_id) await insertExecutionEvent(client,{
        pointage_id:clock.id,event_type:"DECLARE_QUANTITY",user_id:params.audit.user_id,
        new_values:{declaration_id:secondary.declaration_id,of_id:phase.additionalOfId,operation_id:phase.follower,
          machining_group_id:phase.groupId,...split.additional.declared},note:params.body.note??null,
      })
      result={...primary,preview:split.preview,additional_declaration_id:secondary.declaration_id,
        additional_operation_status:secondary.operation_status}
    } else result=await finishOperationTx(client,params)
    await storeIdempotentResponse(client, params.idempotencyKey, result)
    await client.query("COMMIT")
    return result
  } catch (err) {
    await client.query("ROLLBACK")
    return translateConcurrencyError(err)
  } finally {
    client.release()
  }
}

async function finishOperationTx(client:PoolClient,params:FinishParams,phase?:SeriesPhase):Promise<FinishResult> {
    const materialExecution=await lockMaterialExecutionTx(client,params.body.of_id);
    await lockExecutionContext(client, {
      of_id: params.body.of_id,
      operation_id: params.body.operation_id,
      operator_user_id: params.operatorUserId,
      expectedSeriesOwner:phase?.leader,
    });

    // Aperçu recalculé SOUS VERROU : c'est lui qui fait foi, pas celui affiché.
    const preview = await buildFinishPreview(client, {
      body: params.body,
      operatorUserId: params.operatorUserId,
    },phase?.leader);

    if (preview.preview_hash !== params.body.preview_hash) {
      throw new HttpError(
        409,
        "PRODUCTION_EXECUTION_PREVIEW_STALE",
        "L'état a changé depuis l'aperçu : rechargez et vérifiez avant de confirmer.",
        { expected: preview.preview_hash }
      );
    }

    if (params.body.complete_operation) {
      const openLegacyLog = await client.query(
        `SELECT 1 FROM public.of_time_logs WHERE of_operation_id = $1::uuid AND ended_at IS NULL LIMIT 1`,
        [params.body.operation_id],
      );
      if (openLegacyLog.rowCount) {
        throw new HttpError(
          409,
          "PRODUCTION_EXECUTION_STILL_RUNNING",
          "Arrêtez le pointage dans le mode atelier avant de terminer cette opération.",
        );
      }
    }

    const delta = preview.declared;
    // Completing an operation after an offline quantity declaration is a real
    // state transition even when this confirmation adds no further quantity.
    // Standalone quantity declarations still reject an empty delta.
    assertFiniteQuantities(delta, { allowEmpty: true });

    if (delta.qty_scrap > 0 && !params.body.scrap_reason_code) {
      throw new HttpError(
        422,
        "PRODUCTION_QUANTITY_SCRAP_REASON_REQUIRED",
        "Une cause de rebut est obligatoire.",
        { details: { fields: { scrap_reason_code: ["Sélectionnez une cause de rebut."] } } }
      );
    }
    if (delta.qty_rework > 0 && !params.body.rework_reason_code) {
      throw new HttpError(
        422,
        "PRODUCTION_QUANTITY_REWORK_REASON_REQUIRED",
        "Une cause de reprise est obligatoire.",
        { details: { fields: { rework_reason_code: ["Sélectionnez une cause de reprise."] } } }
      );
    }

    // A finish with no new output is valid even for a historical overrun.
    if (delta.qty_good + delta.qty_scrap > 0) assertWithinRemaining({
      declared: delta.qty_good + delta.qty_scrap,
      alreadyDeclared: preview.already_declared.qty_good + preview.already_declared.qty_scrap,
      quantityTarget: preview.operation.target_quantity,
      overproductionTolerance: workshopQuantityTolerance(preview.operation.target_quantity),
      reason: params.body.overproduction_reason ?? "Tolérance atelier de 10 %",
    });

    // 1) Arrêt du segment actif, dans la même transaction.
    if (preview.will_stop_segment && preview.active_segment) {
      const stopped = await client.query(
        `
          UPDATE public.production_pointages
          SET status = 'DONE'::production_pointage_status, end_ts = now(),
              updated_at = now(), updated_by = $2::int
          WHERE id = $1::uuid AND status = 'RUNNING'
          RETURNING duration_minutes
        `,
        [preview.active_segment.id, params.audit.user_id]
      );
      if (!stopped.rows[0]) {
        throw new HttpError(
          409,
          "PRODUCTION_EXECUTION_ALREADY_STOPPED",
          "Le pointage vient d'être arrêté par une autre action : rechargez."
        );
      }
      await insertExecutionEvent(client, {
        pointage_id: preview.active_segment.id,
        event_type: "STOP",
        user_id: params.audit.user_id,
        new_values: { status: "DONE", via: "finish_operation" },
      });
    }

    // 2) Déclaration immuable en deltas.
    let declarationId: string | null = null;
    const hasQuantities =
      delta.qty_good > 0 || delta.qty_scrap > 0 || delta.qty_rework > 0 || delta.qty_pending_control > 0;

    if (params.body.qty_good_total !== undefined && !hasQuantities
        && !preview.will_stop_segment && !preview.will_complete_operation) {
      const result = { preview, declaration_id: null, operation_status: preview.operation.status };


      return result;
    }

    if (hasQuantities) {
      const ins = await client.query<{ id: string }>(
        `
          INSERT INTO public.production_quantity_declarations (
            pointage_id, of_id, operation_id,
            qty_good, qty_scrap, qty_rework, qty_pending_control,
            unite, scrap_reason_code, rework_reason_code, note,
            idempotency_key, declared_by
          )
          VALUES ($1::uuid, $2::bigint, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::int)
          RETURNING id::text AS id
        `,
        [
          preview.active_segment?.id ?? null,
          params.body.of_id,
          params.body.operation_id,
          delta.qty_good,
          delta.qty_scrap,
          delta.qty_rework,
          delta.qty_pending_control,
          params.body.unite ?? null,
          params.body.scrap_reason_code ?? null,
          params.body.rework_reason_code ?? null,
          params.body.note ?? null,
          `${params.idempotencyKey}:declaration`,
          params.audit.user_id,
        ]
      );
      declarationId = ins.rows[0]?.id ?? null;

      if (preview.active_segment?.id && declarationId) {
        await insertExecutionEvent(client, {
          pointage_id: preview.active_segment.id,
          event_type: "DECLARE_QUANTITY",
          user_id: params.audit.user_id,
          new_values: { declaration_id: declarationId, ...delta },
          note: params.body.note ?? null,
        });
      }

      // 3) Progression cumulée de l'OF. Les quantités en attente de contrôle
      // n'y entrent PAS : elles ne sont ni bonnes ni rebutées tant que la
      // Qualité n'a pas décidé.
      if(materialExecution)await syncMaterialOfQuantitiesTx(client,params.body.of_id,params.audit.user_id);
      else await incrementLegacyOfQuantities(client, params.body.of_id, params.body.operation_id, delta, params.audit.user_id);
    }

    // 4) Recalcul du temps réel depuis la source unique.
    await client.query(`SELECT public.fn_production_recompute_operation_real_time($1::uuid)`, [
      params.body.operation_id,
    ]);

    // 5) Transition d'état de l'opération, seulement si demandée.
    let operationStatus = preview.operation.status;
    if (params.body.complete_operation) {
      if (preview.operation.status === "DONE") {
        throw new HttpError(
          409,
          "OF_OPERATION_ALREADY_DONE",
          "Cette opération est déjà déclarée terminée."
        );
      }
      const stillRunning = await client.query<{ n: string }>(
        `
          SELECT count(*)::text AS n FROM public.production_pointages
          WHERE operation_id = $1::uuid AND status = 'RUNNING'
        `,
        [params.body.operation_id]
      );
      if (Number(stillRunning.rows[0]?.n ?? 0) > 0) {
        throw new HttpError(
          409,
          "PRODUCTION_EXECUTION_STILL_RUNNING",
          "Des pointages sont encore en cours sur cette opération : arrêtez-les avant de la terminer."
        );
      }
      await client.query(
        `
          UPDATE public.of_operations
          SET status = 'DONE'::of_operation_status, ended_at = now(), updated_at = now()
          WHERE id = $1::uuid
        `,
        [params.body.operation_id]
      );
      operationStatus = "DONE";
    }

    await insertAuditLog(client, params.audit, {
      action: "production.execution.finish-operation",
      entity_type: "of_operations",
      entity_id: params.body.operation_id,
      details: {
        of_id: params.body.of_id,
        declaration_id: declarationId,
        ...(phase ? {machining_group_id:phase.groupId,common_operation_id:phase.leader} : {}),
        ...delta,
        ...(preview.qty_good_total === undefined ? {} : { qty_good_total: preview.qty_good_total }),
        completed: params.body.complete_operation ?? false,
        ...(preview.remaining_after < 0 && declarationId ? {overrun: -preview.remaining_after, planned:preview.operation.target_quantity} : {}),
        note: params.body.note ?? null,
        requires_quality_decision: preview.requires_quality_decision,
        // Traçabilité explicite de ce qui N'A PAS été fait : aucune entrée en
        // stock, aucun lot, aucune NC créés par cette commande.
        no_stock_movement: true,
        no_lot_created: true,
        no_non_conformity_created: true,
      },
    });

    await syncProvisionalSubcontractDraftsTx(client,params.body.of_id,params.audit);
    const result = { preview, declaration_id: declarationId, operation_status: operationStatus };


    return result;






}

/* -------------------------------------------------------------------------- */
/* Déclaration de quantité isolée                                             */
/* -------------------------------------------------------------------------- */

type QuantityDeclarationResult = { id: string | null; qty_good_total?: number; qty_good_added?: number };

type DeclareQuantityParams = {
  body: DeclareQuantityBodyDTO;
  idempotencyKey: string;
  audit: AuditContext;
  sourceContext?: ProductionQuantitySourceContext;
  transactionHooks?: ProductionExecutionTransactionHooks<{ id: string | null }>;
  /** Server-owned transaction for the material debit; never accepted over HTTP. */
  transactionClient?: PoolClient;
  /** Prelinked by the material debit proof in that same transaction. */
  declarationId?: string;
  /** Only set after the physical cut stock movements and immutable proof are posted in this transaction. */
  trackedBarDebitId?: string;
};

export function repoDeclareQuantity(
  params: DeclareQuantityParams & { body: DeclareQuantityBodyDTO & { qty_good_total?: never } }
): Promise<{ id: string }>;
export function repoDeclareQuantity(params: DeclareQuantityParams): Promise<QuantityDeclarationResult>;
export async function repoDeclareQuantity(params: DeclareQuantityParams): Promise<QuantityDeclarationResult> {
  if(params.declarationId&&!params.transactionClient)throw new HttpError(409,'MATERIAL_DECLARATION_TRANSACTION_REQUIRED','La preuve du débit et sa déclaration doivent partager la transaction.');
  if(params.trackedBarDebitId&&(!params.transactionClient||!params.declarationId))
    throw new HttpError(409,'MATERIAL_DECLARATION_TRANSACTION_REQUIRED','Le surplus exige le débit physique dans cette transaction.');
  const client = params.transactionClient ?? await pool.connect();
  const ownsTransaction = !params.transactionClient;
  try {
    if (ownsTransaction) await client.query("BEGIN");
    await params.transactionHooks?.beforeEffect(client);

    const replay = await reserveIdempotencyKey<QuantityDeclarationResult>(client, {
      key: params.idempotencyKey,
      scope: "production.execution.declare-quantity",
      payload: params.sourceContext
        ? { ...params.body, source_context: params.sourceContext }
        : params.body,
      user_id: params.audit.user_id,
    });
    if (replay.replayed) {
      await params.transactionHooks?.beforeCommit(client, replay.body);
      if (ownsTransaction) await client.query("COMMIT");
      return replay.body;
    }

    if (params.sourceContext && !params.body.pointage_id) {
      throw new HttpError(
        409,
        "OFFLINE_POINTAGE_REQUIRED",
        "Une quantité hors ligne doit référencer son pointage de production."
      );
    }

    // Si l'opération n'est pas répétée dans le payload, le pointage fournit un
    // indice non verrouillé. La valeur définitive est relue sous verrou après
    // l'ordre global OF → opération → pointage, afin d'éviter les deadlocks.
    let operationId = params.body.operation_id ?? null;
    if (params.body.pointage_id && !operationId) {
      const hint = await client.query<{ operation_id: string | null }>(
        `SELECT operation_id::text AS operation_id
           FROM public.production_pointages
          WHERE id = $1::uuid`,
        [params.body.pointage_id]
      );
      if (!hint.rows[0]) {
        throw new HttpError(404, "PRODUCTION_EXECUTION_NOT_FOUND", "Pointage introuvable.", {
          id: params.body.pointage_id,
        });
      }
      operationId = hint.rows[0].operation_id;
    }

    const materialExecution=await lockMaterialExecutionTx(client,params.body.of_id);
    const { of, operation } = await lockExecutionContext(client, {
      of_id: params.body.of_id,
      operation_id: operationId,
      operator_user_id: params.audit.user_id,
    });
    assertOfExecutable(of.statut);
    assertOperationExecutable(operation);

    let pointage: LockedPointage | null = null;
    if (params.body.pointage_id) {
      pointage = await lockPointage(client, params.body.pointage_id);
      if (pointage.operator_user_id !== params.audit.user_id) {
        throw new HttpError(
          409,
          "PRODUCTION_QUANTITY_POINTAGE_OPERATOR_CONFLICT",
          "Ce pointage appartient à un autre opérateur."
        );
      }
      if (Number(pointage.of_id) !== Number(params.body.of_id)) {
        throw new HttpError(
          422,
          "PRODUCTION_QUANTITY_POINTAGE_OF_CONFLICT",
          "Le pointage ne concerne pas l'ordre de fabrication indiqué."
        );
      }
      if ((pointage.operation_id ?? null) !== operationId) {
        throw new HttpError(
          422,
          "PRODUCTION_QUANTITY_POINTAGE_OPERATION_CONFLICT",
          "Le pointage ne concerne pas l'opération indiquée."
        );
      }
      if (pointage.status === "CANCELLED" || pointage.status === "CORRECTED") {
        throw new HttpError(
          409,
          "PRODUCTION_QUANTITY_POINTAGE_NOT_ELIGIBLE",
          "Un pointage annulé ou corrigé ne peut pas recevoir de quantité."
        );
      }
      if (params.sourceContext) {
        if (pointage.operator_user_id !== params.sourceContext.operatorUserId) {
          throw new HttpError(
            409,
            "OFFLINE_QUANTITY_POINTAGE_OPERATOR_CONFLICT",
            "Le pointage ne correspond pas à l'opérateur de la capture hors ligne."
          );
        }
        if ((pointage.machine_id ?? null) !== params.sourceContext.machineId) {
          throw new HttpError(
            409,
            "OFFLINE_QUANTITY_POINTAGE_MACHINE_CONFLICT",
            "Le pointage ne correspond pas à la machine de la capture hors ligne."
          );
        }
        // Un pointage direct déjà actif n'a pas de start_event_id dans la file :
        // `executionSessionId` vaut alors null et ne doit pas imposer que la
        // session serveur le soit aussi. Lorsqu'un START offline a été résolu,
        // son identifiant déterministe reste en revanche obligatoire.
        if (
          params.sourceContext.executionSessionId !== null
          && (pointage.session_id ?? null) !== params.sourceContext.executionSessionId
        ) {
          throw new HttpError(
            409,
            "OFFLINE_QUANTITY_POINTAGE_SESSION_CONFLICT",
            "Le pointage ne correspond pas au démarrage de la capture hors ligne."
          );
        }
      }
    }

    const total = params.body.qty_good_total;
    if (total !== undefined && !operationId) {
      throw new HttpError(422, "OPERATION_REQUIRED", "Choisissez l’opération dont vous déclarez le total.");
    }

    // Both total-based and additive declarations use the same locked ledger.
    const declaredRes = await client.query<{ qty_good: number; qty_scrap: number }>(
      `
        SELECT COALESCE(SUM(qty_good), 0)::float8 AS qty_good,
               COALESCE(SUM(qty_scrap), 0)::float8 AS qty_scrap
          FROM public.production_quantity_declarations
         WHERE of_id = $1::bigint
           AND operation_id IS NOT DISTINCT FROM $2::uuid
      `,
      [params.body.of_id, operationId]
    );
    const alreadyGood = Number(declaredRes.rows[0]?.qty_good ?? 0);
    const delta = {
      qty_good: quantityAdded(params.body, alreadyGood),
      qty_scrap: params.body.qty_scrap ?? 0,
      qty_rework: params.body.qty_rework ?? 0,
      qty_pending_control: params.body.qty_pending_control ?? 0,
    };
    assertFiniteQuantities(delta, { allowEmpty: total !== undefined });
    const trackedBarSurplus=Boolean(params.trackedBarDebitId);
    if(trackedBarSurplus){
      const proof=(await client.query<{verified:boolean}>(`SELECT EXISTS (
        SELECT 1 FROM public.production_material_debits d
        WHERE d.id=$1::uuid AND d.declaration_id=$2::uuid AND d.command_key=$3::uuid
          AND d.of_id=$4 AND d.operation_id=$5::uuid AND d.compensates_id IS NULL
          AND EXISTS(SELECT 1 FROM public.production_material_debit_sources s WHERE s.debit_id=d.id)
          AND NOT EXISTS(SELECT 1 FROM public.production_material_debit_sources s WHERE s.debit_id=d.id AND (
            s.cut_qty<=0 OR NOT EXISTS(
              SELECT 1 FROM public.stock_material_bar_events e
              CROSS JOIN LATERAL jsonb_array_elements(e.after_state->'sources') source
              WHERE e.command_key=d.command_key AND e.action='CUT' AND source->>'stockMovementId'=s.stock_movement_id::text
            )
          ))
      ) AS verified`,[params.trackedBarDebitId,params.declarationId,params.idempotencyKey,params.body.of_id,operationId])).rows[0];
      if(!materialExecution||proof?.verified!==true)
        throw new HttpError(409,'MATERIAL_BAR_SURPLUS_PROOF_REQUIRED','Le surplus doit correspondre aux sorties physiques et au débit de cette opération.');
    }
    const authorization = materialExecution
      ? await assertMaterialQuantityTx(client, params.body.of_id, operationId, delta, trackedBarSurplus)
      : null;
    const hasQuantities = Object.values(delta).some(quantity => quantity > 0);
    assertOperationQuantityTotal(params.body, authorization?.operation, hasQuantities);

    if (total !== undefined && !hasQuantities) {
      const result = { id: null, qty_good_total: total, qty_good_added: 0 };
      await storeIdempotentResponse(client, params.idempotencyKey, result);
      await params.transactionHooks?.beforeCommit(client, result);
      if (ownsTransaction) await client.query("COMMIT");
      return result;
    }

    if (delta.qty_scrap > 0 && !params.body.scrap_reason_code) {
      throw new HttpError(422, "PRODUCTION_QUANTITY_SCRAP_REASON_REQUIRED", "Une cause de rebut est obligatoire.");
    }
    if (delta.qty_rework > 0 && !params.body.rework_reason_code) {
      throw new HttpError(422, "PRODUCTION_QUANTITY_REWORK_REASON_REQUIRED", "Une cause de reprise est obligatoire.");
    }

    const alreadyDeclared = alreadyGood + Number(declaredRes.rows[0]?.qty_scrap ?? 0);
    const declared=delta.qty_good+delta.qty_scrap;
    const quantityTarget=authorization?.operation?.targetQuantity ?? Number(of.quantite_lancee);
    assertWithinRemaining({
      declared,
      alreadyDeclared,
      quantityTarget,
      overproductionTolerance: trackedBarSurplus ? Math.max(0,alreadyDeclared+declared-quantityTarget) : workshopQuantityTolerance(quantityTarget),
      reason: trackedBarSurplus?'Débit physique de barres tracé':params.body.overproduction_reason??'Tolérance atelier de 10 %',
    });

    const ins = await client.query<{ id: string }>(
      `
        INSERT INTO public.production_quantity_declarations (
          pointage_id, of_id, operation_id,
          qty_good, qty_scrap, qty_rework, qty_pending_control,
          unite, scrap_reason_code, rework_reason_code, note,
          idempotency_key, declared_by, id
        )
        VALUES ($1::uuid, $2::bigint, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::int,COALESCE($14::uuid,gen_random_uuid()))
        RETURNING id::text AS id
      `,
      [
        params.body.pointage_id ?? null,
        params.body.of_id,
        operationId,
        delta.qty_good,
        delta.qty_scrap,
        delta.qty_rework,
        delta.qty_pending_control,
        params.body.unite ?? null,
        params.body.scrap_reason_code ?? null,
        params.body.rework_reason_code ?? null,
        params.body.note ?? null,
        params.idempotencyKey,
        params.audit.user_id,
        params.declarationId??null,
      ]
    );
    const id = ins.rows[0]!.id;

    if(materialExecution)await syncMaterialOfQuantitiesTx(client,params.body.of_id,params.audit.user_id);
    else await incrementLegacyOfQuantities(client, params.body.of_id, operationId, delta, params.audit.user_id);

    if (params.body.pointage_id) {
      await insertExecutionEvent(client, {
        pointage_id: params.body.pointage_id,
        event_type: "DECLARE_QUANTITY",
        user_id: params.audit.user_id,
        new_values: { declaration_id: id, ...delta },
        note: params.body.note ?? null,
      });
    }

    await insertAuditLog(client, params.audit, {
      action: "production.execution.declare-quantity",
      entity_type: "production_quantity_declarations",
      entity_id: id,
      details: { of_id: params.body.of_id, operation_id: operationId, ...delta, no_stock_movement: true,
        ...(alreadyDeclared + declared > quantityTarget ? {overrun:alreadyDeclared+declared-quantityTarget, planned:quantityTarget} : {}),
        ...(total === undefined ? {} : { qty_good_total: total }),
        ...(trackedBarSurplus?{material_bar_surplus_debit_id:params.trackedBarDebitId}:{}) },
    });

    await syncProvisionalSubcontractDraftsTx(client,params.body.of_id,params.audit);
    const result = { id, ...(total === undefined ? {} : { qty_good_total: total, qty_good_added: delta.qty_good }) };
    await storeIdempotentResponse(client, params.idempotencyKey, result);
    await params.transactionHooks?.beforeCommit(client, result);
    if (ownsTransaction) await client.query("COMMIT");
    return result;
  } catch (err) {
    if (ownsTransaction) await client.query("ROLLBACK");
    return translateConcurrencyError(err);
  } finally {
    if (ownsTransaction) client.release();
  }
}

/* -------------------------------------------------------------------------- */
/* Cycle de validation                                                        */
/* -------------------------------------------------------------------------- */

export async function repoSubmitExecution(params: {
  id: string;
  note: string | null;
  actorRole: string | null | undefined;
  audit: AuditContext;
}): Promise<ExecutionListItem> {
  return simpleTransition({
    ...params,
    action: "submit",
    apply: async (client, current) => {
      if (current.status !== "DONE") {
        throw new HttpError(
          409,
          "PRODUCTION_EXECUTION_NOT_STOPPED",
          "Arrêtez le pointage avant de le soumettre."
        );
      }
      assertOwnershipOrSupervision({
        actorUserId: params.audit.user_id,
        actorRole: params.actorRole,
        ownerUserId: current.operator_user_id,
        action: "soumission",
      });
      await client.query(
        `
          UPDATE public.production_pointages
          SET submitted_at = now(), submitted_by = $2::int,
              rejected_at = NULL, rejected_by = NULL, rejection_reason = NULL,
              updated_at = now(), updated_by = $2::int
          WHERE id = $1::uuid
        `,
        [params.id, params.audit.user_id]
      );
      return { event: "SUBMIT" as const, details: {} };
    },
  });
}

export async function repoValidateExecution(params: {
  id: string;
  note: string | null;
  actorRole: string | null | undefined;
  audit: AuditContext;
}): Promise<ExecutionListItem> {
  return simpleTransition({
    ...params,
    action: "validate",
    apply: async (client, current) => {
      if (current.status !== "DONE") {
        throw new HttpError(
          409,
          "PRODUCTION_EXECUTION_NOT_STOPPED",
          "Un pointage en cours ne peut pas être validé."
        );
      }
      // Séparation des tâches : on ne valide pas son propre travail.
      assertSeparationOfDuties({
        actorUserId: params.audit.user_id,
        ownerUserId: current.operator_user_id,
        actorRole: params.actorRole,
      });
      await client.query(
        `
          UPDATE public.production_pointages
          SET validated_at = now(), validated_by = $2::int,
              rejected_at = NULL, rejected_by = NULL, rejection_reason = NULL,
              updated_at = now(), updated_by = $2::int
          WHERE id = $1::uuid AND validated_at IS NULL
        `,
        [params.id, params.audit.user_id]
      );
      if (current.operation_id) {
        await client.query(`SELECT public.fn_production_recompute_operation_real_time($1::uuid)`, [
          current.operation_id,
        ]);
      }
      return { event: "VALIDATE" as const, details: {} };
    },
  });
}

export async function repoRejectExecution(params: {
  id: string;
  reason: string;
  actorRole: string | null | undefined;
  audit: AuditContext;
}): Promise<ExecutionListItem> {
  return simpleTransition({
    id: params.id,
    note: params.reason,
    actorRole: params.actorRole,
    audit: params.audit,
    action: "reject",
    apply: async (client, current) => {
      assertSeparationOfDuties({
        actorUserId: params.audit.user_id,
        ownerUserId: current.operator_user_id,
        actorRole: params.actorRole,
      });
      await client.query(
        `
          UPDATE public.production_pointages
          SET rejected_at = now(), rejected_by = $2::int, rejection_reason = $3,
              updated_at = now(), updated_by = $2::int
          WHERE id = $1::uuid
        `,
        [params.id, params.audit.user_id, params.reason]
      );
      return { event: "REJECT" as const, details: { reason: params.reason } };
    },
  });
}

export async function repoCancelExecution(params: {
  id: string;
  reason: string;
  actorRole: string | null | undefined;
  audit: AuditContext;
}): Promise<ExecutionListItem> {
  return simpleTransition({
    id: params.id,
    note: params.reason,
    actorRole: params.actorRole,
    audit: params.audit,
    action: "cancel",
    apply: async (client, current) => {
      assertExecutionTransition(current.status, "CANCELLED");
      // Annulation NON destructive : la ligne reste, son statut change et le
      // temps cesse d'être compté.
      await client.query(
        `
          UPDATE public.production_pointages
          SET status = 'CANCELLED'::production_pointage_status,
              end_ts = COALESCE(end_ts, now()),
              correction_reason = $3,
              updated_at = now(), updated_by = $2::int
          WHERE id = $1::uuid
        `,
        [params.id, params.audit.user_id, params.reason]
      );
      if (current.operation_id) {
        await client.query(`SELECT public.fn_production_recompute_operation_real_time($1::uuid)`, [
          current.operation_id,
        ]);
      }
      return { event: "CANCEL" as const, details: { reason: params.reason } };
    },
  });
}

async function simpleTransition(params: {
  id: string;
  note: string | null;
  actorRole: string | null | undefined;
  audit: AuditContext;
  action: string;
  apply: (
    client: PoolClient,
    current: LockedPointage
  ) => Promise<{ event: ExecutionEventType; details: Record<string, unknown> }>;
}): Promise<ExecutionListItem> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cancelKey=params.action==='cancel'
      ? fingerprintPayload('cancel',{id:params.id,reason:params.note,actor:params.audit.user_id}) : null;
    if(cancelKey) {
      const replay=await reserveIdempotencyKey<{id:string}>(client,{key:cancelKey,scope:'cancel',
        payload:{id:params.id,reason:params.note},user_id:params.audit.user_id});
      if(replay.replayed) {
        await client.query('COMMIT');
        const result=await repoGetExecution({id:params.id});
        if(!result)throw new HttpError(404,'PRODUCTION_EXECUTION_NOT_FOUND','Pointage introuvable.');
        return result;
      }
    }
    const current = await lockPointage(client, params.id);
    // A supervised cancellation preserves the validated measurements and their audit.
    if(params.action==='cancel' && current.validated_at && current.status==='DONE') {
      // Only cancellation may bypass the generic edit lock.
    } else assertMutable(current);

    const { event, details } = await params.apply(client, current);

    await insertExecutionEvent(client, {
      pointage_id: params.id,
      event_type: event,
      user_id: params.audit.user_id,
      old_values: { status: current.status, validated_at: current.validated_at },
      new_values: details,
      note: params.note,
    });

    await insertAuditLog(client, params.audit, {
      action: `production.execution.${params.action}`,
      entity_type: "production_pointages",
      entity_id: params.id,
      details: { of_id: current.of_id, operation_id: current.operation_id, ...details },
    });

    if(cancelKey)await storeIdempotentResponse(client,cancelKey,{id:params.id});
    await client.query("COMMIT");
    const updated = await repoGetExecution({ id: params.id });
    if (!updated) throw new HttpError(500, "PRODUCTION_EXECUTION_READ_BACK_FAILED", "Relecture impossible.");
    return updated;
  } catch (err) {
    await client.query("ROLLBACK");
    return translateConcurrencyError(err);
  } finally {
    client.release();
  }
}

/* -------------------------------------------------------------------------- */
/* Correction — version liée, l'original reste visible                        */
/* -------------------------------------------------------------------------- */

export async function repoCorrectExecution(params: {
  id: string;
  correction_reason: string;
  patch: Record<string, unknown>;
  actorRole: string | null | undefined;
  audit: AuditContext;
  idempotencyKey?: string;
  expectedUpdatedAt?: string;
}): Promise<ExecutionListItem> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const commandKey=params.idempotencyKey??fingerprintPayload('correct',{id:params.id,patch:params.patch,reason:params.correction_reason,actor:params.audit.user_id});
    const replay=await reserveIdempotencyKey<{id:string}>(client,{key:commandKey,scope:'correct',
      payload:{id:params.id,patch:params.patch,reason:params.correction_reason,expectedUpdatedAt:params.expectedUpdatedAt},user_id:params.audit.user_id});
    if(replay.replayed){await client.query('COMMIT');const result=await repoGetExecution({id:replay.body.id});
      if(!result)throw new HttpError(404,'PRODUCTION_EXECUTION_NOT_FOUND','Correction introuvable.');return result;}
    const current = await lockPointage(client, params.id);
    if(current.status!=='DONE')assertMutable(current);
    if(params.expectedUpdatedAt && new Date(current.updated_at).getTime()!==Date.parse(params.expectedUpdatedAt))
      throw new HttpError(409,'PRODUCTION_EXECUTION_STALE','Le pointage a changé. Actualisez avant de corriger.');
    if (current.status === "RUNNING") {
      throw new HttpError(
        409,
        "PRODUCTION_EXECUTION_RUNNING_NOT_CORRECTABLE",
        "Arrêtez le pointage avant de le corriger."
      );
    }

    const patch = params.patch as {
      start_ts?: string;
      end_ts?: string | null;
      activity_code?: string;
      machine_id?: string | null;
      poste_id?: string | null;
      operation_id?: string | null;
      comment?: string | null;
    };

    if (patch.activity_code) await loadActivity(client, patch.activity_code);
    const correctedOperationId = patch.operation_id === undefined ? current.operation_id : patch.operation_id;
    if (correctedOperationId) {
      const opening = await readWipOpeningCheckpointForOperationTx(client, correctedOperationId);
      if (opening?.status === "COMPLETED") {
        throw new HttpError(409, "CUTOVER_WIP_OPERATION_ALREADY_COMPLETED", "Cette opération est déjà attestée comme terminée lors de la reprise. Corrigez le pointage sur une phase réellement exécutée après la bascule.");
      }
    }
    const nextStart=patch.start_ts??current.start_ts,nextEnd=patch.end_ts===undefined?current.end_ts:patch.end_ts;
    if(!nextEnd || Date.parse(nextEnd)<=Date.parse(nextStart))throw new HttpError(422,'PRODUCTION_EXECUTION_INVALID_INTERVAL','La correction doit conserver un intervalle terminé et positif.');
    assertPlausibleDuration(computeDurationMinutes(nextStart,nextEnd));
    if(patch.operation_id!==undefined&&patch.operation_id!==current.operation_id){
      if(!patch.operation_id || !(await client.query('SELECT 1 FROM public.of_operations WHERE id=$1::uuid AND of_id=$2',[patch.operation_id,current.of_id])).rowCount)
        throw new HttpError(422,'PRODUCTION_EXECUTION_OPERATION_MISMATCH','Choisissez une opération du même OF.');
      const quantities=await client.query(`WITH RECURSIVE lineage AS (
        SELECT id,corrects_pointage_id FROM public.production_pointages WHERE id=$1
        UNION SELECT p.id,p.corrects_pointage_id FROM public.production_pointages p JOIN lineage l ON p.id=l.corrects_pointage_id)
        SELECT 1 FROM public.production_quantity_declarations WHERE pointage_id IN (SELECT id FROM lineage)
        HAVING COALESCE(sum(qty_good),0)<>0 OR COALESCE(sum(qty_scrap),0)<>0 OR COALESCE(sum(qty_rework),0)<>0 OR COALESCE(sum(qty_pending_control),0)<>0`,[current.id]);
      if(quantities.rowCount)throw new HttpError(409,'PRODUCTION_EXECUTION_QUANTITIES_LINKED','Compensez les quantités rattachées avant de changer leur opération.');
    }
    if(patch.machine_id!==undefined || patch.poste_id!==undefined) {
      const machineId=patch.machine_id===undefined?current.machine_id:patch.machine_id;
      const posteId=patch.poste_id===undefined?current.poste_id:patch.poste_id;
      if(machineId && !(await client.query('SELECT 1 FROM public.machines WHERE id=$1',[machineId])).rowCount)
        throw new HttpError(422,'MACHINE_NOT_FOUND','Machine introuvable.');
      if(posteId) {
        const poste=(await client.query<{machine_id:string|null}>('SELECT machine_id FROM public.postes WHERE id=$1',[posteId])).rows[0];
        if(!poste || (machineId && poste.machine_id && poste.machine_id!==machineId))
          throw new HttpError(422,'PRODUCTION_EXECUTION_RESOURCE_MISMATCH','Le poste doit correspondre à la machine corrigée.');
      }
    }

    // L'original bascule en CORRECTED : il reste lisible et traçable.
    assertExecutionTransition(current.status, "CORRECTED");
    await client.query(
      `
        UPDATE public.production_pointages
        SET status = 'CORRECTED'::production_pointage_status,
            correction_reason = $2,
            updated_at = now(), updated_by = $3::int
        WHERE id = $1::uuid
      `,
      [params.id, params.correction_reason, params.audit.user_id]
    );

    // Le remplaçant est une NOUVELLE ligne liée à l'original.
    const ins = await client.query<{ id: string }>(
      `
        INSERT INTO public.production_pointages (
          of_id, operation_id, affaire_id, piece_technique_id,
          machine_id, poste_id, operator_user_id, time_type, activity_code,
          start_ts, end_ts, status, comment, correction_reason,
          session_id, previous_segment_id, segment_index, source,
          context_snapshot, created_by, updated_by, corrects_pointage_id
        )
        SELECT
          p.of_id,
          COALESCE($2::uuid, p.operation_id),
          p.affaire_id, p.piece_technique_id,
          CASE WHEN $3::text = 'set' THEN $4::uuid ELSE p.machine_id END,
          CASE WHEN $5::text = 'set' THEN $6::uuid ELSE p.poste_id END,
          p.operator_user_id, p.time_type,
          COALESCE($7::text, p.activity_code),
          COALESCE($8::timestamptz, p.start_ts),
          COALESCE($9::timestamptz, p.end_ts),
          'DONE'::production_pointage_status,
          COALESCE($10, p.comment),
          $11,
          COALESCE(p.session_id, p.id), p.id, p.segment_index + 1, 'CANONICAL',
          p.context_snapshot, $12::int, $12::int, p.id
        FROM public.production_pointages p
        WHERE p.id = $1::uuid
        RETURNING id::text AS id
      `,
      [
        params.id,
        patch.operation_id ?? null,
        patch.machine_id !== undefined ? "set" : "keep",
        patch.machine_id ?? null,
        patch.poste_id !== undefined ? "set" : "keep",
        patch.poste_id ?? null,
        patch.activity_code ?? null,
        patch.start_ts ?? null,
        patch.end_ts ?? null,
        patch.comment ?? null,
        params.correction_reason,
        params.audit.user_id,
      ]
    );
    const newId = ins.rows[0]!.id;

    await insertExecutionEvent(client, {
      pointage_id: params.id,
      event_type: "CORRECT",
      user_id: params.audit.user_id,
      old_values: { status: current.status, start_ts: current.start_ts, end_ts: current.end_ts },
      new_values: { replaced_by: newId, ...patch },
      note: params.correction_reason,
    });
    await insertExecutionEvent(client, {
      pointage_id: newId,
      event_type: "CORRECT",
      user_id: params.audit.user_id,
      new_values: { corrects: params.id },
      note: params.correction_reason,
    });

    if (current.operation_id) {
      await client.query(`SELECT public.fn_production_recompute_operation_real_time($1::uuid)`, [
        current.operation_id,
      ]);
    }
    if(patch.operation_id && patch.operation_id!==current.operation_id)
      await client.query('SELECT public.fn_production_recompute_operation_real_time($1::uuid)',[patch.operation_id]);

    await insertAuditLog(client, params.audit, {
      action: "production.execution.correct",
      entity_type: "production_pointages",
      entity_id: params.id,
      details: { replaced_by: newId, reason: params.correction_reason, patch },
    });

    await storeIdempotentResponse(client,commandKey,{id:newId});
    await client.query("COMMIT");
    const updated = await repoGetExecution({ id: newId });
    if (!updated) throw new HttpError(500, "PRODUCTION_EXECUTION_READ_BACK_FAILED", "Relecture impossible.");
    return updated;
  } catch (err) {
    await client.query("ROLLBACK");
    return translateConcurrencyError(err);
  } finally {
    client.release();
  }
}
