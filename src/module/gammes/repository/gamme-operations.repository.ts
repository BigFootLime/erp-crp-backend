import { isManualRework } from "../../production/domain/manual-rework";
import { resolveTimeOrigin, type TimeOrigin } from "../domain/operation-time-origin"
import { saveDraftTimeOrigin, defaultControlOptions, pieceOperationSource, operationPackagingSql, saveDraftControlOptions, saveDraftPackaging, saveDraftPrograms } from "./workshop-settings.sql"
import type { PackagingPolicy } from "../../stock/domain/finished-packaging"
// Opérations de gamme — création, modification, suppression, numérotation,
// réordonnancement et publication.
//
// Ce fichier applique la politique `methodes-policy.ts` ; il ne la redéfinit
// pas. Rappels structurants :
//   - `phase` = numéro d'opération métier, renuméroté sur demande explicite ;
//   - `ordre` = position d'affichage ;
//   - les temps sont stockés en HEURES DÉCIMALES, saisis en minutes ;
//   - `taux_horaire` est FIGÉ depuis le tarif du centre de frais, jamais saisi ;
//   - `temps_total` et `cout_mo` sont CALCULÉS, jamais reçus du client.

import type { SubcontractPurchase } from "../validators/gammes.validators";
import { OPERATION_HAS_PURCHASE_SQL, OPERATION_PURCHASES_FROM_SQL } from "./operation-purchases.sql";
import { attachSubcontractTx } from "./subcontract-attachment.repository";
import type { PoolClient } from "pg";
import { preparationOperationIssues } from "../../production/domain/preparation-rules";
import type { PhysicalConversion } from "../../production/domain/physical-operation-quantities";

import db from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { isWorkstationType, LABOUR_OPERATION_TYPES } from "../../production/domain/workstation-defaults";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import {
  assertGammeEditable,
  assertGammePublishable,
  assertMachineFamilyConsistent,
  assertMachineSelectable,
  assertOptimisticVersion,
  assertPhaseAvailable,
  assertCostCenterSelectable,
  assertFamilySelectable,
  assertProgramNumberRequirement,
  collectPublicationBlockers,
  collectGammePublicationBlockers,
  computeLabourCost,
  computeOperationTimes,
  hoursToMinutes,
  operationMinutes,
  minutesToHours,
  nextPhaseNumber,
  PHASE_MAX,
  PHASE_STEP,
  normalizeProgramNumber,
  resolveOperationDesignation,
  suggestInsertPhase,
  toIsoDate,
  type CostCenterRef,
  type MachineFamilyRef,
  type MachineRef,
} from "../../methodes/domain/methodes-policy";
import { repoResolveCostCenterRate } from "../../methodes/repository/methodes.repository";
import type { AuditContext } from "../../pieces-techniques/repository/pieces-techniques.repository";
import type { ControlOptions, OperationTypeDTO, ReorderOperationsBodyDTO } from "../validators/gammes.validators";

/* -------------------------------------------------------------------------- */
/* Colonnes et DTO                                                            */
/* -------------------------------------------------------------------------- */

export const OP_COLS = `
  o.id::text AS id, o.piece_technique_id::text AS piece_technique_id, o.gamme_id::text AS gamme_id,
  ARRAY(SELECT purchase.id::text ${OPERATION_PURCHASES_FROM_SQL}
    AND purchase.type_achat='SOUS_TRAITANCE' ORDER BY purchase.id) AS subcontract_purchase_ids,
  o.ordre, o.phase, o.designation, o.designation_2, o.designation_auto, o.type_operation,
  o.conversion_input_qty, o.conversion_output_qty,
  o.machine_id::text AS machine_id, o.poste_id::text AS poste_id, o.cf_id::text AS cf_id,
  o.machine_family_code, o.numero_programme, o.programme_ponctuel,
  o.machine_ids, o.programmation_minutes::float8 AS programmation_minutes, o.amelioration_continue,
  ARRAY(SELECT m.name FROM public.machines m
    WHERE m.id = ANY(COALESCE(o.machine_ids, ARRAY[o.machine_id])) ORDER BY m.name,m.id) AS machine_names,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('achat_id',p.id,'article_id',a.id,'traceability',a.traceability,'alternative_article_ids',p.alternative_article_ids,'code',a.code,'designation',a.designation,'quantite',p.quantite,
      'unite',COALESCE(NULLIF(btrim(p.unite_prix),''),a.unite),'longueur_mm',COALESCE(p.longueur_mm,p.quantite_brut_mm),
      'quantite_pieces',p.quantite_pieces,'coefficient_chute',p.coefficient_chute,
      'planned_blank_count',p.planned_blank_count,'usable_blank_count',p.usable_blank_count) ORDER BY a.code,p.id)
    FROM public.pieces_techniques_achats p JOIN public.articles a ON a.id=p.article_id
    JOIN public.pieces_techniques_operations linked ON linked.id=p.gamme_operation_id
    WHERE p.type_achat='MATIERE'
      AND COALESCE(linked.gamme_source_operation_id,linked.id)=COALESCE(o.gamme_source_operation_id,o.id)
      AND p.piece_technique_version_id=(SELECT gamme.piece_technique_version_id FROM public.gammes gamme WHERE gamme.id=o.gamme_id)),'[]'::jsonb) AS matieres,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('achat_id',p.id,'article_id',a.id,'traceability',a.traceability,'code',a.code,'designation',f.designation_courte,'fournisseur_nom',p.fournisseur_nom,'fournisseur_id',p.fournisseur_id) ORDER BY r.slot)
    FROM public.gamme_operation_finitions r JOIN public.surface_finish_revisions v ON v.id=r.finish_revision_id JOIN public.surface_finishes f ON f.id=v.finish_id JOIN public.articles a ON a.id=r.article_id LEFT JOIN public.pieces_techniques_achats p ON p.id=r.achat_ligne_id WHERE r.gamme_operation_id=o.id),'[]'::jsonb) AS procedes_speciaux,
  o.tp::float8 AS tp, o.tf_unit::float8 AS tf_unit, o.qte::float8 AS qte, o.coef::float8 AS coef,
  o.prix_vente_horaire::float8 AS prix_vente_horaire, o.taux_horaire::float8 AS taux_horaire, o.taux_horaire_source, o.taux_horaire_effective_at::text AS taux_horaire_effective_at,
  o.taux_horaire_legacy::float8 AS taux_horaire_legacy, o.cf_rate_id::text AS cf_rate_id,
  o.prix::float8 AS prix, o.temps_fabrication::float8 AS temps_fabrication,
  o.temps_total::float8 AS temps_total, o.cout_mo::float8 AS cout_mo, o.consignes,
  o.updated_at::text AS updated_at, o.created_at::text AS created_at
`;

const OP_JOINS = `
  LEFT JOIN public.centres_frais cf ON cf.id = o.cf_id
  LEFT JOIN public.production_machine_families fam ON fam.code = o.machine_family_code
  LEFT JOIN public.machines m ON m.id = o.machine_id
`;

const OP_JOIN_COLS = `
  cf.code AS cf_code, cf.designation AS cf_designation, cf.devise AS cf_devise,
  cf.type_cf AS cf_type, cf.machine_family_code AS cf_family, cf.statut AS cf_status, cf.archived_at AS cf_archived_at,
  fam.libelle AS machine_family_libelle, fam.programme_requis AS famille_programme_requis,
  m.code AS machine_code, m.name AS machine_name, m.status::text AS machine_status,
  m.archived_at::text AS machine_archived_at,
  m.valid_from::text AS machine_valid_from, m.valid_to::text AS machine_valid_to
`;

