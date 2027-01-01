import { breakdownChange } from "../domain/breakdown-review";
import { OBSERVED_OPERATOR_SECONDS_SQL } from "./operation-observed-time.sql";
import { applyReworkEstimate } from "./index-rework-route";
import { OPERATION_IDENTITY_SQL, OPERATION_IDENTITY_JOINS, phaseIdentity } from "./operation-identity.sql";
import { individualOperationConflict } from "./machining-series.repository"
import { WORKSHOP_INSTRUCTION_JOINS } from "./workshop-instructions.sql";
import type { CutPlan } from '../domain/of-cut-plan';
import { commonOutputSql, ofFlowJoinsSql, ofReceiptStateSql } from "./of-flow.sql";
import { confirmDraftCutPlanTx, saveCutPlanTx } from './of-cut-plan.repository';
import { publishPreparationDefinitionTx } from "./preparation-publication.repository";
import { completePreparedDossierTx } from "./of-dossier.repository";
import { readOfDeliveryAffairs } from './of-document-commercial.repository';
import {preparationAudit} from './production-preparation.repository';
import {synchronizeDraftChildrenTx} from './preparation-children.repository';
import { applyWorkstationRoute, lockWorkstationRoute } from "./workstation-assignment.repository";
import type { PoolClient } from "pg";
import crypto from "node:crypto";
import fs from "node:fs/promises";

import pool from "../../../config/database";
import { generateMachineCode, generateTransactionalBusinessCode } from "../../../shared/codes/code-generator.service";
import { promoteSecureUpload } from "../../../shared/uploads/secure-upload";
import { withUploadTransaction, type UploadCommitReconciliation } from "../../../shared/uploads/upload-transaction";
import { queueRootOfCreationPdf } from "../domain/of-creation-pdf";
import { ensureImagesSubdir, normalizeStoredImagePath } from "../../../utils/imageStorage";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { enqueueEntityChanged } from "../../../shared/realtime/realtime-outbox.service";
import { HttpError } from "../../../utils/httpError";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import type { CreateAuditLogBodyDTO } from "../../audit-logs/validators/audit-logs.validators";
import type {
  MachineDetail,
  MachineListItem,
  OfOperation,
  OfTimeLog,
  OrdreFabricationDetail,
  OrdreFabricationListItem,
  OrdreFabricationTree,
  OrdreFabricationTreeNode,
  Paginated,
  PosteDetail,
  PosteListItem,
} from "../types/production.types";
import type {
  CreateMachineBodyDTO,
  CreateMachineOnboardingBodyDTO,
  CreateOfBodyDTO,
  CreatePosteBodyDTO,
  ListMachinesQueryDTO,
  ListOfQueryDTO,
  ListPostesQueryDTO,
  StartOfTimeLogBodyDTO,
  StopOfTimeLogBodyDTO,
  UpdateMachineBodyDTO,
  UpdateMachineOnboardingBodyDTO,
  UpdateOfBodyDTO,
  UpdateOfOperationBodyDTO,
  UpdatePosteBodyDTO,
  ReorderOfOperationsBodyDTO,
  ReleaseOfBodyDTO,
  PatchOfTechnicalPreparationBodyDTO,
  SubmitOfTechnicalPreparationBodyDTO,
  ValidateOfTechnicalPreparationBodyDTO,
} from "../validators/production.validators";
import {
  OF_STATUT_TRANSITIONS,
  canTransitionOfStatut,
  canTransitionOfOperationStatus,
  isOfPrelaunch,
  ofOperationsAllowReorder,
  ofStatutAllowsExecution,
  type OfOperationStatus,
  type OfStatut,
} from "../domain/of-status";
import { capabilityForOfTransition, roleHasOfCapability } from "../domain/of-rbac";
import {
  copyPieceOperationsToOf,
  createRecursiveOrdresFabrication,
  loadApplicableTechnicalSnapshot,
} from "../domain/of-generation";
import { planAssemblyRequirements } from "../../commande-client/domain/assembly-planning";
import {
  allocateInternalContractOfs,
  createInternalContractDraft,
  persistAndReserveAssemblyComponents,
} from "../../commande-client/repository/commande-client.repository";
import { reconcileCommandeForOf } from "../../commande-client/repository/commande-production-milestone.repository";
import { activeOfOperationSql } from "./active-of-operation.sql";
import { lockOf } from "./of-versioning.repository";
import { phaseDurationSql } from "../domain/planned-operation-duration";
import { readPhysicalPhaseQuantities } from "./physical-route.repository";
import { enqueueProductionOfChanged, productionRealtimeActionFromAudit } from "./production-realtime.repository";
import { findAssetIdsByStorageKeys } from "../../operational-media/repository/operational-media.repository";
import { promoteOperationalImage } from "../../operational-media/services/operational-media-promotion.service";
import { assertOfPreparationReady, evaluateOfPreparation, freezeInheritedPreparation, usesPreparationRules, loadPreparationOrder } from './production-preparation.repository';
import {assertMaterialOperationStartTx,usesOperationReadiness,lockMaterialExecutionTx} from './operation-readiness.repository';
import { releaseOfCancellationCommitmentsTx } from "./of-prelaunch-cancellation.repository";
import {assertUrgencyRecoveryStartTx} from './urgency-recovery-gate.repository';
import { assertMachiningGroupAdditionalQuantityEditable } from './machining-group-guards.repository';
import { readSymmetricOfMemberTx, registerSymmetricFinishingOperationTx, symmetricSplitInstalled } from "./symmetric-of-split.repository";
import { readSharedLink, registerSharedOperation } from "./shared-blank.repository";

export type AuditContext = {
  user_id: number;
  // #170 : rôle porté jusqu'au repository pour les capacités fines OF
  // (transition, édition pré-lancement). Optionnel pour compatibilité.
  user_role?: string | null;
  ip: string | null;
  user_agent: string | null;
  device_type: string | null;
  os: string | null;
  browser: string | null;
  path: string | null;
  page_key: string | null;
  client_session_id: string | null;
};

export type OfReadinessBlockerCode =
  | "MATERIAL_RESERVATION_MISSING"
  | "CAPACITY_OR_CALENDAR_MISSING"
  | "PROGRAM_OR_INSTRUCTION_MISSING"
  | "QUALITY_PLAN_MISSING"
  | "INSTRUMENT_READINESS_MISSING"
  | "SUBCONTRACT_READINESS_MISSING"
  | "TECHNICAL_REFERENCE_MISSING";

const OF_RELEASE_BLOCKERS: readonly OfReadinessBlockerCode[] = [
  "MATERIAL_RESERVATION_MISSING", "CAPACITY_OR_CALENDAR_MISSING", "PROGRAM_OR_INSTRUCTION_MISSING",
  "QUALITY_PLAN_MISSING", "INSTRUMENT_READINESS_MISSING", "SUBCONTRACT_READINESS_MISSING", "TECHNICAL_REFERENCE_MISSING",
];

type OfReadiness = { of_id: number; ready: boolean; blockers: OfReadinessBlockerCode[]; evidence: Record<string, unknown>; released_at: string | null; override: boolean | null };

/**
 * Builds only evidence the current schema can prove. Missing source models are
 * blockers, not green defaults: an override records that conscious exception.
 * Called after the OF row has been locked by the release transaction.
 */
async function evaluateOfReadiness(tx: DbQueryer, ofId: number): Promise<OfReadiness | null> {
  const result = await tx.query<{
    id: string; technical_snapshot_sha256: string | null; evaluated_at: string; operation_count: number; planned_event_count: number; reservation_count: number;
    technical_snapshot_present: boolean; instruction_covered_count: number; quality_plan_count: number; open_nc_count: number;
    material_requirement_count: number; material_requirement_covered_count: number;
    material_requirement_evidence: Array<{ article_id: string; required_qty: number; reserved_qty: number; covered: boolean }>;
    open_component_requirement_count: number;
    component_requirement_evidence: Array<{
      requirement_id: string;
      structure_path: string;
      component_kind: string;
      action: string;
      status: string;
      required_qty: number;
      reserved_qty: number;
    }>;
    quality_plan_evidence: Array<{ control_id: string; plan_id: string | null; plan_version: number | null; snapshot_sha256: string }>;
    released_at: string | null; override: boolean | null;
  }>(`
    SELECT o.id::text AS id, o.technical_snapshot_sha256,
      jsonb_typeof(o.technical_snapshot) = 'object' AS technical_snapshot_present,
      statement_timestamp()::text AS evaluated_at,
      (SELECT count(*)::int FROM public.of_operations op WHERE op.of_id = o.id
        AND ${activeOfOperationSql("op")} AND NOT EXISTS(SELECT 1 FROM public.of_preplan_dossier_revisions h WHERE h.revision_id=op.revision_id)) AS operation_count,
      -- A cancelled or archived planning event is historical noise, not
      -- reservable execution capacity. Keep this aligned with the planning
      -- module's active-event predicates.
      (SELECT count(*)::int FROM public.planning_events pe
        WHERE pe.of_id = o.id
          AND pe.end_ts > pe.start_ts
          AND pe.archived_at IS NULL
          AND pe.status <> 'CANCELLED'
          AND (pe.of_operation_id IS NULL OR EXISTS (
            SELECT 1 FROM public.of_operations slot_op
             WHERE slot_op.id=pe.of_operation_id AND slot_op.of_id=o.id
               AND ${activeOfOperationSql("slot_op")}
          ))) AS planned_event_count,
      (SELECT count(DISTINCT op.id)::int FROM public.of_operations op
        WHERE op.of_id = o.id AND ${activeOfOperationSql("op")} AND NOT EXISTS(SELECT 1 FROM public.of_preplan_dossier_revisions h WHERE h.revision_id=op.revision_id)
        AND EXISTS (
          SELECT 1 FROM public.operation_dossiers d
          JOIN public.operation_dossier_versions dv ON dv.dossier_id = d.id
          JOIN public.operation_dossier_version_documents dd ON dd.dossier_version_id = dv.id
          WHERE d.operation_type = 'OF_OPERATION' AND d.operation_id = op.id::text AND dd.document_id IS NOT NULL)) AS instruction_covered_count,
      (SELECT count(*)::int FROM public.quality_control qc
        WHERE qc.of_id = o.id
          AND qc.plan_snapshot IS NOT NULL
          AND qc.plan_snapshot_sha256 ~ '^[a-f0-9]{64}$') AS quality_plan_count,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'control_id', qc.id::text,
          'plan_id', qc.plan_id::text,
          'plan_version', qc.plan_version,
          'snapshot_sha256', qc.plan_snapshot_sha256
        ) ORDER BY qc.id)
        FROM public.quality_control qc
        WHERE qc.of_id = o.id
          AND qc.plan_snapshot IS NOT NULL
          AND qc.plan_snapshot_sha256 ~ '^[a-f0-9]{64}$'), '[]'::jsonb) AS quality_plan_evidence,
      (SELECT count(*)::int FROM public.non_conformity nc WHERE nc.of_id = o.id AND nc.status::text NOT IN ('CLOSED','CANCELLED')) AS open_nc_count,
      material.material_requirement_count,
      material.material_requirement_covered_count,
      material.material_requirement_evidence,
      (SELECT count(*)::int
         FROM public.of_component_requirements requirement
        WHERE requirement.consuming_of_id = o.id
          AND requirement.status IN ('OPEN', 'BLOCKED')) AS open_component_requirement_count,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'requirement_id', requirement.id::text,
          'structure_path', requirement.structure_path,
          'component_kind', requirement.component_kind,
          'action', requirement.action,
          'status', requirement.status,
          'required_qty', requirement.required_qty,
          'reserved_qty', COALESCE((
            SELECT sum(reservation.qty_reserved)
              FROM public.stock_reservations reservation
             WHERE reservation.of_component_requirement_id = requirement.id
               AND reservation.status = 'ACTIVE'
               AND (reservation.expires_at IS NULL OR reservation.expires_at > statement_timestamp())
          ), 0)
        ) ORDER BY requirement.structure_path)
          FROM public.of_component_requirements requirement
         WHERE requirement.consuming_of_id = o.id
      ), '[]'::jsonb) AS component_requirement_evidence,
      (SELECT count(*)::int FROM public.stock_reservations sr
        WHERE sr.of_id = o.id AND sr.status = 'ACTIVE'
          AND (sr.expires_at IS NULL OR sr.expires_at > statement_timestamp())) AS reservation_count,
      (SELECT r.decided_at::text FROM public.of_release_decisions r WHERE r.of_id = o.id AND r.decision = 'RELEASED') AS released_at,
      (SELECT r.override FROM public.of_release_decisions r WHERE r.of_id = o.id AND r.decision = 'RELEASED') AS override
    FROM public.ordres_fabrication o
    CROSS JOIN LATERAL (
      SELECT
        count(*)::int AS material_requirement_count,
        count(*) FILTER (WHERE requirement.reserved_qty + 0.000000001 >= requirement.required_qty)::int AS material_requirement_covered_count,
        COALESCE(jsonb_agg(jsonb_build_object(
          'article_id', requirement.article_id::text,
          'required_qty', requirement.required_qty,
          'reserved_qty', requirement.reserved_qty,
          'covered', requirement.reserved_qty + 0.000000001 >= requirement.required_qty
        ) ORDER BY requirement.article_id), '[]'::jsonb) AS material_requirement_evidence
      FROM (
        SELECT source.article_id,
          sum(source.qty_per_piece * o.quantite_lancee)::numeric AS required_qty,
          COALESCE((
            SELECT sum(sr.qty_reserved)
            FROM public.stock_reservations sr
            WHERE sr.of_id = o.id
              AND sr.article_id = source.article_id
              AND sr.status = 'ACTIVE'
              AND (sr.expires_at IS NULL OR sr.expires_at > statement_timestamp())
          ), 0)::numeric AS reserved_qty
        FROM (
          SELECT nomenclature.child_article_id::uuid AS article_id, nomenclature.quantite AS qty_per_piece
          FROM jsonb_to_recordset(
            CASE WHEN jsonb_typeof(o.technical_snapshot->'nomenclature') = 'array'
              THEN o.technical_snapshot->'nomenclature' ELSE '[]'::jsonb END
          ) AS nomenclature(child_article_id text, quantite numeric)
          WHERE nomenclature.child_article_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
            AND nomenclature.quantite > 0
          UNION ALL
          SELECT achat.article_id::uuid AS article_id, achat.quantite AS qty_per_piece
          FROM jsonb_to_recordset(
            CASE WHEN jsonb_typeof(o.technical_snapshot->'achats') = 'array'
              THEN o.technical_snapshot->'achats' ELSE '[]'::jsonb END
          ) AS achat(article_id text, quantite numeric)
          WHERE achat.article_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
            AND achat.quantite > 0
        ) source
        GROUP BY source.article_id
      ) requirement
    ) material
    WHERE o.id = $1::bigint`, [ofId]);
  const row = result.rows[0];
  if (!row) return null;
  const blockers: OfReadinessBlockerCode[] = [];
  if (!row.technical_snapshot_sha256 || !row.technical_snapshot_present || row.operation_count < 1) blockers.push("TECHNICAL_REFERENCE_MISSING");
  // Requirements come from the OF's immutable technical snapshot. Coverage is
  // proven per article and quantity; an unrelated or undersized reservation can
  // never release the material gate.
  if (
    row.material_requirement_covered_count < row.material_requirement_count
    || row.open_component_requirement_count > 0
  ) blockers.push("MATERIAL_RESERVATION_MISSING");
  if (row.planned_event_count < 1) blockers.push("CAPACITY_OR_CALENDAR_MISSING");
  if (row.instruction_covered_count < row.operation_count) blockers.push("PROGRAM_OR_INSTRUCTION_MISSING");
  if (row.quality_plan_count < 1 || row.open_nc_count > 0) blockers.push("QUALITY_PLAN_MISSING");
  return { of_id: Number(row.id), ready: blockers.length === 0, blockers, evidence: {
    evidence_version: 2,
    evaluated_at: row.evaluated_at,
    technical_snapshot_sha256: row.technical_snapshot_sha256,
    technical_snapshot_present: row.technical_snapshot_present,
    operation_count: row.operation_count,
    planned_event_count: row.planned_event_count, instruction_covered_count: row.instruction_covered_count,
    quality_plan_count: row.quality_plan_count,
    quality_plan_evidence: Array.isArray(row.quality_plan_evidence) ? row.quality_plan_evidence : [],
    open_nc_count: row.open_nc_count,
    material_requirement_count: row.material_requirement_count,
    material_requirement_covered_count: row.material_requirement_covered_count,
    material_requirement_evidence: Array.isArray(row.material_requirement_evidence) ? row.material_requirement_evidence : [],
    open_component_requirement_count: row.open_component_requirement_count,
    component_requirement_evidence: Array.isArray(row.component_requirement_evidence) ? row.component_requirement_evidence : [],
    reservation_count: row.reservation_count,
    // These dimensions are evaluated only when the OF's quality/procurement
    // sources declare them applicable; this schema does not infer an obligation
    // merely from their absence.
    instrument_readiness: "NOT_APPLICABLE_OR_NOT_DECLARED",
    subcontract_readiness: "NOT_APPLICABLE_OR_NOT_DECLARED",
  }, released_at: row.released_at, override: row.override };
}

export async function repoGetOfReadiness(params: { id: number }): Promise<OfReadiness | null> {
  return evaluateOfReadiness(pool, params.id);
}

export async function repoReleaseOrdreFabrication(params: { id: number; body: ReleaseOfBodyDTO; audit: AuditContext }): Promise<OfReadiness> {
  const client = await pool.connect();
  let committedDecisionAt: string | null = null;
  try {
    await client.query("BEGIN");
    if(await usesOperationReadiness(client,params.id))throw new HttpError(409,'OF_OPERATION_START_REQUIRED','Le dossier Complet prépare cet OF. Démarrez une opération disponible pour commencer la fabrication.');
    const locked = await client.query<{ statut: string; updated_at: string | null }>(
      `SELECT statut::text AS statut, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS updated_at FROM public.ordres_fabrication WHERE id = $1::bigint FOR UPDATE`, [params.id]);
    const of = locked.rows[0];
    if (!of) throw new HttpError(404, "OF_NOT_FOUND", "Ordre de fabrication introuvable.");
    if (!["BROUILLON", "PLANIFIE"].includes(of.statut)) throw new HttpError(409, "OF_RELEASE_INVALID_STATE", "Seul un OF non démarré peut être libéré.", { statut: of.statut });
    await assertUrgencyRecoveryStartTx(client,params.id);
    if (params.body.expected_updated_at && of.updated_at !== params.body.expected_updated_at) throw new HttpError(409, "CONCURRENT_MODIFICATION", "L'OF a été modifié par une autre session. Rechargez la fiche avant de libérer.");
    // Freeze every reservation row used as release evidence until the decision
    // and OF transition commit. Concurrent release/consumption must wait.
    await client.query(
      `SELECT id FROM public.stock_reservations
       WHERE of_id = $1::bigint AND status = 'ACTIVE'
         AND (expires_at IS NULL OR expires_at > statement_timestamp())
       ORDER BY id
       FOR SHARE`,
      [params.id]
    );
    const readiness = await evaluateOfReadiness(client, params.id);
    if (!readiness) throw new HttpError(404, "OF_NOT_FOUND", "Ordre de fabrication introuvable.");
    const requested = new Set(params.body.override_blocker_codes ?? []);
    const actual = new Set(readiness.blockers);
    if (!params.body.override && !readiness.ready) throw new HttpError(409, "OF_NOT_READY_FOR_RELEASE", "L'OF ne peut pas être libéré : des prérequis vérifiables manquent.", { blockers: readiness.blockers, evidence: readiness.evidence });
    if (params.body.override) {
      if (!roleHasOfCapability(params.audit.user_role, "archive")) throw new HttpError(403, "OF_RELEASE_OVERRIDE_FORBIDDEN", "Une dérogation de libération exige Direction ou Administration.");
      if (requested.size !== actual.size || [...requested].some((code) => !actual.has(code as OfReadinessBlockerCode))) throw new HttpError(422, "OF_RELEASE_OVERRIDE_BLOCKERS_MISMATCH", "La dérogation doit sélectionner exactement les bloqueurs actuellement constatés.", { blockers: readiness.blockers });
    }
    const decision = await client.query<{ decided_at: string }>(`INSERT INTO public.of_release_decisions (of_id, decision, override, blocker_codes, override_reason, evidence, decided_by)
      VALUES ($1::bigint, 'RELEASED', $2::boolean, $3::text[], $4::text, $5::jsonb, $6::int)
      RETURNING decided_at::text AS decided_at`,
      [params.id, params.body.override, readiness.blockers, params.body.override_reason ?? null, JSON.stringify(readiness.evidence), params.audit.user_id]);
    committedDecisionAt = decision.rows[0]?.decided_at ?? null;
    await client.query(
      `UPDATE public.ordres_fabrication
         SET statut = 'EN_COURS'::public.of_status,
             date_lancement_reelle = COALESCE(date_lancement_reelle, CURRENT_DATE),
             updated_at = now(), updated_by = $2::int
       WHERE id = $1::bigint`,
      [params.id, params.audit.user_id]
    );
    await reconcileCommandeForOf(client, params.id, params.audit.user_id);
    // Freeze source references as a recorded evidence snapshot. The OF's own
    // technical hash is already immutable after launch; this captures the exact
    // release decision without mutating the original technical entities.
    await insertAuditLog(client, params.audit, { action: "production.of.release", entity_type: "ordres_fabrication", entity_id: String(params.id), details: { override: params.body.override, blockers: readiness.blockers, evidence: readiness.evidence } });
    await client.query("COMMIT");
    // `ready` remains the objective evidence verdict. A controlled override is
    // released, but must never masquerade as a technically ready OF.
    return { ...readiness, released_at: committedDecisionAt, override: params.body.override };
  } catch (error) {
    await client.query("ROLLBACK");
    if (isPgUniqueViolation(error) && pgConstraint(error) === "of_release_decisions_one_per_of_uk") {
      throw new HttpError(409, "OF_RELEASE_ALREADY_RECORDED", "Une décision de libération existe déjà pour cet OF. Rechargez la fiche.");
    }
    throw error;
  } finally { client.release(); }
}

type DbQueryer = Pick<PoolClient, "query">;

async function requireMachineImagePromotion(
  tx: Pick<PoolClient, "query">,
  imagePath: string | null | undefined,
  imageFile: Express.Multer.File | null | undefined,
): Promise<void> {
  if (!imagePath || !imageFile) return;
  const result = await promoteOperationalImage({ tx, storedPath: imagePath, file: imageFile });
  if (!result.activated) throw new HttpError(503, "OPERATIONAL_MEDIA_NOT_READY", "Le média sécurisé n'a pas pu être activé.");
}

function imageAsset(assetId: string | null | undefined) {
  return assetId ? { asset_id: assetId, status: "AVAILABLE" as const } : null;
}


type MachineMutationExpectation = {
  mode: "create" | "update" | "replay";
  machineId: string;
  imagePath: string | null;
  updatedAt?: string;
  previousImagePath?: string | null;
  previousUpdatedAt?: string;
};

async function reconcileMachineMutation(
  expected: MachineMutationExpectation | null
): Promise<UploadCommitReconciliation> {
  if (!expected) return "uncertain";
  const { rows } = await pool.query<{ id: string; image_path: string | null; updated_at: string }>(
    `SELECT id::text AS id, image_path, updated_at::text AS updated_at
       FROM public.machines
      WHERE id = $1::uuid`,
    [expected.machineId]
  );
  const row = rows[0];
  if (!row) return expected.mode === "create" ? "not-committed" : "uncertain";
  if (expected.mode === "replay") return "committed";
  if (row.image_path === expected.imagePath && (!expected.updatedAt || row.updated_at === expected.updatedAt)) {
    if (!expected.imagePath) return "committed";
    const present = await fs.stat(expected.imagePath).then((stat) => stat.isFile()).catch(() => false);
    return present ? "committed" : "uncertain";
  }
  if (
    expected.mode === "update" &&
    row.updated_at === expected.previousUpdatedAt &&
    row.image_path === expected.previousImagePath
  ) {
    return "not-committed";
  }
  return "uncertain";
}