export type GammeOperationDTO = {
  packaging_policy?: PackagingPolicy | null;
  control_options?: ControlOptions;
  origine_temps?: TimeOrigin | null;
  programmes_complementaires?: string[];
  workshop_override?: boolean;
  workshop_revision?: string;
  machine_ids: string[] | null;
  machine_names: string[];
  programmation_minutes: number | null;
  amelioration_continue: string | null;
  preparation_issues?: string[];
  prix_vente_horaire: number|null;
  procedes_speciaux?: Array<{traceability?:import("../../stock/validators/traceability").MaterialTraceability|null;achat_id:string|null;article_id:string;code:string;designation:string;fournisseur_nom:string|null;fournisseur_id:string|null}>;
  subcontract_purchase_ids?: string[];
  matieres?: Array<{alternative_article_ids?:string[];traceability?:import("../../stock/validators/traceability").MaterialTraceability|null;achat_id:string;article_id:string;code:string;designation:string;quantite:number;unite:string|null;longueur_mm?:number|null;quantite_pieces?:number|null;coefficient_chute?:number|null;planned_blank_count?:number|null;usable_blank_count?:number|null}>;
  id: string;
  piece_technique_id: string;
  gamme_id: string | null;
  ordre: number | null;
  phase: number | null;
  designation: string;
  designation_2: string | null;
  physical_conversion: PhysicalConversion | null;
  designation_auto: boolean;
  type_operation: OperationTypeDTO | null;
  machine_id: string | null;
  machine_code: string | null;
  machine_name: string | null;
  machine_status: string | null;
  /** `true` si la machine posée n'est plus sélectionnable aujourd'hui. */
  machine_obsolete: boolean;
  poste_id: string | null;
  cf_id: string | null;
  cf_code: string | null;
  cf_designation: string | null;
  machine_family_code: string | null;
  machine_family_libelle: string | null;
  famille_programme_requis: boolean;
  programme_ponctuel: string | null;
  numero_programme: string | null;
  /* Heures décimales — unité de stockage. */
  tp: number;
  tf_unit: number;
  qte: number;
  coef: number;
  temps_fabrication: number;
  temps_total: number;
  /* Minutes — unité de saisie et d'affichage. */
  temps_preparation_minutes: number | null;
  temps_unitaire_minutes: number | null;
  temps_fabrication_minutes: number | null;
  temps_final_minutes: number | null;
  /* Coûts. `null` = inconnu, jamais 0 par défaut. */
  taux_horaire: number | null;
  taux_horaire_source: string | null;
  taux_horaire_effective_at: string | null;
  taux_horaire_legacy: number | null;
  cf_rate_id: string | null;
  cout_mo: number | null;
  devise: string | null;
  prix: number | null;
  consignes: string | null;
  created_at: string | null;
  updated_at: string | null;
};