export async function insertAuditLog(tx: DbQueryer, audit: AuditContext, entry: {
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  details?: Record<string, unknown> | null;
}) {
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

  const inserted = await repoInsertAuditLog({
    user_id: audit.user_id,
    body,
    ip: audit.ip,
    user_agent: audit.user_agent,
    device_type: audit.device_type,
    os: audit.os,
    browser: audit.browser,
    tx,
  });
  const rawOfId = entry.entity_type === "ordres_fabrication"
    ? entry.entity_id
    : entry.entity_type === "of_operations" || entry.entity_type === "of_time_logs"
      ? entry.details?.of_id
      : null;
  if ((typeof rawOfId === "string" || typeof rawOfId === "number") && String(rawOfId).length > 0) {
    if (!inserted) throw new Error("PRODUCTION_AUDIT_INSERT_FAILED");
    await enqueueProductionOfChanged(tx, {
      ofId: rawOfId,
      auditId: inserted.id,
      action: productionRealtimeActionFromAudit(entry.action),
      occurredAt: inserted.created_at,
    });
  }
  return inserted;
}

function isPgUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "23505";
}

function pgConstraint(err: unknown): string | null {
  const value = (err as { constraint?: unknown } | null)?.constraint;
  return typeof value === "string" ? value : null;
}

function isPgForeignKeyViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "23503";
}

function textOrNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : null;
}

function makeMachineModelCode(manufacturer: string, model: string): string {
  const raw = `${manufacturer}-${model}`
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return raw.slice(0, 120) || `MACHINE-MODEL-${Date.now()}`;
}

function hasModelDraft(input: CreateMachineOnboardingBodyDTO["machine_model"]): input is NonNullable<CreateMachineOnboardingBodyDTO["machine_model"]> {
  if (!input) return false;
  return Boolean(
    input.id ||
      textOrNull(input.manufacturer) ||
      textOrNull(input.model) ||
      textOrNull(input.display_name) ||
      textOrNull(input.model_code) ||
      input.axes_count
  );
}

function hasSpecDraft(input: CreateMachineOnboardingBodyDTO["specs"]): input is NonNullable<CreateMachineOnboardingBodyDTO["specs"]> {
  if (!input) return false;
  return Object.entries(input).some(([key, value]) => {
    if (key === "source_type" || key === "source_confidence") return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === "string") return value.trim().length > 0;
    return value !== null && value !== undefined;
  });
}

type MachineModelMini = {
  id: string;
  model_code: string;
  manufacturer: string;
  model: string;
  display_name: string;
  updated_at?: string;
};

type MachineOnboardingSpecInput = NonNullable<CreateMachineOnboardingBodyDTO["specs"]>;
type MachineOnboardingCapabilityInput = NonNullable<CreateMachineOnboardingBodyDTO["capabilities"]>[number];
type MachineOnboardingToolingInput = NonNullable<CreateMachineOnboardingBodyDTO["tooling"]>[number];

async function selectMachineModelMini(tx: DbQueryer, id: string): Promise<MachineModelMini | null> {
  const existing = await tx.query<MachineModelMini>(
    `
      SELECT
        id::text AS id,
        model_code,
        manufacturer,
        model,
        display_name,
        updated_at::text AS updated_at
      FROM public.production_machine_models
      WHERE id = $1::uuid
      LIMIT 1
    `,
    [id]
  );
  return existing.rows[0] ?? null;
}

async function upsertMachineSpecs(
  tx: DbQueryer,
  modelId: string,
  specs: MachineOnboardingSpecInput,
  mode: "merge" | "replace"
): Promise<void> {
  const replaceExisting = mode === "replace";
  await tx.query(
    `
      INSERT INTO public.production_machine_specs (
        machine_model_id,
        x_travel_mm,
        y_travel_mm,
        z_travel_mm,
        table_length_mm,
        table_width_mm,
        max_table_load_kg,
        spindle_taper,
        spindle_speed_max_rpm,
        spindle_power_kw,
        spindle_torque_nm,
        tool_magazine_capacity,
        max_tool_diameter_mm,
        max_tool_length_mm,
        max_tool_weight_kg,
        tool_change_time_sec,
        compatible_holders,
        operations_notes,
        maintenance_notes,
        source_url,
        source_type,
        source_confidence,
        source_notes
      )
      VALUES (
        $1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::text[],$18,$19,$20,$21,$22,$23
      )
      ON CONFLICT (machine_model_id) DO UPDATE
      SET
        x_travel_mm = CASE WHEN $24::boolean THEN EXCLUDED.x_travel_mm ELSE COALESCE(EXCLUDED.x_travel_mm, public.production_machine_specs.x_travel_mm) END,
        y_travel_mm = CASE WHEN $24::boolean THEN EXCLUDED.y_travel_mm ELSE COALESCE(EXCLUDED.y_travel_mm, public.production_machine_specs.y_travel_mm) END,
        z_travel_mm = CASE WHEN $24::boolean THEN EXCLUDED.z_travel_mm ELSE COALESCE(EXCLUDED.z_travel_mm, public.production_machine_specs.z_travel_mm) END,
        table_length_mm = CASE WHEN $24::boolean THEN EXCLUDED.table_length_mm ELSE COALESCE(EXCLUDED.table_length_mm, public.production_machine_specs.table_length_mm) END,
        table_width_mm = CASE WHEN $24::boolean THEN EXCLUDED.table_width_mm ELSE COALESCE(EXCLUDED.table_width_mm, public.production_machine_specs.table_width_mm) END,
        max_table_load_kg = CASE WHEN $24::boolean THEN EXCLUDED.max_table_load_kg ELSE COALESCE(EXCLUDED.max_table_load_kg, public.production_machine_specs.max_table_load_kg) END,
        spindle_taper = CASE WHEN $24::boolean THEN EXCLUDED.spindle_taper ELSE COALESCE(EXCLUDED.spindle_taper, public.production_machine_specs.spindle_taper) END,
        spindle_speed_max_rpm = CASE WHEN $24::boolean THEN EXCLUDED.spindle_speed_max_rpm ELSE COALESCE(EXCLUDED.spindle_speed_max_rpm, public.production_machine_specs.spindle_speed_max_rpm) END,
        spindle_power_kw = CASE WHEN $24::boolean THEN EXCLUDED.spindle_power_kw ELSE COALESCE(EXCLUDED.spindle_power_kw, public.production_machine_specs.spindle_power_kw) END,
        spindle_torque_nm = CASE WHEN $24::boolean THEN EXCLUDED.spindle_torque_nm ELSE COALESCE(EXCLUDED.spindle_torque_nm, public.production_machine_specs.spindle_torque_nm) END,
        tool_magazine_capacity = CASE WHEN $24::boolean THEN EXCLUDED.tool_magazine_capacity ELSE COALESCE(EXCLUDED.tool_magazine_capacity, public.production_machine_specs.tool_magazine_capacity) END,
        max_tool_diameter_mm = CASE WHEN $24::boolean THEN EXCLUDED.max_tool_diameter_mm ELSE COALESCE(EXCLUDED.max_tool_diameter_mm, public.production_machine_specs.max_tool_diameter_mm) END,
        max_tool_length_mm = CASE WHEN $24::boolean THEN EXCLUDED.max_tool_length_mm ELSE COALESCE(EXCLUDED.max_tool_length_mm, public.production_machine_specs.max_tool_length_mm) END,
        max_tool_weight_kg = CASE WHEN $24::boolean THEN EXCLUDED.max_tool_weight_kg ELSE COALESCE(EXCLUDED.max_tool_weight_kg, public.production_machine_specs.max_tool_weight_kg) END,
        tool_change_time_sec = CASE WHEN $24::boolean THEN EXCLUDED.tool_change_time_sec ELSE COALESCE(EXCLUDED.tool_change_time_sec, public.production_machine_specs.tool_change_time_sec) END,
        compatible_holders = CASE
          WHEN $24::boolean THEN EXCLUDED.compatible_holders
          WHEN array_length(EXCLUDED.compatible_holders, 1) IS NULL THEN public.production_machine_specs.compatible_holders
          ELSE EXCLUDED.compatible_holders
        END,
        operations_notes = CASE WHEN $24::boolean THEN EXCLUDED.operations_notes ELSE COALESCE(EXCLUDED.operations_notes, public.production_machine_specs.operations_notes) END,
        maintenance_notes = CASE WHEN $24::boolean THEN EXCLUDED.maintenance_notes ELSE COALESCE(EXCLUDED.maintenance_notes, public.production_machine_specs.maintenance_notes) END,
        source_url = CASE WHEN $24::boolean THEN EXCLUDED.source_url ELSE COALESCE(EXCLUDED.source_url, public.production_machine_specs.source_url) END,
        source_type = EXCLUDED.source_type,
        source_confidence = EXCLUDED.source_confidence,
        source_notes = CASE WHEN $24::boolean THEN EXCLUDED.source_notes ELSE COALESCE(EXCLUDED.source_notes, public.production_machine_specs.source_notes) END,
        updated_at = now()
    `,
    [
      modelId,
      specs.x_travel_mm ?? null,
      specs.y_travel_mm ?? null,
      specs.z_travel_mm ?? null,
      specs.table_length_mm ?? null,
      specs.table_width_mm ?? null,
      specs.max_table_load_kg ?? null,
      textOrNull(specs.spindle_taper),
      specs.spindle_speed_max_rpm ?? null,
      specs.spindle_power_kw ?? null,
      specs.spindle_torque_nm ?? null,
      specs.tool_magazine_capacity ?? null,
      specs.max_tool_diameter_mm ?? null,
      specs.max_tool_length_mm ?? null,
      specs.max_tool_weight_kg ?? null,
      specs.tool_change_time_sec ?? null,
      specs.compatible_holders ?? [],
      textOrNull(specs.operations_notes),
      textOrNull(specs.maintenance_notes),
      textOrNull(specs.source_url),
      specs.source_type ?? "internal_note",
      specs.source_confidence ?? "internal",
      textOrNull(specs.source_notes),
      replaceExisting,
    ]
  );
}

async function upsertMachineCapabilities(
  tx: DbQueryer,
  modelId: string,
  capabilities: MachineOnboardingCapabilityInput[]
): Promise<void> {
  for (const capability of capabilities) {
    await tx.query(
      `
        INSERT INTO public.production_machine_capabilities (
          machine_model_id,
          process_type,
          material_family,
          capability_level,
          notes,
          source_confidence
        )
        VALUES ($1::uuid,$2,$3,$4,$5,$6)
        ON CONFLICT (machine_model_id, process_type, (COALESCE(material_family, ''))) DO UPDATE
        SET
          capability_level = EXCLUDED.capability_level,
          notes = COALESCE(EXCLUDED.notes, public.production_machine_capabilities.notes),
          source_confidence = EXCLUDED.source_confidence,
          updated_at = now()
      `,
      [
        modelId,
        capability.process_type,
        textOrNull(capability.material_family),
        capability.capability_level ?? "supported",
        textOrNull(capability.notes),
        capability.source_confidence ?? "internal",
      ]
    );
  }
}