function toNum(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function mapOperation(row: Record<string, unknown>, at: string): GammeOperationDTO {
  const tauxSource = (row.taux_horaire_source as string | null) ?? null;
  const tauxConnu = tauxSource === "ABSENT" || tauxSource === null ? null : toNum(row.taux_horaire, 0);
  const tempsTotal = toNum(row.temps_total, 0);
  const inputTimes = { tp:toNum(row.tp, 0), tf_unit:toNum(row.tf_unit, 0), qte:toNum(row.qte, 1),
    coef:toNum(row.coef, 1), temps_fabrication:toNum(row.temps_fabrication, 0), temps_total:tempsTotal };
  const machineStatus = (row.machine_status as string | null) ?? null;
  const machineArchived = (row.machine_archived_at as string | null) ?? null;
  const validFrom = (row.machine_valid_from as string | null) ?? null;
  const validTo = (row.machine_valid_to as string | null) ?? null;
  // Une machine devenue inutilisable n'est pas retirée de l'opération : on le
  // SIGNALE, l'historique de la gamme n'est pas réécrit dans le dos des Méthodes.
  const machineObsolete =
    Boolean(row.machine_id) &&
    (machineArchived !== null ||
      (machineStatus !== null && machineStatus !== "ACTIVE") ||
      (validFrom !== null && at < validFrom) ||
      (validTo !== null && at > validTo));

  const preparationIssues = preparationOperationIssues({
    manual_rework: isManualRework({
      type_operation: row.type_operation as string | null, machine_family_code: row.machine_family_code as string | null,
      machine_id: row.machine_id as string | null, machine_ids: row.machine_ids as string[] | null,
    }, { code: row.cf_code as string | null, type_cf: row.cf_type as string | null,
      statut: row.cf_status as string | null, machine_family_code: row.cf_family as string | null, archived_at: row.cf_archived_at }),
    designation: String(row.designation ?? ''), type_operation: (row.type_operation as string | null) ?? null,
    cf_id: (row.cf_id as string | null) ?? null, machine_family_code: (row.machine_family_code as string | null) ?? null,
    tp: Number(row.tp), tf_unit: Number(row.tf_unit),
  });
  const familyCode = (row.machine_family_code as string | null) ?? null;
  const families = new Map<string, MachineFamilyRef>();
  if (familyCode) families.set(familyCode, {code:familyCode,libelle:String(row.machine_family_libelle ?? familyCode),
    programme_requis:Boolean(row.famille_programme_requis),actif:true});
  const publicationIssues = collectPublicationBlockers([{
    id: String(row.id), phase: row.phase == null ? null : Number(row.phase), designation: String(row.designation ?? ''),
    machine_family_code: familyCode, numero_programme: (row.numero_programme as string | null) ?? null,
  }],families).filter(issue => issue.code !== 'OPERATION_DESIGNATION_REQUIRED').map(issue => issue.message);

  return {
    preparation_issues: [...new Set([...preparationIssues,...publicationIssues])],
    id: String(row.id),
    piece_technique_id: String(row.piece_technique_id),
    gamme_id: (row.gamme_id as string | null) ?? null,
    ordre: row.ordre === null || row.ordre === undefined ? null : Number(row.ordre),
    phase: row.phase === null || row.phase === undefined ? null : Number(row.phase),
    designation: String(row.designation ?? ""),
    designation_2: (row.designation_2 as string | null) ?? null,
    physical_conversion: row.conversion_input_qty == null || row.conversion_output_qty == null
      ? null : { input: Number(row.conversion_input_qty), output: Number(row.conversion_output_qty) },
    designation_auto: Boolean(row.designation_auto),
    type_operation: (row.type_operation as OperationTypeDTO | null) ?? null,
    machine_id: (row.machine_id as string | null) ?? null,
    machine_code: (row.machine_code as string | null) ?? null,
    machine_name: (row.machine_name as string | null) ?? null,
    machine_status: machineStatus,
    machine_obsolete: machineObsolete,
    poste_id: (row.poste_id as string | null) ?? null,
    cf_id: (row.cf_id as string | null) ?? null,
    cf_code: (row.cf_code as string | null) ?? null,
    cf_designation: (row.cf_designation as string | null) ?? null,
    machine_ids: (row.machine_ids as string[] | null) ?? null,
    machine_names: (row.machine_names as string[] | null) ?? [],
    programmation_minutes: row.programmation_minutes == null ? null : toNum(row.programmation_minutes),
    amelioration_continue: (row.amelioration_continue as string | null) ?? null,
    machine_family_code: (row.machine_family_code as string | null) ?? null,
    machine_family_libelle: (row.machine_family_libelle as string | null) ?? null,
    packaging_policy: (row.packaging_policy as PackagingPolicy | null) ?? null,
    ...(row.origine_temps ? { origine_temps: row.origine_temps as TimeOrigin } : {}),
    ...(Array.isArray(row.programmes_complementaires) ? { programmes_complementaires: row.programmes_complementaires as string[] } : {}),
    ...(row.type_operation === "CONTROLE" ? { control_options: (row.control_options as ControlOptions | null) ?? defaultControlOptions } : {}),
    workshop_override: row.workshop_override === true,
    workshop_revision: row.workshop_revision as string | undefined,
    famille_programme_requis: Boolean(row.famille_programme_requis),
    programme_ponctuel: (row.programme_ponctuel as string | null) ?? null,
    numero_programme: (row.numero_programme as string | null) ?? null,
    ...inputTimes,
    temps_preparation_minutes: hoursToMinutes(inputTimes.tp),
    temps_unitaire_minutes: hoursToMinutes(inputTimes.tf_unit),
    ...operationMinutes(inputTimes),
    subcontract_purchase_ids: Array.isArray(row.subcontract_purchase_ids) ? row.subcontract_purchase_ids : [],
    matieres: Array.isArray(row.matieres) ? row.matieres : [],
    procedes_speciaux: Array.isArray(row.procedes_speciaux) ? row.procedes_speciaux : [],
    prix_vente_horaire: row.prix_vente_horaire==null?null:toNum(row.prix_vente_horaire),
    taux_horaire: tauxConnu,
    taux_horaire_source: tauxSource,
    taux_horaire_effective_at: (row.taux_horaire_effective_at as string | null) ?? null,
    taux_horaire_legacy: row.taux_horaire_legacy === null || row.taux_horaire_legacy === undefined ? null : toNum(row.taux_horaire_legacy),
    cf_rate_id: (row.cf_rate_id as string | null) ?? null,
    cout_mo: computeLabourCost(tempsTotal, tauxConnu),
    devise: (row.cf_devise as string | null) ?? null,
    prix: row.prix === null || row.prix === undefined ? null : toNum(row.prix),
    consignes: (row.consignes as string | null) ?? null,
    created_at: (row.created_at as string | null) ?? null,
    updated_at: (row.updated_at as string | null) ?? null,
  };
}

/* -------------------------------------------------------------------------- */
/* Contexte de gamme et référentiels                                          */
/* -------------------------------------------------------------------------- */

type GammeContext = {
  gamme_id: string;
  piece_technique_id: string;
  piece_technique_version_id: string;
  source_gamme_id: string | null;
  statut: string;
  updated_at: string;
};

async function loadGammeContext(tx: Pick<PoolClient, "query">, gammeId: string, lock: boolean): Promise<GammeContext> {
  const res = await tx.query<GammeContext>(
    `SELECT g.id::text AS gamme_id, ptv.piece_technique_id::text AS piece_technique_id,
            g.piece_technique_version_id::text AS piece_technique_version_id,
            g.statut, g.source_gamme_id::text, g.updated_at::text AS updated_at
       FROM public.gammes g
       JOIN public.piece_technique_versions ptv ON ptv.id = g.piece_technique_version_id
      WHERE g.id = $1
      ${lock ? "FOR UPDATE OF g" : ""}`,
    [gammeId]
  );
  const row = res.rows[0];
  if (!row) throw new HttpError(404, "NOT_FOUND", "Gamme introuvable");
  return row;
}

async function loadFamily(tx: Pick<PoolClient, "query">, code: string | null): Promise<MachineFamilyRef | null> {
  if (!code) return null;
  const res = await tx.query(
    `SELECT code, libelle, programme_requis, actif FROM public.production_machine_families WHERE code = $1`,
    [code]
  );
  const row = res.rows[0];
  return row
    ? {
        code: String(row.code),
        libelle: String(row.libelle),
        programme_requis: Boolean(row.programme_requis),
        actif: Boolean(row.actif),
      }
    : null;
}

async function loadMachine(tx: Pick<PoolClient, "query">, machineId: string | null): Promise<MachineRef | null> {
  if (!machineId) return null;
  const res = await tx.query(
    `SELECT id::text AS id, code, name, status::text AS status, archived_at::text AS archived_at,
            valid_from::text AS valid_from, valid_to::text AS valid_to, machine_family_code
       FROM public.machines WHERE id = $1`,
    [machineId]
  );
  const row = res.rows[0];
  return row
    ? {
        id: String(row.id),
        code: String(row.code),
        name: String(row.name),
        status: String(row.status),
        archived_at: (row.archived_at as string | null) ?? null,
        valid_from: (row.valid_from as string | null) ?? null,
        valid_to: (row.valid_to as string | null) ?? null,
        machine_family_code: (row.machine_family_code as string | null) ?? null,
      }
    : null;
}

async function loadCostCenter(tx: Pick<PoolClient, "query">, cfId: string | null): Promise<(CostCenterRef & { type_cf: string | null; archived_at: unknown }) | null> {
  if (!cfId) return null;
  const res = await tx.query(
    `SELECT id::text AS id, code, designation, statut, devise, machine_family_code, type_cf, archived_at,
            designation_auto, designation_modele
       FROM public.centres_frais WHERE id = $1`,
    [cfId]
  );
  const row = res.rows[0];
  return row
    ? {
        id: String(row.id),
        code: String(row.code),
        designation: String(row.designation),
        statut: String(row.statut ?? "ACTIF"),
        devise: String(row.devise ?? "EUR"),
        type_cf: (row.type_cf as string | null) ?? null,
        archived_at: row.archived_at,
        machine_family_code: (row.machine_family_code as string | null) ?? null,
        designation_auto: Boolean(row.designation_auto),
        designation_modele: (row.designation_modele as string | null) ?? null,
      }
    : null;
}

async function loadFamilyMap(tx: Pick<PoolClient, "query">): Promise<Map<string, MachineFamilyRef>> {
  const res = await tx.query(`SELECT code, libelle, programme_requis, actif FROM public.production_machine_families`);
  const map = new Map<string, MachineFamilyRef>();
  for (const row of res.rows) {
    map.set(String(row.code), {
      code: String(row.code),
      libelle: String(row.libelle),
      programme_requis: Boolean(row.programme_requis),
      actif: Boolean(row.actif),
    });
  }
  return map;
}

async function insertAudit(
  tx: Pick<PoolClient, "query">,
  audit: AuditContext,
  action: string,
  entityType: string,
  entityId: string,
  details: Record<string, unknown> | null
): Promise<void> {
  await repoInsertAuditLog({
    user_id: audit.user_id,
    body: {
      event_type: "ACTION",
      action,
      page_key: audit.page_key,
      entity_type: entityType,
      entity_id: entityId,
      path: audit.path,
      client_session_id: audit.client_session_id,
      details,
    },
    ip: audit.ip,
    user_agent: audit.user_agent,
    device_type: audit.device_type,
    os: audit.os,
    browser: audit.browser,
    tx,
  });
}

/* -------------------------------------------------------------------------- */
/* Lecture                                                                    */
/* -------------------------------------------------------------------------- */

export async function repoListGammeOperations(gammeId: string): Promise<GammeOperationDTO[]> {
  const gamme = await db.query(`SELECT 1 FROM public.gammes WHERE id = $1`, [gammeId]);
  if (gamme.rowCount === 0) throw new HttpError(404, "NOT_FOUND", "Gamme introuvable");
  const res = await db.query(
    `SELECT ${OP_COLS}, ${OP_JOIN_COLS}, (${operationPackagingSql("o")})->'packaging_policy' AS packaging_policy,
            o_workshop.settings->>'origine_temps' AS origine_temps,
            o_workshop.settings->'programmes_complementaires' AS programmes_complementaires,
            o_workshop.settings->'control_options' AS control_options, o_workshop.settings ? 'values' AS workshop_override,
       concat(o_source.updated_at::text,'/',o_workshop.updated_at::text) AS workshop_revision
       FROM ${pieceOperationSource("o")}
        ${OP_JOINS}
        WHERE o_source.gamme_id = $1
      ORDER BY o.ordre NULLS LAST, o.phase NULLS LAST, o.id`,
    [gammeId]
  );
  const at = toIsoDate(new Date());
  return res.rows.map((row) => mapOperation(row, at));
}

export type NextPhaseResult = {
  /** Phase proposée. `null` = aucun entier libre : renumérotation explicite requise. */
  phase: number | null;
  mode: "APPEND" | "INSERT";
  phase_before: number | null;
  phase_after: number | null;
  message: string | null;
};

/**
 * Prochaine phase. Sans `afterOperationId` : `max(phase) + 10`. Avec : un
 * entier libre entre l'opération visée et la suivante — sans jamais décaler
 * les phases existantes.
 */
export async function repoNextPhase(gammeId: string, afterOperationId: string | null): Promise<NextPhaseResult> {
  const gamme = await db.query(`SELECT 1 FROM public.gammes WHERE id = $1`, [gammeId]);
  if (gamme.rowCount === 0) throw new HttpError(404, "NOT_FOUND", "Gamme introuvable");

  const res = await db.query<{ id: string; phase: number | null }>(
    `SELECT id::text AS id, phase FROM public.pieces_techniques_operations
      WHERE gamme_id = $1 ORDER BY phase NULLS LAST, ordre NULLS LAST, id`,
    [gammeId]
  );
  const rows = res.rows;

  if (!afterOperationId) {
    return {
      phase: nextPhaseNumber(rows.map((row) => row.phase)),
      mode: "APPEND",
      phase_before: rows.length > 0 ? rows[rows.length - 1].phase : null,
      phase_after: null,
      message: null,
    };
  }

  const index = rows.findIndex((row) => row.id === afterOperationId);
  if (index < 0) throw new HttpError(404, "NOT_FOUND", "Opération de référence introuvable dans cette gamme");
  const before = rows[index]?.phase ?? null;
  const after = rows[index + 1]?.phase ?? null;
  const phase = suggestInsertPhase(before, after);
  return {
    phase,
    mode: "INSERT",
    phase_before: before,
    phase_after: after,
    message:
      phase === null
        ? `Aucun numéro libre entre ${before} et ${after} : choisissez un autre point d'insertion ou renumérotez explicitement les phases.`
        : null,
  };
}

/* -------------------------------------------------------------------------- */
/* Écriture                                                                   */
/* -------------------------------------------------------------------------- */

export type OperationWriteInput = {
  subcontract_purchase?: SubcontractPurchase;
  packaging_policy?: PackagingPolicy | null;
  control_options?: ControlOptions;
  origine_temps?: TimeOrigin | null;
  programmes_complementaires?: string[];
  machine_ids?: string[];
  programmation_minutes?: number | null;
  amelioration_continue?: string | null;
  numero_operation?: number | null;
  /** Insertion contrôlée : la phase est calculée APRÈS cette opération. */
  insert_after_operation_id?: string | null;
  designation?: string | null;
  designation_2?: string | null;
  physical_conversion?: PhysicalConversion | null;
  type_operation?: OperationTypeDTO | null;
  machine_family_code?: string | null;
  machine_id?: string | null;
  poste_id?: string | null;
  cf_id?: string | null;
  taux_horaire_override?: number | null;
  prix_vente_horaire?: number | null;
  numero_programme?: string | null;
  programme_ponctuel?: string | null;
  /** Unité de saisie de l'interface. Prioritaire sur la variante en heures. */
  temps_preparation_minutes?: number | null;
  temps_unitaire_minutes?: number | null;
  /** Contrat historique, en heures décimales. Conservé pour les appelants existants. */
  temps_preparation?: number | null;
  temps_cycle?: number | null;
  qte?: number | null;
  coef?: number | null;
  prix?: number | null;
  consignes?: string | null;
  expected_updated_at?: string | null;
};

/**
 * Une durée peut arriver en minutes (interface) ou en heures (contrat
 * historique). Les deux ensemble et divergentes = erreur explicite : un doute
 * d'unité ne se tranche pas en silence.
 */
function resolveHours(
  minutes: number | null | undefined,
  hours: number | null | undefined,
  fallback: number,
  field: string
): number {
  const hasMinutes = minutes !== null && minutes !== undefined;
  const hasHours = hours !== null && hours !== undefined;
  if (hasMinutes && hasHours) {
    const fromMinutes = minutesToHours(minutes as number, field);
    if (Math.abs(fromMinutes - (hours as number)) > 1e-4) {
      throw new HttpError(
        422,
        "CONFLICTING_TIME_UNITS",
        `${field} est fourni à la fois en minutes et en heures avec deux valeurs différentes.`,
        { field, minutes, hours }
      );
    }
    return fromMinutes;
  }
  if (hasMinutes) return minutesToHours(minutes as number, field);
  if (hasHours) {
    if (!Number.isFinite(hours as number) || (hours as number) < 0) {
      throw new HttpError(422, "METHODES_NUMBER_INVALID", `Valeur invalide pour ${field}.`);
    }
    return hours as number;
  }
  return fallback;
}

type ResolvedOperation = {
  phase: number;
  designation: string;
  designation_auto: boolean;
  machine_family_code: string | null;
  machine_id: string | null;
  machine_ids: string[] | null;
  poste_id: string | null;
  cf_id: string | null;
  numero_programme: string | null;
  tp: number;
  tf_unit: number;
  qte: number;
  coef: number;
  temps_fabrication: number;
  temps_total: number;
  taux_horaire: number;
  taux_horaire_source: "CENTRE_FRAIS" | "ABSENT" | "OPERATION";
  taux_horaire_effective_at: string | null;
  cf_rate_id: string | null;
  cout_mo: number;
};

type ExistingOperation = {
  taux_horaire?: number | null; taux_horaire_source?: string | null;
  id: string;
  phase: number | null;
  designation: string;
  designation_auto: boolean;
  machine_family_code: string | null;
  machine_id: string | null;
  machine_ids: string[] | null;
  poste_id: string | null;
  cf_id: string | null;
  numero_programme: string | null;
  tp: number;
  tf_unit: number;
  qte: number;
  coef: number;
  type_operation: OperationTypeDTO | null;
};

/**
 * Cœur de la règle : résout famille, machine, centre de frais, tarif, temps,
 * désignation et phase, dans cet ordre, en refusant toute incohérence.
 */
async function resolveOperation(
  tx: Pick<PoolClient, "query">,
  gammeId: string,
  input: OperationWriteInput,
  existing: ExistingOperation | null
): Promise<ResolvedOperation> {
  const at = toIsoDate(new Date());

  // --- Machine, famille et centre de frais ---------------------------------
  const machineIds = input.machine_ids ?? (input.machine_id === undefined ? existing?.machine_ids ?? null : null);
  const machineId = machineIds !== null ? machineIds.length === 1 ? machineIds[0] : null
    : input.machine_id !== undefined ? input.machine_id : (existing?.machine_id ?? null);
  const typeOperation = input.type_operation !== undefined ? input.type_operation : existing?.type_operation ?? null;
  const needsLabourCentre = LABOUR_OPERATION_TYPES.some(type => type === typeOperation);
  let cfId = input.cf_id !== undefined ? input.cf_id : (existing?.cf_id ?? null);
  if (needsLabourCentre && (!cfId || (input.cf_id === undefined && typeOperation !== existing?.type_operation))) {
    const { rows } = await tx.query<{ id: string }>(
      "SELECT id::text FROM public.centres_frais WHERE upper(btrim(code)) = 'CF-MAIN-OEUVRE' AND statut = 'ACTIF'",
    );
    cfId = rows[0]?.id ?? null;
  }
  const machine = await loadMachine(tx, machineId);
  const costCenter = await loadCostCenter(tx, cfId);
  const retargeting = !existing || input.machine_ids !== undefined || input.machine_id !== undefined
    || cfId !== existing.cf_id || typeOperation !== existing.type_operation || input.machine_family_code !== undefined;

  assertCostCenterSelectable(costCenter, cfId);
  if (needsLabourCentre && (!costCenter || costCenter.machine_family_code
    || (costCenter.type_cf?.trim().toUpperCase() !== "MAIN_OEUVRE" && costCenter.code.trim().toUpperCase() !== "CF-MAIN-OEUVRE"))) {
    throw new HttpError(422, "LABOUR_COST_CENTER_REQUIRED", "Choisissez un centre de frais Main-d’œuvre sans famille machine.", { field: "cf_id" });
  }
  if (costCenter?.code.toUpperCase() === "CF-PROGRAMMATION" && input.cf_id !== undefined) {
    throw new HttpError(422, "PROGRAMMING_COST_CENTER", "Le centre Programmation est réservé aux temps de programmation.");
  }
  // Une machine déjà posée n'est revalidée que si l'appel la (re)désigne :
  // l'historique d'une opération existante n'est pas invalidé rétroactivement.
  if (input.machine_id !== undefined && input.machine_id !== null) {
    assertMachineSelectable(machine, machineId, at);
  }

  // La famille vient du choix explicite, sinon du RÉFÉRENTIEL de la machine,
  // sinon de celui du centre de frais. Jamais d'un libellé ni d'un code.
  const familyCode = typeOperation === "DECOUPE" && retargeting && machineIds?.length
    ? "DECOUPE"
    : input.machine_family_code !== undefined
    ? input.machine_family_code ?? machine?.machine_family_code ?? costCenter?.machine_family_code ?? null
    : input.machine_ids !== undefined || cfId !== existing?.cf_id
      ? costCenter?.machine_family_code ?? machine?.machine_family_code ?? null
      : existing?.machine_family_code ?? machine?.machine_family_code ?? costCenter?.machine_family_code ?? null;
  if (typeOperation === "DECOUPE" && retargeting && machineIds?.length
    && (costCenter?.machine_family_code && costCenter.machine_family_code !== familyCode
      || input.machine_family_code && input.machine_family_code !== familyCode))
    throw new HttpError(422, "MACHINE_FAMILY_MISMATCH", "Choisissez des machines et un centre compatibles avec la découpe.");
  const family = await loadFamily(tx, familyCode);
  assertFamilySelectable(family, familyCode);
  assertMachineFamilyConsistent(machine, familyCode);
  if (retargeting && machineIds?.length) {
    for (const id of machineIds) {
      const candidate = id === machineId ? machine : await loadMachine(tx, id);
      assertMachineSelectable(candidate, id, at);
      assertMachineFamilyConsistent(candidate, familyCode);
    }
  }
  const manualRework = isManualRework({
    type_operation: typeOperation, machine_family_code: familyCode, machine_id: machineId, machine_ids: machineIds,
  }, costCenter);
  if (typeOperation === "REPRISE" && !manualRework && (!cfId || !familyCode)) {
    // Une ancienne fiche reste retouchable à affectation identique. Pour une
    // nouvelle affectation, exiger les deux données que vérifie la préparation OF.
    const previous = existing?.machine_ids ?? (existing?.machine_id ? [existing.machine_id] : []);
    const selected = machineIds ?? (machineId ? [machineId] : []);
    const unchanged = existing?.type_operation === "REPRISE"
      && existing.cf_id === cfId && existing.machine_family_code === familyCode
      && previous.length === selected.length && selected.every(id => previous.includes(id));
    if (!unchanged) {
      throw new HttpError(422, "MACHINE_COST_CENTER_REQUIRED",
        "Choisissez Main-d’œuvre ou un centre d’usinage pour cette reprise.", { field: "cf_id" });
    }
  }
  const machiningFamilies = typeOperation === "FRAISAGE" ? ["F", "FTRAD"] : typeOperation === "TOURNAGE" ? ["T", "TTRAD"] : null;
  if (retargeting && machineIds !== null && machiningFamilies
      && (!familyCode || !machiningFamilies.includes(familyCode) || costCenter?.machine_family_code !== familyCode)) {
    throw new HttpError(422, "MACHINE_COST_CENTER_REQUIRED", "Choisissez un centre de frais qualifié pour ce type d’opération.", { field: "cf_id" });
  }
  let posteId = input.poste_id ?? existing?.poste_id ?? null;
  if (posteId && (retargeting || input.poste_id != null)) {
    const result = await tx.query<{ machine_id: string | null; active: boolean }>(`
      SELECT machine_id::text, is_active AND archived_at IS NULL AS active
      FROM public.postes WHERE id=$1`, [posteId]);
    const poste = result.rows[0];
    const posteMachine = await loadMachine(tx, poste?.machine_id ?? null);
    const manual = manualRework || isWorkstationType(typeOperation);
    const compatible = poste?.active && (posteMachine
      ? !manualRework && (!machineId || machineId === posteMachine.id)
        && (!machineIds?.length || machineIds.includes(posteMachine.id))
        && (!familyCode || familyCode === posteMachine.machine_family_code)
      : manual && !machineId && !machineIds?.length);
    if (!compatible) {
      if (input.poste_id != null) {
        throw new HttpError(422, "GAMME_POSTE_INCOMPATIBLE", "Ce poste n’est pas compatible avec les machines de l’opération.", { field: "poste_id" });
      }
      posteId = null;
    }
  }

  // --- Numéro de programme -------------------------------------------------
  const programme =
    input.numero_programme !== undefined
      ? normalizeProgramNumber(input.numero_programme)
      : (existing?.numero_programme ?? null);
  if (!existing || input.numero_programme !== undefined || input.cf_id !== undefined
    || input.machine_id !== undefined || input.machine_ids !== undefined || input.machine_family_code !== undefined) {
    assertProgramNumberRequirement({ family, numero_programme: programme });
  }

  // --- Temps ---------------------------------------------------------------
  const tp = resolveHours(input.temps_preparation_minutes, input.temps_preparation, existing?.tp ?? 0, "temps de préparation");
  const tfUnit = resolveHours(input.temps_unitaire_minutes, input.temps_cycle, existing?.tf_unit ?? 0, "temps unitaire");
  const qte = input.qte === null || input.qte === undefined ? (existing?.qte ?? 1) : input.qte;
  const coef = input.coef === null || input.coef === undefined ? (existing?.coef ?? 1) : input.coef;
  const times = computeOperationTimes({
    temps_preparation: tp,
    temps_unitaire: tfUnit,
    quantite_base: qte,
    coefficient: coef,
  });

  // --- Tarif figé ----------------------------------------------------------
  const rate = cfId ? await repoResolveCostCenterRate(tx, cfId, at) : null;
  const override=input.taux_horaire_override !== undefined ? input.taux_horaire_override : existing?.taux_horaire_source === 'OPERATION' ? existing.taux_horaire : null;
  const tauxSource: "CENTRE_FRAIS" | "ABSENT" | "OPERATION" = override != null ? 'OPERATION' : rate ? 'CENTRE_FRAIS' : 'ABSENT';
  const taux = override ?? rate?.taux_horaire ?? 0;

  // --- Phase ---------------------------------------------------------------
  const phasesRes = await tx.query<{ id: string; phase: number | null }>(
    `SELECT id::text AS id, phase FROM public.pieces_techniques_operations
      WHERE gamme_id = $1 ORDER BY phase NULLS LAST, ordre NULLS LAST, id`,
    [gammeId]
  );
  const otherPhases = phasesRes.rows.filter((row) => row.id !== existing?.id).map((row) => row.phase);

  let phase: number;
  if (input.numero_operation !== null && input.numero_operation !== undefined) {
    phase = input.numero_operation;
  } else if (existing) {
    phase = existing.phase ?? nextPhaseNumber(otherPhases);
  } else if (input.insert_after_operation_id) {
    const rows = phasesRes.rows;
    const index = rows.findIndex((row) => row.id === input.insert_after_operation_id);
    if (index < 0) throw new HttpError(404, "NOT_FOUND", "Opération de référence introuvable dans cette gamme");
    const suggested = suggestInsertPhase(rows[index]?.phase ?? null, rows[index + 1]?.phase ?? null);
    if (suggested === null) {
      throw new HttpError(
        409,
        "PHASE_NO_ROOM",
        `Aucun numéro libre entre ${rows[index]?.phase} et ${rows[index + 1]?.phase} : choisissez un autre point d'insertion ou renumérotez explicitement.`
      );
    }
    phase = suggested;
  } else {
    phase = nextPhaseNumber(otherPhases);
  }
  assertPhaseAvailable(otherPhases, phase);

  // --- Désignation ---------------------------------------------------------
  const saisie = input.designation !== undefined ? input.designation : (existing?.designation_auto ? null : existing?.designation ?? null);
  const designation = resolveOperationDesignation({
    saisie,
    costCenter,
    values: {
      cf_code: costCenter?.code ?? null,
      cf_designation: costCenter?.designation ?? null,
      famille_code: family?.code ?? null,
      famille_libelle: family?.libelle ?? null,
      machine_code: machine?.code ?? null,
      machine_nom: machine?.name ?? null,
      numero_programme: programme,
      phase,
      type_operation: typeOperation,
    },
  });

  return {
    phase,
    // La désignation peut rester vide EN BROUILLON ; la publication la refuse.
    designation: designation.designation ?? "",
    designation_auto: designation.designation_auto,
    machine_family_code: familyCode,
    machine_id: machineId,
    machine_ids: machineIds,
    poste_id: posteId,
    cf_id: cfId,
    numero_programme: programme,
    tp,
    tf_unit: tfUnit,
    qte,
    coef,
    temps_fabrication: times.temps_fabrication,
    temps_total: times.temps_final,
    taux_horaire: taux,
    taux_horaire_source: tauxSource,
    taux_horaire_effective_at: rate?.date_effet ?? null,
    cf_rate_id: rate?.id ?? null,
    cout_mo: computeLabourCost(times.temps_final, tauxSource !== "ABSENT" ? taux : null) ?? 0,
  };
}

async function reloadOperation(operationId: string): Promise<GammeOperationDTO> {
  const res = await db.query(
    `SELECT ${OP_COLS}, ${OP_JOIN_COLS}, (${operationPackagingSql("o")})->'packaging_policy' AS packaging_policy,
            o_workshop.settings->>'origine_temps' AS origine_temps,
            o_workshop.settings->'programmes_complementaires' AS programmes_complementaires,
            o_workshop.settings->'control_options' AS control_options
       FROM ${pieceOperationSource("o")} ${OP_JOINS} WHERE o_source.id = $1`,
    [operationId]
  );
  const row = res.rows[0];
  if (!row) throw new HttpError(404, "NOT_FOUND", "Opération introuvable");
  return mapOperation(row, toIsoDate(new Date()));
}

export async function repoCreateGammeOperation(
  gammeId: string,
  input: OperationWriteInput,
  audit: AuditContext
): Promise<GammeOperationDTO> {
  const client = await db.connect();
  let createdId: string;
  try {
    await client.query("BEGIN");
    const gamme = await loadGammeContext(client, gammeId, true);
    assertGammeEditable(gamme.statut);

    const resolved = await resolveOperation(client, gammeId, input, null);

    const insertion = input.insert_after_operation_id
      ? await client.query<{ id: string }>(
          `SELECT id::text AS id FROM public.pieces_techniques_operations
            WHERE gamme_id = $1 ORDER BY ordre NULLS LAST, phase NULLS LAST, id`,
          [gammeId],
        )
      : null;
    const position = insertion?.rows.findIndex(row => row.id === input.insert_after_operation_id) ?? -1;
    if (insertion && position < 0) {
      throw new HttpError(422, "OPERATION_NOT_FOUND", "L’opération choisie pour l’insertion n’appartient plus à cette gamme.");
    }

    const ordreRes = await client.query<{ next_ordre: number }>(
      `SELECT COALESCE(MAX(ordre), 0) + 10 AS next_ordre FROM public.pieces_techniques_operations WHERE gamme_id = $1`,
      [gammeId]
    );

    const res = await client.query<{ id: string }>(
      `INSERT INTO public.pieces_techniques_operations
        (piece_technique_id, gamme_id, ordre, phase, designation, designation_2, designation_auto,
         type_operation, machine_id, poste_id, cf_id, machine_family_code, numero_programme,
         tp, tf_unit, qte, coef, taux_horaire, taux_horaire_source, taux_horaire_effective_at,
         cf_rate_id, prix, temps_fabrication, temps_total, cout_mo, consignes, created_by, updated_by, prix_vente_horaire,
         machine_ids, programmation_minutes, amelioration_continue, amelioration_id,
         conversion_input_qty, conversion_output_qty, programme_ponctuel)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$27,$28,$29,$30,$31,
         CASE WHEN $31::text IS NOT NULL THEN gen_random_uuid() END, $32, $33, $34)
       RETURNING id::text AS id`,
      [
        gamme.piece_technique_id,
        gammeId,
        ordreRes.rows[0]?.next_ordre ?? 10,
        resolved.phase,
        resolved.designation,
        input.designation_2 ?? null,
        resolved.designation_auto,
        input.type_operation ?? null,
        resolved.machine_id,
        resolved.poste_id,
        resolved.cf_id,
        resolved.machine_family_code,
        resolved.numero_programme,
        resolved.tp,
        resolved.tf_unit,
        resolved.qte,
        resolved.coef,
        resolved.taux_horaire,
        resolved.taux_horaire_source,
        resolved.taux_horaire_effective_at,
        resolved.cf_rate_id,
        input.prix ?? 0,
        resolved.temps_fabrication,
        resolved.temps_total,
        resolved.cout_mo,
        input.consignes ?? null,
        audit.user_id,
        input.prix_vente_horaire ?? null,
        resolved.machine_ids,
        input.programmation_minutes ?? null,
        input.amelioration_continue ?? null,
        input.physical_conversion?.input ?? null,
        input.physical_conversion?.output ?? null,
        input.programme_ponctuel?.trim() || null,
      ]
    );
    createdId = res.rows[0].id;
    await saveDraftTimeOrigin(client, createdId, input.origine_temps, audit.user_id);
    await saveDraftPackaging(client,createdId,input.type_operation ?? null,input.packaging_policy,audit.user_id);
    await saveDraftPrograms(client, createdId, resolved.numero_programme, input.type_operation ?? null,
      input.programmes_complementaires, audit.user_id);
    await saveDraftControlOptions(client, createdId, input.type_operation ?? null, input.control_options, audit.user_id);
    if (insertion) {
      const order = insertion.rows.map(row => row.id);
      order.splice(position + 1, 0, createdId);
      await client.query(
        `UPDATE public.pieces_techniques_operations o
            SET ordre = (positions.pos * $3)::integer, updated_at = now(), updated_by = $4
           FROM unnest($1::uuid[]) WITH ORDINALITY AS positions(id, pos)
          WHERE o.id = positions.id AND o.gamme_id = $2 AND o.ordre IS DISTINCT FROM (positions.pos * $3)::integer`,
        [order, gammeId, PHASE_STEP, audit.user_id],
      );
    }
    const purchase = await attachSubcontractTx(client, gamme, createdId, input.type_operation, input.subcontract_purchase, audit);
    await insertAudit(client, audit, "gammes.operations.create", "gamme_operation", createdId, {
      purchase,
      gamme_id: gammeId,
      phase: resolved.phase,
      machine_family_code: resolved.machine_family_code,
      numero_programme: resolved.numero_programme,
      origine_temps: input.origine_temps,
      programme_ponctuel: input.programme_ponctuel?.trim() || null,
      taux_horaire_source: resolved.taux_horaire_source,
      machine_ids: input.machine_ids,
      programmation_minutes: input.programmation_minutes,
      amelioration_continue: input.amelioration_continue,
      physical_conversion: input.physical_conversion,
    });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return reloadOperation(createdId);
}

export async function repoUpdateGammeOperation(
  gammeId: string,
  operationId: string,
  input: OperationWriteInput,
  audit: AuditContext
): Promise<GammeOperationDTO> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const gamme = await loadGammeContext(client, gammeId, true);
    assertGammeEditable(gamme.statut);

    const currentRes = await client.query(
      `SELECT id::text AS id, gamme_id::text AS gamme_id, phase, designation, designation_auto,
              machine_family_code, machine_id::text AS machine_id, poste_id::text AS poste_id, cf_id::text AS cf_id, numero_programme,
              tp::float8 AS tp, tf_unit::float8 AS tf_unit, qte::float8 AS qte, coef::float8 AS coef,
              taux_horaire::float8 AS taux_horaire,taux_horaire_source,prix_vente_horaire,type_operation,
              machine_ids, programmation_minutes, amelioration_continue, updated_at::text AS updated_at
         FROM public.pieces_techniques_operations WHERE id = $1 FOR UPDATE`,
      [operationId]
    );
    const current = currentRes.rows[0];
    if (!current) throw new HttpError(404, "NOT_FOUND", "Opération introuvable");
    if (current.gamme_id !== gammeId) {
      throw new HttpError(409, "OPERATION_GAMME_MISMATCH", "Cette opération n'appartient pas à la gamme indiquée.");
    }
    assertOptimisticVersion({
      expectedUpdatedAt: input.expected_updated_at,
      currentUpdatedAt: String(current.updated_at),
      label: "l'opération",
    });

    if (input.programmation_minutes !== undefined &&
      Object.keys(input).every(key => key === "programmation_minutes" || key === "expected_updated_at")) {
      await client.query(`UPDATE public.pieces_techniques_operations
        SET programmation_minutes=$2,updated_at=now(),updated_by=$3 WHERE id=$1`,
        [operationId, input.programmation_minutes, audit.user_id]);

    await insertAudit(client, audit, "gammes.operations.update", "gamme_operation", operationId, {
        gamme_id: gammeId,
        programmation_minutes_avant: current.programmation_minutes,
        programmation_minutes_apres: input.programmation_minutes,
      });
      const updated = await client.query(
        `SELECT ${OP_COLS}, ${OP_JOIN_COLS} FROM public.pieces_techniques_operations o ${OP_JOINS} WHERE o.id=$1`,
        [operationId],
      );
      const operation = mapOperation(updated.rows[0], toIsoDate(new Date()));
      await client.query("COMMIT");
      return operation;
    }

    const existing: ExistingOperation = {
      taux_horaire:current.taux_horaire,taux_horaire_source:current.taux_horaire_source,
      id: String(current.id),
      phase: current.phase === null ? null : Number(current.phase),
      designation: String(current.designation ?? ""),
      designation_auto: Boolean(current.designation_auto),
      machine_family_code: (current.machine_family_code as string | null) ?? null,
      machine_id: (current.machine_id as string | null) ?? null,
      machine_ids: (current.machine_ids as string[] | null) ?? null,
      poste_id: (current.poste_id as string | null) ?? null,
      cf_id: (current.cf_id as string | null) ?? null,
      numero_programme: (current.numero_programme as string | null) ?? null,
      tp: toNum(current.tp, 0),
      tf_unit: toNum(current.tf_unit, 0),
      qte: toNum(current.qte, 1),
      coef: toNum(current.coef, 1),
      type_operation: (current.type_operation as OperationTypeDTO | null) ?? null,
    };

    if (input.type_operation !== undefined && input.type_operation !== existing.type_operation) {
      await requireUnlinkedOperation(client, operationId);
    }
    const resolved = await resolveOperation(client, gammeId, input, existing);

    await client.query(
      `UPDATE public.pieces_techniques_operations SET
         phase = $2, designation = $3, designation_2 = COALESCE($4, designation_2), designation_auto = $5,
         type_operation = $6, machine_id = $7, poste_id = $8, cf_id = $9,
         machine_family_code = $10, numero_programme = $11,
         tp = $12, tf_unit = $13, qte = $14, coef = $15,
         taux_horaire = $16, taux_horaire_source = $17, taux_horaire_effective_at = $18, cf_rate_id = $19,
         prix = COALESCE($20, prix), temps_fabrication = $21, temps_total = $22, cout_mo = $23,
         consignes = COALESCE($24, consignes), updated_by = $25, prix_vente_horaire=$26,
         machine_ids=$27, programmation_minutes=$28, amelioration_continue=$29,
         amelioration_id=CASE WHEN $29::text IS NULL THEN NULL
           WHEN amelioration_continue IS DISTINCT FROM $29::text THEN gen_random_uuid() ELSE amelioration_id END,
         conversion_input_qty=CASE WHEN $30::boolean THEN $31 ELSE conversion_input_qty END,
         programme_ponctuel=CASE WHEN $33::boolean THEN $34 ELSE programme_ponctuel END,
         conversion_output_qty=CASE WHEN $30::boolean THEN $32 ELSE conversion_output_qty END,
         updated_at = now()
       WHERE id = $1`,
      [
        operationId,
        resolved.phase,
        resolved.designation,
        input.designation_2 ?? null,
        resolved.designation_auto,
        input.type_operation !== undefined ? input.type_operation : existing.type_operation,
        resolved.machine_id,
        resolved.poste_id,
        resolved.cf_id,
        resolved.machine_family_code,
        resolved.numero_programme,
        resolved.tp,
        resolved.tf_unit,
        resolved.qte,
        resolved.coef,
        resolved.taux_horaire,
        resolved.taux_horaire_source,
        resolved.taux_horaire_effective_at,
        resolved.cf_rate_id,
        input.prix ?? null,
        resolved.temps_fabrication,
        resolved.temps_total,
        resolved.cout_mo,
        input.consignes ?? null,
        audit.user_id,
        input.prix_vente_horaire !== undefined ? input.prix_vente_horaire : current.prix_vente_horaire,
        resolved.machine_ids,
        input.programmation_minutes !== undefined ? input.programmation_minutes : current.programmation_minutes,
        input.amelioration_continue !== undefined ? input.amelioration_continue : current.amelioration_continue,
        input.physical_conversion !== undefined,
        input.physical_conversion?.input ?? null,
        input.physical_conversion?.output ?? null,
        input.programme_ponctuel !== undefined,
        input.programme_ponctuel?.trim() || null,
      ]
    );
    const origin = resolveTimeOrigin(input.origine_temps, resolved.tp !== existing.tp || resolved.tf_unit !== existing.tf_unit);
    await saveDraftTimeOrigin(client, operationId, origin, audit.user_id);
    await saveDraftPackaging(client,operationId,input.type_operation !== undefined ? input.type_operation : existing.type_operation,input.packaging_policy,audit.user_id);
    await saveDraftPrograms(client, operationId, resolved.numero_programme,
      input.type_operation === undefined ? existing.type_operation : input.type_operation,
      input.programmes_complementaires, audit.user_id,
      resolved.numero_programme !== existing.numero_programme || (input.type_operation !== undefined && input.type_operation !== existing.type_operation));
    await saveDraftControlOptions(client, operationId, input.type_operation === undefined ? existing.type_operation : input.type_operation, input.control_options, audit.user_id);
    const purchase = await attachSubcontractTx(client, gamme, operationId,
      input.type_operation === undefined ? existing.type_operation : input.type_operation, input.subcontract_purchase, audit);
    await insertAudit(client, audit, "gammes.operations.update", "gamme_operation", operationId, {
      purchase,
      gamme_id: gammeId,
      phase_avant: existing.phase,
      phase_apres: resolved.phase,
      origine_temps: origin,
      programmes_complementaires: input.programmes_complementaires,
      programme_ponctuel: input.programme_ponctuel,
      machine_ids: input.machine_ids,
      programmation_minutes: input.programmation_minutes,
      amelioration_continue: input.amelioration_continue,
      physical_conversion: input.physical_conversion,
      taux_horaire_avant:current.taux_horaire,taux_horaire_apres:resolved.taux_horaire,prix_vente_horaire_avant:current.prix_vente_horaire,prix_vente_horaire_apres:input.prix_vente_horaire!==undefined?input.prix_vente_horaire:current.prix_vente_horaire,
    });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return reloadOperation(operationId);
}

type OrderedOperation = { id: string; phase: number | null; updated_at: string }

async function lockOperationOrder(client: PoolClient, gammeId: string) {
  const existing = await client.query<OrderedOperation>(
    `SELECT id::text AS id, phase, updated_at::text AS updated_at
       FROM public.pieces_techniques_operations WHERE gamme_id = $1 ORDER BY ordre NULLS LAST, phase NULLS LAST, id FOR UPDATE`,
    [gammeId]
  );
  return existing.rows;
}

function checkPhaseSnapshot(rows: OrderedOperation[], renumber: NonNullable<ReorderOperationsBodyDTO["renumber"]>) {
  const expected = new Map(renumber.expected_operations.map(row => [row.id, row.updated_at]));
  if (expected.size !== rows.length || expected.size !== renumber.expected_operations.length ||
    rows.some(row => !expected.has(row.id))) {
    throw new HttpError(409, "CONCURRENT_MODIFICATION", "La gamme a changé. Rechargez-la avant de renuméroter les phases.");
  }
  for (const row of rows) {
    assertOptimisticVersion({ expectedUpdatedAt: expected.get(row.id), currentUpdatedAt: row.updated_at, label: "la phase" });
  }
}

async function writeOperationOrder(client: PoolClient, gammeId: string, order: string[], rows: OrderedOperation[], audit: AuditContext, renumber: boolean) {
  let phaseChanges: Array<{ id: string; before: number | null; phase: number }> = [];
  if (renumber) {
    if (order.length * PHASE_STEP > PHASE_MAX) {
      throw new HttpError(422, "PHASE_RANGE_EXHAUSTED", "Cette gamme a trop de phases pour être renumérotée de dix en dix.");
    }
    const byId = new Map(rows.map(row => [row.id, row]));
    phaseChanges = order.flatMap((id, index) => {
      const before = byId.get(id)!.phase;
      const phase = (index + 1) * PHASE_STEP;
      return before === phase ? [] : [{ id, before, phase }];
    });
    if (phaseChanges.length) {
      const engagement = await client.query(
        "SELECT 1 FROM public.of_operations WHERE source_piece_operation_id = ANY($1::uuid[]) LIMIT 1",
        [phaseChanges.map(row => row.id)],
      );
      if (engagement.rowCount) {
        throw new HttpError(409, "GAMME_OPERATION_IN_USE", "Une phase à renuméroter est déjà utilisée par un OF. Créez une révision de la gamme.");
      }
      // Reserve unused numbers before the final assignment. The partial
      // unique index checks each update and purchase links follow by UUID.
      const occupied = new Set([...rows.map(row => row.phase), ...phaseChanges.map(row => row.phase)]);
      let temporary = PHASE_MAX;
      for (const change of phaseChanges) {
        while (temporary > 0 && occupied.has(temporary)) temporary--;
        if (!temporary) throw new HttpError(422, "PHASE_RANGE_EXHAUSTED", "Aucun numéro libre pour renuméroter cette gamme.");
        await client.query("UPDATE public.pieces_techniques_operations SET phase = $1 WHERE id = $2", [temporary--, change.id]);
      }
    }
  }

  for (let index = 0; index < order.length; index += 1) {
    const phase = (index + 1) * PHASE_STEP;
    await client.query(
      `UPDATE public.pieces_techniques_operations
          SET ordre = $1, phase = CASE WHEN $5 THEN $1 ELSE phase END, updated_at = now(), updated_by = $4
        WHERE id = $2 AND gamme_id = $3`,
      [phase, order[index], gammeId, audit.user_id, renumber]
    );
  }
  return phaseChanges;
}

async function requireUnlinkedOperation(client: PoolClient, operationId: string) {
  const purchase = await client.query(OPERATION_HAS_PURCHASE_SQL, [operationId]);
  if (purchase.rowCount) {
    throw new HttpError(409, "OPERATION_HAS_PURCHASE",
      "Un achat est rattaché à cette phase. Ouvrez le dossier en modification, puis déplacez ou détachez l’achat dans la nomenclature.");
  }
}

export async function repoDeleteGammeOperation(
  gammeId: string,
  operationId: string,
  expectedUpdatedAt: string | null | undefined,
  audit: AuditContext,
  renumber?: ReorderOperationsBodyDTO["renumber"],
): Promise<void> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const gamme = await loadGammeContext(client, gammeId, true);
    assertGammeEditable(gamme.statut);

    const currentRes = await client.query<{ gamme_id: string; phase: number | null; updated_at: string }>(
      `SELECT gamme_id::text AS gamme_id, phase, updated_at::text AS updated_at
         FROM public.pieces_techniques_operations WHERE id = $1 FOR UPDATE`,
      [operationId]
    );
    const current = currentRes.rows[0];
    if (!current) throw new HttpError(404, "NOT_FOUND", "Opération introuvable");
    if (current.gamme_id !== gammeId) {
      throw new HttpError(409, "OPERATION_GAMME_MISMATCH", "Cette opération n'appartient pas à la gamme indiquée.");
    }
    assertOptimisticVersion({
      expectedUpdatedAt,
      currentUpdatedAt: current.updated_at,
      label: "l'opération",
    });

    // `gamme_operation_finitions` est en ON DELETE CASCADE : supprimer
    // l'opération effacerait SILENCIEUSEMENT une exigence de sous-traitance
    // déjà configurée. On refuse et on demande un retrait explicite.
    const finition = await client.query(
      `SELECT 1 FROM public.gamme_operation_finitions WHERE gamme_operation_id = $1`,
      [operationId]
    );
    if ((finition.rowCount ?? 0) > 0) {
      throw new HttpError(
        409,
        "OPERATION_HAS_FINITION",
        "Cette opération porte une finition : retirez la finition avant de supprimer l'opération."
      );
    }

    // Les OF lancés référencent l'opération d'origine (ON DELETE SET NULL) :
    // supprimer romprait la traçabilité d'un OF réel.
    const usedByOf = await client.query(
      `SELECT COUNT(*)::int AS n FROM public.of_operations WHERE source_piece_operation_id = $1`,
      [operationId]
    );
    if ((usedByOf.rows[0]?.n ?? 0) > 0) {
      throw new HttpError(
        409,
        "OPERATION_USED_BY_OF",
        "Cette opération est la source d'au moins un ordre de fabrication : elle ne peut plus être supprimée."
      );
    }

    await requireUnlinkedOperation(client, operationId);
    const rows = await lockOperationOrder(client, gammeId);
    if (renumber) checkPhaseSnapshot(rows, renumber);

    await client.query("DELETE FROM public.pieces_techniques_operations WHERE id = $1", [operationId]);
    const remaining = rows.filter(row => row.id !== operationId);
    // Un ancien client qui ne présente pas le nouveau plan de phases ne doit pas les modifier.
    const phaseChanges = await writeOperationOrder(client, gammeId, remaining.map(row => row.id), remaining, audit, Boolean(renumber));

    await insertAudit(client, audit, "gammes.operations.delete", "gamme_operation", operationId, {
      gamme_id: gammeId,
      phase: current.phase,
      phase_changes: phaseChanges,
    });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Réordonne toute la gamme. La confirmation explicite permet d'aligner les
 * numéros de phase, après contrôle des versions présentées à l'utilisateur.
 */
export async function repoReorderGammeOperations(
  gammeId: string,
  order: string[],
  audit: AuditContext,
  renumber?: ReorderOperationsBodyDTO["renumber"],
): Promise<GammeOperationDTO[]> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const gamme = await loadGammeContext(client, gammeId, true);
    assertGammeEditable(gamme.statut);

    const rows = await lockOperationOrder(client, gammeId);
    const known = new Set(rows.map((row) => row.id));
    const received = new Set(order);
    if (received.size !== order.length) {
      throw new HttpError(422, "REORDER_DUPLICATE", "La liste de réordonnancement contient un doublon.");
    }
    if (known.size !== received.size || [...received].some((id) => !known.has(id))) {
      throw new HttpError(
        422,
        "REORDER_INCOMPLETE",
        "Le réordonnancement doit porter sur toutes les opérations de la gamme, et sur elles seules."
      );
    }

    if (renumber) checkPhaseSnapshot(rows, renumber);
    const phaseChanges = await writeOperationOrder(client, gammeId, order, rows, audit, Boolean(renumber));
    await insertAudit(client, audit, "gammes.operations.reorder", "gamme", gammeId, {
      count: order.length, ...(renumber && { phase_changes: phaseChanges }),
    });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return repoListGammeOperations(gammeId);
}