async function upsertMachineTooling(
  tx: DbQueryer,
  modelId: string,
  toolingRows: MachineOnboardingToolingInput[]
): Promise<void> {
  for (const tooling of toolingRows) {
    await tx.query(
      `
        INSERT INTO public.production_machine_tooling (
          machine_model_id,
          holder_type,
          spindle_taper,
          tool_family,
          compatible,
          notes,
          source_confidence
        )
        VALUES ($1::uuid,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (machine_model_id, holder_type, (COALESCE(tool_family, ''))) DO UPDATE
        SET
          spindle_taper = COALESCE(EXCLUDED.spindle_taper, public.production_machine_tooling.spindle_taper),
          compatible = EXCLUDED.compatible,
          notes = COALESCE(EXCLUDED.notes, public.production_machine_tooling.notes),
          source_confidence = EXCLUDED.source_confidence,
          updated_at = now()
      `,
      [
        modelId,
        tooling.holder_type,
        textOrNull(tooling.spindle_taper),
        textOrNull(tooling.tool_family),
        tooling.compatible ?? true,
        textOrNull(tooling.notes),
        tooling.source_confidence ?? "internal",
      ]
    );
  }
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

function sortDir(dir: "asc" | "desc"): "ASC" | "DESC" {
  return dir === "asc" ? "ASC" : "DESC";
}

function machineSortColumn(sortBy: ListMachinesQueryDTO["sortBy"]): string {
  switch (sortBy) {
    case "created_at":
      return "m.created_at";
    case "code":
      return "m.code";
    case "name":
      return "m.name";
    case "updated_at":
    default:
      return "m.updated_at";
  }
}

export async function repoListMachines(filters: ListMachinesQueryDTO): Promise<Paginated<MachineListItem>> {
  const where: string[] = [];
  const values: unknown[] = [];
  const push = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };

  if (!filters.include_archived) {
    where.push("m.archived_at IS NULL");
  }

  if (filters.q && filters.q.trim().length > 0) {
    const q = `%${filters.q.trim()}%`;
    const p = push(q);
    where.push(`(
      m.code ILIKE ${p}
      OR m.name ILIKE ${p}
      OR COALESCE(m.brand,'') ILIKE ${p}
      OR COALESCE(m.model,'') ILIKE ${p}
      OR COALESCE(m.serial_number,'') ILIKE ${p}
    )`);
  }

  if (filters.type) where.push(`m.type = ${push(filters.type)}::machine_type`);
  if (filters.status) where.push(`m.status = ${push(filters.status)}::machine_status`);
  if (typeof filters.is_available === "boolean") where.push(`m.is_available = ${push(filters.is_available)}`);

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 20;
  const offset = (page - 1) * pageSize;

  const countRes = await pool.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM machines m ${whereSql}`,
    values
  );
  const total = countRes.rows[0]?.total ?? 0;

  const orderBy = machineSortColumn(filters.sortBy);
  const orderDir = sortDir(filters.sortDir);

  type Row = {
    id: string;
    code: string;
    name: string;
    type: MachineListItem["type"];
    machine_model_id: string | null;
    model_display_name: string | null;
    manufacturer: string | null;
    model_name: string | null;
    display_name: string | null;
    status: MachineListItem["status"];
    hourly_rate: number | null;
    hourly_rate_source: MachineListItem["hourly_rate_source"];
    hourly_rate_effective_at: string | null;
    hourly_rate_is_override: boolean;
    currency: string;
    is_available: boolean;
    image_path: string | null;
    dashboard_color: string | null;
    model_3d_path: string | null;
    documentation_url: string | null;
    documentation_source: string | null;
    scheduling_enabled: boolean;
    outillage_enabled: boolean;
    archived_at: string | null;
    updated_at: string;
  };

  const dataRes = await pool.query<Row>(
    `
      SELECT
        m.id::text AS id,
        m.code,
        m.name,
        m.type::text AS type,
        m.machine_model_id::text AS machine_model_id,
        mm.display_name AS model_display_name,
        mm.manufacturer,
        mm.model AS model_name,
        m.display_name,
        m.status::text AS status,
        m.hourly_rate::float8 AS hourly_rate,
        m.hourly_rate_source,
        m.hourly_rate_effective_at::text AS hourly_rate_effective_at,
        m.hourly_rate_is_override,
        m.currency,
        m.is_available,
        m.image_path,
        m.dashboard_color,
        m.model_3d_path,
        m.documentation_url,
        m.documentation_source,
        m.scheduling_enabled,
        m.outillage_enabled,
        m.archived_at::text AS archived_at,
        m.updated_at::text AS updated_at
      FROM machines m
      LEFT JOIN public.production_machine_models mm ON mm.id = m.machine_model_id
      ${whereSql}
      ORDER BY ${orderBy} ${orderDir}, m.id ${orderDir}
      LIMIT $${values.length + 1}
      OFFSET $${values.length + 2}
    `,
    [...values, pageSize, offset]
  );

  const imageAssetIds = await findAssetIdsByStorageKeys(dataRes.rows.map((row) => row.image_path));
  const items: MachineListItem[] = dataRes.rows.map((r) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    type: r.type,
    machine_model_id: r.machine_model_id,
    model_display_name: r.model_display_name,
    manufacturer: r.manufacturer,
    model_name: r.model_name,
    display_name: r.display_name,
    status: r.status,
    hourly_rate: r.hourly_rate === null ? null : Number(r.hourly_rate),
    hourly_rate_source: r.hourly_rate_source,
    hourly_rate_effective_at: r.hourly_rate_effective_at,
    hourly_rate_is_override: r.hourly_rate_is_override,
    currency: r.currency,
    is_available: r.is_available,
    image_url: null, image_asset: imageAsset(imageAssetIds.get(normalizeStoredImagePath(r.image_path) ?? "")),
    dashboard_color: r.dashboard_color,
    model_3d_path: r.model_3d_path,
    documentation_url: r.documentation_url,
    documentation_source: r.documentation_source,
    scheduling_enabled: r.scheduling_enabled,
    outillage_enabled: r.outillage_enabled,
    archived_at: r.archived_at,
    updated_at: r.updated_at,
  }));

  return { items, total };
}

export async function repoGetMachine(id: string): Promise<MachineDetail | null> {
  type Row = {
    id: string;
    code: string;
    name: string;
    type: MachineDetail["type"];
    status: MachineDetail["status"];
    machine_model_id: string | null;
    model_display_name: string | null;
    manufacturer: string | null;
    model_name: string | null;
    display_name: string | null;
    brand: string | null;
    model: string | null;
    serial_number: string | null;
    commissioned_year: number | null;
    image_path: string | null;
    hourly_rate: number | null;
    hourly_rate_source: MachineDetail["hourly_rate_source"];
    hourly_rate_effective_at: string | null;
    hourly_rate_is_override: boolean;
    currency: string;
    is_available: boolean;
    dashboard_color: string | null;
    model_3d_path: string | null;
    documentation_url: string | null;
    documentation_source: string | null;
    scheduling_enabled: boolean;
    outillage_enabled: boolean;
    location: string | null;
    workshop_zone: string | null;
    notes: string | null;
    created_at: string;
    updated_at: string;
    created_by: number | null;
    updated_by: number | null;
    archived_at: string | null;
    archived_by: number | null;
  };

  const res = await pool.query<Row>(
    `
      SELECT
        m.id::text AS id,
        m.code,
        m.name,
        m.type::text AS type,
        m.status::text AS status,
        m.machine_model_id::text AS machine_model_id,
        mm.display_name AS model_display_name,
        mm.manufacturer,
        mm.model AS model_name,
        m.display_name,
        m.brand,
        m.model,
        m.serial_number,
        m.commissioned_year,
        m.image_path,
        m.hourly_rate::float8 AS hourly_rate,
        m.hourly_rate_source,
        m.hourly_rate_effective_at::text AS hourly_rate_effective_at,
        m.hourly_rate_is_override,
        m.currency,
        m.is_available,
        m.dashboard_color,
        m.model_3d_path,
        m.documentation_url,
        m.documentation_source,
        m.scheduling_enabled,
        m.outillage_enabled,
        m.location,
        m.workshop_zone,
        m.notes,
        m.created_at::text AS created_at,
        m.updated_at::text AS updated_at,
        m.created_by,
        m.updated_by,
        m.archived_at::text AS archived_at,
        m.archived_by
      FROM machines m
      LEFT JOIN public.production_machine_models mm ON mm.id = m.machine_model_id
      WHERE m.id = $1::uuid
      LIMIT 1
    `,
    [id]
  );
  const row = res.rows[0];
  if (!row) return null;
  const imageAssetIds = await findAssetIdsByStorageKeys([row.image_path]);

  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    machine_model_id: row.machine_model_id,
    model_display_name: row.model_display_name,
    manufacturer: row.manufacturer,
    model_name: row.model_name,
    display_name: row.display_name,
    status: row.status,
    hourly_rate: row.hourly_rate === null ? null : Number(row.hourly_rate),
    hourly_rate_source: row.hourly_rate_source,
    hourly_rate_effective_at: row.hourly_rate_effective_at,
    hourly_rate_is_override: row.hourly_rate_is_override,
    currency: row.currency,
    is_available: row.is_available,
    image_url: null, image_asset: imageAsset(imageAssetIds.get(normalizeStoredImagePath(row.image_path) ?? "")), image_path: null,
    dashboard_color: row.dashboard_color,
    model_3d_path: row.model_3d_path,
    documentation_url: row.documentation_url,
    documentation_source: row.documentation_source,
    scheduling_enabled: row.scheduling_enabled,
    outillage_enabled: row.outillage_enabled,
    brand: row.brand,
    model: row.model,
    serial_number: row.serial_number,
    commissioned_year: row.commissioned_year,
    location: row.location,
    workshop_zone: row.workshop_zone,
    notes: row.notes,
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by: row.created_by,
    updated_by: row.updated_by,
    archived_at: row.archived_at,
    archived_by: row.archived_by,
  };
}

export async function repoCreateMachine(params: {
  body: CreateMachineBodyDTO;
  image_file: Express.Multer.File | null;
  idempotency_key?: string | null;
  audit: AuditContext;
}): Promise<MachineDetail> {
  const client = await pool.connect();
  let expected: MachineMutationExpectation | null = null;
  try {
    return await withUploadTransaction({
      client,
      files: params.image_file ? [params.image_file] : [],
      context: "production.machines.create",
      work: async () => {

    type Row = {
      id: string;
      code: string;
      name: string;
      type: MachineDetail["type"];
      status: MachineDetail["status"];
      machine_model_id: string | null;
      display_name: string | null;
      brand: string | null;
      model: string | null;
      serial_number: string | null;
      commissioned_year: number | null;
      image_path: string | null;
      hourly_rate: number | null;
      hourly_rate_source: MachineDetail["hourly_rate_source"];
      hourly_rate_effective_at: string | null;
      hourly_rate_is_override: boolean;
      currency: string;
      is_available: boolean;
      dashboard_color: string | null;
      model_3d_path: string | null;
      documentation_url: string | null;
      documentation_source: string | null;
      scheduling_enabled: boolean;
      outillage_enabled: boolean;
      location: string | null;
      workshop_zone: string | null;
      notes: string | null;
      created_at: string;
      updated_at: string;
      created_by: number | null;
      updated_by: number | null;
      archived_at: string | null;
      archived_by: number | null;
    };

    const createdBy = params.audit.user_id;
    const updatedBy = params.audit.user_id;
    const b = params.body;
    const requestHash = crypto.createHash("sha256").update(JSON.stringify(b)).digest("hex");
    if (params.idempotency_key) {
      const replay = await client.query<{ machine_id: string; request_hash: string }>(
        `SELECT machine_id::text AS machine_id, request_hash FROM public.production_machine_idempotence WHERE idempotency_key = $1 FOR UPDATE`,
        [params.idempotency_key]
      );
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== requestHash) throw new HttpError(409, "IDEMPOTENCY_KEY_REUSED", "Idempotency key was reused with a different payload.");
        expected = { mode: "replay", machineId: replay.rows[0].machine_id, imagePath: null };
        const existing = await repoGetMachine(replay.rows[0].machine_id);
        if (!existing) throw new Error("Idempotent machine no longer exists");
        return existing;
      }
    }
    const code = await generateMachineCode(client);
    const imagePath = params.image_file
      ? await promoteSecureUpload(params.image_file, ensureImagesSubdir())
      : null;

    const ins = await client.query<Row>(
      `
        INSERT INTO machines (
          code,
          name,
          type,
          machine_model_id,
          display_name,
          brand,
          model,
          serial_number,
          commissioned_year,
          image_path,
          hourly_rate,
          hourly_rate_source,
          hourly_rate_effective_at,
          hourly_rate_is_override,
          currency,
          status,
          is_available,
          dashboard_color,
          model_3d_path,
          documentation_url,
          documentation_source,
          scheduling_enabled,
          outillage_enabled,
          location,
          workshop_zone,
          notes,
          created_by,
          updated_by
        )
        VALUES (
          $1,$2,$3::machine_type,$4::uuid,$5,$6,$7,$8,$9,$10,
          $11,$12,$13,$14,$15,$16::machine_status,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28
        )
        RETURNING
          id::text AS id,
          code,
          name,
          type::text AS type,
          status::text AS status,
          machine_model_id::text AS machine_model_id,
          display_name,
          brand,
          model,
          serial_number,
          commissioned_year,
          image_path,
          hourly_rate::float8 AS hourly_rate,
          hourly_rate_source,
          hourly_rate_effective_at::text AS hourly_rate_effective_at,
          hourly_rate_is_override,
          currency,
          is_available,
          dashboard_color,
          model_3d_path,
          documentation_url,
          documentation_source,
          scheduling_enabled,
          outillage_enabled,
          location,
          workshop_zone,
          notes,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by,
          archived_at::text AS archived_at,
          archived_by
      `,
      [
        code,
        b.name,
        b.type,
        b.machine_model_id ?? null,
        b.display_name ?? null,
        b.brand ?? null,
        b.model ?? null,
        b.serial_number ?? null,
        b.commissioned_year ?? null,
        imagePath,
        b.hourly_rate,
        b.hourly_rate_source ?? null,
        b.hourly_rate_effective_at ?? null,
        b.hourly_rate_source === "MANUAL_OVERRIDE",
        b.currency,
        b.status,
        b.status === "ACTIVE",
        b.dashboard_color ?? null,
        b.model_3d_path ?? null,
        b.documentation_url ?? null,
        b.documentation_source ?? null,
        b.scheduling_enabled,
        b.outillage_enabled,
        b.location ?? null,
        b.workshop_zone ?? null,
        b.notes ?? null,
        createdBy,
        updatedBy,
      ]
    );

    const row = ins.rows[0];
    if (!row) throw new Error("Failed to create machine");
    await requireMachineImagePromotion(client, row.image_path, params.image_file);
    expected = {
      mode: "create",
      machineId: row.id,
      imagePath: row.image_path,
      updatedAt: row.updated_at,
    };

    if (params.idempotency_key) {
      await client.query(
        `INSERT INTO public.production_machine_idempotence (idempotency_key, request_hash, machine_id) VALUES ($1,$2,$3::uuid)`,
        [params.idempotency_key, requestHash, row.id]
      );
    }

    await insertAuditLog(client, params.audit, {
      action: "production.machines.create",
      entity_type: "machines",
      entity_id: row.id,
      details: {
        code: row.code,
        name: row.name,
        type: row.type,
        status: row.status,
      },
    });

    return {
      id: row.id,
      code: row.code,
      name: row.name,
      type: row.type,
      machine_model_id: row.machine_model_id,
      model_display_name: null,
      manufacturer: null,
      model_name: null,
      display_name: row.display_name,
      status: row.status,
      hourly_rate: row.hourly_rate === null ? null : Number(row.hourly_rate),
      hourly_rate_source: row.hourly_rate_source,
      hourly_rate_effective_at: row.hourly_rate_effective_at,
      hourly_rate_is_override: row.hourly_rate_is_override,
      currency: row.currency,
      is_available: row.is_available,
      image_url: null, image_asset: imageAsset((await findAssetIdsByStorageKeys([row.image_path])).get(normalizeStoredImagePath(row.image_path) ?? "")), image_path: null,
      dashboard_color: row.dashboard_color,
      model_3d_path: row.model_3d_path,
      documentation_url: row.documentation_url,
      documentation_source: row.documentation_source,
      scheduling_enabled: row.scheduling_enabled,
      outillage_enabled: row.outillage_enabled,
      archived_at: row.archived_at,
      updated_at: row.updated_at,
      brand: row.brand,
      model: row.model,
      serial_number: row.serial_number,
      commissioned_year: row.commissioned_year,
      location: row.location,
      workshop_zone: row.workshop_zone,
      notes: row.notes,
      created_at: row.created_at,
      created_by: row.created_by,
      updated_by: row.updated_by,
      archived_by: row.archived_by,
    };
      },
      reconcile: async () => reconcileMachineMutation(expected),
    });
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new HttpError(409, "MACHINE_CODE_EXISTS", "A machine with this code already exists");
    }
    throw err;
  }
}

export async function repoCreateMachineOnboarding(params: {
  body: CreateMachineOnboardingBodyDTO;
  image_file: Express.Multer.File | null;
  idempotency_key?: string | null;
  audit: AuditContext;
}): Promise<MachineDetail> {
  const client = await pool.connect();
  let expected: MachineMutationExpectation | null = null;
  try {
    return await withUploadTransaction({
      client,
      files: params.image_file ? [params.image_file] : [],
      context: "production.machines.onboarding.create",
      work: async () => {

    const b = params.body;
    const requestHash = crypto.createHash("sha256").update(JSON.stringify(b)).digest("hex");
    if (params.idempotency_key) {
      const replay = await client.query<{ machine_id: string; request_hash: string }>(
        `SELECT machine_id::text AS machine_id, request_hash FROM public.production_machine_idempotence WHERE idempotency_key = $1 FOR UPDATE`,
        [params.idempotency_key]
      );
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== requestHash) throw new HttpError(409, "IDEMPOTENCY_KEY_REUSED", "Idempotency key was reused with a different payload.");
        expected = { mode: "replay", machineId: replay.rows[0].machine_id, imagePath: null };
        const replayMachine = await repoGetMachine(replay.rows[0].machine_id);
        if (!replayMachine) throw new Error("Idempotent machine no longer exists");
        return replayMachine;
      }
    }
    const modelInput = b.machine_model ?? null;
    const explicitMachineModelId = b.machine.machine_model_id ?? null;
    const explicitDraftModelId = modelInput?.id ?? null;

    if (explicitMachineModelId && explicitDraftModelId && explicitMachineModelId !== explicitDraftModelId) {
      throw new HttpError(400, "MACHINE_MODEL_MISMATCH", "Machine model identifiers do not match");
    }

    let resolvedModel: MachineModelMini | null = null;
    let resolvedModelId = explicitMachineModelId ?? explicitDraftModelId ?? null;

    if (resolvedModelId) {
      const existing = await client.query<MachineModelMini>(
        `
          SELECT
            id::text AS id,
            model_code,
            manufacturer,
            model,
            display_name
          FROM public.production_machine_models
          WHERE id = $1::uuid
          LIMIT 1
        `,
        [resolvedModelId]
      );
      resolvedModel = existing.rows[0] ?? null;
      if (!resolvedModel) {
        throw new HttpError(422, "MACHINE_MODEL_NOT_FOUND", "Machine model not found");
      }
    } else if (hasModelDraft(modelInput)) {
      const manufacturer = textOrNull(modelInput.manufacturer) ?? textOrNull(b.machine.brand);
      const modelName = textOrNull(modelInput.model) ?? textOrNull(b.machine.model);

      if (!manufacturer || !modelName) {
        throw new HttpError(422, "MACHINE_MODEL_IDENTITY_REQUIRED", "Manufacturer and model are required to create a machine model");
      }

      const displayName = textOrNull(modelInput.display_name) ?? `${manufacturer} ${modelName}`;
      const modelCode = textOrNull(modelInput.model_code) ?? makeMachineModelCode(manufacturer, modelName);

      const upsert = await client.query<MachineModelMini>(
        `
          INSERT INTO public.production_machine_models (
            model_code,
            manufacturer,
            model,
            display_name,
            machine_type,
            axes_count,
            description,
            source_summary,
            is_active
          )
          VALUES ($1,$2,$3,$4,$5::machine_type,$6,$7,$8,$9)
          ON CONFLICT (manufacturer, model) DO UPDATE
          SET
            display_name = EXCLUDED.display_name,
            machine_type = EXCLUDED.machine_type,
            axes_count = COALESCE(EXCLUDED.axes_count, public.production_machine_models.axes_count),
            description = COALESCE(EXCLUDED.description, public.production_machine_models.description),
            source_summary = COALESCE(EXCLUDED.source_summary, public.production_machine_models.source_summary),
            is_active = EXCLUDED.is_active,
            updated_at = now()
          RETURNING
            id::text AS id,
            model_code,
            manufacturer,
            model,
            display_name
        `,
        [
          modelCode,
          manufacturer,
          modelName,
          displayName,
          modelInput.machine_type ?? b.machine.type,
          modelInput.axes_count ?? null,
          textOrNull(modelInput.description),
          textOrNull(modelInput.source_summary),
          modelInput.is_active ?? true,
        ]
      );

      resolvedModel = upsert.rows[0] ?? null;
      resolvedModelId = resolvedModel?.id ?? null;
    }

    const wantsIntelligence = hasSpecDraft(b.specs) || (b.capabilities ?? []).length > 0 || (b.tooling ?? []).length > 0;
    if (wantsIntelligence && !resolvedModelId) {
      throw new HttpError(422, "MACHINE_MODEL_REQUIRED_FOR_INTELLIGENCE", "A machine model is required to persist specs, capabilities or tooling");
    }

    if (resolvedModelId && hasSpecDraft(b.specs)) {
      await upsertMachineSpecs(client, resolvedModelId, b.specs, "merge");
    }

    if (resolvedModelId) {
      await upsertMachineCapabilities(client, resolvedModelId, b.capabilities ?? []);
      await upsertMachineTooling(client, resolvedModelId, b.tooling ?? []);
    }

    type Row = {
      id: string;
      code: string;
      name: string;
      type: MachineDetail["type"];
      status: MachineDetail["status"];
      machine_model_id: string | null;
      display_name: string | null;
      brand: string | null;
      model: string | null;
      serial_number: string | null;
      commissioned_year: number | null;
      image_path: string | null;
      hourly_rate: number | null;
      hourly_rate_source: MachineDetail["hourly_rate_source"];
      hourly_rate_effective_at: string | null;
      hourly_rate_is_override: boolean;
      currency: string;
      is_available: boolean;
      dashboard_color: string | null;
      model_3d_path: string | null;
      documentation_url: string | null;
      documentation_source: string | null;
      scheduling_enabled: boolean;
      outillage_enabled: boolean;
      location: string | null;
      workshop_zone: string | null;
      notes: string | null;
      created_at: string;
      updated_at: string;
      created_by: number | null;
      updated_by: number | null;
      archived_at: string | null;
      archived_by: number | null;
    };

    const machine = b.machine;
    const code = await generateMachineCode(client);
    const imagePath = params.image_file
      ? await promoteSecureUpload(params.image_file, ensureImagesSubdir())
      : null;
    const ins = await client.query<Row>(
      `
        INSERT INTO machines (
          code,
          name,
          type,
          machine_model_id,
          display_name,
          brand,
          model,
          serial_number,
          commissioned_year,
          image_path,
          hourly_rate,
          hourly_rate_source,
          hourly_rate_effective_at,
          hourly_rate_is_override,
          currency,
          status,
          is_available,
          dashboard_color,
          model_3d_path,
          documentation_url,
          documentation_source,
          scheduling_enabled,
          outillage_enabled,
          location,
          workshop_zone,
          notes,
          created_by,
          updated_by
        )
        VALUES (
          $1,$2,$3::machine_type,$4::uuid,$5,$6,$7,$8,$9,$10,
          $11,$12,$13,$14,$15,$16::machine_status,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28
        )
        RETURNING
          id::text AS id,
          code,
          name,
          type::text AS type,
          status::text AS status,
          machine_model_id::text AS machine_model_id,
          display_name,
          brand,
          model,
          serial_number,
          commissioned_year,
          image_path,
          hourly_rate::float8 AS hourly_rate,
          hourly_rate_source,
          hourly_rate_effective_at::text AS hourly_rate_effective_at,
          hourly_rate_is_override,
          currency,
          is_available,
          dashboard_color,
          model_3d_path,
          documentation_url,
          documentation_source,
          scheduling_enabled,
          outillage_enabled,
          location,
          workshop_zone,
          notes,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by,
          archived_at::text AS archived_at,
          archived_by
      `,
      [
        code,
        machine.name,
        machine.type,
        resolvedModelId,
        machine.display_name ?? null,
        machine.brand ?? resolvedModel?.manufacturer ?? null,
        machine.model ?? resolvedModel?.model ?? null,
        machine.serial_number ?? null,
        machine.commissioned_year ?? null,
        imagePath,
        machine.hourly_rate,
        machine.hourly_rate_source ?? null,
        machine.hourly_rate_effective_at ?? null,
        machine.hourly_rate_source === "MANUAL_OVERRIDE",
        machine.currency,
        machine.status,
        machine.status === "ACTIVE",
        machine.dashboard_color ?? null,
        machine.model_3d_path ?? null,
        machine.documentation_url ?? null,
        machine.documentation_source ?? null,
        machine.scheduling_enabled,
        machine.outillage_enabled,
        machine.location ?? null,
        machine.workshop_zone ?? null,
        machine.notes ?? null,
        params.audit.user_id,
        params.audit.user_id,
      ]
    );

    const row = ins.rows[0];
    if (!row) throw new Error("Failed to create machine from onboarding");
    await requireMachineImagePromotion(client, row.image_path, params.image_file);
    expected = {
      mode: "create",
      machineId: row.id,
      imagePath: row.image_path,
      updatedAt: row.updated_at,
    };

    if (params.idempotency_key) {
      await client.query(
        `INSERT INTO public.production_machine_idempotence (idempotency_key, request_hash, machine_id) VALUES ($1,$2,$3::uuid)`,
        [params.idempotency_key, requestHash, row.id]
      );
    }

    await insertAuditLog(client, params.audit, {
      action: "production.machines.onboarding.create",
      entity_type: "machines",
      entity_id: row.id,
      details: {
        code: row.code,
        name: row.name,
        type: row.type,
        status: row.status,
        machine_model_id: resolvedModelId,
        specs_written: hasSpecDraft(b.specs),
        capabilities_count: b.capabilities?.length ?? 0,
        tooling_count: b.tooling?.length ?? 0,
      },
    });

    return {
      id: row.id,
      code: row.code,
      name: row.name,
      type: row.type,
      machine_model_id: row.machine_model_id,
      model_display_name: resolvedModel?.display_name ?? null,
      manufacturer: resolvedModel?.manufacturer ?? null,
      model_name: resolvedModel?.model ?? null,
      display_name: row.display_name,
      status: row.status,
      hourly_rate: row.hourly_rate === null ? null : Number(row.hourly_rate),
      hourly_rate_source: row.hourly_rate_source,
      hourly_rate_effective_at: row.hourly_rate_effective_at,
      hourly_rate_is_override: row.hourly_rate_is_override,
      currency: row.currency,
      is_available: row.is_available,
      image_url: null, image_asset: imageAsset((await findAssetIdsByStorageKeys([row.image_path])).get(normalizeStoredImagePath(row.image_path) ?? "")), image_path: null,
      dashboard_color: row.dashboard_color,
      model_3d_path: row.model_3d_path,
      documentation_url: row.documentation_url,
      documentation_source: row.documentation_source,
      scheduling_enabled: row.scheduling_enabled,
      outillage_enabled: row.outillage_enabled,
      archived_at: row.archived_at,
      updated_at: row.updated_at,
      brand: row.brand,
      model: row.model,
      serial_number: row.serial_number,
      commissioned_year: row.commissioned_year,
      location: row.location,
      workshop_zone: row.workshop_zone,
      notes: row.notes,
      created_at: row.created_at,
      created_by: row.created_by,
      updated_by: row.updated_by,
      archived_by: row.archived_by,
    };
      },
      reconcile: async () => reconcileMachineMutation(expected),
    });
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      const constraint = pgConstraint(err);
      if (constraint === "machines_code_key") {
        throw new HttpError(409, "MACHINE_CODE_EXISTS", "A machine with this code already exists");
      }
      if (constraint === "production_machine_models_code_key") {
        throw new HttpError(409, "MACHINE_MODEL_CODE_EXISTS", "A machine model with this code already exists");
      }
      throw new HttpError(409, "MACHINE_ONBOARDING_UNIQUE_CONFLICT", "Machine onboarding conflicts with existing data");
    }
    if (isPgForeignKeyViolation(err)) {
      throw new HttpError(422, "MACHINE_ONBOARDING_REFERENCE_INVALID", "Machine onboarding references invalid data");
    }
    throw err;
  }
}

export async function repoUpdateMachineOnboarding(params: {
  id: string;
  body: UpdateMachineOnboardingBodyDTO;
  image_file?: Express.Multer.File | null;
  audit: AuditContext;
}): Promise<MachineDetail | null> {
  const client = await pool.connect();
  let expected: MachineMutationExpectation | null = null;
  try {
    const machineId = await withUploadTransaction({
      client,
      files: params.image_file ? [params.image_file] : [],
      context: "production.machines.onboarding.update",
      work: async () => {

    const existingMachine = await client.query<{
      id: string;
      code: string;
      name: string;
      type: string;
      status: string;
      machine_model_id: string | null;
      serial_number: string | null;
      commissioned_year: number | null;
      location: string | null;
      workshop_zone: string | null;
      image_path: string | null;
      archived_at: string | null;
      version_matches: boolean;
      updated_at: string;
    }>(
      `
        SELECT
          id::text AS id,
          code,
          name,
          type::text AS type,
          status::text AS status,
          machine_model_id::text AS machine_model_id,
          serial_number,
          commissioned_year,
          location,
          workshop_zone,
          image_path,
          archived_at::text AS archived_at,
          updated_at::text AS updated_at, updated_at = $2::timestamptz AS version_matches
        FROM machines
        WHERE id = $1::uuid
        FOR UPDATE
      `,
      [params.id, params.body.machine.expected_updated_at]
    );
    const existing = existingMachine.rows[0] ?? null;
    if (!existing) {
      return null;
    }
    if (existing.archived_at) {
      throw new HttpError(409, "MACHINE_ARCHIVED", "Archived machine cannot be edited");
    }
    if (!existing.version_matches) {
      throw new HttpError(409, "CONCURRENT_MODIFICATION", "Machine has been modified by another user.");
    }

    const b = params.body;
    const machine = b.machine;
    const modelInput = b.machine_model ?? null;
    const hasMachineModelIdField = Object.prototype.hasOwnProperty.call(machine, "machine_model_id");
    const explicitMachineModelId = hasMachineModelIdField ? machine.machine_model_id ?? null : undefined;
    const explicitDraftModelId = modelInput?.id ?? null;

    if (explicitMachineModelId && explicitDraftModelId && explicitMachineModelId !== explicitDraftModelId) {
      throw new HttpError(400, "MACHINE_MODEL_MISMATCH", "Machine model identifiers do not match");
    }

    let resolvedModel: MachineModelMini | null = null;
    let sharedModelBeforeAudit: MachineModelMini | null = null;
    let resolvedModelId =
      explicitMachineModelId !== undefined
        ? explicitMachineModelId
        : explicitDraftModelId ?? existing.machine_model_id ?? null;

    if (resolvedModelId) {
      const currentModel = await selectMachineModelMini(client, resolvedModelId);
      if (!currentModel) {
        throw new HttpError(422, "MACHINE_MODEL_NOT_FOUND", "Machine model not found");
      }

      if (hasModelDraft(modelInput)) {
        sharedModelBeforeAudit = currentModel;
        if (!b.update_shared_model) {
          throw new HttpError(422, "SHARED_MODEL_CONFIRMATION_REQUIRED", "Explicit confirmation is required before updating a shared machine model.");
        }
        if (!b.expected_model_updated_at || currentModel.updated_at !== b.expected_model_updated_at) {
          throw new HttpError(409, "CONCURRENT_MODEL_MODIFICATION", "The shared machine model has changed. Reload before saving.");
        }
        const manufacturer = textOrNull(modelInput.manufacturer) ?? currentModel.manufacturer ?? textOrNull(machine.brand);
        const modelName = textOrNull(modelInput.model) ?? currentModel.model ?? textOrNull(machine.model);
        if (!manufacturer || !modelName) {
          throw new HttpError(422, "MACHINE_MODEL_IDENTITY_REQUIRED", "Manufacturer and model are required to update a machine model");
        }

        const updatedModel = await client.query<MachineModelMini>(
          `
            UPDATE public.production_machine_models
            SET
              model_code = $2,
              manufacturer = $3,
              model = $4,
              display_name = $5,
              machine_type = $6::machine_type,
              axes_count = COALESCE($7, axes_count),
              description = COALESCE($8, description),
              source_summary = COALESCE($9, source_summary),
              is_active = COALESCE($10, is_active),
              updated_at = now()
            WHERE id = $1::uuid AND updated_at::text = $11
            RETURNING
              id::text AS id,
              model_code,
              manufacturer,
              model,
              display_name,
              updated_at::text AS updated_at
          `,
          [
            resolvedModelId,
            textOrNull(modelInput.model_code) ?? currentModel.model_code,
            manufacturer,
            modelName,
            textOrNull(modelInput.display_name) ?? currentModel.display_name ?? `${manufacturer} ${modelName}`,
            modelInput.machine_type ?? machine.type,
            modelInput.axes_count ?? null,
            textOrNull(modelInput.description),
            textOrNull(modelInput.source_summary),
            modelInput.is_active ?? null,
            b.expected_model_updated_at,
          ]
        );
        resolvedModel = updatedModel.rows[0] ?? null;
        if (!resolvedModel) {
          throw new HttpError(409, "CONCURRENT_MODEL_MODIFICATION", "The shared machine model has changed. Reload before saving.");
        }
      } else {
        resolvedModel = currentModel;
      }
    } else if (hasModelDraft(modelInput)) {
      const manufacturer = textOrNull(modelInput.manufacturer) ?? textOrNull(machine.brand);
      const modelName = textOrNull(modelInput.model) ?? textOrNull(machine.model);

      if (!manufacturer || !modelName) {
        throw new HttpError(422, "MACHINE_MODEL_IDENTITY_REQUIRED", "Manufacturer and model are required to create a machine model");
      }

      const displayName = textOrNull(modelInput.display_name) ?? `${manufacturer} ${modelName}`;
      const modelCode = textOrNull(modelInput.model_code) ?? makeMachineModelCode(manufacturer, modelName);

      const upsert = await client.query<MachineModelMini>(
        `
          INSERT INTO public.production_machine_models (
            model_code,
            manufacturer,
            model,
            display_name,
            machine_type,
            axes_count,
            description,
            source_summary,
            is_active
          )
          VALUES ($1,$2,$3,$4,$5::machine_type,$6,$7,$8,$9)
          ON CONFLICT (manufacturer, model) DO UPDATE
          SET
            display_name = EXCLUDED.display_name,
            machine_type = EXCLUDED.machine_type,
            axes_count = COALESCE(EXCLUDED.axes_count, public.production_machine_models.axes_count),
            description = COALESCE(EXCLUDED.description, public.production_machine_models.description),
            source_summary = COALESCE(EXCLUDED.source_summary, public.production_machine_models.source_summary),
            is_active = EXCLUDED.is_active,
            updated_at = now()
          RETURNING
            id::text AS id,
            model_code,
            manufacturer,
            model,
            display_name
        `,
        [
          modelCode,
          manufacturer,
          modelName,
          displayName,
          modelInput.machine_type ?? machine.type,
          modelInput.axes_count ?? null,
          textOrNull(modelInput.description),
          textOrNull(modelInput.source_summary),
          modelInput.is_active ?? true,
        ]
      );

      resolvedModel = upsert.rows[0] ?? null;
      resolvedModelId = resolvedModel?.id ?? null;
    }

    const wantsIntelligence = hasSpecDraft(b.specs) || (b.capabilities ?? []).length > 0 || (b.tooling ?? []).length > 0;
    if (wantsIntelligence && !resolvedModelId) {
      throw new HttpError(422, "MACHINE_MODEL_REQUIRED_FOR_INTELLIGENCE", "A machine model is required to persist specs, capabilities or tooling");
    }

    const sharedDataMutationRequested = hasSpecDraft(b.specs) || (b.capabilities ?? []).length > 0 || (b.tooling ?? []).length > 0;
    if (existing.machine_model_id && sharedDataMutationRequested && !b.update_shared_model) {
      throw new HttpError(422, "SHARED_MODEL_CONFIRMATION_REQUIRED", "Explicit confirmation is required before updating shared specifications, capabilities or tooling.");
    }
    if (
      existing.machine_model_id &&
      sharedDataMutationRequested &&
      !hasModelDraft(modelInput) &&
      (!b.expected_model_updated_at || resolvedModel?.updated_at !== b.expected_model_updated_at)
    ) {
      throw new HttpError(409, "CONCURRENT_MODEL_MODIFICATION", "The shared machine model has changed. Reload before saving.");
    }

    if (resolvedModelId && hasSpecDraft(b.specs)) {
      await upsertMachineSpecs(client, resolvedModelId, b.specs, "replace");
    }

    if (resolvedModelId) {
      await upsertMachineCapabilities(client, resolvedModelId, b.capabilities ?? []);
      await upsertMachineTooling(client, resolvedModelId, b.tooling ?? []);
    }

    const imagePath = params.image_file
      ? await promoteSecureUpload(params.image_file, ensureImagesSubdir())
      : undefined;

    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };

    sets.push(`name = ${push(machine.name)}`);
    sets.push(`type = ${push(machine.type)}::machine_type`);
    sets.push(`machine_model_id = ${push(resolvedModelId)}::uuid`);
    sets.push(`display_name = ${push(machine.display_name ?? null)}`);
    sets.push(`brand = ${push(machine.brand ?? resolvedModel?.manufacturer ?? null)}`);
    sets.push(`model = ${push(machine.model ?? resolvedModel?.model ?? null)}`);
    sets.push(`serial_number = ${push(machine.serial_number ?? null)}`);
    sets.push(`commissioned_year = ${push(machine.commissioned_year ?? null)}`);
    sets.push(`hourly_rate = ${push(machine.hourly_rate)}`);
    sets.push(`hourly_rate_source = ${push(machine.hourly_rate_source ?? null)}`);
    sets.push(`hourly_rate_effective_at = ${push(machine.hourly_rate_effective_at ?? null)}::date`);
    sets.push(`hourly_rate_is_override = ${push(machine.hourly_rate_source === "MANUAL_OVERRIDE")}`);
    sets.push(`currency = ${push(machine.currency)}`);
    sets.push(`status = ${push(machine.status)}::machine_status`);
    sets.push(`is_available = ${push(machine.status === "ACTIVE")}`);
    sets.push(`dashboard_color = ${push(machine.dashboard_color ?? null)}`);
    sets.push(`model_3d_path = ${push(machine.model_3d_path ?? null)}`);
    sets.push(`documentation_url = ${push(machine.documentation_url ?? null)}`);
    sets.push(`documentation_source = ${push(machine.documentation_source ?? null)}`);
    sets.push(`scheduling_enabled = ${push(machine.scheduling_enabled)}`);
    sets.push(`outillage_enabled = ${push(machine.outillage_enabled)}`);
    sets.push(`location = ${push(machine.location ?? null)}`);
    sets.push(`workshop_zone = ${push(machine.workshop_zone ?? null)}`);
    sets.push(`notes = ${push(machine.notes ?? null)}`);
    if (imagePath !== undefined) {
      sets.push(`image_path = ${push(imagePath)}`);
    }
    sets.push(`updated_by = ${push(params.audit.user_id)}`);
    sets.push(`updated_at = now()`);

    const upd = await client.query<{
      id: string;
      code: string;
      name: string;
      type: string;
      status: string;
      machine_model_id: string | null;
      serial_number: string | null;
      commissioned_year: number | null;
      location: string | null;
      workshop_zone: string | null;
      image_path: string | null;
      updated_at: string;
    }>(
      `
        UPDATE machines
        SET ${sets.join(", ")}
        WHERE id = ${push(params.id)}::uuid
          AND updated_at = ${push(machine.expected_updated_at)}::timestamptz
        RETURNING
          id::text AS id,
          code,
          name,
          type::text AS type,
          status::text AS status,
          machine_model_id::text AS machine_model_id,
          serial_number,
          commissioned_year,
          location,
          workshop_zone,
          image_path,
          updated_at::text AS updated_at
      `,
      values
    );

    const row = upd.rows[0] ?? null;
    if (!row) throw new HttpError(409, "CONCURRENT_MODIFICATION", "Machine has been modified by another user.");
    await requireMachineImagePromotion(client, row.image_path, params.image_file);
    expected = {
      mode: "update",
      machineId: row.id,
      imagePath: row.image_path,
      updatedAt: row.updated_at,
      previousImagePath: existing.image_path,
      previousUpdatedAt: existing.updated_at,
    };

    await insertAuditLog(client, params.audit, {
      action: "production.machines.onboarding.update",
      entity_type: "machines",
      entity_id: row.id,
      details: {
        before: {
          code: existing.code,
          name: existing.name,
          type: existing.type,
          status: existing.status,
          machine_model_id: existing.machine_model_id,
          serial_number: existing.serial_number,
          commissioned_year: existing.commissioned_year,
          location: existing.location,
          workshop_zone: existing.workshop_zone,
        },
        after: {
          code: row.code,
          name: row.name,
          type: row.type,
          status: row.status,
          machine_model_id: row.machine_model_id,
          serial_number: row.serial_number,
          commissioned_year: row.commissioned_year,
          location: row.location,
          workshop_zone: row.workshop_zone,
        },
        shared_model_before: sharedModelBeforeAudit,
        shared_model_after: sharedModelBeforeAudit ? resolvedModel : null,
        redacted_fields: ["hourly_rate", "hourly_rate_source", "hourly_rate_effective_at", "notes"],
        model_updated: hasModelDraft(modelInput),
        specs_written: hasSpecDraft(b.specs),
        capabilities_count: b.capabilities?.length ?? 0,
        tooling_count: b.tooling?.length ?? 0,
      },
    });

    return row.id;
      },
      reconcile: async () => reconcileMachineMutation(expected),
    });
    if (machineId === null) return null;
    const out = await repoGetMachine(machineId);
    if (!out) throw new Error("Failed to load updated machine");
    return out;
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      const constraint = pgConstraint(err);
      if (constraint === "machines_code_key") {
        throw new HttpError(409, "MACHINE_CODE_EXISTS", "A machine with this code already exists");
      }
      if (constraint === "production_machine_models_code_key") {
        throw new HttpError(409, "MACHINE_MODEL_CODE_EXISTS", "A machine model with this code already exists");
      }
      if (constraint === "production_machine_models_manufacturer_model_key") {
        throw new HttpError(409, "MACHINE_MODEL_EXISTS", "A machine model with this manufacturer and model already exists");
      }
      throw new HttpError(409, "MACHINE_ONBOARDING_UNIQUE_CONFLICT", "Machine onboarding conflicts with existing data");
    }
    if (isPgForeignKeyViolation(err)) {
      throw new HttpError(422, "MACHINE_ONBOARDING_REFERENCE_INVALID", "Machine onboarding references invalid data");
    }
    throw err;
  }
}

export async function repoUpdateMachine(params: {
  id: string;
  patch: UpdateMachineBodyDTO;
  image_file?: Express.Multer.File | null;
  audit: AuditContext;
}): Promise<MachineDetail | null> {
  const client = await pool.connect();
  let expected: MachineMutationExpectation | null = null;
  try {
    return await withUploadTransaction({
      client,
      files: params.image_file ? [params.image_file] : [],
      context: "production.machines.update",
      work: async () => {

    const before = await client.query<{ id: string; status: string; image_path: string | null; archived_at: string | null; updated_at: string; version_matches: boolean }>(
      `SELECT id::text AS id, status::text AS status, image_path, archived_at::text AS archived_at, updated_at::text AS updated_at, updated_at = $2::timestamptz AS version_matches FROM machines WHERE id = $1::uuid FOR UPDATE`,
      [params.id, params.patch.expected_updated_at]
    );
    const existing = before.rows[0];
    if (!existing) {
      return null;
    }
    if (existing.archived_at) {
      throw new HttpError(409, "MACHINE_ARCHIVED", "Archived machine cannot be edited");
    }
    if (!existing.version_matches) {
      throw new HttpError(409, "CONCURRENT_MODIFICATION", "Machine has been modified by another user.");
    }
    const breakdown = breakdownChange(existing.status, params.patch);

    const imagePath = params.image_file
      ? await promoteSecureUpload(params.image_file, ensureImagesSubdir())
      : undefined;

    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };

    const p = params.patch;
    if (p.name !== undefined) sets.push(`name = ${push(p.name)}`);
    if (p.type !== undefined) sets.push(`type = ${push(p.type)}::machine_type`);
    if (p.machine_model_id !== undefined) sets.push(`machine_model_id = ${push(p.machine_model_id ?? null)}::uuid`);
    if (p.display_name !== undefined) sets.push(`display_name = ${push(p.display_name ?? null)}`);
    if (p.brand !== undefined) sets.push(`brand = ${push(p.brand ?? null)}`);
    if (p.model !== undefined) sets.push(`model = ${push(p.model ?? null)}`);
    if (p.serial_number !== undefined) sets.push(`serial_number = ${push(p.serial_number ?? null)}`);
    if (p.commissioned_year !== undefined) sets.push(`commissioned_year = ${push(p.commissioned_year ?? null)}`);
    if (p.hourly_rate !== undefined) sets.push(`hourly_rate = ${push(p.hourly_rate)}`);
    if (p.hourly_rate_source !== undefined) {
      sets.push(`hourly_rate_source = ${push(p.hourly_rate_source)}`);
      sets.push(`hourly_rate_is_override = ${push(p.hourly_rate_source === "MANUAL_OVERRIDE")}`);
    }
    if (p.hourly_rate_effective_at !== undefined) sets.push(`hourly_rate_effective_at = ${push(p.hourly_rate_effective_at)}::date`);
    if (p.currency !== undefined) sets.push(`currency = ${push(p.currency)}`);
    if (p.status !== undefined) sets.push(`status = ${push(p.status)}::machine_status`);
    if (p.status !== undefined) sets.push(`is_available = ${push(p.status === "ACTIVE")}`);
    if (p.dashboard_color !== undefined) sets.push(`dashboard_color = ${push(p.dashboard_color ?? null)}`);
    if (p.model_3d_path !== undefined) sets.push(`model_3d_path = ${push(p.model_3d_path ?? null)}`);
    if (p.documentation_url !== undefined) sets.push(`documentation_url = ${push(p.documentation_url ?? null)}`);
    if (p.documentation_source !== undefined) sets.push(`documentation_source = ${push(p.documentation_source ?? null)}`);
    if (p.scheduling_enabled !== undefined) sets.push(`scheduling_enabled = ${push(p.scheduling_enabled)}`);
    if (p.outillage_enabled !== undefined) sets.push(`outillage_enabled = ${push(p.outillage_enabled)}`);
    if (p.location !== undefined) sets.push(`location = ${push(p.location ?? null)}`);
    if (p.workshop_zone !== undefined) sets.push(`workshop_zone = ${push(p.workshop_zone ?? null)}`);
    if (p.notes !== undefined) sets.push(`notes = ${push(p.notes ?? null)}`);

    if (imagePath !== undefined) {
      sets.push(`image_path = ${push(imagePath)}`);
    }

    sets.push(`updated_by = ${push(params.audit.user_id)}`);
    sets.push(`updated_at = now()`);

    type Row = {
      id: string;
      code: string;
      name: string;
      type: MachineDetail["type"];
      status: MachineDetail["status"];
      machine_model_id: string | null;
      display_name: string | null;
      brand: string | null;
      model: string | null;
      serial_number: string | null;
      commissioned_year: number | null;
      image_path: string | null;
      hourly_rate: number | null;
      hourly_rate_source: MachineDetail["hourly_rate_source"];
      hourly_rate_effective_at: string | null;
      hourly_rate_is_override: boolean;
      currency: string;
      is_available: boolean;
      dashboard_color: string | null;
      model_3d_path: string | null;
      documentation_url: string | null;
      documentation_source: string | null;
      scheduling_enabled: boolean;
      outillage_enabled: boolean;
      location: string | null;
      workshop_zone: string | null;
      notes: string | null;
      created_at: string;
      updated_at: string;
      created_by: number | null;
      updated_by: number | null;
      archived_at: string | null;
      archived_by: number | null;
    };

    const upd = await client.query<Row>(
      `
        UPDATE machines
        SET ${sets.join(", ")}
        WHERE id = ${push(params.id)}::uuid
          AND updated_at = ${push(p.expected_updated_at)}::timestamptz
        RETURNING
          id::text AS id,
          code,
          name,
          type::text AS type,
          status::text AS status,
          machine_model_id::text AS machine_model_id,
          display_name,
          brand,
          model,
          serial_number,
          commissioned_year,
          image_path,
          hourly_rate::float8 AS hourly_rate,
          hourly_rate_source,
          hourly_rate_effective_at::text AS hourly_rate_effective_at,
          hourly_rate_is_override,
          currency,
          is_available,
          dashboard_color,
          model_3d_path,
          documentation_url,
          documentation_source,
          scheduling_enabled,
          outillage_enabled,
          location,
          workshop_zone,
          notes,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by,
          archived_at::text AS archived_at,
          archived_by
      `,
      values
    );

    const row = upd.rows[0];
    if (!row) {
      return null;
    }
    await requireMachineImagePromotion(client, row.image_path, params.image_file);
    expected = {
      mode: "update",
      machineId: row.id,
      imagePath: row.image_path,
      updatedAt: row.updated_at,
      previousImagePath: existing.image_path,
      previousUpdatedAt: existing.updated_at,
    };

    await insertAuditLog(client, params.audit, {
      action: "production.machines.update",
      entity_type: "machines",
      entity_id: row.id,
      details: {
        code: row.code,
        name: row.name,
        ...(breakdown ? { breakdown } : {}),
      },
    });

    return {
      id: row.id,
      code: row.code,
      name: row.name,
      type: row.type,
      machine_model_id: row.machine_model_id,
      model_display_name: null,
      manufacturer: null,
      model_name: null,
      display_name: row.display_name,
      status: row.status,
      hourly_rate: row.hourly_rate === null ? null : Number(row.hourly_rate),
      hourly_rate_source: row.hourly_rate_source,
      hourly_rate_effective_at: row.hourly_rate_effective_at,
      hourly_rate_is_override: row.hourly_rate_is_override,
      currency: row.currency,
      is_available: row.is_available,
      image_url: null, image_asset: imageAsset((await findAssetIdsByStorageKeys([row.image_path])).get(normalizeStoredImagePath(row.image_path) ?? "")), image_path: null,
      dashboard_color: row.dashboard_color,
      model_3d_path: row.model_3d_path,
      documentation_url: row.documentation_url,
      documentation_source: row.documentation_source,
      scheduling_enabled: row.scheduling_enabled,
      outillage_enabled: row.outillage_enabled,
      archived_at: row.archived_at,
      updated_at: row.updated_at,
      brand: row.brand,
      model: row.model,
      serial_number: row.serial_number,
      commissioned_year: row.commissioned_year,
      location: row.location,
      workshop_zone: row.workshop_zone,
      notes: row.notes,
      created_at: row.created_at,
      created_by: row.created_by,
      updated_by: row.updated_by,
      archived_by: row.archived_by,
    };
      },
      reconcile: async () => reconcileMachineMutation(expected),
    });
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new HttpError(409, "MACHINE_CODE_EXISTS", "A machine with this code already exists");
    }
    throw err;
  }
}

export async function repoArchiveMachine(params: { id: string; audit: AuditContext }): Promise<boolean | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const exists = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM machines WHERE id = $1::uuid FOR UPDATE`,
      [params.id]
    );
    if (!exists.rows[0]?.id) {
      await client.query("ROLLBACK");
      return null;
    }

    const upd = await client.query(
      `
        UPDATE machines
        SET archived_at = now(), archived_by = $2, updated_at = now(), updated_by = $2
        WHERE id = $1::uuid AND archived_at IS NULL
      `,
      [params.id, params.audit.user_id]
    );

    await insertAuditLog(client, params.audit, {
      action: "production.machines.archive",
      entity_type: "machines",
      entity_id: params.id,
    });

    await client.query("COMMIT");
    return (upd.rowCount ?? 0) > 0;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

function posteSortColumn(sortBy: ListPostesQueryDTO["sortBy"]): string {
  switch (sortBy) {
    case "created_at":
      return "p.created_at";
    case "code":
      return "p.code";
    case "label":
      return "p.label";
    case "updated_at":
    default:
      return "p.updated_at";
  }
}

export async function repoListPostes(filters: ListPostesQueryDTO): Promise<Paginated<PosteListItem>> {
  const where: string[] = [];
  const values: unknown[] = [];
  const push = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };

  if (!filters.include_archived) {
    where.push("p.archived_at IS NULL");
  }

  if (filters.q && filters.q.trim().length > 0) {
    const q = `%${filters.q.trim()}%`;
    const p = push(q);
    where.push(`(p.code ILIKE ${p} OR p.label ILIKE ${p})`);
  }

  if (filters.machine_id) where.push(`p.machine_id = ${push(filters.machine_id)}::uuid`);
  if (typeof filters.is_active === "boolean") where.push(`p.is_active = ${push(filters.is_active)}`);

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 20;
  const offset = (page - 1) * pageSize;

  const countRes = await pool.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM postes p ${whereSql}`,
    values
  );
  const total = countRes.rows[0]?.total ?? 0;

  const orderBy = posteSortColumn(filters.sortBy);
  const orderDir = sortDir(filters.sortDir);

  type Row = {
    id: string;
    code: string;
    label: string;
    machine_id: string | null;
    hourly_rate_override: number | null;
    currency: string;
    is_active: boolean;
    archived_at: string | null;
    updated_at: string;
  };

  const dataRes = await pool.query<Row>(
    `
      SELECT
        p.id::text AS id,
        p.code,
        p.label,
        p.machine_id::text AS machine_id,
        p.hourly_rate_override::float8 AS hourly_rate_override,
        p.currency,
        p.is_active,
        p.archived_at::text AS archived_at,
        p.updated_at::text AS updated_at
      FROM postes p
      ${whereSql}
      ORDER BY ${orderBy} ${orderDir}, p.id ${orderDir}
      LIMIT $${values.length + 1}
      OFFSET $${values.length + 2}
    `,
    [...values, pageSize, offset]
  );

  const items: PosteListItem[] = dataRes.rows.map((r) => ({
    id: r.id,
    code: r.code,
    label: r.label,
    machine_id: r.machine_id,
    hourly_rate_override: r.hourly_rate_override === null ? null : Number(r.hourly_rate_override),
    currency: r.currency,
    is_active: r.is_active,
    archived_at: r.archived_at,
    updated_at: r.updated_at,
  }));

  return { items, total };
}

export async function repoGetPoste(id: string): Promise<PosteDetail | null> {
  type Row = {
    id: string;
    code: string;
    label: string;
    machine_id: string | null;
    hourly_rate_override: number | null;
    currency: string;
    is_active: boolean;
    notes: string | null;
    created_at: string;
    updated_at: string;
    created_by: number | null;
    updated_by: number | null;
    archived_at: string | null;
    archived_by: number | null;
  };

  const res = await pool.query<Row>(
    `
      SELECT
        p.id::text AS id,
        p.code,
        p.label,
        p.machine_id::text AS machine_id,
        p.hourly_rate_override::float8 AS hourly_rate_override,
        p.currency,
        p.is_active,
        p.notes,
        p.created_at::text AS created_at,
        p.updated_at::text AS updated_at,
        p.created_by,
        p.updated_by,
        p.archived_at::text AS archived_at,
        p.archived_by
      FROM postes p
      WHERE p.id = $1::uuid
      LIMIT 1
    `,
    [id]
  );

  const row = res.rows[0];
  if (!row) return null;

  return {
    id: row.id,
    code: row.code,
    label: row.label,
    machine_id: row.machine_id,
    hourly_rate_override: row.hourly_rate_override === null ? null : Number(row.hourly_rate_override),
    currency: row.currency,
    is_active: row.is_active,
    notes: row.notes,
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by: row.created_by,
    updated_by: row.updated_by,
    archived_at: row.archived_at,
    archived_by: row.archived_by,
  };
}

export async function repoCreatePoste(params: {
  body: CreatePosteBodyDTO;
  audit: AuditContext;
}): Promise<PosteDetail> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const assignment=await lockWorkstationRoute(client,params.body.workstation_assignment);

    type Row = {
      id: string;
      code: string;
      label: string;
      machine_id: string | null;
      hourly_rate_override: number | null;
      currency: string;
      is_active: boolean;
      notes: string | null;
      created_at: string;
      updated_at: string;
      created_by: number | null;
      updated_by: number | null;
      archived_at: string | null;
      archived_by: number | null;
    };

    const createdBy = params.audit.user_id;
    const updatedBy = params.audit.user_id;
    const b = params.body;
    const ins = await client.query<Row>(
      `
        INSERT INTO postes (
          code,
          label,
          machine_id,
          hourly_rate_override,
          currency,
          is_active,
          notes,
          created_by,
          updated_by
        )
        VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9)
        RETURNING
          id::text AS id,
          code,
          label,
          machine_id::text AS machine_id,
          hourly_rate_override::float8 AS hourly_rate_override,
          currency,
          is_active,
          notes,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by,
          archived_at::text AS archived_at,
          archived_by
      `,
      [
        b.code,
        b.label,
        b.machine_id ?? null,
        b.hourly_rate_override ?? null,
        b.currency,
        b.is_active,
        b.notes ?? null,
        createdBy,
        updatedBy,
      ]
    );

    const row = ins.rows[0];
    if (!row) throw new Error("Failed to create poste");

    await insertAuditLog(client, params.audit, {
      action: "production.postes.create",
      entity_type: "postes",
      entity_id: row.id,
      details: { code: row.code, label: row.label, ...await applyWorkstationRoute(client,assignment,row,params.audit.user_id) },
    });

    await client.query("COMMIT");

    return {
      id: row.id,
      code: row.code,
      label: row.label,
      machine_id: row.machine_id,
      hourly_rate_override: row.hourly_rate_override === null ? null : Number(row.hourly_rate_override),
      currency: row.currency,
      is_active: row.is_active,
      archived_at: row.archived_at,
      updated_at: row.updated_at,
      notes: row.notes,
      created_at: row.created_at,
      created_by: row.created_by,
      updated_by: row.updated_by,
      archived_by: row.archived_by,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    if (isPgUniqueViolation(err)) {
      throw new HttpError(409, "POSTE_CODE_EXISTS", "Ce code de poste existe déjà. Recherchez le poste ou choisissez un autre code.");
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function repoUpdatePoste(params: {
  id: string;
  patch: UpdatePosteBodyDTO;
  audit: AuditContext;
}): Promise<PosteDetail | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const assignment=await lockWorkstationRoute(client,params.patch.workstation_assignment);
    const before = await client.query<{ id: string; archived_at: string | null }>(
      `SELECT id::text AS id, archived_at::text AS archived_at FROM postes WHERE id = $1::uuid FOR UPDATE`,
      [params.id]
    );
    const existing = before.rows[0];
    if (!existing) {
      await client.query("ROLLBACK");
      return null;
    }
    if (existing.archived_at) {
      throw new HttpError(409, "POSTE_ARCHIVED", "Archived poste cannot be edited");
    }

    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };

    const p = params.patch;
    if (p.code !== undefined) sets.push(`code = ${push(p.code)}`);
    if (p.label !== undefined) sets.push(`label = ${push(p.label)}`);
    if (p.machine_id !== undefined) sets.push(`machine_id = ${push(p.machine_id ?? null)}::uuid`);
    if (p.hourly_rate_override !== undefined) sets.push(`hourly_rate_override = ${push(p.hourly_rate_override ?? null)}`);
    if (p.currency !== undefined) sets.push(`currency = ${push(p.currency)}`);
    if (p.is_active !== undefined) sets.push(`is_active = ${push(p.is_active)}`);
    if (p.notes !== undefined) sets.push(`notes = ${push(p.notes ?? null)}`);

    sets.push(`updated_by = ${push(params.audit.user_id)}`);
    sets.push(`updated_at = now()`);

    type Row = {
      id: string;
      code: string;
      label: string;
      machine_id: string | null;
      hourly_rate_override: number | null;
      currency: string;
      is_active: boolean;
      notes: string | null;
      created_at: string;
      updated_at: string;
      created_by: number | null;
      updated_by: number | null;
      archived_at: string | null;
      archived_by: number | null;
    };

    const upd = await client.query<Row>(
      `
        UPDATE postes
        SET ${sets.join(", ")}
        WHERE id = ${push(params.id)}::uuid
        RETURNING
          id::text AS id,
          code,
          label,
          machine_id::text AS machine_id,
          hourly_rate_override::float8 AS hourly_rate_override,
          currency,
          is_active,
          notes,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by,
          archived_at::text AS archived_at,
          archived_by
      `,
      values
    );
    const row = upd.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      return null;
    }

    await insertAuditLog(client, params.audit, {
      action: "production.postes.update",
      entity_type: "postes",
      entity_id: row.id,
      details: { code: row.code, label: row.label, ...await applyWorkstationRoute(client,assignment,row,params.audit.user_id) },
    });

    await client.query("COMMIT");

    return {
      id: row.id,
      code: row.code,
      label: row.label,
      machine_id: row.machine_id,
      hourly_rate_override: row.hourly_rate_override === null ? null : Number(row.hourly_rate_override),
      currency: row.currency,
      is_active: row.is_active,
      archived_at: row.archived_at,
      updated_at: row.updated_at,
      notes: row.notes,
      created_at: row.created_at,
      created_by: row.created_by,
      updated_by: row.updated_by,
      archived_by: row.archived_by,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    if (isPgUniqueViolation(err)) {
      throw new HttpError(409, "POSTE_CODE_EXISTS", "Ce code de poste existe déjà. Recherchez le poste ou choisissez un autre code.");
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function repoArchivePoste(params: { id: string; audit: AuditContext }): Promise<boolean | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await lockWorkstationRoute(client);
    const exists = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM postes WHERE id = $1::uuid FOR UPDATE`,
      [params.id]
    );
    if (!exists.rows[0]?.id) {
      await client.query("ROLLBACK");
      return null;
    }

    const upd = await client.query(
      `
        UPDATE postes
        SET archived_at = now(), archived_by = $2, updated_at = now(), updated_by = $2
        WHERE id = $1::uuid AND archived_at IS NULL
      `,
      [params.id, params.audit.user_id]
    );

    await insertAuditLog(client, params.audit, {
      action: "production.postes.archive",
      entity_type: "postes",
      entity_id: params.id,
    });

    await client.query("COMMIT");
    return (upd.rowCount ?? 0) > 0;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// -------------------------