/* -------------------------------------------------------------------------- */
/* Publication                                                                */
/* -------------------------------------------------------------------------- */

export type PublicationReadiness = {
  publiable: boolean;
  blockers: ReturnType<typeof collectGammePublicationBlockers>;
};

export async function repoGammePublicationReadiness(gammeId: string): Promise<PublicationReadiness> {
  const gamme = await db.query(`SELECT 1 FROM public.gammes WHERE id = $1`, [gammeId]);
  if (gamme.rowCount === 0) throw new HttpError(404, "NOT_FOUND", "Gamme introuvable");
  const operations = await db.query(
    `SELECT id::text AS id, phase, designation, machine_family_code, numero_programme,
            type_operation, conversion_input_qty IS NOT NULL AS has_physical_conversion
       FROM public.pieces_techniques_operations WHERE gamme_id = $1 ORDER BY ordre NULLS LAST, phase`,
    [gammeId]
  );
  const families = await loadFamilyMap(db);
  const blockers = collectGammePublicationBlockers(
    operations.rows.map((row) => ({
      id: String(row.id),
      phase: row.phase === null ? null : Number(row.phase),
      designation: (row.designation as string | null) ?? null,
      machine_family_code: (row.machine_family_code as string | null) ?? null,
      numero_programme: (row.numero_programme as string | null) ?? null,
      type_operation: row.type_operation,
      has_physical_conversion: row.has_physical_conversion,
    })),
    families
  );
  return { publiable: blockers.length === 0, blockers };
}