// OF (Ordres de fabrication)
// -------------------------

function ofSortColumn(sortBy: ListOfQueryDTO["sortBy"]): string {
  switch (sortBy) {
    case "created_at":
      return "o.created_at";
    case "numero":
      return "o.numero";
    case "date_lancement_prevue":
      return "o.date_lancement_prevue";
    case "date_fin_prevue":
      return "o.date_fin_prevue";
    case "statut":
      return "o.statut";
    case "priority":
      return "o.priority";
    case "updated_at":
    default:
      return "o.updated_at";
  }
}

async function selectOfHeader(
  q: DbQueryer,
  ofId: number
): Promise<Omit<OrdreFabricationDetail, "operations" | "allowed_statut_transitions"> | null> {
  type Row = {
    id: string;
    numero: string;
    affaire_id: string | null;
    commande_id: string | null;
    parent_of_id: string | null;
    root_of_id: string | null;
    generation_batch_id: string | null;
    generation_level: number;
    source_bom_line_id: string | null;
    structure_path: string | null;
    quantity_per_parent: number;
    quantity_cumulative: number;
    client_id: string | null;
    client_company_name: string | null;
    production_group_id: string | null;
    production_group_code: string | null;
    piece_technique_id: string;
    piece_technique_version_id: string | null;
    technical_snapshot_sha256: string | null;
    technical_snapshot_at: string | null;
    technical_readiness: OrdreFabricationDetail["technical_readiness"];
    technical_preparation: Record<string, unknown>;
    piece_code: string;
    piece_designation: string;
    quantite_lancee: number;
    quantite_bonne: number;
    quantite_rebut: number;
    statut: OrdreFabricationDetail["statut"];
    priority: OrdreFabricationDetail["priority"];
    date_lancement_prevue: string | null;
    date_fin_prevue: string | null;
    date_lancement_reelle: string | null;
    date_fin_reelle: string | null;
    notes: string | null;
    created_at: string;
    updated_at: string;
    created_by: number | null;
    updated_by: number | null;
  };

  const res = await q.query<Row>(
    `
      SELECT
        o.id::text AS id,
        o.numero,
        o.affaire_id::text AS affaire_id,
        o.commande_id::text AS commande_id,
        o.parent_of_id::text AS parent_of_id,
        o.root_of_id::text AS root_of_id,
        o.generation_batch_id::text AS generation_batch_id,
        o.generation_level::int AS generation_level,
        o.source_bom_line_id::text AS source_bom_line_id,
        o.structure_path,
        o.quantity_per_parent::float8 AS quantity_per_parent,
        o.quantity_cumulative::float8 AS quantity_cumulative,
        o.client_id,
        c.company_name AS client_company_name,
        o.production_group_id::text AS production_group_id,
        pg.code AS production_group_code,
        o.piece_technique_id::text AS piece_technique_id,
        o.piece_technique_version_id::text AS piece_technique_version_id,
        o.technical_snapshot_sha256,
        o.technical_snapshot_at::text AS technical_snapshot_at,
        o.technical_readiness,
        o.technical_preparation,
        pt.code_piece AS piece_code,
        pt.designation AS piece_designation,
        o.quantite_lancee::float8 AS quantite_lancee,
        o.quantite_bonne::float8 AS quantite_bonne,
        o.quantite_rebut::float8 AS quantite_rebut,
        o.statut::text AS statut,
        o.priority::text AS priority,
        o.date_lancement_prevue::text AS date_lancement_prevue,
        o.date_fin_prevue::text AS date_fin_prevue,
        o.date_lancement_reelle::text AS date_lancement_reelle,
        o.date_fin_reelle::text AS date_fin_reelle,
        o.notes,
        o.created_at::text AS created_at,
        to_char(
          o.updated_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
        ) AS updated_at,
        o.created_by,
        o.updated_by
      FROM ordres_fabrication o
      JOIN pieces_techniques pt ON pt.id = o.piece_technique_id
      LEFT JOIN clients c ON c.client_id = o.client_id
      LEFT JOIN production_group pg ON pg.id = o.production_group_id
      WHERE o.id = $1::bigint
      LIMIT 1
    `,
    [ofId]
  );

  const row = res.rows[0];
  if (!row) return null;

  return {
    id: toInt(row.id, "ordres_fabrication.id"),
    numero: row.numero,
    affaire_id: toNullableInt(row.affaire_id, "ordres_fabrication.affaire_id"),
    commande_id: toNullableInt(row.commande_id, "ordres_fabrication.commande_id"),
    parent_of_id: toNullableInt(row.parent_of_id, "ordres_fabrication.parent_of_id"),
    root_of_id: toNullableInt(row.root_of_id, "ordres_fabrication.root_of_id"),
    generation_batch_id: row.generation_batch_id,
    generation_level: Number(row.generation_level),
    source_bom_line_id: row.source_bom_line_id,
    structure_path: row.structure_path,
    quantity_per_parent: Number(row.quantity_per_parent),
    quantity_cumulative: Number(row.quantity_cumulative),
    client_id: row.client_id,
    client_company_name: row.client_company_name,
    production_group_id: row.production_group_id,
    production_group_code: row.production_group_code,
    piece_technique_id: row.piece_technique_id,
    piece_technique_version_id: row.piece_technique_version_id,
    technical_snapshot_sha256: row.technical_snapshot_sha256,
    technical_snapshot_at: row.technical_snapshot_at,
    technical_readiness: row.technical_readiness,
    technical_preparation: row.technical_preparation ?? {},
    piece_code: row.piece_code,
    piece_designation: row.piece_designation,
    quantite_lancee: Number(row.quantite_lancee),
    quantite_bonne: Number(row.quantite_bonne),
    quantite_rebut: Number(row.quantite_rebut),
    statut: row.statut,
    priority: row.priority,
    date_lancement_prevue: row.date_lancement_prevue,
    date_fin_prevue: row.date_fin_prevue,
    date_lancement_reelle: row.date_lancement_reelle,
    date_fin_reelle: row.date_fin_reelle,
    notes: row.notes,
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by: row.created_by,
    updated_by: row.updated_by,
  };
}

function mapOpenTimeLog(row: {
  open_log_id: string | null;
  open_log_of_operation_id: string | null;
  open_log_user_id: number | null;
  open_log_machine_id: string | null;
  open_log_started_at: string | null;
  open_log_ended_at: string | null;
  open_log_duration_minutes: number | null;
  open_log_type: OfTimeLog["type"] | null;
  open_log_comment: string | null;
  open_log_created_at: string | null;
}): OfTimeLog | null {
  if (!row.open_log_id) return null;
  if (!row.open_log_of_operation_id) return null;
  if (typeof row.open_log_user_id !== "number") return null;
  if (!row.open_log_started_at) return null;
  if (!row.open_log_created_at) return null;
  if (!row.open_log_type) return null;

  return {
    id: row.open_log_id,
    of_operation_id: row.open_log_of_operation_id,
    user_id: row.open_log_user_id,
    machine_id: row.open_log_machine_id,
    started_at: row.open_log_started_at,
    ended_at: row.open_log_ended_at,
    duration_minutes: row.open_log_duration_minutes,
    type: row.open_log_type,
    comment: row.open_log_comment,
    created_at: row.open_log_created_at,
  };
}

async function selectOfOperation(q: DbQueryer, params: {
  of_id: number;
  op_id: string;
  user_id?: number;
}): Promise<OfOperation | null> {
  type Row = {
    id: string;
    of_id: string;
    phase: number;
    designation: string;
    cf_id: string | null;
    poste_id: string | null;
    poste_code: string | null;
    poste_label: string | null;
    machine_id: string | null;
    machine_code: string | null;
    machine_name: string | null;
    hourly_rate_applied: number;
    tp: number;
    tf_unit: number;
    qte: number;
    coef: number;
    temps_total_planned: number;
    planned_duration_minutes: number;
    temps_total_real: number;
    observed_operator_seconds: number | null;
    status: OfOperation["status"];
    started_at: string | null;
    ended_at: string | null;
    notes: string | null;
    updated_at: string;
    open_log_id: string | null;
    open_log_of_operation_id: string | null;
    open_log_user_id: number | null;
    open_log_machine_id: string | null;
    open_log_started_at: string | null;
    open_log_ended_at: string | null;
    open_log_duration_minutes: number | null;
    open_log_type: OfTimeLog["type"] | null;
    open_log_comment: string | null;
    open_log_created_at: string | null;
  };

  const userId = typeof params.user_id === "number" ? params.user_id : null;
  const targets = await readPhysicalPhaseQuantities(q, [params.of_id]);
  const duration = phaseDurationSql("$4");
  const quantities = Object.fromEntries([...targets].map(([id, phase]) => [id, phase.target]));

  const res = await q.query<Row>(
    `
      SELECT
        op.id::text AS id,
        op.of_id::text AS of_id,
        op.phase::int AS phase,
        op.designation,
        op.cf_id::text AS cf_id,
        op.poste_id::text AS poste_id,
        p.code AS poste_code,
        p.label AS poste_label,
        op.machine_id::text AS machine_id,
        m.code AS machine_code,
        m.name AS machine_name,
        op.hourly_rate_applied::float8 AS hourly_rate_applied,
        op.tp::float8 AS tp,
        op.tf_unit::float8 AS tf_unit,
        op.qte::float8 AS qte,
        op.coef::float8 AS coef,
        ${duration.columns},
        op.temps_total_real::float8 AS temps_total_real,
        ${OBSERVED_OPERATOR_SECONDS_SQL} AS observed_operator_seconds,
        op.status::text AS status,
        op.started_at::text AS started_at,
        op.ended_at::text AS ended_at,
        op.notes,
        op.updated_at::text AS updated_at,
        open_log.id::text AS open_log_id,
        open_log.of_operation_id::text AS open_log_of_operation_id,
        open_log.user_id AS open_log_user_id,
        open_log.machine_id::text AS open_log_machine_id,
        open_log.started_at::text AS open_log_started_at,
        open_log.ended_at::text AS open_log_ended_at,
        open_log.duration_minutes::int AS open_log_duration_minutes,
        open_log.type::text AS open_log_type,
        open_log.comment AS open_log_comment,
        open_log.created_at::text AS open_log_created_at
      FROM of_operations op
      JOIN ordres_fabrication o ON o.id = op.of_id
      ${duration.join}
      LEFT JOIN postes p ON p.id = op.poste_id
      LEFT JOIN machines m ON m.id = op.machine_id
      LEFT JOIN LATERAL (
        SELECT
          t.id,
          t.of_operation_id,
          t.user_id,
          t.machine_id,
          t.started_at,
          t.ended_at,
          t.duration_minutes,
          t.type,
          t.comment,
          t.created_at
        FROM of_time_logs t
        WHERE t.of_operation_id = op.id AND t.user_id = $3 AND t.ended_at IS NULL
        ORDER BY t.started_at DESC, t.id DESC
        LIMIT 1
      ) open_log ON TRUE
      WHERE op.of_id = $1::bigint AND op.id = $2::uuid
      LIMIT 1
    `,
    [params.of_id, params.op_id, userId, quantities]
  );

  const row = res.rows[0];
  if (!row) return null;

  return {
    id: row.id,
    of_id: toInt(row.of_id, "of_operations.of_id"),
    phase: row.phase,
    designation: row.designation,
    cf_id: row.cf_id,
    poste_id: row.poste_id,
    poste_code: row.poste_code,
    poste_label: row.poste_label,
    machine_id: row.machine_id,
    machine_code: row.machine_code,
    machine_name: row.machine_name,
    hourly_rate_applied: Number(row.hourly_rate_applied),
    tp: Number(row.tp),
    tf_unit: Number(row.tf_unit),
    qte: Number(row.qte),
    coef: Number(row.coef),
    temps_total_planned: Number(row.temps_total_planned),
    planned_duration_minutes: Number(row.planned_duration_minutes),
    temps_total_real: Number(row.temps_total_real),
    observed_operator_seconds: row.observed_operator_seconds ?? null,
    status: row.status,
    started_at: row.started_at,
    ended_at: row.ended_at,
    notes: row.notes,
    updated_at: row.updated_at,
    open_time_log: mapOpenTimeLog(row),
  };
}

async function selectOfOperations(q: DbQueryer, params: { of_id: number; user_id?: number }): Promise<OfOperation[]> {
  type Row = {
    id: string;
    of_id: string;
    phase: number;
    designation: string;
    type_operation: string | null;
    consignes: string | null;
    numero_programme: string | null;
    origine_temps: OfOperation["origine_temps"] | null;
    programmes_complementaires: string[];
    programme_ponctuel: string | null;
    plan_reference: string | null;
    indice_externe: string | null;
    designation_piece: string | null;
    active_revision: boolean;
    declared_good: number | null;
    declared_processed: number | null;
    cf_id: string | null;
    poste_id: string | null;
    poste_code: string | null;
    poste_label: string | null;
    machine_id: string | null;
    machine_code: string | null;
    machine_name: string | null;
    hourly_rate_applied: number;
    tp: number;
    tf_unit: number;
    qte: number;
    coef: number;
    temps_total_planned: number;
    planned_duration_minutes: number;
    temps_total_real: number;
    observed_operator_seconds: number | null;
    status: OfOperation["status"];
    started_at: string | null;
    ended_at: string | null;
    notes: string | null;
    updated_at: string;
    open_log_id: string | null;
    open_log_of_operation_id: string | null;
    open_log_user_id: number | null;
    open_log_machine_id: string | null;
    open_log_started_at: string | null;
    open_log_ended_at: string | null;
    open_log_duration_minutes: number | null;
    open_log_type: OfTimeLog["type"] | null;
    open_log_comment: string | null;
    open_log_created_at: string | null;
  };

  const userId = typeof params.user_id === "number" ? params.user_id : null;
  const targets = await readPhysicalPhaseQuantities(q, [params.of_id]);
  const duration = phaseDurationSql("$3");
  const quantities = Object.fromEntries([...targets].map(([id, phase]) => [id, phase.target]));

  const res = await q.query<Row>(
    `
      SELECT
        op.id::text AS id,
        op.of_id::text AS of_id,
        op.phase::int AS phase,
        op.designation,
        ${OPERATION_IDENTITY_SQL},
        workshop.kind AS type_operation, workshop.instruction AS consignes, workshop.program AS numero_programme, workshop.ponctuel AS programme_ponctuel, workshop.extra_programs AS programmes_complementaires,
        workshop.time_origin AS origine_temps,
        TRUE AS active_revision,
        declaration.good AS declared_good,
        declaration.processed AS declared_processed,
        op.cf_id::text AS cf_id,
        op.poste_id::text AS poste_id,
        p.code AS poste_code,
        p.label AS poste_label,
        op.machine_id::text AS machine_id,
        m.code AS machine_code,
        m.name AS machine_name,
        op.hourly_rate_applied::float8 AS hourly_rate_applied,
        op.tp::float8 AS tp,
        op.tf_unit::float8 AS tf_unit,
        op.qte::float8 AS qte,
        op.coef::float8 AS coef,
        ${duration.columns},
        op.temps_total_real::float8 AS temps_total_real,
        ${OBSERVED_OPERATOR_SECONDS_SQL} AS observed_operator_seconds,
        op.status::text AS status,
        op.started_at::text AS started_at,
        op.ended_at::text AS ended_at,
        op.notes,
        op.updated_at::text AS updated_at,
        open_log.id::text AS open_log_id,
        open_log.of_operation_id::text AS open_log_of_operation_id,
        open_log.user_id AS open_log_user_id,
        open_log.machine_id::text AS open_log_machine_id,
        open_log.started_at::text AS open_log_started_at,
        open_log.ended_at::text AS open_log_ended_at,
        open_log.duration_minutes::int AS open_log_duration_minutes,
        open_log.type::text AS open_log_type,
        open_log.comment AS open_log_comment,
        open_log.created_at::text AS open_log_created_at
      FROM of_operations op
      JOIN ordres_fabrication o ON o.id = op.of_id
      ${duration.join}
      LEFT JOIN public.pieces_techniques_operations source ON source.id=op.source_piece_operation_id
      ${OPERATION_IDENTITY_JOINS}
      ${WORKSHOP_INSTRUCTION_JOINS}
      LEFT JOIN LATERAL (
        SELECT sum(qty_good)::float8 AS good, sum(qty_good+qty_scrap+qty_rework+qty_pending_control)::float8 AS processed
          FROM public.production_quantity_declarations WHERE operation_id=op.id
      ) declaration ON true
      LEFT JOIN postes p ON p.id = op.poste_id
      LEFT JOIN machines m ON m.id = op.machine_id
      LEFT JOIN LATERAL (
        SELECT
          t.id,
          t.of_operation_id,
          t.user_id,
          t.machine_id,
          t.started_at,
          t.ended_at,
          t.duration_minutes,
          t.type,
          t.comment,
          t.created_at
        FROM of_time_logs t
        WHERE t.of_operation_id = op.id AND t.user_id = $2 AND t.ended_at IS NULL
        ORDER BY t.started_at DESC, t.id DESC
        LIMIT 1
      ) open_log ON TRUE
      WHERE op.of_id = $1::bigint
        AND ${activeOfOperationSql("op")} AND NOT EXISTS(SELECT 1 FROM public.of_preplan_dossier_revisions h WHERE h.revision_id=op.revision_id)
      ORDER BY op.phase ASC, op.id ASC
    `,
    [params.of_id, userId, quantities]
  );

  return res.rows.map((row) => ({
    id: row.id,
    of_id: toInt(row.of_id, "of_operations.of_id"),
    phase: row.phase,
    designation: row.designation,
    type_operation: row.type_operation,
    consignes: row.consignes,
    numero_programme: row.numero_programme,
    ...(row.origine_temps ? { origine_temps: row.origine_temps } : {}),
    programmes_complementaires: row.programmes_complementaires,
    ...phaseIdentity(row),
    programme_ponctuel: row.programme_ponctuel,
    active_revision: row.active_revision,
    declared_good: row.declared_good,
    declared_processed: row.declared_processed,
    cf_id: row.cf_id,
    poste_id: row.poste_id,
    poste_code: row.poste_code,
    poste_label: row.poste_label,
    machine_id: row.machine_id,
    machine_code: row.machine_code,
    machine_name: row.machine_name,
    hourly_rate_applied: Number(row.hourly_rate_applied),
    tp: Number(row.tp),
    tf_unit: Number(row.tf_unit),
    qte: Number(row.qte),
    coef: Number(row.coef),
    temps_total_planned: Number(row.temps_total_planned),
    planned_duration_minutes: Number(row.planned_duration_minutes),
    temps_total_real: Number(row.temps_total_real),
    observed_operator_seconds: row.observed_operator_seconds ?? null,
    status: row.status,
    started_at: row.started_at,
    ended_at: row.ended_at,
    notes: row.notes,
    updated_at: row.updated_at,
    open_time_log: mapOpenTimeLog(row),
  }));
}

export async function repoListOrdresFabrication(filters: ListOfQueryDTO): Promise<Paginated<OrdreFabricationListItem>> {
  const flowJoins = ofFlowJoinsSql(await symmetricSplitInstalled(pool));
  const where: string[] = [];
  const values: unknown[] = [];
  const push = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };

  if (filters.q && filters.q.trim().length > 0) {
    const q = `%${filters.q.trim()}%`;
    const p = push(q);
    where.push(`(
      o.numero ILIKE ${p}
      OR pt.code_piece ILIKE ${p}
      OR pt.designation ILIKE ${p}
      OR COALESCE(c.company_name,'') ILIKE ${p}
    )`);
  }

  if (filters.client_id) where.push(`o.client_id = ${push(filters.client_id)}`);
  if (typeof filters.affaire_id === "number") where.push(`o.affaire_id = ${push(filters.affaire_id)}::bigint`);
  if (typeof filters.commande_id === "number") where.push(`o.commande_id = ${push(filters.commande_id)}::bigint`);
  if (filters.piece_technique_id) where.push(`o.piece_technique_id = ${push(filters.piece_technique_id)}::uuid`);
  if (filters.statut) where.push(`o.statut = ${push(filters.statut)}::of_status`);
  if (filters.flow_stage) where.push(`flow.flow_stage = ${push(filters.flow_stage)}`);
  if (filters.priority) where.push(`o.priority = ${push(filters.priority)}::of_priority`);
  if (filters.technical_readiness) where.push(`o.technical_readiness = ${push(filters.technical_readiness)}`);

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 20;
  const offset = (page - 1) * pageSize;

  const countRes = await pool.query<{ total: number }>(
    `
      SELECT COUNT(*)::int AS total
      FROM ordres_fabrication o
      JOIN pieces_techniques pt ON pt.id = o.piece_technique_id
      LEFT JOIN clients c ON c.client_id = o.client_id
      ${filters.flow_stage ? flowJoins : ""}
      ${whereSql}
    `,
    values
  );
  const total = countRes.rows[0]?.total ?? 0;

  const orderBy = ofSortColumn(filters.sortBy);
  const orderDir = sortDir(filters.sortDir);

  type Row = {
    id: string;
    numero: string;
    affaire_id: string | null;
    commande_id: string | null;
    parent_of_id: string | null;
    root_of_id: string | null;
    generation_batch_id: string | null;
    generation_level: number;
    source_bom_line_id: string | null;
    structure_path: string | null;
    quantity_per_parent: number;
    quantity_cumulative: number;
    client_id: string | null;
    client_company_name: string | null;
    production_group_id: string | null;
    production_group_code: string | null;
    piece_technique_id: string;
    piece_code: string;
    piece_designation: string;
    quantite_lancee: number;
    quantite_bonne: number;
    quantite_rebut: number;
    statut: OrdreFabricationListItem["statut"];
    flow_stage: OrdreFabricationListItem["flow_stage"];
    workshop_phase: OrdreFabricationListItem["workshop_phase"];
    priority: OrdreFabricationListItem["priority"];
    date_lancement_prevue: string | null;
    date_fin_prevue: string | null;
    updated_at: string;
    total_ops: number;
    done_ops: number;
    technical_readiness: OrdreFabricationListItem["technical_readiness"];
  };

  const dataRes = await pool.query<Row>(
    `
      SELECT
        o.id::text AS id,
        o.numero,
        o.affaire_id::text AS affaire_id,
        o.commande_id::text AS commande_id,
        o.parent_of_id::text AS parent_of_id,
        o.root_of_id::text AS root_of_id,
        o.generation_batch_id::text AS generation_batch_id,
        o.generation_level::int AS generation_level,
        o.source_bom_line_id::text AS source_bom_line_id,
        o.structure_path,
        o.quantity_per_parent::float8 AS quantity_per_parent,
        o.quantity_cumulative::float8 AS quantity_cumulative,
        o.client_id,
        c.company_name AS client_company_name,
        o.production_group_id::text AS production_group_id,
        pg.code AS production_group_code,
        o.piece_technique_id::text AS piece_technique_id,
        pt.code_piece AS piece_code,
        pt.designation AS piece_designation,
        o.quantite_lancee::float8 AS quantite_lancee,
        o.quantite_bonne::float8 AS quantite_bonne,
        o.quantite_rebut::float8 AS quantite_rebut,
        o.statut::text AS statut,
        o.priority::text AS priority,
        o.date_lancement_prevue::text AS date_lancement_prevue,
        o.date_fin_prevue::text AS date_fin_prevue,
        o.updated_at::text AS updated_at,
        ops.total_ops,
        ops.done_ops,
        flow.flow_stage,
        CASE flow.flow_stage WHEN 'CONTROL' THEN ops.next_step WHEN 'STOCK' THEN ops.final_step END AS workshop_phase,
        o.technical_readiness
      FROM ordres_fabrication o
      JOIN pieces_techniques pt ON pt.id = o.piece_technique_id
      LEFT JOIN clients c ON c.client_id = o.client_id
      LEFT JOIN production_group pg ON pg.id = o.production_group_id
      ${flowJoins}
      ${whereSql}
      ORDER BY ${orderBy} ${orderDir}, o.id ${orderDir}
      LIMIT $${values.length + 1}
      OFFSET $${values.length + 2}
    `,
    [...values, pageSize, offset]
  );

  const items = dataRes.rows.map((r) => ({
    id: toInt(r.id, "ordres_fabrication.id"),
    numero: r.numero,
    affaire_id: toNullableInt(r.affaire_id, "ordres_fabrication.affaire_id"),
    commande_id: toNullableInt(r.commande_id, "ordres_fabrication.commande_id"),
    parent_of_id: toNullableInt(r.parent_of_id, "ordres_fabrication.parent_of_id"),
    root_of_id: toNullableInt(r.root_of_id, "ordres_fabrication.root_of_id"),
    generation_batch_id: r.generation_batch_id,
    generation_level: Number(r.generation_level),
    source_bom_line_id: r.source_bom_line_id,
    structure_path: r.structure_path,
    quantity_per_parent: Number(r.quantity_per_parent),
    quantity_cumulative: Number(r.quantity_cumulative),
    client_id: r.client_id,
    client_company_name: r.client_company_name,
    production_group_id: r.production_group_id,
    production_group_code: r.production_group_code,
    piece_technique_id: r.piece_technique_id,
    piece_code: r.piece_code,
    piece_designation: r.piece_designation,
    quantite_lancee: Number(r.quantite_lancee),
    quantite_bonne: Number(r.quantite_bonne),
    quantite_rebut: Number(r.quantite_rebut),
    statut: r.statut,
    flow_stage: r.flow_stage,
    workshop_phase: r.workshop_phase,
    priority: r.priority,
    date_lancement_prevue: r.date_lancement_prevue,
    date_fin_prevue: r.date_fin_prevue,
    updated_at: r.updated_at,
    total_ops: Number(r.total_ops),
    done_ops: Number(r.done_ops),
    technical_readiness: r.technical_readiness,
  }));

  return { items, total };
}