/**
 * Publie la gamme : elle devient `APPLICABLE` et courante pour son indice. La
 * garde de publication est rejouée DANS la transaction, sur les lignes
 * verrouillées : un aperçu « publiable » ne vaut pas autorisation.
 */
export async function readGammePublicationBlockersTx(tx: Pick<PoolClient, "query">, gammeId: string) {
  const operations = await tx.query(`SELECT id::text,phase,designation,machine_family_code,numero_programme,
    type_operation,conversion_input_qty IS NOT NULL AS has_physical_conversion
    FROM public.pieces_techniques_operations WHERE gamme_id=$1`, [gammeId]);
  return collectGammePublicationBlockers(operations.rows.map(row => ({
    id: String(row.id), phase: row.phase == null ? null : Number(row.phase), designation: row.designation,
    machine_family_code: row.machine_family_code, numero_programme: row.numero_programme,
    type_operation: row.type_operation, has_physical_conversion: row.has_physical_conversion,
  })), await loadFamilyMap(tx));
}

export async function publishGammeTx(
  client: PoolClient, gammeId: string, expectedUpdatedAt: string | null | undefined, audit: AuditContext,
  applyToExistingOf?: boolean,
): Promise<{ id: string; statut: string; is_current: boolean; updated_at: string }> {
    if (applyToExistingOf !== undefined) {
      await client.query(`SELECT v.id FROM public.piece_technique_versions v
        JOIN public.gammes g ON g.piece_technique_version_id=v.id WHERE g.id=$1 FOR UPDATE OF v`, [gammeId]);
    }
    const gamme = await loadGammeContext(client, gammeId, true);
    assertGammeEditable(gamme.statut);
    assertOptimisticVersion({
      expectedUpdatedAt,
      currentUpdatedAt: gamme.updated_at,
      label: "la gamme",
    });
    if (applyToExistingOf !== undefined && gamme.source_gamme_id) {
      const current = await client.query<{ id: string }>(
        "SELECT id::text FROM public.gammes WHERE piece_technique_version_id=$1 AND is_current",
        [gamme.piece_technique_version_id],
      );
      if (current.rows[0]?.id !== gamme.source_gamme_id) {
        throw new HttpError(409, "GAMME_CHANGED", "La gamme courante a changé. Reprenez vos modifications à partir de la gamme courante.");
      }
    }

    const operations = await client.query(
      `SELECT id::text AS id, phase, designation, machine_family_code, numero_programme,
              type_operation, conversion_input_qty IS NOT NULL AS has_physical_conversion
         FROM public.pieces_techniques_operations WHERE gamme_id = $1 FOR UPDATE`,
      [gammeId]
    );
    const families = await loadFamilyMap(client);
    assertGammePublishable(
      operations.rows.map((row) => ({
        id: String(row.id),
        phase: row.phase === null ? null : Number(row.phase),
        designation: (row.designation as string | null) ?? null,
        machine_family_code: (row.machine_family_code as string | null) ?? null,
        numero_programme: (row.numero_programme as string | null) ?? null,
        type_operation: row.type_operation,
        has_physical_conversion: row.has_physical_conversion,
      })),
      families
    );

    let affectedOfs = 0;
    if (applyToExistingOf !== undefined) {
      const result = await client.query(`
        WITH previous AS (
          SELECT id FROM public.gammes
          WHERE piece_technique_version_id=$1::uuid AND is_current AND id<>$2::uuid
        )
        UPDATE public.ordres_fabrication o
        SET technical_preparation=CASE WHEN $3::boolean THEN o.technical_preparation - 'selected_gamme_id'
          ELSE COALESCE(o.technical_preparation,'{}'::jsonb)
            || jsonb_build_object('selected_gamme_id',(SELECT id::text FROM previous)) END,
          updated_at=clock_timestamp(),updated_by=$4
        FROM public.piece_technique_versions v
        WHERE v.id=$1::uuid AND v.piece_technique_id=o.piece_technique_id
          AND o.statut='BROUILLON' AND o.technical_snapshot_sha256 IS NULL
          AND COALESCE(o.technical_readiness,'')<>'VALIDATED'
          AND COALESCE(NULLIF(o.technical_preparation->>'selected_version_id','')::uuid,
            NULLIF(o.technical_preparation->>'selected_draft_version_id','')::uuid,
            o.piece_technique_version_id,
            (SELECT fallback.id FROM public.piece_technique_versions fallback
             WHERE fallback.piece_technique_id=o.piece_technique_id AND fallback.statut<>'OBSOLETE'
             ORDER BY fallback.is_current DESC,fallback.created_at DESC,fallback.id LIMIT 1))=$1::uuid
          AND EXISTS(SELECT 1 FROM previous)
          AND ($3::boolean OR o.technical_preparation->>'selected_gamme_id' IS NULL)
      `, [gamme.piece_technique_version_id, gammeId, applyToExistingOf, audit.user_id]);
      affectedOfs = result.rowCount ?? 0;
    }

    await client.query(
      `UPDATE public.gammes SET is_current = false
        WHERE piece_technique_version_id = $1 AND is_current = true AND id <> $2`,
      [gamme.piece_technique_version_id, gammeId]
    );
    const res = await client.query<{ id: string; statut: string; is_current: boolean; updated_at: string }>(
      `UPDATE public.gammes
          SET statut = 'APPLICABLE', is_current = true, updated_at = now(), updated_by = $2
        WHERE id = $1
      RETURNING id::text AS id, statut, is_current, updated_at::text AS updated_at`,
      [gammeId, audit.user_id]
    );
    await insertAudit(client, audit, "gammes.publish", "gamme", gammeId, {
      operations: operations.rowCount ?? 0,
      apply_to_existing_of: applyToExistingOf,
      affected_ofs: affectedOfs,
    });
    return res.rows[0];
}

export async function repoPublishGamme(
  gammeId: string, expectedUpdatedAt: string | null | undefined, audit: AuditContext, applyToExistingOf?: boolean
): Promise<{ id: string; statut: string; is_current: boolean; updated_at: string }> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await publishGammeTx(client, gammeId, expectedUpdatedAt, audit, applyToExistingOf);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if ((error as { code?: string })?.code === "40P01") {
      throw new HttpError(409, "OF_PREPARATION_CONCURRENT", "Un OF est en cours de modification. Réessayez d’enregistrer la gamme.");
    }
    throw error;
  }
  finally { client.release(); }
}