export async function repoGetOrdreFabrication(params: {
  id: number;
  user_id?: number;
}): Promise<OrdreFabricationDetail | null> {
  const header = await selectOfHeader(pool, params.id);
  if (!header) return null;

  const [operations,deliveryAffairs] = await Promise.all([
    selectOfOperations(pool, { of_id: params.id, user_id: params.user_id }),
    readOfDeliveryAffairs(pool, params.id),
  ]);

  // #170 : la fiche expose les transitions licites — l'UI n'invente jamais un statut.
  const statut = header.statut as OfStatut;
  const allowed = OF_STATUT_TRANSITIONS[statut] ?? [];

  return { ...header, operations, delivery_affairs: deliveryAffairs, allowed_statut_transitions: [...allowed] };
}

type OfTreeRow = {
  key: string;
  parent_key: string | null;
  id: string;
  numero: string;
  affaire_id: string | null;
  commande_id: string | null;
  parent_of_id: string | null;
  root_of_id: string | null;
  generation_batch_id: string | null;
  generation_level: number;
  source_bom_line_id: string | null;
  structure_path: string | null;
  quantity_per_parent: number;
  quantity_cumulative: number;
  client_id: string | null;
  client_company_name: string | null;
  production_group_id: string | null;
  production_group_code: string | null;
  piece_technique_id: string;
  technical_readiness: OrdreFabricationListItem["technical_readiness"];
  piece_code: string;
  piece_designation: string;
  quantite_lancee: number;
  quantite_bonne: number;
  quantite_rebut: number;
  statut: OrdreFabricationListItem["statut"];
  priority: OrdreFabricationListItem["priority"];
  date_lancement_prevue: string | null;
  date_fin_prevue: string | null;
  updated_at: string;
  total_ops: number;
  done_ops: number;
};

function mapOfTreeRow(row: OfTreeRow): OrdreFabricationTreeNode {
  return {
    id: toInt(row.id, "ordres_fabrication.id"),
    numero: row.numero,
    affaire_id: toNullableInt(row.affaire_id, "ordres_fabrication.affaire_id"),
    commande_id: toNullableInt(row.commande_id, "ordres_fabrication.commande_id"),
    parent_of_id: toNullableInt(row.parent_of_id, "ordres_fabrication.parent_of_id"),
    root_of_id: toNullableInt(row.root_of_id, "ordres_fabrication.root_of_id"),
    generation_batch_id: row.generation_batch_id,
    generation_level: Number(row.generation_level),
    source_bom_line_id: row.source_bom_line_id,
    structure_path: row.structure_path,
    quantity_per_parent: Number(row.quantity_per_parent),
    quantity_cumulative: Number(row.quantity_cumulative),
    client_id: row.client_id,
    client_company_name: row.client_company_name,
    production_group_id: row.production_group_id,
    production_group_code: row.production_group_code,
    piece_technique_id: row.piece_technique_id,
    technical_readiness: row.technical_readiness,
    piece_code: row.piece_code,
    piece_designation: row.piece_designation,
    quantite_lancee: Number(row.quantite_lancee),
    quantite_bonne: Number(row.quantite_bonne),
    quantite_rebut: Number(row.quantite_rebut),
    statut: row.statut,
    priority: row.priority,
    date_lancement_prevue: row.date_lancement_prevue,
    date_fin_prevue: row.date_fin_prevue,
    updated_at: row.updated_at,
    total_ops: Number(row.total_ops),
    done_ops: Number(row.done_ops),
    children: [],
  };
}

export async function repoGetOrdreFabricationTree(id: number): Promise<OrdreFabricationTree | null> {
  const res = await pool.query<OfTreeRow>(
    `
      WITH RECURSIVE root AS (
        SELECT COALESCE(root_of_id, id)::bigint AS root_id
        FROM ordres_fabrication
        WHERE id = $1::bigint
        LIMIT 1
      ),
      tree AS (
        SELECT
          o.*,
          ARRAY[o.id]::bigint[] AS path_ids,
          0::int AS depth
        FROM ordres_fabrication o
        JOIN root r ON r.root_id = o.id

        UNION ALL

        SELECT
          child.*,
          tree.path_ids || child.id,
          tree.depth + 1
        FROM tree
        JOIN ordres_fabrication child ON child.parent_of_id = tree.id
        WHERE tree.depth < 50
          AND NOT child.id = ANY(tree.path_ids)
      ),
      enriched AS (
        SELECT
          array_to_string(path_ids::text[], '/') AS key,
          CASE
            WHEN array_length(path_ids, 1) > 1
              THEN array_to_string(path_ids[1:(array_length(path_ids, 1) - 1)]::text[], '/')
            ELSE NULL
          END AS parent_key,
          t.*
        FROM tree t
      )
      SELECT
        e.key,
        e.parent_key,
        e.id::text AS id,
        e.numero,
        e.affaire_id::text AS affaire_id,
        e.commande_id::text AS commande_id,
        e.parent_of_id::text AS parent_of_id,
        e.root_of_id::text AS root_of_id,
        e.generation_batch_id::text AS generation_batch_id,
        e.generation_level::int AS generation_level,
        e.source_bom_line_id::text AS source_bom_line_id,
        e.structure_path,
        e.quantity_per_parent::float8 AS quantity_per_parent,
        e.quantity_cumulative::float8 AS quantity_cumulative,
        e.client_id,
        c.company_name AS client_company_name,
        e.production_group_id::text AS production_group_id,
        pg.code AS production_group_code,
        e.piece_technique_id::text AS piece_technique_id,
        e.technical_readiness,
        pt.code_piece AS piece_code,
        pt.designation AS piece_designation,
        e.quantite_lancee::float8 AS quantite_lancee,
        e.quantite_bonne::float8 AS quantite_bonne,
        e.quantite_rebut::float8 AS quantite_rebut,
        e.statut::text AS statut,
        e.priority::text AS priority,
        e.date_lancement_prevue::text AS date_lancement_prevue,
        e.date_fin_prevue::text AS date_fin_prevue,
        e.updated_at::text AS updated_at,
        COALESCE(ops.total_ops, 0)::int AS total_ops,
        COALESCE(ops.done_ops, 0)::int AS done_ops
      FROM enriched e
      JOIN pieces_techniques pt ON pt.id = e.piece_technique_id
      LEFT JOIN clients c ON c.client_id = e.client_id
      LEFT JOIN production_group pg ON pg.id = e.production_group_id
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*) AS total_ops,
          COUNT(*) FILTER (WHERE op.status = 'DONE') AS done_ops
        FROM of_operations op
        WHERE op.of_id = e.id
          AND ${activeOfOperationSql("op")} AND NOT EXISTS(SELECT 1 FROM public.of_preplan_dossier_revisions h WHERE h.revision_id=op.revision_id)
      ) ops ON TRUE
      ORDER BY e.path_ids ASC
    `,
    [id]
  );

  if (!res.rows.length) return null;

  const nodes = res.rows.map(mapOfTreeRow);
  const byKey = new Map(nodes.map((node, index) => [res.rows[index].key, node] as const));
  let root: OrdreFabricationTreeNode | null = null;

  for (const row of res.rows) {
    const node = byKey.get(row.key);
    if (!node) continue;
    if (!row.parent_key) {
      root = node;
      continue;
    }
    byKey.get(row.parent_key)?.children.push(node);
  }

  if (!root) return null;

  return {
    root,
    nodes,
    total_nodes: nodes.length,
    max_depth: nodes.reduce((max, node) => Math.max(max, node.generation_level), 0),
  };
}

export async function repoCreateOrdreFabrication(params: {
  body: CreateOfBodyDTO;
  audit: AuditContext;
}): Promise<OrdreFabricationDetail> {
  const client = await pool.connect();
  try {
    const ofId = await withRealtimeOutboxTransaction(client, async (tx) =>
      repoCreateOrdreFabricationTx(tx, params)
    );
    const out = await repoGetOrdreFabrication({ id: ofId, user_id: params.audit.user_id });
    if (!out) throw new Error("Failed to load created OF");
    return out;
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new HttpError(409, "OF_NUMERO_EXISTS", "An OF with this number already exists");
    }
    throw err;
  }
}

export type OfCreationTxOptions = {
  /** Only the cutover writer may supply an already checked historical snapshot. */
  technical?: Awaited<ReturnType<typeof loadApplicableTechnicalSnapshot>>;
  /** Prevents the normal recursive preparation path for a single opening cohort. */
  forceDirect?: boolean;
};

/**
 * Native OF creation inside an already-owned transaction.  The public
 * repository above remains the sole ordinary entrypoint; this export exists
 * for the cutover transaction so its receipt, opening checkpoints and OF
 * cannot commit separately.
 */
export async function repoCreateOrdreFabricationTx(
  client: PoolClient,
  params: { body: CreateOfBodyDTO; audit: AuditContext },
  options: OfCreationTxOptions = {}
): Promise<number> {
    if (!options.forceDirect && await usesPreparationRules(client)) {
      if (params.body.statut !== 'BROUILLON') throw new HttpError(422,'OF_PREPARATION_REQUIRED','Créez cet OF en brouillon puis complétez sa préparation.');
      const generated = await createRecursiveOrdresFabrication(client,{
        source_type:'MANUAL',commande_id:params.body.commande_id??null,commande_numero:null,commande_ligne_id:null,
        livraison_affaire_id:params.body.affaire_id??null,client_id:params.body.client_id??null,root_article_id:null,
        root_piece_technique_id:params.body.piece_technique_id,root_pinned_version_id:params.body.piece_technique_version_id,
        qty_to_produce:params.body.quantite_lancee,user_id:params.audit.user_id,
      });
      await client.query(`UPDATE public.ordres_fabrication SET priority=$2::of_priority,priority_origin='MANUAL',date_lancement_prevue=$3::date,date_fin_prevue=$4::date,
        notes=CASE WHEN id=$5::bigint THEN COALESCE($6,notes) ELSE notes END WHERE id=ANY($1::bigint[])`,
        [generated.ofs.map(o=>o.id),params.body.priority,params.body.date_lancement_prevue??null,params.body.date_fin_prevue??null,generated.root_of_id,params.body.notes??null]);
      await insertAuditLog(client,params.audit,{action:'production.of.create',entity_type:'ordres_fabrication',entity_id:String(generated.root_of_id),details:{preparation_required:true,child_of_ids:generated.ofs.map(o=>o.id)}});
      await queueRootOfCreationPdf(client,{ofId:generated.root_of_id,actorUserId:params.audit.user_id});
      return generated.root_of_id;
    }
    const pt = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM pieces_techniques WHERE id = $1::uuid LIMIT 1`,
      [params.body.piece_technique_id]
    );
    if (!pt.rows[0]?.id) {
      throw new HttpError(422, "PIECE_TECHNIQUE_NOT_FOUND", "Piece technique not found");
    }

    // #170 : sélection/validation de version et snapshot unifiés avec le moteur
    // de génération récursive (aucun chemin ne contourne la même porte).
    const technical = options.technical ?? await loadApplicableTechnicalSnapshot(client, params.body.piece_technique_id, {
      pinned_version_id: params.body.piece_technique_version_id,
    });
    const technicalSnapshot = technical.snapshot;
    const technicalSnapshotSha256 = technical.sha256;

    const idRes = await client.query<{ of_id: string }>(
      `SELECT nextval(pg_get_serial_sequence('public.ordres_fabrication','id'))::text AS of_id`
    );
    const rawId = idRes.rows[0]?.of_id;
    const ofId = toInt(rawId, "ordres_fabrication.id");

    const b = params.body;
    const numeroForInsert = await generateTransactionalBusinessCode(client, { prefix: "OF" });

    const ins = await client.query<{ id: string; numero: string }>(
      `
        INSERT INTO ordres_fabrication (
          id,
          numero,
          affaire_id,
          commande_id,
          parent_of_id,
          root_of_id,
          generation_level,
          structure_path,
          quantity_per_parent,
          quantity_cumulative,
          client_id,
          piece_technique_id,
          piece_technique_version_id,
          technical_snapshot,
          technical_snapshot_sha256,
          technical_snapshot_at,
          quantite_lancee,
          statut,
          priority,
          priority_origin,
          date_lancement_prevue,
          date_fin_prevue,
          notes,
          created_by,
          updated_by
        )
        VALUES (
          $1,
          $2,
          $3::bigint,
          $4::bigint,
          NULL::bigint,
          $1::bigint,
          0,
          $1::text,
          1,
          1,
          $5,
          $6::uuid,
          $7::uuid,
          $8::jsonb,
          $9,
          now(),
          $10,
          $11::of_status,
          $12::of_priority,
          'MANUAL',
          $13::date,
          $14::date,
          $15,
          $16,
          $16
        )
        RETURNING id::text AS id, numero
      `,
      [
        ofId,
        numeroForInsert,
        b.affaire_id ?? null,
        b.commande_id ?? null,
        b.client_id ?? null,
        b.piece_technique_id,
        technical.version_id,
        JSON.stringify(technicalSnapshot),
        technicalSnapshotSha256,
        b.quantite_lancee,
        b.statut,
        b.priority,
        b.date_lancement_prevue ?? null,
        b.date_fin_prevue ?? null,
        b.notes ?? null,
        params.audit.user_id,
      ]
    );

    const created = ins.rows[0];
    if (!created) throw new Error("Failed to create OF");

    const operationsCount = await copyPieceOperationsToOf(client, {
      of_id: ofId,
      piece_technique_id: b.piece_technique_id,
      gamme_id: technical.gamme_id,
      excluded_operations: technical.excluded_operations,
    });
    // An empty gamme is non-blocking: the OF and immutable technical evidence
    // still exist, while callers can explicitly skip an inapplicable planning
    // checkpoint instead of losing the whole creation transaction.

    await client.query(
      `INSERT INTO public.of_technical_snapshots (of_id, piece_technique_version_id, snapshot, snapshot_sha256, created_by)
       VALUES ($1::bigint, $2::uuid, $3::jsonb, $4, $5)`,
      [ofId, technical.version_id, JSON.stringify(technicalSnapshot), technicalSnapshotSha256, params.audit.user_id]
    );

    await insertAuditLog(client, params.audit, {
      action: "production.of.create",
      entity_type: "ordres_fabrication",
      entity_id: String(ofId),
      details: {
        numero: created.numero,
        piece_technique_id: b.piece_technique_id,
        piece_technique_version_id: technical.version_id,
        technical_snapshot_sha256: technicalSnapshotSha256,
        quantite_lancee: b.quantite_lancee,
        operations_count: operationsCount,
      },
    });

    // Keep the creation snapshot in the same transaction as the OF and its
    // operation/technical snapshots: GED queueing must never outlive a rolled
    // back OF creation.
    await queueRootOfCreationPdf(client, { ofId, actorUserId: params.audit.user_id });

    return ofId;
}

export async function repoUpdateOrdreFabrication(params: {
  id: number;
  patch: UpdateOfBodyDTO;
  audit: AuditContext;
  quantityOnly?: true;
  cutPlan?: CutPlan;
}): Promise<OrdreFabricationDetail | null> {
  const client = await pool.connect();
  const updated = await withRealtimeOutboxTransaction(client, async (client) => {
    const materialExecution=await lockMaterialExecutionTx(client,params.id);
    if(materialExecution&&(params.patch.quantite_bonne!==undefined||params.patch.quantite_rebut!==undefined))
      throw new HttpError(409,'OPERATION_QUANTITY_REQUIRED','Déclarez les quantités sur leur opération. Le cumul de l’OF est calculé à partir de la dernière étape.');
    const exists = await client.query<{
      id: string;
      commande_id: string | null;
      statut: string;
      launch_quantity: number;
      technical_readiness: string;
      quantite_bonne: number;
      updated_at: string | null;
    }>(
      `
        SELECT
          id::text AS id,
          commande_id::text AS commande_id,
          statut::text AS statut,
          quantite_lancee::float8 AS launch_quantity,
          technical_readiness,
          quantite_bonne::float8 AS quantite_bonne,
          to_char(
            updated_at AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
          ) AS updated_at
        FROM ordres_fabrication
        WHERE id = $1::bigint
        FOR UPDATE
      `,
      [params.id]
    );
    const ofRow = exists.rows[0] ?? null;
    if (!ofRow?.id) {
      return false;
    }

    const cutHash=params.cutPlan ? crypto.createHash('sha256').update(JSON.stringify([params.id,params.patch,params.cutPlan])).digest('hex') : undefined;
    if (params.cutPlan) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[params.cutPlan.requestId]);
      const receipt=(await client.query('SELECT of_id,actor_id,command_type,payload_hash FROM public.of_material_commands WHERE idempotency_key=$1',[params.cutPlan.requestId])).rows[0];
      if (receipt) {
        if (Number(receipt.of_id)!==params.id || receipt.actor_id!==params.audit.user_id || receipt.command_type!=='CUT_PLAN' || receipt.payload_hash!==cutHash)
          throw new HttpError(409,'IDEMPOTENCY_KEY_REUSED','Cette validation a déjà été utilisée pour un autre plan.');
        return true;
      }
    }

    // #170 : verrou optimiste — même mécanique que affaire/devis/machines.
    if (
      params.patch.expected_updated_at &&
      ofRow.updated_at &&
      params.patch.expected_updated_at !== ofRow.updated_at
    ) {
      throw new HttpError(
        409,
        "CONCURRENT_MODIFICATION",
        "L'OF a été modifié par une autre session. Rechargez la fiche avant de réessayer.",
        { expected_updated_at: params.patch.expected_updated_at, actual_updated_at: ofRow.updated_at }
      );
    }

    const currentStatut = ofRow.statut as OfStatut;
    const requestedStatut = (params.patch.statut ?? currentStatut) as OfStatut;
    const statutChanges = params.patch.statut !== undefined && requestedStatut !== currentStatut;
    if(materialExecution&&statutChanges&&isOfPrelaunch(currentStatut)&&requestedStatut==='EN_COURS')
      throw new HttpError(409,'OF_OPERATION_START_REQUIRED','Démarrez une opération disponible pour commencer la fabrication.');

    // #170 : machine d'état serveur — aucune transition libre.
    if (statutChanges && !canTransitionOfStatut(currentStatut, requestedStatut)) {
      throw new HttpError(
        409,
        "OF_INVALID_TRANSITION",
        `Transition ${currentStatut} → ${requestedStatut} refusée par l'automate OF.`,
        { from: currentStatut, to: requestedStatut, allowed: OF_STATUT_TRANSITIONS[currentStatut] }
      );
    }
    if (statutChanges && currentStatut === "BROUILLON" && requestedStatut !== "BROUILLON" && requestedStatut !== "ANNULE" && ofRow.technical_readiness !== "VALIDATED") {
      throw new HttpError(
        409,
        "OF_TECHNICAL_PREPARATION_REQUIRED",
        "Complétez et validez le dossier technique avant de planifier cet OF.",
        { technical_readiness: ofRow.technical_readiness }
      );
    }
    if (statutChanges && params.audit.user_role !== undefined) {
      const capability = capabilityForOfTransition(currentStatut, requestedStatut);
      if (!roleHasOfCapability(params.audit.user_role, capability)) {
        throw new HttpError(403, "OF_TRANSITION_FORBIDDEN", "Votre rôle ne permet pas cette transition d'OF.", {
          capability,
        });
      }
    }

    // Closing a production order requires a posted receipt for each good part.
    // The common source of a pair has no receipt. Validate its split instead.
    if (statutChanges && currentStatut === "TERMINE" && requestedStatut === "CLOTURE") {
      const subcontractOpen = await client.query<{ id: string }>(
        `SELECT p.id FROM public.subcontract_work_packages p JOIN public.of_operations o ON o.id=p.of_operation_id
         WHERE o.of_id=$1::bigint AND p.status IN ('OPEN','SENT') FOR KEY SHARE`, [params.id]
      );
      if (subcontractOpen.rows[0]) throw new HttpError(409, "OF_SUBCONTRACT_PACKAGE_OPEN", "Clôture OF refusée : un dossier de sous-traitance reste ouvert.", { package_id: subcontractOpen.rows[0].id });
      const { assertTreatmentClosureTx } = await import("./production-loss.repository");
      await assertTreatmentClosureTx(client,params.id,params.audit.user_id);
      const declaredQtyOk = Number(ofRow.quantite_bonne);
      const common = await symmetricSplitInstalled(client)
        ? (await client.query<{ separated: number | null; valid: boolean }>(commonOutputSql("$1::bigint"), [params.id])).rows[0]
        : undefined;
      if (common && (declaredQtyOk > 0 || common.separated !== null)) {
        if (common.separated === null)
          throw new HttpError(409, "SYMMETRIC_SPLIT_WAITING", "Choisissez l’autocontrôle rempli et confirmez la séparation avant de clôturer l’OF commun.");
        if (!common.valid || common.separated !== declaredQtyOk)
          throw new HttpError(409, "SYMMETRIC_SPLIT_OUTPUT_CONFLICT", "Vérifiez la dernière phase, les pièces bonnes et la séparation avant de clôturer l’OF commun.");
      } else {
        const receiptStateRes = await client.query<{
          received_qty_ok: number;
          invalid_receipt_count: number;
        }>(ofReceiptStateSql("$1::bigint"), [params.id]);
        const receivedQtyOk = Number(receiptStateRes.rows[0]?.received_qty_ok ?? 0);
        const invalidReceiptCount = Number(receiptStateRes.rows[0]?.invalid_receipt_count ?? 0);
        const remainingQtyOk = Math.max(0, declaredQtyOk - receivedQtyOk);
        if (invalidReceiptCount > 0 || remainingQtyOk > 1e-9) {
          throw new HttpError(
            409,
            "OF_RECEIPT_INCOMPLETE",
            "Enregistrez les pièces bonnes en stock avant de clôturer l’OF.",
            {
              declared_qty_ok: declaredQtyOk,
              received_qty_ok: receivedQtyOk,
              remaining_qty_ok: remainingQtyOk,
              invalid_receipt_count: invalidReceiptCount,
            }
          );
        }
      }
    }

    // #170 : un OF lancé n'est plus librement éditable — seule la vie d'atelier
    // reste ouverte (statut, quantités réalisées, dates réelles, priorité, notes).
    const lifeFields = new Set<keyof UpdateOfBodyDTO>([
      "statut",
      "quantite_bonne",
      "quantite_rebut",
      "date_lancement_reelle",
      "date_fin_reelle",
      "priority",
      "notes",
      "expected_updated_at",
    ]);
    const patchKeys = Object.keys(params.patch) as Array<keyof UpdateOfBodyDTO>;
    const hasStructuralChange = patchKeys.some((k) => !lifeFields.has(k));
    if ((patchKeys.some(k=>["quantite_lancee","affaire_id","commande_id","client_id"].includes(k)) || params.patch.statut==="ANNULE") && (await client.query(`SELECT 1 FROM public.ordres_fabrication WHERE id=$1
      AND (technical_preparation ? 'index_rework' OR technical_preparation ? 'index_rework_child')`,[params.id])).rowCount)
      throw new HttpError(409,"INDEX_REWORK_LOCKED","La quantité et le rattachement sont liés à la sortie de reprise.");
    if (hasStructuralChange && !isOfPrelaunch(currentStatut)) {
      throw new HttpError(
        409,
        "OF_LOCKED_AFTER_LAUNCH",
        "L'OF est lancé : ses données structurantes (quantité lancée, rattachements, dates prévues) sont verrouillées.",
        { statut: currentStatut }
      );
    }
    const planningQuantityOnly = params.quantityOnly && params.patch.quantite_lancee !== undefined &&
      Boolean(params.patch.expected_updated_at) &&
      patchKeys.every(key => key === "quantite_lancee" || key === "expected_updated_at");
    if (hasStructuralChange && params.audit.user_role !== undefined &&
      !roleHasOfCapability(params.audit.user_role, "edit_prelaunch") &&
      !(planningQuantityOnly && roleHasOfCapability(params.audit.user_role, "plan_validate"))) {
      throw new HttpError(403, "OF_EDIT_FORBIDDEN", "Votre rôle ne permet pas de modifier la structure d'un OF.");
    }

    const commandeId = ofRow.commande_id ? toInt(ofRow.commande_id, "ordres_fabrication.commande_id") : null;
    if (commandeId !== null) {
      const lockRes = await client.query<{ ar_sent_at: string | null }>(
        `SELECT ar_sent_at::text AS ar_sent_at FROM commande_client WHERE id = $1::bigint LIMIT 1`,
        [commandeId]
      );
      const lockedAfterAr = Boolean(lockRes.rows[0]?.ar_sent_at);
      if (lockedAfterAr) {
        const allowed = new Set<keyof UpdateOfBodyDTO>([
          "statut",
          "quantite_bonne",
          "quantite_rebut",
          "date_lancement_reelle",
          "date_fin_reelle",
          "notes",
          "expected_updated_at",
        ]);
        const keys = Object.keys(params.patch) as Array<keyof UpdateOfBodyDTO>;
        const hasDisallowed = keys.some((k) => !allowed.has(k));
        if (hasDisallowed) {
          throw new HttpError(409, "OF_LOCKED_AFTER_AR", "OF is locked after AR has been sent");
        }
      }
    }

    if (params.patch.statut === "ANNULE" && await readSharedLink(client, params.id))
      throw new HttpError(409,"SHARED_BLANK_LINKED","Déliez le brut partagé avant d’annuler cet OF.");
    if (params.patch.quantite_lancee !== undefined) {
      if (Number(params.patch.quantite_lancee) < Number(ofRow.quantite_bonne))
        throw new HttpError(422, "OF_QUANTITY_BELOW_PRODUCED", "La quantité ne peut pas être inférieure aux pièces déjà déclarées.");
      await assertMachiningGroupAdditionalQuantityEditable(client, params.id);
      if (Number(params.patch.quantite_lancee) !== Number(ofRow.launch_quantity)
        && await readSymmetricOfMemberTx(client, params.id))
        throw new HttpError(409, "SYMMETRIC_SPLIT_QUANTITY_LOCKED", "La quantité est liée aux autres OF de la paire.");
    }

    if (params.cutPlan) {
      if (['TERMINE','CLOTURE','ANNULE'].includes(currentStatut)) throw new HttpError(409,'OF_CUT_PLAN_CLOSED','Cet OF est terminé.');
      await saveCutPlanTx(client, params.id, params.patch.quantite_lancee ?? ofRow.launch_quantity, params.cutPlan, params.audit);
      await client.query(`INSERT INTO public.of_material_commands(idempotency_key,actor_id,of_id,command_type,payload_hash,response)
        VALUES($1,$2,$3,'CUT_PLAN',$4,$5::jsonb)`,[params.cutPlan.requestId,params.audit.user_id,params.id,cutHash,JSON.stringify({id:params.id})]);
    }

    const cancellation = statutChanges && requestedStatut === "ANNULE"
      ? await releaseOfCancellationCommitmentsTx(client, params.id, isOfPrelaunch(currentStatut), params.audit) : null;
    const cancelledPurchaseAllocations = cancellation?.allocations ?? [];
    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };

    const p = params.patch;
    if (p.affaire_id !== undefined) sets.push(`affaire_id = ${push(p.affaire_id)}::bigint`);
    if (p.commande_id !== undefined) sets.push(`commande_id = ${push(p.commande_id)}::bigint`);
    if (p.client_id !== undefined) sets.push(`client_id = ${push(p.client_id ?? null)}`);
    if (p.quantite_lancee !== undefined) sets.push(`quantite_lancee = ${push(p.quantite_lancee)}`);
    if (p.quantite_bonne !== undefined) sets.push(`quantite_bonne = ${push(p.quantite_bonne)}`);
    if (p.quantite_rebut !== undefined) sets.push(`quantite_rebut = ${push(p.quantite_rebut)}`);
    if (p.statut !== undefined) sets.push(`statut = ${push(p.statut)}::of_status`);
    if (p.priority !== undefined) sets.push(`priority = ${push(p.priority)}::of_priority, priority_origin = 'MANUAL'`);
    if (p.date_lancement_prevue !== undefined) sets.push(`date_lancement_prevue = ${push(p.date_lancement_prevue)}::date`);
    if (p.date_fin_prevue !== undefined) sets.push(`date_fin_prevue = ${push(p.date_fin_prevue)}::date`);
    if (p.date_lancement_reelle !== undefined) sets.push(`date_lancement_reelle = ${push(p.date_lancement_reelle)}::date`);
    if (p.date_fin_reelle !== undefined) sets.push(`date_fin_reelle = ${push(p.date_fin_reelle)}::date`);
    if (p.notes !== undefined) sets.push(`notes = ${push(p.notes ?? null)}`);

    if (p.statut === "EN_COURS" && p.date_lancement_reelle === undefined) {
      sets.push(`date_lancement_reelle = COALESCE(date_lancement_reelle, CURRENT_DATE)`);
    }
    if ((p.statut === "TERMINE" || p.statut === "CLOTURE") && p.date_fin_reelle === undefined) {
      sets.push(`date_fin_reelle = COALESCE(date_fin_reelle, CURRENT_DATE)`);
    }

    sets.push(`updated_by = ${push(params.audit.user_id)}`);
    sets.push(`updated_at = now()`);

    const upd = await client.query<{ id: string }>(
      `UPDATE ordres_fabrication SET ${sets.join(", ")} WHERE id = ${push(params.id)}::bigint RETURNING id::text AS id`,
      values
    );
    if (!upd.rows[0]?.id) {
      return false;
    }

    await insertAuditLog(client, params.audit, {
      action: "production.of.update",
      entity_type: "ordres_fabrication",
      entity_id: String(params.id),
      details: {
        patch: params.patch,
        ...(params.cutPlan ? {cut_plan:params.cutPlan} : {}),
        ...(cancellation?.reservationIds.length ? { released_reservations: cancellation.reservationIds } : {}),
        ...(cancelledPurchaseAllocations.length ? { cancelled_purchase_allocations: cancelledPurchaseAllocations, physical_stock_unchanged: true } : {}),
      },
    });
    if (statutChanges && ["EN_COURS", "TERMINE", "CLOTURE", "ANNULE"].includes(requestedStatut)) {
      await reconcileCommandeForOf(client, params.id, params.audit.user_id);
    }

    for (const purchaseId of [...new Set(cancelledPurchaseAllocations.map(allocation => allocation.purchase_order_id))].sort()) {
      const change = await insertAuditLog(client, params.audit, {
        action: "production.of.purchase_assignments_cancelled", entity_type: "commande_fournisseur", entity_id: purchaseId,
        details: { of_id: params.id, cancelled_assignments: cancelledPurchaseAllocations.filter(allocation => allocation.purchase_order_id === purchaseId), physical_stock_unchanged: true },
      });
      if (!change) throw new Error("PURCHASE_ASSIGNMENT_CANCELLATION_AUDIT_REQUIRED");
      await enqueueEntityChanged(client, { module: "commandes-fournisseurs", entityType: "commande_fournisseur", entityId: purchaseId,
        action: "updated", at: change.created_at, invalidateKeys: ["commandes-fournisseurs", "production"] },
      { deduplicationKey: `of-purchase-assignment-cancellation:${change.id}` });
    }

    return true;
  });
  if (!updated) return null;
  return repoGetOrdreFabrication({ id: params.id, user_id: params.audit.user_id });
}

export async function repoUpdateOrdreFabricationOperation(params: {
  of_id: number;
  op_id: string;
  patch: UpdateOfOperationBodyDTO;
  audit: AuditContext;
}): Promise<OfOperation | null> {
  const client = await pool.connect();
  const updated = await withRealtimeOutboxTransaction(client, async (client) => {
    await lockOf(client, params.of_id);
    const materialExecution=await lockMaterialExecutionTx(client,params.of_id);
    if(materialExecution&&(params.patch.status==='RUNNING'||params.patch.status==='DONE'))
      throw new HttpError(409,'OPERATION_EXECUTION_REQUIRED','Utilisez Démarrer ou Terminer dans l’atelier pour conserver les quantités et les contrôles de cette opération.');
    const before = await client.query<{ id: string; status: OfOperation["status"]; active_revision: boolean }>(
      `
        SELECT id::text AS id, status::text AS status, ${activeOfOperationSql("of_operations")} AS active_revision
        FROM of_operations
        WHERE of_id = $1::bigint AND id = $2::uuid
        FOR UPDATE
      `,
      [params.of_id, params.op_id]
    );
    const existing = before.rows[0];
    if (!existing) {
      return false;
    }

    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };

    const p = params.patch;

    if (existing.active_revision === false) {
      throw new HttpError(409, "OF_REVISION_OBSOLETE", "La gamme a changé. Actualisez l’OF et choisissez la phase en cours.");
    }
    const wantsResourceChange = p.poste_id !== undefined || p.machine_id !== undefined;
    if (wantsResourceChange) {
      const ofRes = await client.query<{ commande_id: string | null }>(
        `SELECT commande_id::text AS commande_id FROM ordres_fabrication WHERE id = $1::bigint LIMIT 1`,
        [params.of_id]
      );
      const commandeId = ofRes.rows[0]?.commande_id ? toInt(ofRes.rows[0].commande_id, "ordres_fabrication.commande_id") : null;
      if (commandeId !== null) {
        const lockRes = await client.query<{ ar_sent_at: string | null }>(
          `SELECT ar_sent_at::text AS ar_sent_at FROM commande_client WHERE id = $1::bigint LIMIT 1`,
          [commandeId]
        );
        const lockedAfterAr = Boolean(lockRes.rows[0]?.ar_sent_at);
        if (lockedAfterAr) {
          throw new HttpError(409, "OF_OPERATION_LOCKED_AFTER_AR", "OF operation is locked after AR has been sent");
        }
      }
    }

    if (p.poste_id !== undefined) sets.push(`poste_id = ${push(p.poste_id ?? null)}::uuid`);
    if (p.machine_id !== undefined) sets.push(`machine_id = ${push(p.machine_id ?? null)}::uuid`);
    if (p.status !== undefined) {
      // #170 : transitions d'opération contrôlées par l'automate serveur.
      const fromStatus = existing.status as OfOperationStatus;
      const toStatus = p.status as OfOperationStatus;
      if (!canTransitionOfOperationStatus(fromStatus, toStatus)) {
        throw new HttpError(
          409,
          "OF_OPERATION_INVALID_TRANSITION",
          `Transition ${fromStatus} → ${toStatus} refusée par l'automate d'opération.`,
          { from: fromStatus, to: toStatus }
        );
      }
      sets.push(`status = ${push(p.status)}::of_operation_status`);
      if (p.status === "RUNNING") sets.push(`started_at = COALESCE(started_at, now())`);
      if (p.status === "DONE") sets.push(`ended_at = COALESCE(ended_at, now())`);
    }
    if (p.notes !== undefined) sets.push(`notes = ${push(p.notes ?? null)}`);
    sets.push(`updated_at = now()`);

    const upd = await client.query<{ id: string }>(
      `
        UPDATE of_operations
        SET ${sets.join(", ")}
        WHERE of_id = ${push(params.of_id)}::bigint AND id = ${push(params.op_id)}::uuid
        RETURNING id::text AS id
      `,
      values
    );
    if (!upd.rows[0]?.id) {
      return false;
    }

    await client.query(
      `UPDATE ordres_fabrication SET updated_at = now(), updated_by = $2 WHERE id = $1::bigint`,
      [params.of_id, params.audit.user_id]
    );

    await insertAuditLog(client, params.audit, {
      action: "production.of.operation.update",
      entity_type: "of_operations",
      entity_id: params.op_id,
      details: {
        of_id: params.of_id,
        previous_status: existing.status,
        next_status: p.status ?? existing.status,
        poste_id: p.poste_id,
        machine_id: p.machine_id,
      },
    });
    if (p.status === "RUNNING" || p.status === "DONE") {
      await reconcileCommandeForOf(client, params.of_id, params.audit.user_id);
    }

    return true;
  });
  if (!updated) return null;
  return selectOfOperation(pool, { of_id: params.of_id, op_id: params.op_id, user_id: params.audit.user_id });
}

export async function repoStartOfOperationTimeLog(params: {
  of_id: number;
  op_id: string;
  body: StartOfTimeLogBodyDTO;
  audit: AuditContext;
}): Promise<OfOperation | null> {
  const client = await pool.connect();
  try {
    const updated = await withRealtimeOutboxTransaction(client, async (client) => {
    await lockOf(client, params.of_id);
    const materialAuthorization=await assertMaterialOperationStartTx(client,params.of_id,params.op_id,undefined,params.body.machine_id);
    const ofRes = await client.query<{ id: string; statut: string }>(
      `
        SELECT id::text AS id, statut::text AS statut
        FROM ordres_fabrication
        WHERE id = $1::bigint
        FOR UPDATE
      `,
      [params.of_id]
    );
    const ofRow = ofRes.rows[0] ?? null;
    if (!ofRow?.id) {
      return false;
    }
    const ofStatut = ofRow.statut as OfStatut;
    if (!materialAuthorization && !ofStatutAllowsExecution(ofStatut)) {
      throw new HttpError(
        409,
        "OF_EXECUTION_NOT_ALLOWED",
        `Impossible de pointer sur un OF au statut ${ofStatut}.`,
        { statut: ofStatut }
      );
    }

    const op = await client.query<{ id: string; machine_id: string | null; status: string; series_owner:string|null; active_revision:boolean }>(
      `
        SELECT id::text AS id, machine_id::text AS machine_id, status::text AS status
          ,to_jsonb(of_operations)->>'machining_series_leader_id' AS series_owner
          ,${activeOfOperationSql("of_operations")} AS active_revision
        FROM of_operations
        WHERE of_id = $1::bigint AND id = $2::uuid
        FOR UPDATE
      `,
      [params.of_id, params.op_id]
    );
    const existing = op.rows[0];
    if (!existing) {
      return false;
    }
    if (existing.active_revision === false) {
      throw new HttpError(409, "OF_REVISION_OBSOLETE", "La gamme a changé. Actualisez l’OF et choisissez la phase en cours.");
    }
    if (existing.series_owner) individualOperationConflict()
    if (existing.status === "DONE") {
      throw new HttpError(
        409,
        "OF_OPERATION_ALREADY_DONE",
        "Cette opération est déclarée terminée : rouvrez-la avant de pointer.",
        { op_id: params.op_id }
      );
    }
    if (existing.status === "BLOCKED") {
      throw new HttpError(
        409,
        "OF_OPERATION_BLOCKED",
        "Cette opération est suspendue : débloquez-la avant de pointer.",
        { op_id: params.op_id }
      );
    }

    const bodyMachineId = params.body.machine_id ?? null;
    const machineId = bodyMachineId ?? existing.machine_id;

    type LogRow = { id: string };
    const ins = await client.query<LogRow>(
      `
        INSERT INTO of_time_logs (
          of_operation_id,
          user_id,
          machine_id,
          started_at,
          type,
          comment
        )
        VALUES ($1::uuid, $2::int, $3::uuid, now(), $4::of_time_log_type, $5)
        RETURNING id::text AS id
      `,
      [params.op_id, params.audit.user_id, machineId, params.body.type, params.body.comment ?? null]
    );
    const logId = ins.rows[0]?.id ?? null;

    await client.query(
      `
        UPDATE of_operations
        SET
          status = 'RUNNING'::of_operation_status,
          started_at = COALESCE(started_at, now()),
          updated_at = now()
        WHERE of_id = $1::bigint AND id = $2::uuid
      `,
      [params.of_id, params.op_id]
    );

    // The time-log route must persist the same guarded first-start evidence
    // as station execution, before the database checks the OF transition.
    if (materialAuthorization && (ofStatut === "BROUILLON" || ofStatut === "PLANIFIE")) {
      const release = await client.query(
        `INSERT INTO public.of_release_decisions(of_id,decision,override,evidence,decided_by)
         SELECT o.id,'RELEASED',false,jsonb_build_object('scope','OPERATION_START',
           'time_log_id',$2::text,'operation_id',$3::text,'operation_authorization',$4::jsonb,
           'dossier_validation_id',v.id::text),$5
         FROM public.ordres_fabrication o JOIN public.of_dossier_validations v
           ON v.of_id=o.id AND v.invalidated_at IS NULL
         WHERE o.id=$1 AND o.statut IN ('BROUILLON','PLANIFIE')
         ON CONFLICT(of_id) DO NOTHING RETURNING of_id`,
        [params.of_id, logId, params.op_id, JSON.stringify(materialAuthorization), params.audit.user_id]
      );
      if (!release.rowCount) {
        const existingRelease = await client.query(
          "SELECT 1 FROM public.of_release_decisions WHERE of_id=$1 AND decision='RELEASED'", [params.of_id]
        );
        if (!existingRelease.rowCount)
          throw new HttpError(409, "OF_DOSSIER_VALIDATION_REQUIRED", "Validez le dossier avant de démarrer cette opération.");
      }
    }
    const autoResumed = ofStatut === "EN_PAUSE";
    await client.query(
      `
        UPDATE ordres_fabrication
        SET
          statut = CASE WHEN statut = 'EN_PAUSE' OR $3::boolean THEN 'EN_COURS'::of_status ELSE statut END,
          date_lancement_reelle = CASE WHEN $3::boolean THEN COALESCE(date_lancement_reelle,CURRENT_DATE) ELSE date_lancement_reelle END,
          updated_at = now(),
          updated_by = $2
        WHERE id = $1::bigint
      `,
      [params.of_id, params.audit.user_id,Boolean(materialAuthorization)]
    );

    if (materialAuthorization) await reconcileCommandeForOf(client, params.of_id, params.audit.user_id);
    await insertAuditLog(client, params.audit, {
      action: "production.of.time-log.start",
      entity_type: "of_time_logs",
      entity_id: logId,
      details: {
        of_id: params.of_id,
        op_id: params.op_id,
        machine_id: machineId,
        type: params.body.type,
        of_statut_before: ofStatut,
        of_auto_resumed: autoResumed,
        material_authorization: materialAuthorization,
      },
    });

      return true;
    });
    if (!updated) return null;
    return selectOfOperation(pool, { of_id: params.of_id, op_id: params.op_id, user_id: params.audit.user_id });
  } catch (err) {
    // The trigger also inserts a production pointage. An exclusion
    // constraint can reject that overlap before the unique index fires.
    const overlap = (err as { code?: string } | null)?.code === "23P01" ? pgConstraint(err) : null;
    if (overlap === "production_pointages_operator_no_overlap" ||
        overlap === "production_pointages_machine_operator_no_overlap" ||
        overlap === "production_pointages_machine_no_overlap") {
      const subject = overlap === "production_pointages_machine_no_overlap" ? "sur cette machine" : "pour cet opérateur";
      throw new HttpError(409, "OF_TIME_LOG_ALREADY_RUNNING",
        `Un pointage existe déjà ${subject} sur cette période. Vérifiez le pointage en cours avant de redémarrer.`);
    }
    if (isPgUniqueViolation(err)) {
      throw new HttpError(409, "OF_TIME_LOG_ALREADY_RUNNING", "Un pointage est déjà en cours pour cette opération.");
    }
    throw err;
  }
}

export async function repoStopOfOperationTimeLog(params: {
  of_id: number;
  op_id: string;
  body: StopOfTimeLogBodyDTO;
  audit: AuditContext;
}): Promise<OfOperation | null> {
  const client = await pool.connect();
  const updated = await withRealtimeOutboxTransaction(client, async (client) => {
    const op = await client.query<{ id: string }>(
      `
        SELECT id::text AS id
        FROM of_operations
        WHERE of_id = $1::bigint AND id = $2::uuid
        FOR UPDATE
      `,
      [params.of_id, params.op_id]
    );
    if (!op.rows[0]?.id) {
      return false;
    }

    const open = await client.query<{ id: string }>(
      `
        SELECT id::text AS id
        FROM of_time_logs
        WHERE of_operation_id = $1::uuid
          AND user_id = $2::int
          AND ended_at IS NULL
        ORDER BY started_at DESC, id DESC
        LIMIT 1
        FOR UPDATE
      `,
      [params.op_id, params.audit.user_id]
    );
    const openId = open.rows[0]?.id ?? null;
    if (!openId) {
      throw new HttpError(409, "OF_NO_OPEN_TIME_LOG", "Aucun pointage en cours pour cette opération.");
    }

    type StoppedRow = { id: string; duration_minutes: number | null };
    const stopped = await client.query<StoppedRow>(
      `
        UPDATE of_time_logs
        SET
          ended_at = now(),
          duration_minutes = GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - started_at)) / 60))::int,
          comment = COALESCE($3, comment)
        WHERE id = $1::uuid
          AND of_operation_id = $2::uuid
          AND ended_at IS NULL
        RETURNING id::text AS id, duration_minutes::int AS duration_minutes
      `,
      [openId, params.op_id, params.body.comment ?? null]
    );
    const durationMinutes = stopped.rows[0]?.duration_minutes ?? null;

    // #274 — Source UNIQUE du temps réel. Cet UPDATE ne somme plus `of_time_logs`
    // tout seul : il déléguait à une formule locale qui ignorait complètement le
    // temps saisi via `production_pointages`, si bien que `temps_total_real`
    // sous-comptait silencieusement dès qu'un opérateur pointait depuis l'écran
    // Pointages. La fonction additionne le moteur canonique et le résidu legacy
    // non migré (`of_time_logs.pointage_id IS NULL`), donc aucune minute n'est
    // ni perdue ni comptée deux fois.
    await client.query(`SELECT public.fn_production_recompute_operation_real_time($1::uuid)`, [
      params.op_id,
    ]);

    await client.query(
      `UPDATE ordres_fabrication SET updated_at = now(), updated_by = $2 WHERE id = $1::bigint`,
      [params.of_id, params.audit.user_id]
    );

    await insertAuditLog(client, params.audit, {
      action: "production.of.time-log.stop",
      entity_type: "of_time_logs",
      entity_id: openId,
      details: {
        of_id: params.of_id,
        op_id: params.op_id,
        duration_minutes: durationMinutes,
      },
    });

    return true;
  });
  if (!updated) return null;
  return selectOfOperation(pool, { of_id: params.of_id, op_id: params.op_id, user_id: params.audit.user_id });
}

/**
 * #170 — réordonnancement des opérations d'un OF avant lancement.
 * Licite uniquement quand l'OF est BROUILLON/PLANIFIE, qu'aucune opération n'a
 * démarré (TODO/READY) et que le jeton optimiste correspond. La séquence est
 * persistée dans `phase` (renumérotation transactionnelle en deux passes pour
 * respecter UNIQUE (of_id, phase)). Aucun réordonnancement sur un snapshot :
 * les snapshots restent la vérité historique, seule la vie de l'OF change.
 */
export async function repoReorderOfOperations(params: {
  of_id: number;
  body: ReorderOfOperationsBodyDTO;
  audit: AuditContext;
}): Promise<OrdreFabricationDetail | null> {
  const client = await pool.connect();
  const updated = await withRealtimeOutboxTransaction(client, async (client) => {
    await lockOf(client, params.of_id);
    const ofRes = await client.query<{ id: string; statut: string; updated_at: string | null }>(
      `
        SELECT id::text AS id, statut::text AS statut,
          to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
        FROM ordres_fabrication
        WHERE id = $1::bigint
        FOR UPDATE
      `,
      [params.of_id]
    );
    const ofRow = ofRes.rows[0] ?? null;
    if (!ofRow?.id) {
      return false;
    }

    if (ofRow.updated_at && params.body.expected_updated_at !== ofRow.updated_at) {
      throw new HttpError(
        409,
        "CONCURRENT_MODIFICATION",
        "L'OF a été modifié par une autre session. Rechargez la fiche avant de réordonner.",
        { expected_updated_at: params.body.expected_updated_at, actual_updated_at: ofRow.updated_at }
      );
    }

    const statut = ofRow.statut as OfStatut;
    if (!isOfPrelaunch(statut)) {
      throw new HttpError(
        409,
        "OF_LOCKED_AFTER_LAUNCH",
        "La séquence d'opérations d'un OF lancé est verrouillée.",
        { statut }
      );
    }

    const opsRes = await client.query<{ id: string; phase: number; status: string }>(
      `
        SELECT id::text AS id, phase::int AS phase, status::text AS status
        FROM of_operations
        WHERE of_id = $1::bigint
          AND ${activeOfOperationSql("of_operations")}
        ORDER BY phase ASC, id ASC
        FOR UPDATE
      `,
      [params.of_id]
    );
    const existingOps = opsRes.rows;
    const existingIds = new Set(existingOps.map((op) => op.id));
    const requestedIds = new Set(params.body.operations.map((op) => op.op_id));
    if (existingIds.size !== requestedIds.size || [...existingIds].some((id) => !requestedIds.has(id))) {
      throw new HttpError(
        422,
        "OF_OPERATION_SET_MISMATCH",
        "La séquence proposée ne couvre pas exactement les opérations de l'OF.",
        { expected_count: existingIds.size, received_count: requestedIds.size }
      );
    }

    if (!ofOperationsAllowReorder(existingOps.map((op) => op.status))) {
      throw new HttpError(
        409,
        "OF_OPERATION_SEQUENCE_LOCKED",
        "Une opération a déjà démarré : la séquence ne peut plus être réordonnée.",
        { statuses: existingOps.map((op) => ({ id: op.id, status: op.status })) }
      );
    }

    // Only the active operations just locked may participate in this swap.
    await client.query(
      `UPDATE of_operations SET phase = phase + 1000000 WHERE of_id = $1::bigint AND id = ANY($2::uuid[])`,
      [params.of_id, [...existingIds]]
    );
    // Passe 2 : phases finales.
    for (const op of params.body.operations) {
      await client.query(
        `UPDATE of_operations SET phase = $3::int, updated_at = now() WHERE of_id = $1::bigint AND id = $2::uuid`,
        [params.of_id, op.op_id, op.phase]
      );
    }

    await client.query(
      `UPDATE ordres_fabrication SET updated_at = now(), updated_by = $2 WHERE id = $1::bigint`,
      [params.of_id, params.audit.user_id]
    );

    await insertAuditLog(client, params.audit, {
      action: "production.of.operations.reorder",
      entity_type: "ordres_fabrication",
      entity_id: String(params.of_id),
      details: {
        previous: existingOps.map((op) => ({ id: op.id, phase: op.phase })),
        next: params.body.operations.map((op) => ({ id: op.op_id, phase: op.phase })),
      },
    });

    return true;
  });
  if (!updated) return null;
  return repoGetOrdreFabrication({ id: params.of_id, user_id: params.audit.user_id });
}

const REQUIRED_TECHNICAL_SECTIONS = ["plan", "material", "structure", "routing", "quality"] as const;

function missingTechnicalPreparationSections(value: unknown): string[] {
  const record = typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const sections = typeof record.sections === "object" && record.sections !== null && !Array.isArray(record.sections)
    ? record.sections as Record<string, unknown>
    : {};
  return REQUIRED_TECHNICAL_SECTIONS.filter((key) => {
    const section = sections[key];
    return !(typeof section === "object" && section !== null && (section as Record<string, unknown>).confirmed === true);
  });
}

async function getOfTechnicalPreparationTx(db: DbQueryer, id: number) {
  const result = await db.query<{
    id: number;
    numero: string;
    statut: string;
    technical_readiness: string;
    technical_preparation: Record<string, unknown>;
    piece_technique_id: string;
    piece_technique_version_id: string | null;
    updated_at: string;
  }>(
    `SELECT id::bigint::int AS id, numero, statut::text AS statut,
            technical_readiness, technical_preparation,
            piece_technique_id::text AS piece_technique_id,
            piece_technique_version_id::text AS piece_technique_version_id,
            updated_at::text AS updated_at
       FROM public.ordres_fabrication
      WHERE id = $1::bigint`,
    [id]
  );
  const row = result.rows[0] ?? null;
  if (!row) return null;
  if (await usesPreparationRules(db, id)) {
    const evaluation = await evaluateOfPreparation(db, id);
    return { ...row, items: evaluation.items, missing_sections: evaluation.items.filter(i => i.status === 'BLOCKED' || (i.required && i.status !== 'READY')).map(i => i.key) };
  }
  return { ...row, missing_sections: missingTechnicalPreparationSections(row.technical_preparation) };
}

export async function repoGetOfTechnicalPreparation(params: { id: number }) {
  return getOfTechnicalPreparationTx(pool, params.id);
}

export async function repoPatchOfTechnicalPreparation(params: {
  id: number;
  body: PatchOfTechnicalPreparationBodyDTO;
  audit: AuditContext;
}) {
  const client = await pool.connect();
  return withRealtimeOutboxTransaction(client, async (tx) => {
    const current = await tx.query<{
      statut: string;
      technical_readiness: string;
      technical_preparation: Record<string, unknown>;
      updated_at: string;
    }>(
      `SELECT statut::text AS statut, technical_readiness, technical_preparation, updated_at::text AS updated_at
         FROM public.ordres_fabrication WHERE id = $1::bigint FOR UPDATE`,
      [params.id]
    );
    const row = current.rows[0];
    if (!row) return null;
    if (row.statut !== "BROUILLON" || row.technical_readiness === "VALIDATED") {
      throw new HttpError(409, "OF_TECHNICAL_PREPARATION_LOCKED", "La préparation technique de cet OF est verrouillée.");
    }
    if (params.body.expected_updated_at && params.body.expected_updated_at !== row.updated_at) {
      throw new HttpError(409, "CONCURRENT_MODIFICATION", "L'OF a été modifié. Rechargez sa préparation technique.");
    }
    const previous = row.technical_preparation ?? {};
    if((previous.index_rework || previous.index_rework_child) && params.body.selected_version_id && params.body.selected_version_id!==previous.selected_version_id)
      throw new HttpError(409,"INDEX_REWORK_LOCKED","L’indice est lié à une reprise en cours.");
    const previousSections = typeof previous.sections === "object" && previous.sections !== null
      ? previous.sections as Record<string, unknown>
      : {};
    const next = {
      ...previous,
      selected_version_id: params.body.selected_version_id ?? previous.selected_version_id ?? null,
      sections: { ...previousSections, ...params.body.sections },
      last_saved_at: new Date().toISOString(),
      last_saved_by: params.audit.user_id,
    };
    await tx.query(
      `UPDATE public.ordres_fabrication
          SET technical_preparation = $2::jsonb,
              technical_readiness = 'INCOMPLETE',
              technical_submitted_at = NULL,
              technical_submitted_by = NULL,
              updated_at = now(), updated_by = $3
        WHERE id = $1::bigint`,
      [params.id, JSON.stringify(next), params.audit.user_id]
    );
    await insertAuditLog(tx, params.audit, {
      action: "production.of.technical-preparation.update",
      entity_type: "ordres_fabrication",
      entity_id: String(params.id),
      details: { changed_sections: Object.keys(params.body.sections ?? {}) },
    });
    return getOfTechnicalPreparationTx(tx, params.id);
  });
}

export async function repoSubmitOfTechnicalPreparation(params: {
  id: number;
  body: SubmitOfTechnicalPreparationBodyDTO;
  audit: AuditContext;
}) {
  const client = await pool.connect();
  return withRealtimeOutboxTransaction(client, async (tx) => {
    const current = await tx.query<{ statut: string; technical_readiness: string; technical_preparation: Record<string, unknown>; updated_at: string }>(
      `SELECT statut::text AS statut, technical_readiness, technical_preparation, updated_at::text AS updated_at
         FROM public.ordres_fabrication WHERE id = $1::bigint FOR UPDATE`,
      [params.id]
    );
    const row = current.rows[0];
    if (!row) return null;
    if (row.statut !== "BROUILLON" || row.technical_readiness === "VALIDATED") {
      throw new HttpError(409, "OF_TECHNICAL_PREPARATION_LOCKED", "La préparation technique de cet OF est verrouillée.");
    }
    if (params.body.expected_updated_at && Date.parse(params.body.expected_updated_at) !== Date.parse(row.updated_at)) {
      throw new HttpError(409, "CONCURRENT_MODIFICATION", "L'OF a été modifié. Rechargez sa préparation technique.");
    }
    const workbench = await usesPreparationRules(tx, params.id);
    const evaluation = workbench ? await assertOfPreparationReady(tx, params.id) : null;
    const missing = evaluation ? [] : missingTechnicalPreparationSections(row.technical_preparation);
    if (missing.length > 0) {
      throw new HttpError(422, "OF_TECHNICAL_PREPARATION_INCOMPLETE", "Le dossier technique est incomplet.", { missing_sections: missing });
    }
    await tx.query(
      `UPDATE public.ordres_fabrication
          SET technical_readiness = 'READY_FOR_REVIEW', technical_submitted_at = now(),
              technical_submitted_by = $2, updated_at = now(), updated_by = $2
        WHERE id = $1::bigint`,
      [params.id, params.audit.user_id]
    );
    await insertAuditLog(tx, params.audit, {
      action: "production.of.technical-preparation.submit",
      entity_type: "ordres_fabrication",
      entity_id: String(params.id),
      details: { missing_sections: [] },
    });
    return getOfTechnicalPreparationTx(tx, params.id);
  });
}

export async function repoValidateOfTechnicalPreparation(params: {
  id: number;
  body: ValidateOfTechnicalPreparationBodyDTO;
  audit: AuditContext;
  canPurchase?: boolean;
  stockRights?: {reserve:boolean;deplete:boolean};
}) {
  const client = await pool.connect();
  return withRealtimeOutboxTransaction(client, async (tx) => {
    await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    const current = await tx.query<{
      statut: string;
      technical_readiness: string;
      technical_preparation: Record<string, unknown>;
      piece_technique_id: string;
      commande_id: number | null;
      commande_ligne_id: number | null;
      affaire_id: number | null;
      client_id: string | null;
      article_id: string | null;
      article_code: string | null;
      article_designation: string | null;
      quantite_lancee: number;
      generation_level: number;
      commande_numero: string | null;
      delivery_due_date: string | null;
      updated_at: string;
    }>(
      `SELECT ordre.statut::text AS statut, ordre.technical_readiness, ordre.technical_preparation,
              ordre.piece_technique_id::text AS piece_technique_id,
              ordre.commande_id::bigint::int AS commande_id,
              ordre.commande_ligne_id::bigint::int AS commande_ligne_id,
              ordre.affaire_id::bigint::int AS affaire_id,
              ordre.client_id::text AS client_id,
              ordre.article_id::text AS article_id,
              article.code AS article_code,
              article.designation AS article_designation,
              ordre.quantite_lancee::float8 AS quantite_lancee,
              ordre.generation_level::int AS generation_level,
              commande.numero AS commande_numero,
              ligne.delai_client::text AS delivery_due_date,
              ordre.updated_at::text AS updated_at
         FROM public.ordres_fabrication ordre
         LEFT JOIN public.commande_client commande ON commande.id = ordre.commande_id
         LEFT JOIN public.commande_ligne ligne ON ligne.id = ordre.commande_ligne_id
         LEFT JOIN public.articles article ON article.id = ordre.article_id
        WHERE ordre.id = $1::bigint
        FOR UPDATE OF ordre`,
      [params.id]
    );
    const row = current.rows[0];
    if (!row) return null;
    if (row.statut !== "BROUILLON") {
      throw new HttpError(409, "OF_TECHNICAL_PREPARATION_LOCKED", "La préparation technique de cet OF est verrouillée.");
    }
    const finishValidation = async () => {
      await registerSymmetricFinishingOperationTx(tx, params.id);
      await registerSharedOperation(tx,params.id);
      const state = (await tx.query<{statut:string}>('SELECT statut::text FROM public.ordres_fabrication WHERE id=$1',[params.id])).rows[0];
      if (state?.statut === 'BROUILLON' && await usesPreparationRules(tx,params.id)) {
        await confirmDraftCutPlanTx(tx, params.id, params.audit);
        await completePreparedDossierTx(tx,params.id,params.audit);
      }
      return {...await getOfTechnicalPreparationTx(tx,params.id),materialDrafts:[]};
    };
    if (params.body.expected_updated_at && Date.parse(params.body.expected_updated_at) !== Date.parse(row.updated_at)) {
      throw new HttpError(409, "CONCURRENT_MODIFICATION", "L'OF a été modifié. Rechargez sa préparation technique.");
    }
    if (row.technical_readiness === 'VALIDATED') return finishValidation();
    const selected = typeof row.technical_preparation?.selected_version_id === "string"
      ? row.technical_preparation.selected_version_id
      : null;
    let preparationEvidence: Awaited<ReturnType<typeof assertOfPreparationReady>> | undefined;
    let preparedGammeId: string | null = null;
    if (await usesPreparationRules(tx, params.id)) {
      let evaluation = await assertOfPreparationReady(tx, params.id);
      if (!evaluation.of.version_id) throw new HttpError(422,'VERSION_REQUIRED','Sélectionnez l’indice de cet OF.');
      preparedGammeId = (await publishPreparationDefinitionTx(
        tx, row.piece_technique_id, evaluation.of.version_id, params.audit, evaluation.gamme_id,
      )).gammeId;
      evaluation = preparationEvidence = await assertOfPreparationReady(tx, params.id, evaluation);
      await freezeInheritedPreparation(tx, evaluation, params.audit.user_id);
      if(!evaluation.of.technical_preparation?.index_rework) await tx.query(`INSERT INTO public.piece_version_preparation(piece_technique_version_id,decisions,approved_source_hash,approved_at,approved_by,updated_by)
        VALUES($1::uuid,$2::jsonb,$3,now(),$4,$4) ON CONFLICT(piece_technique_version_id) DO UPDATE
        SET approved_source_hash=excluded.approved_source_hash,approved_at=now(),approved_by=excluded.approved_by`,
        [evaluation.of.version_id,JSON.stringify(evaluation.decisions),evaluation.source_hash,params.audit.user_id]);
      await tx.query(`UPDATE public.ordres_fabrication SET preparation_rules_version=$2,
        technical_preparation=COALESCE(technical_preparation,'{}'::jsonb)||jsonb_build_object(
          'self_inspection_sheet_id',$3::text,'prepared_source_hash',$4::text,'self_inspection_publication',$5::jsonb)
        WHERE id=$1`, [
          params.id, evaluation.rules_version, evaluation.sheet?.id, evaluation.source_hash,
          JSON.stringify(evaluation.inspection_publication ?? null),
        ]);
    }
    if (!preparationEvidence) {
      const missing = missingTechnicalPreparationSections(row.technical_preparation);
      if (missing.length) throw new HttpError(422,'OF_TECHNICAL_PREPARATION_INCOMPLETE','Le dossier technique est incomplet.',{missing_sections:missing});
      const legacy = await loadPreparationOrder(tx,params.id);
      if (!legacy.version_id) throw new HttpError(422,'VERSION_REQUIRED','Sélectionnez l’indice de cet OF.');
      preparedGammeId = (await publishPreparationDefinitionTx(
        tx, row.piece_technique_id, legacy.version_id, params.audit, legacy.technical_preparation?.selected_gamme_id,
      )).gammeId;
    }
    const technical = await loadApplicableTechnicalSnapshot(tx, row.piece_technique_id, {
      pinned_version_id: preparationEvidence?.of.version_id ?? selected,
      pinned_gamme_id: preparedGammeId,
      preparation_evidence: preparationEvidence?.sources,
    });
    await tx.query(`INSERT INTO public.gamme_improvement_receipts(flag_id,of_id)
      SELECT amelioration_id,$2 FROM public.pieces_techniques_operations
      WHERE gamme_id=$1 AND amelioration_id IS NOT NULL ON CONFLICT(flag_id) DO NOTHING`,
      [preparedGammeId, params.id]);
    if(preparationEvidence){
      const affected=await synchronizeDraftChildrenTx(tx,params.id,params.audit.user_id);
      for(const childId of affected)await preparationAudit(tx,params.audit,childId,'production.preparation.structure.synchronize',{parent_of_id:params.id});
    }
    const internalStrategy=(await tx.query<{assembly_supply_strategy:string}>('SELECT assembly_supply_strategy FROM public.piece_technique_versions WHERE id=$1::uuid',[technical.version_id])).rows[0]?.assembly_supply_strategy;
    const assemblyFeatureEnabled = row.technical_preparation?.assembly_feature_enabled === true && (!preparationEvidence || internalStrategy==='INTERNAL_CONTRACT');
    if (assemblyFeatureEnabled) {
      if (
        row.generation_level !== 0
        || row.commande_id === null
        || row.commande_ligne_id === null
        || row.article_id === null
      ) {
        throw new HttpError(
          409,
          "ASSEMBLY_ROOT_CONTEXT_MISSING",
          "Le contexte Article/commande de l'OF racine est incomplet. La validation n'a rien modifié."
        );
      }
      const assemblyPlan = await planAssemblyRequirements(tx, {
        root_article_id: row.article_id,
        root_piece_technique_id: row.piece_technique_id,
        root_piece_technique_version_id: technical.version_id,
        quantity: Number(row.quantite_lancee),
        due_date: row.delivery_due_date,
      });
      if (
        assemblyPlan.manufacturing_mode === "ASSEMBLY"
        && assemblyPlan.assembly_supply_strategy === "INTERNAL_CONTRACT"
      ) {
        const contractAllocations = await allocateInternalContractOfs(tx, {
          commande_ligne_id: row.commande_ligne_id,
          livraison_affaire_id: row.affaire_id,
          allocations: assemblyPlan.contract_allocations,
          user_id: params.audit.user_id,
        });
        const internalContractCommandId = assemblyPlan.quantity_to_assemble > 1e-9
          ? await createInternalContractDraft(tx, {
              source_commande_ligne_id: row.commande_ligne_id,
              article_id: row.article_id,
              piece_technique_id: row.piece_technique_id,
              piece_technique_version_id: technical.version_id,
              designation: row.article_designation ?? row.article_code ?? "Assemblage",
              code_piece: row.article_code,
              quantity: assemblyPlan.quantity_to_assemble,
              due_date: row.delivery_due_date,
              user_id: params.audit.user_id,
            })
          : null;
        await tx.query(
          `INSERT INTO public.of_technical_snapshots (
             of_id, piece_technique_version_id, snapshot, snapshot_sha256, created_by
           ) VALUES ($1::bigint, $2::uuid, $3::jsonb, $4, $5)`,
          [params.id, technical.version_id, JSON.stringify(technical.snapshot), technical.sha256, params.audit.user_id]
        );
        await tx.query(
          `UPDATE public.ordres_fabrication
              SET piece_technique_version_id = $2::uuid,
                  technical_snapshot = $3::jsonb,
                  technical_snapshot_sha256 = $4,
                  technical_snapshot_at = now(),
                  technical_readiness = 'VALIDATED',
                  technical_validated_at = now(), technical_validated_by = $5,
                  technical_preparation = COALESCE(technical_preparation, '{}'::jsonb)
                    || jsonb_build_object(
                         'assembly_plan', $6::jsonb,
                         'contract_allocation_ids', $7::jsonb,
                         'internal_contract_command_id', $8::bigint,
                         'supplied_by_internal_contract', true
                       ),
                  statut = 'ANNULE'::of_status,
                  notes = CONCAT_WS(E'\n', NULLIF(notes, ''), 'Remplacé automatiquement par une couverture de contrat interne.'),
                  updated_at = now(), updated_by = $5
            WHERE id = $1::bigint`,
          [
            params.id,
            technical.version_id,
            JSON.stringify(technical.snapshot),
            technical.sha256,
            params.audit.user_id,
            JSON.stringify(assemblyPlan),
            JSON.stringify(contractAllocations.map((allocation) => allocation.allocation_id)),
            internalContractCommandId,
          ]
        );
        await insertAuditLog(tx, params.audit, {
          action: "production.of.technical-preparation.validate",
          entity_type: "ordres_fabrication",
          entity_id: String(params.id),
          details: {
            piece_technique_version_id: technical.version_id,
            snapshot_sha256: technical.sha256,
            assembly_plan_hash: assemblyPlan.supply_plan_hash,
            supply_strategy: "INTERNAL_CONTRACT",
            contract_allocation_ids: contractAllocations.map((allocation) => allocation.allocation_id),
            internal_contract_command_id: internalContractCommandId,
            replaced_placeholder_of: true,
          },
        });
        return finishValidation();
      }
      const generated = await createRecursiveOrdresFabrication(tx, {
        source_type: "COMMANDE_CLIENT",
        commande_id: row.commande_id,
        commande_numero: row.commande_numero,
        commande_ligne_id: row.commande_ligne_id,
        livraison_affaire_id: row.affaire_id,
        client_id: row.client_id,
        root_article_id: row.article_id,
        root_piece_technique_id: row.piece_technique_id,
        root_pinned_version_id: technical.version_id,
        qty_to_produce: Number(row.quantite_lancee),
        user_id: params.audit.user_id,
        existing_root_of_id: params.id,
        root_preparation_evidence:preparationEvidence?.sources,
        root_pinned_gamme_id: preparedGammeId,
        force_preparation: Boolean(preparationEvidence),
        planned_quantities_by_path:
          assemblyPlan.manufacturing_mode === "ASSEMBLY"
            ? assemblyPlan.planned_of_quantities_by_path
            : undefined,
      });
      const artifacts = assemblyPlan.manufacturing_mode === "ASSEMBLY"
        ? await persistAndReserveAssemblyComponents(tx, {
            commande_id: row.commande_id,
            commande_ligne_id: row.commande_ligne_id,
            user_id: params.audit.user_id,
            batch_id: generated.batch_id,
            assembly_plan: assemblyPlan,
            generated_ofs: generated.ofs,
          })
        : { component_reservation_ids: [], purchase_requirement_ids: [] };
      await tx.query(
        `UPDATE public.ordres_fabrication
            SET technical_preparation = COALESCE(technical_preparation, '{}'::jsonb)
              || jsonb_build_object(
                   'assembly_plan', $2::jsonb,
                   'assembly_plan_recalculated_at', now(),
                   'component_reservation_ids', $3::jsonb,
                   'purchase_requirement_ids', $4::jsonb
                 ),
                updated_at = now(), updated_by = $5
          WHERE id = $1::bigint`,
        [
          params.id,
          JSON.stringify(assemblyPlan),
          JSON.stringify(artifacts.component_reservation_ids),
          JSON.stringify(artifacts.purchase_requirement_ids),
          params.audit.user_id,
        ]
      );
      await insertAuditLog(tx, params.audit, {
        action: "production.of.technical-preparation.validate",
        entity_type: "ordres_fabrication",
        entity_id: String(params.id),
        details: {
          piece_technique_version_id: technical.version_id,
          snapshot_sha256: technical.sha256,
          assembly_plan_hash: assemblyPlan.supply_plan_hash,
          generated_child_of_ids: generated.ofs.filter((of) => of.parent_of_id !== null).map((of) => of.id),
          component_reservation_ids: artifacts.component_reservation_ids,
          purchase_requirement_ids: artifacts.purchase_requirement_ids,
        },
      });
      return finishValidation();
    }
    await tx.query(
      `INSERT INTO public.of_technical_snapshots (
         of_id, piece_technique_version_id, snapshot, snapshot_sha256, created_by
       ) VALUES ($1::bigint, $2::uuid, $3::jsonb, $4, $5)`,
      [params.id, technical.version_id, JSON.stringify(technical.snapshot), technical.sha256, params.audit.user_id]
    );
    const operationsCount = await copyPieceOperationsToOf(tx, {
      of_id: params.id,
      piece_technique_id: row.piece_technique_id,
      gamme_id: technical.gamme_id,
      excluded_operations: technical.excluded_operations,
    });
    const rework = preparationEvidence?.of.technical_preparation?.index_rework;
    if(rework) await applyReworkEstimate(tx,params.id,rework);
    await tx.query(
      `UPDATE public.ordres_fabrication
          SET piece_technique_version_id = $2::uuid,
              technical_snapshot = $3::jsonb,
              technical_snapshot_sha256 = $4,
              technical_snapshot_at = now(),
              technical_readiness = 'VALIDATED',
              technical_validated_at = now(), technical_validated_by = $5,
              updated_at = now(), updated_by = $5
        WHERE id = $1::bigint`,
      [params.id, technical.version_id, JSON.stringify(technical.snapshot), technical.sha256, params.audit.user_id]
    );
    await insertAuditLog(tx, params.audit, {
      action: "production.of.technical-preparation.validate",
      entity_type: "ordres_fabrication",
      entity_id: String(params.id),
      details: { piece_technique_version_id: technical.version_id, snapshot_sha256: technical.sha256, operations_count: operationsCount },
    });
    return finishValidation();
  });
}
