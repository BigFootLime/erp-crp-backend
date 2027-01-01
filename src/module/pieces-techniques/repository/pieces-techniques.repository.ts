import { purchaseMaterialBasisSql } from "./purchase-material-basis.sql";
import { syncOperationFinishTitleTx } from "../../surface-finish/repository/surface-finish-purchase-link.repository";
// src/module/pieces-techniques/repository/pieces-techniques.repository.ts
import type { PoolClient } from "pg";
import { currentDossierTotalsSql } from "./dossier-totals.sql";
import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import db from "../../../config/database";
import { ensureDocumentStoragePath } from "../../../utils/cerpStorage";
import { HttpError } from "../../../utils/httpError";
import { allocateCrpPlanReference, crpPieceBusinessCode, generatePieceTechniqueBusinessCode } from "../../../shared/codes/code-generator.service";
import { queueCreationPdfArchive } from "../../../shared/authoritative-documents/authoritative-document.service";
import { buildTechnicalPieceCreationSnapshotInput } from "../../../shared/authoritative-documents/technical-piece-creation-snapshot";
import { transferSecureUploadToDestination } from "../../../shared/uploads/secure-upload";
import { classifyUploadReconciliation, withUploadTransaction } from "../../../shared/uploads/upload-transaction";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import { syncFabricatedArticleTechnicalClientTx } from "../../stock/repository/article-commercial.repository";
import { applicableBomScopeSql } from './bom-version-scope.sql';
import { assertPrecutPurchaseTx } from "./precut-purchase.repository";
import { linkPurchaseOperationTx, lockPurchasePreparationOfTx } from "./purchase-operation-link.repository";
import type { CreateAuditLogBodyDTO } from "../../audit-logs/validators/audit-logs.validators";
import type {
  Achat,
  TypeAchat,
  AffairePieceTechniqueLink,
  BomLine,
  FabricationTreeNode,
  FabricationTreeResponse,
  Operation,
  Paginated,
  PieceTechnique,
  PieceTechniqueAffaireLink,
  PieceTechniqueDocument,
  PieceTechniqueHistoryEntry,
  PieceTechniqueListItem,
  PieceTechniqueStatut,
} from "../types/pieces-techniques.types";
import type {
  AddAchatBodyDTO,
  AddBomLineBodyDTO,
  AddOperationBodyDTO,
  CreatePieceTechniqueBodyDTO,
  ListPiecesTechniquesQueryDTO,
  PurchasePreparationOf,
  UpdateAchatBodyDTO,
  UpdateBomLineBodyDTO,
  UpdateOperationBodyDTO,
  UpdatePieceTechniqueBodyDTO,
} from "../validators/pieces-techniques.validators";

export type AuditContext = {
  user_id: number;
  ip: string | null;
  user_agent: string | null;
  device_type: string | null;
  os: string | null;
  browser: string | null;
  path: string | null;
  page_key: string | null;
  client_session_id: string | null;
};

type UploadedDocument = Express.Multer.File;

function safeDocExtension(originalName: string): string {
  const extCandidate = path.extname(originalName).toLowerCase();
  const safeExt = /^\.[a-z0-9]+$/.test(extCandidate) && extCandidate.length <= 10 ? extCandidate : "";
  return safeExt;
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join(path.posix.sep);
}

async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function insertAuditLog(tx: Pick<PoolClient, "query">, audit: AuditContext, entry: {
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

function isPgUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "23505";
}

function mapCoreRow(row: PieceTechniqueCoreRow): PieceTechnique {
  return {
    id: row.id,
    article_id: row.article_id,
    root_piece_technique_id: row.root_piece_technique_id,
    parent_piece_technique_id: row.parent_piece_technique_id,
    version_number: row.version_number,
    created_at: row.created_at,
    updated_at: row.updated_at,
    client_id: row.client_id,
    commercial_scope: row.commercial_scope ?? (row.client_id ? "CLIENTS" : null),
    plan_reference: row.plan_reference ?? null,
    created_by: row.created_by,
    updated_by: row.updated_by,
    creator_name: row.creator_name,
    editor_name: row.editor_name,
    famille_id: row.famille_id,
    name_piece: row.name_piece,
    code_piece: row.code_piece,
    designation: row.designation,
    designation_2: row.designation_2,
    designation_t1: row.designation_t1,
    designation_t2: row.designation_t2,
    prix_unitaire: row.prix_unitaire,
    statut: row.statut,
    en_fabrication: (row.en_fabrication ?? 0) === 1,
    cycle: row.cycle,
    cycle_fabrication: row.cycle_fabrication,
    code_client: row.code_client,
    client_name: row.client_name,
    ensemble: row.ensemble,
    quality_levels: Array.isArray(row.quality_levels) ? row.quality_levels : [],
    piece_critique: row.piece_critique === true,
    bom: [],
    operations: [],
    achats: [],
  };
}

type PieceTechniqueCoreRow = {
  id: string;
  article_id: string | null;
  root_piece_technique_id: string;
  parent_piece_technique_id: string | null;
  version_number: number;
  created_at: string;
  updated_at: string;
  client_id: string | null;
  commercial_scope?: "CLIENTS" | "CRP" | null;
  plan_reference?: string | null;
  created_by: number | null;
  updated_by: number | null;
  creator_name?: string | null;
  editor_name?: string | null;
  famille_id: string | null;
  name_piece: string;
  code_piece: string;
  designation: string;
  designation_2: string | null;
  designation_t1: string | null;
  designation_t2: string | null;
  prix_unitaire: number;
  statut: PieceTechniqueStatut;
  en_fabrication: number;
  cycle: number | null;
  cycle_fabrication: number | null;
  code_client: string | null;
  client_name: string | null;
  ensemble: boolean;
  quality_levels: string[];
  piece_critique: boolean;
};

function includesSetForCreate(): Set<string> {
  return new Set(["nomenclature", "operations", "achats", "history"]);
}

/* -------------------------------------------------------------------------------------- */
/* #146 — Prédicats de complétude, partagés par la liste, les filtres et la synthèse.       */
/*                                                                                          */
/* Ces expressions SQL sont la SOURCE UNIQUE de « ce qui manque au dossier ». Elles sont     */
/* de niveau LISTE : présence d'une version applicable, d'une gamme applicable, d'une         */
/* nomenclature, d'un article, de documents. Ce n'est PAS le verdict de préparation de       */
/* `dossier-readiness`, qui exige l'arborescence complète et les lignes d'achat — on ne le    */
/* duplique pas, on ne prétend pas le remplacer.                                             */
/* -------------------------------------------------------------------------------------- */

const HAS_APPLICABLE_VERSION_SQL = `EXISTS (
  SELECT 1 FROM public.piece_technique_versions v
  WHERE v.piece_technique_id = p.id AND v.statut = 'APPLICABLE'
)`;

const HAS_GAMME_SQL = `EXISTS (
  SELECT 1
  FROM public.piece_technique_versions v
  JOIN public.gammes g ON g.piece_technique_version_id = v.id
  WHERE v.piece_technique_id = p.id
    AND v.statut = 'APPLICABLE'
    AND g.statut = 'APPLICABLE'
    AND g.is_current
)`;

const HAS_NOMENCLATURE_SQL = `EXISTS (
  SELECT 1 FROM public.pieces_techniques_nomenclature n WHERE n.parent_piece_technique_id = p.id
)`;

const HAS_ACHATS_SQL = `EXISTS (
  SELECT 1 FROM public.pieces_techniques_achats a WHERE a.piece_technique_id = p.id
)`;

const HAS_ARTICLE_SQL = `(p.article_id IS NOT NULL)`;

const HAS_DOCUMENTS_SQL = `EXISTS (
  SELECT 1 FROM public.pieces_techniques_documents d
  WHERE d.piece_technique_id = p.id AND d.removed_at IS NULL
)`;

/**
 * Un dossier est « à compléter » dès qu'il lui manque l'un des quatre éléments dont
 * l'absence empêche concrètement de lancer la fabrication : version et gamme applicables,
 * structure (nomenclature ou achats) et article lié.
 */
const TO_COMPLETE_SQL = `(
  NOT ${HAS_APPLICABLE_VERSION_SQL}
  OR NOT ${HAS_GAMME_SQL}
  OR NOT (${HAS_NOMENCLATURE_SQL} OR ${HAS_ACHATS_SQL})
  OR NOT ${HAS_ARTICLE_SQL}
)`;

function buildListWhere(filters: ListPiecesTechniquesQueryDTO) {
  const where: string[] = [];
  const values: unknown[] = [];
  const push = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };

  // Soft-delete filter (keep list stable and audit-friendly).
  where.push(`p.deleted_at IS NULL`);

  if (filters.q && filters.q.trim().length > 0) {
    const q = `%${filters.q.trim()}%`;
    const p = push(q);
    const normalized = `%${filters.q.trim().replace(/[^A-Za-z0-9]+/g, "").toUpperCase()}%`;
    const pn = push(normalized);
    // #146 — La recherche couvre désormais les champs réellement utilisés au poste
    // méthodes : désignation secondaire, client, référence de plan, indice et famille.
    // Retrouver une pièce par son plan est le geste le plus fréquent ; il n'était pas servi.
    where.push(`(
      p.code_piece ILIKE ${p}
      OR EXISTS(SELECT 1 FROM public.plan_code_history h WHERE h.kind='piece' AND h.owner_id=p.id AND h.code ILIKE ${p})
      OR p.designation ILIKE ${p}
      OR p.designation_2 ILIKE ${p}
      OR p.designation_t1 ILIKE ${p}
      OR p.designation_t2 ILIKE ${p}
      OR p.name_piece ILIKE ${p}
      OR p.client_name ILIKE ${p}
      OR p.code_client ILIKE ${p}
      OR EXISTS (
        SELECT 1 FROM public.pieces_families pf
        WHERE pf.id = p.famille_id AND (pf.code ILIKE ${p} OR pf.designation ILIKE ${p})
      )
      OR EXISTS (
        SELECT 1 FROM public.piece_technique_versions pv
        WHERE pv.piece_technique_id = p.id
          AND (
            pv.code_metier ILIKE ${p}
            OR pv.code_metier_normalise ILIKE ${pn}
            OR pv.plan_reference ILIKE ${p}
            OR pv.indice ILIKE ${p}
            OR pv.indice_externe_original ILIKE ${p}
          )
      )
    )`);
  }
  if (filters.client_id) where.push(`p.client_id = ${push(filters.client_id)}`);
  if (filters.famille_id) where.push(`p.famille_id = ${push(filters.famille_id)}::uuid`);
  if (filters.statut) where.push(`p.statut = ${push(filters.statut)}`);
  if (filters.piece_critique !== undefined) {
    where.push(`p.piece_critique = ${push(filters.piece_critique)}`);
  }

  // --- Filtres de complétude (#146). `undefined` = pas de filtre. ---
  const presence = (value: boolean | undefined, sql: string) => {
    if (value === undefined) return;
    where.push(value ? sql : `NOT ${sql}`);
  };
  presence(filters.has_applicable_version, HAS_APPLICABLE_VERSION_SQL);
  presence(filters.has_gamme, HAS_GAMME_SQL);
  presence(filters.has_nomenclature, `(${HAS_NOMENCLATURE_SQL} OR ${HAS_ACHATS_SQL})`);
  presence(filters.has_article, HAS_ARTICLE_SQL);
  presence(filters.has_documents, HAS_DOCUMENTS_SQL);
  if (filters.ensemble !== undefined) {
    where.push(filters.ensemble ? `p.ensemble` : `NOT p.ensemble`);
  }
  if (filters.updated_within_days !== undefined) {
    where.push(`p.updated_at >= now() - (${push(filters.updated_within_days)}::int * INTERVAL '1 day')`);
  }

  // --- Segment : raccourci nommé vers une combinaison de filtres serveur (#280). ---
  switch (filters.segment) {
    case "to_complete":
      where.push(TO_COMPLETE_SQL);
      break;
    case "no_applicable_version":
      where.push(`NOT ${HAS_APPLICABLE_VERSION_SQL}`);
      break;
    case "no_gamme":
      where.push(`NOT ${HAS_GAMME_SQL}`);
      break;
    case "no_nomenclature":
      where.push(`NOT (${HAS_NOMENCLATURE_SQL} OR ${HAS_ACHATS_SQL})`);
      break;
    case "no_article":
      where.push(`NOT ${HAS_ARTICLE_SQL}`);
      break;
    case "ensembles":
      where.push(`p.ensemble`);
      break;
    case "recent":
      where.push(`p.updated_at >= now() - INTERVAL '30 days'`);
      break;
    case "all":
    default:
      break;
  }

  return {
    whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "",
    values,
  };
}

function sortColumn(sortBy: ListPiecesTechniquesQueryDTO["sortBy"]) {
  switch (sortBy) {
    case "created_at":
      return "p.created_at";
    case "code_piece":
      return "p.code_piece";
    case "designation":
      return "p.designation";
    case "prix_unitaire":
      return "p.prix_unitaire";
    case "statut":
      return "p.statut";
    case "plan_reference":
      return "current_version.plan_reference";
    case "indice":
      return "current_version.indice";
    case "code_client":
      return "COALESCE(NULLIF(btrim(c.client_code), ''), NULLIF(btrim(p.code_client), ''))";
    case "piece_critique":
      return "p.piece_critique";
    case "updated_at":
    default:
      return "p.updated_at";
  }
}

function sortDirection(sortDir: ListPiecesTechniquesQueryDTO["sortDir"]) {
  return sortDir === "asc" ? "ASC" : "DESC";
}

export async function repoListPieceTechniques(filters: ListPiecesTechniquesQueryDTO): Promise<Paginated<PieceTechniqueListItem>> {
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 20;
  const offset = (page - 1) * pageSize;

  const { whereSql, values } = buildListWhere(filters);
  const orderBy = sortColumn(filters.sortBy);
  const orderDir = sortDirection(filters.sortDir);

  const countSql = `
    SELECT COUNT(*)::int AS total
    FROM pieces_techniques p
    ${whereSql}
  `;
  const countRes = await db.query<{ total: number }>(countSql, values);
  const total = countRes.rows[0]?.total ?? 0;

  const dataSql = `
    SELECT
      p.id::text AS id,
      p.article_id::text AS article_id,
      p.root_piece_technique_id::text AS root_piece_technique_id,
      p.parent_piece_technique_id::text AS parent_piece_technique_id,
      p.version_number::int AS version_number,
      COALESCE(current_version.code_metier, p.code_piece) AS code_piece,
      p.designation,
      p.designation_2,
      p.client_id,
      COALESCE(p.commercial_scope, CASE WHEN p.client_id IS NOT NULL THEN 'CLIENTS' END) AS commercial_scope,
      COALESCE(NULLIF(btrim(c.client_code), ''), NULLIF(btrim(p.code_client), '')) AS code_client,
      p.client_name,
      p.famille_id::text AS famille_id,
      f.code AS famille_code,
      f.designation AS famille_designation,
      p.statut::text AS statut,
      COALESCE(p.en_fabrication::int = 1, false) AS en_fabrication,
      p.prix_unitaire::float8 AS prix_unitaire,
      p.ensemble,
      COALESCE(p.quality_levels, ARRAY[]::text[]) AS quality_levels,
      COALESCE(p.piece_critique, false) AS piece_critique,
      p.created_at::text AS created_at,
      p.updated_at::text AS updated_at,
      COALESCE(nb.bom_count, 0)::int AS bom_count,
      COALESCE(no.operations_count, 0)::int AS operations_count,
      COALESCE(na.achats_count, 0)::int AS achats_count,
      COALESCE(no.cout_mo_total, 0)::float8 AS cout_mo_total,
      COALESCE(na.achats_total_ht, 0)::float8 AS achats_total_ht,
      -- #146 — Complétude de niveau liste. Additif : aucun champ existant n'est touché.
      current_version.indice AS applicable_indice, current_version.plan_version AS applicable_plan_version, current_version.sans_version AS applicable_sans_version,
      COALESCE(current_version.sans_indice, false) AS applicable_sans_indice,
      current_version.plan_reference AS applicable_plan_reference,
      current_version.indice AS indice,
      COALESCE(p.crp_plan_reference, current_version.plan_reference) AS plan_reference,
      COALESCE(NULLIF(btrim(c.client_code), ''), NULLIF(btrim(p.code_client), '')) AS client_code,
      current_version.date_effet::text AS applicable_date_effet,
      current_version.version_interne::int AS applicable_version_interne,
      ${HAS_APPLICABLE_VERSION_SQL} AS has_applicable_version,
      ${HAS_GAMME_SQL} AS has_gamme,
      (${HAS_NOMENCLATURE_SQL} OR ${HAS_ACHATS_SQL}) AS has_structure,
      ${HAS_ARTICLE_SQL} AS has_article,
      ${HAS_DOCUMENTS_SQL} AS has_documents,
      ${TO_COMPLETE_SQL} AS to_complete
    FROM pieces_techniques p
    LEFT JOIN clients c ON c.client_id = p.client_id
    LEFT JOIN pieces_families f ON f.id = p.famille_id
    LEFT JOIN LATERAL (
      -- #146 : la version applicable porte aussi l'indice et la référence de plan, deux
      -- informations que le préparateur cherchait jusqu'ici en ouvrant chaque fiche.
      SELECT
        v.id, v.plan_version, v.sans_version,
        v.code_metier,
        COALESCE(NULLIF(btrim(v.indice_externe_original), ''), NULLIF(btrim(v.indice), '')) AS indice,
        (v.indice = 'NA' AND v.indice_externe_original IS NULL) AS sans_indice,
        v.plan_reference,
        v.date_effet,
        v.version_interne
      FROM public.piece_technique_versions v
      WHERE v.piece_technique_id = p.id
        AND v.statut <> 'OBSOLETE'
      ORDER BY
        CASE WHEN v.statut = 'APPLICABLE' THEN 0 ELSE 1 END,
        v.created_at DESC,
        v.id DESC
      LIMIT 1
    ) current_version ON true
    LEFT JOIN (
      SELECT parent_piece_technique_id, COUNT(*)::int AS bom_count
      FROM pieces_techniques_nomenclature
      GROUP BY parent_piece_technique_id
    ) nb ON nb.parent_piece_technique_id = p.id
    ${currentDossierTotalsSql("p.id", "current_version.id")}
    ${whereSql}
    ORDER BY ${orderBy} ${orderDir}
    LIMIT $${values.length + 1}
    OFFSET $${values.length + 2}
  `;

  type Row = Omit<PieceTechniqueListItem, "en_fabrication"> & {
    en_fabrication: boolean;
    statut: PieceTechniqueStatut;
  };
  const dataRes = await db.query<Row>(dataSql, [...values, pageSize, offset]);
  return { items: dataRes.rows, total };
}

/* -------------------------------------------------------------------------------------- */
/* #146 — Agrégat de synthèse de la landing.                                                */
/*                                                                                          */
/* La landing calculait ses indicateurs sur les 20 lignes affichées : trois cartes sur       */
/* quatre changeaient de valeur en tournant la page. Cet agrégat porte sur EXACTEMENT le     */
/* même périmètre que la liste — même `WHERE`, mêmes paramètres — donc son total est, par    */
/* construction, celui de la liste.                                                          */
/* -------------------------------------------------------------------------------------- */

export type PieceTechniqueSummary = {
  as_of: string;
  total: number;
  by_statut: Array<{ statut: string; count: number }>;
  ensembles: number;
  pieces: number;
  to_complete: number;
  without_applicable_version: number;
  without_gamme: number;
  without_structure: number;
  without_article: number;
  without_documents: number;
  updated_last_30_days: number;
  filters_applied: Record<string, unknown>;
  coverage: { total_rows: number; source_empty: boolean };
};

export async function repoPieceTechniquesSummary(
  filters: ListPiecesTechniquesQueryDTO
): Promise<PieceTechniqueSummary> {
  const { whereSql, values } = buildListWhere(filters);

  const summarySql = `
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE p.ensemble)::int AS ensembles,
      COUNT(*) FILTER (WHERE NOT p.ensemble)::int AS pieces,
      COUNT(*) FILTER (WHERE ${TO_COMPLETE_SQL})::int AS to_complete,
      COUNT(*) FILTER (WHERE NOT ${HAS_APPLICABLE_VERSION_SQL})::int AS without_applicable_version,
      COUNT(*) FILTER (WHERE NOT ${HAS_GAMME_SQL})::int AS without_gamme,
      COUNT(*) FILTER (WHERE NOT (${HAS_NOMENCLATURE_SQL} OR ${HAS_ACHATS_SQL}))::int AS without_structure,
      COUNT(*) FILTER (WHERE NOT ${HAS_ARTICLE_SQL})::int AS without_article,
      COUNT(*) FILTER (WHERE NOT ${HAS_DOCUMENTS_SQL})::int AS without_documents,
      COUNT(*) FILTER (WHERE p.updated_at >= now() - INTERVAL '30 days')::int AS updated_last_30_days
    FROM pieces_techniques p
    ${whereSql}
  `;

  const statusSql = `
    SELECT p.statut::text AS statut, COUNT(*)::int AS count
    FROM pieces_techniques p
    ${whereSql}
    GROUP BY p.statut
    ORDER BY p.statut
  `;

  // Couverture : une base sans aucune pièce n'est pas « tout est complet », c'est une base
  // vide. Le compte total du module, hors filtres, tranche la question.
  const coverageSql = `SELECT COUNT(*)::int AS total_rows FROM pieces_techniques p WHERE p.deleted_at IS NULL`;

  const [summaryRes, statusRes, coverageRes] = await Promise.all([
    db.query<Record<string, number>>(summarySql, values),
    db.query<{ statut: string; count: number }>(statusSql, values),
    db.query<{ total_rows: number }>(coverageSql),
  ]);

  const row = summaryRes.rows[0] ?? {};
  const int = (value: unknown) => (typeof value === "number" ? value : Number(value ?? 0) || 0);
  const totalRows = int(coverageRes.rows[0]?.total_rows);

  const filtersApplied: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filters)) {
    if (["page", "pageSize", "sortBy", "sortDir"].includes(key)) continue;
    if (value === undefined || value === null || value === "") continue;
    filtersApplied[key] = value;
  }

  return {
    as_of: new Date().toISOString(),
    total: int(row.total),
    by_statut: statusRes.rows.map((r) => ({ statut: String(r.statut), count: int(r.count) })),
    ensembles: int(row.ensembles),
    pieces: int(row.pieces),
    to_complete: int(row.to_complete),
    without_applicable_version: int(row.without_applicable_version),
    without_gamme: int(row.without_gamme),
    without_structure: int(row.without_structure),
    without_article: int(row.without_article),
    without_documents: int(row.without_documents),
    updated_last_30_days: int(row.updated_last_30_days),
    filters_applied: filtersApplied,
    coverage: { total_rows: totalRows, source_empty: totalRows === 0 },
  };
}

export async function repoGetPieceTechnique(id: string, includes: Set<string>, includeWorkshopLinks = false): Promise<PieceTechnique | null> {
  const coreSql = `
    SELECT
      p.id::text AS id,
      p.article_id::text AS article_id,
      p.root_piece_technique_id::text AS root_piece_technique_id,
      p.parent_piece_technique_id::text AS parent_piece_technique_id,
      p.version_number::int AS version_number,
      p.created_at::text AS created_at,
      p.updated_at::text AS updated_at,
      p.client_id,
      p.commercial_scope,
      COALESCE(p.crp_plan_reference, (
        SELECT v.plan_reference
        FROM public.piece_technique_versions v
        WHERE v.piece_technique_id = p.id AND v.statut <> 'OBSOLETE'
        ORDER BY CASE WHEN v.statut = 'APPLICABLE' THEN 0 ELSE 1 END,
                 v.created_at DESC, v.id DESC
        LIMIT 1
      )) AS plan_reference,
      p.created_by,
      p.updated_by,
      (SELECT username FROM public.users WHERE id=p.created_by) AS creator_name,
      (SELECT username FROM public.users WHERE id=p.updated_by) AS editor_name,
      p.famille_id::text AS famille_id,
      p.name_piece,
      p.code_piece,
      p.designation,
      p.designation_2,
      p.designation_t1,
      p.designation_t2,
      p.prix_unitaire::float8 AS prix_unitaire,
      p.statut::text AS statut,
      p.en_fabrication::int AS en_fabrication,
      p.cycle,
      p.cycle_fabrication,
      COALESCE(NULLIF(btrim(c.client_code), ''), NULLIF(btrim(p.code_client), '')) AS code_client,
      COALESCE(NULLIF(btrim(c.company_name), ''), NULLIF(btrim(p.client_name), '')) AS client_name,
      p.ensemble,
      COALESCE(p.quality_levels, ARRAY[]::text[]) AS quality_levels,
      COALESCE(p.piece_critique, false) AS piece_critique
    FROM pieces_techniques p
    LEFT JOIN clients c ON c.client_id = p.client_id
    WHERE p.id = $1::uuid
      AND p.deleted_at IS NULL
  `;
  const coreRes = await db.query<PieceTechniqueCoreRow>(coreSql, [id]);
  const core = coreRes.rows[0];
  if (!core) return null;

  const out = mapCoreRow(core);

  if (includes.has("nomenclature")) out.bom = await repoListBomLines(id);
  if (includes.has("operations")) out.operations = await repoListOperations(id);
  if (includes.has("achats")) out.achats = await repoListAchats(id);
  if (includes.has("history")) out.history = await repoListHistory(id);
  if (includes.has("documents")) out.documents = (await repoListPieceTechniqueDocuments(id)) ?? [];
  if (includes.has("affaires")) out.affaires = (await repoListPieceTechniqueAffaires(id, includeWorkshopLinks)) ?? [];

  return out;
}

type PieceTechniqueAffaireLinkRow = {
  via_of: boolean;
  of_numbers: string[];
  affaire_id: string;
  piece_technique_id: string;
  role: string;
  created_at: string;
  created_by: number | null;
  affaire_reference: string;
  affaire_client_id: string | null;
  affaire_statut: string;
};

function toFiniteNumber(value: string, label: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for ${label}`);
  return n;
}

function mapAffaireLinkRow(r: PieceTechniqueAffaireLinkRow): PieceTechniqueAffaireLink {
  return {
    affaire_id: toFiniteNumber(r.affaire_id, "affaire_id"),
    piece_technique_id: r.piece_technique_id,
    role: r.role,
    created_at: r.created_at,
    created_by: r.created_by,
    via_of: r.via_of,
    of_numbers: r.of_numbers,
    affaire_reference: r.affaire_reference,
    affaire_client_id: r.affaire_client_id ?? "",
    affaire_statut: r.affaire_statut,
  };
}

export async function repoListPieceTechniqueAffaires(pieceTechniqueId: string, includeWorkshopLinks = false): Promise<PieceTechniqueAffaireLink[] | null> {
  const exists = await db.query<{ ok: number }>(
    "SELECT 1::int AS ok FROM pieces_techniques WHERE id = $1::uuid AND deleted_at IS NULL",
    [pieceTechniqueId]
  );
  if (!exists.rows[0]?.ok) return null;

  const res = await db.query<PieceTechniqueAffaireLinkRow>(
    `
      WITH direct_links AS (
        SELECT affaire_id, role, created_at, created_by
        FROM affaire_pieces_techniques
        WHERE piece_technique_id = $1::uuid
      ), work_orders AS (
        SELECT affaire_id, min(created_at) AS linked_at, array_agg(numero::text ORDER BY numero, id) AS of_numbers
        FROM ordres_fabrication
        WHERE $2::boolean AND piece_technique_id = $1::uuid AND affaire_id IS NOT NULL
        GROUP BY affaire_id
      )
      SELECT
        a.id::text AS affaire_id,
        $1::uuid::text AS piece_technique_id,
        COALESCE(apt.role::text, 'LINKED') AS role,
        apt.affaire_id IS NULL AS via_of,
        COALESCE(wo.of_numbers, ARRAY[]::text[]) AS of_numbers,
        COALESCE(apt.created_at, wo.linked_at)::text AS created_at,
        apt.created_by,
        a.reference AS affaire_reference,
        a.client_id AS affaire_client_id,
        a.statut AS affaire_statut
      FROM direct_links apt
      FULL JOIN work_orders wo ON wo.affaire_id = apt.affaire_id
      JOIN affaire a ON a.id = COALESCE(apt.affaire_id, wo.affaire_id)
      ORDER BY (COALESCE(apt.role::text, 'LINKED') = 'MAIN') DESC, COALESCE(apt.created_at, wo.linked_at) DESC, a.id
    `,
    [pieceTechniqueId, includeWorkshopLinks]
  );

  return res.rows.map(mapAffaireLinkRow);
}

async function ensureAffaireExists(client: PoolClient, affaireId: number): Promise<{ reference: string; client_id: string | null; statut: string } | null> {
  const res = await client.query<{ reference: string; client_id: string | null; statut: string }>(
    `
      SELECT reference, client_id, statut
      FROM affaire
      WHERE id = $1
    `,
    [affaireId]
  );
  return res.rows[0] ?? null;
}

export async function repoUpsertPieceTechniqueAffaireLink(
  pieceTechniqueId: string,
  affaireId: number,
  role: "MAIN" | "LINKED",
  audit: AuditContext
): Promise<PieceTechniqueAffaireLink[] | null> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const pieceExists = await ensurePieceTechniqueExists(client, pieceTechniqueId);
    if (!pieceExists) {
      await client.query("ROLLBACK");
      return null;
    }

    const affaire = await ensureAffaireExists(client, affaireId);
    if (!affaire) {
      throw new HttpError(404, "AFFAIRE_NOT_FOUND", "Affaire not found");
    }

    const existing = await client.query<{ role: string }>(
      `
        SELECT role
        FROM affaire_pieces_techniques
        WHERE affaire_id = $1 AND piece_technique_id = $2::uuid
        FOR UPDATE
      `,
      [affaireId, pieceTechniqueId]
    );
    const prevRole = existing.rows[0]?.role ?? null;

    let prevMainPieceTechniqueId: string | null = null;
    if (role === "MAIN") {
      const prevMain = await client.query<{ piece_technique_id: string }>(
        `
          SELECT piece_technique_id::text AS piece_technique_id
          FROM affaire_pieces_techniques
          WHERE affaire_id = $1 AND role = 'MAIN'
          FOR UPDATE
        `,
        [affaireId]
      );
      prevMainPieceTechniqueId = prevMain.rows[0]?.piece_technique_id ?? null;

      await client.query(
        `
          UPDATE affaire_pieces_techniques
          SET role = 'LINKED'
          WHERE affaire_id = $1 AND role = 'MAIN'
        `,
        [affaireId]
      );
    }

    await client.query(
      `
        INSERT INTO affaire_pieces_techniques (affaire_id, piece_technique_id, role, created_by)
        VALUES ($1, $2::uuid, $3, $4)
        ON CONFLICT (affaire_id, piece_technique_id)
        DO UPDATE SET role = EXCLUDED.role
      `,
      [affaireId, pieceTechniqueId, role, audit.user_id]
    );

    const action = prevRole === null ? "pieces-techniques.affaires.link" : "pieces-techniques.affaires.update";
    await insertAuditLog(client, audit, {
      action,
      entity_type: "pieces_techniques",
      entity_id: pieceTechniqueId,
      details: {
        affaire_id: affaireId,
        affaire_reference: affaire.reference,
        role,
        prev_role: prevRole,
        prev_main_piece_technique_id: prevMainPieceTechniqueId,
      },
    });

    await client.query("COMMIT");
    return repoListPieceTechniqueAffaires(pieceTechniqueId);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function repoUnlinkPieceTechniqueFromAffaire(
  pieceTechniqueId: string,
  affaireId: number,
  audit: AuditContext
): Promise<boolean | null> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const pieceExists = await ensurePieceTechniqueExists(client, pieceTechniqueId);
    if (!pieceExists) {
      await client.query("ROLLBACK");
      return null;
    }

    const row = await client.query<{ role: string }>(
      `
        SELECT role
        FROM affaire_pieces_techniques
        WHERE affaire_id = $1 AND piece_technique_id = $2::uuid
        FOR UPDATE
      `,
      [affaireId, pieceTechniqueId]
    );
    const prevRole = row.rows[0]?.role ?? null;
    if (!prevRole) {
      await client.query("ROLLBACK");
      return false;
    }

    const del = await client.query(
      `DELETE FROM affaire_pieces_techniques WHERE affaire_id = $1 AND piece_technique_id = $2::uuid`,
      [affaireId, pieceTechniqueId]
    );
    const removed = (del.rowCount ?? 0) > 0;
    if (!removed) {
      await client.query("ROLLBACK");
      return false;
    }

    await insertAuditLog(client, audit, {
      action: "pieces-techniques.affaires.unlink",
      entity_type: "pieces_techniques",
      entity_id: pieceTechniqueId,
      details: {
        affaire_id: affaireId,
        prev_role: prevRole,
      },
    });

    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

type AffairePieceTechniqueLinkRow = {
  affaire_id: string;
  piece_technique_id: string;
  role: string;
  created_at: string;
  created_by: number | null;
  code_piece: string;
  designation: string;
  designation_2: string | null;
  statut: PieceTechniqueStatut;
  updated_at: string;
};

function mapAffairePieceTechniqueLinkRow(r: AffairePieceTechniqueLinkRow): AffairePieceTechniqueLink {
  return {
    affaire_id: toFiniteNumber(r.affaire_id, "affaire_id"),
    piece_technique_id: r.piece_technique_id,
    role: r.role,
    created_at: r.created_at,
    created_by: r.created_by,
    code_piece: r.code_piece,
    designation: r.designation,
    designation_2: r.designation_2,
    statut: r.statut,
    updated_at: r.updated_at,
  };
}

export async function repoListAffairePieceTechniques(affaireId: number): Promise<AffairePieceTechniqueLink[] | null> {
  const exists = await db.query<{ ok: number }>("SELECT 1::int AS ok FROM affaire WHERE id = $1", [affaireId]);
  if (!exists.rows[0]?.ok) return null;

  const res = await db.query<AffairePieceTechniqueLinkRow>(
    `
      SELECT
        apt.affaire_id::text AS affaire_id,
        apt.piece_technique_id::text AS piece_technique_id,
        apt.role,
        apt.created_at::text AS created_at,
        apt.created_by,
        p.code_piece,
        p.designation,
        p.designation_2,
        p.statut::text AS statut,
        p.updated_at::text AS updated_at
      FROM affaire_pieces_techniques apt
      JOIN pieces_techniques p
        ON p.id = apt.piece_technique_id
       AND p.deleted_at IS NULL
      WHERE apt.affaire_id = $1
      ORDER BY (apt.role = 'MAIN') DESC, apt.created_at DESC
    `,
    [affaireId]
  );

  return res.rows.map(mapAffairePieceTechniqueLinkRow);
}

type PieceTechniqueDocumentRow = {
  id: string;
  document_type_code?: string | null;
  piece_technique_version_id?: string | null;
  piece_technique_id: string;
  original_name: string;
  stored_name: string;
  storage_path: string;
  mime_type: string;
  size_bytes: string;
  sha256: string | null;
  label: string | null;
  created_at: string;
  updated_at: string;
  uploaded_by: number | null;
  removed_at: string | null;
  removed_by: number | null;
};

function mapDocRow(r: PieceTechniqueDocumentRow): PieceTechniqueDocument {
  return {
    id: r.id,
    document_type_code: r.document_type_code ?? null,
    piece_technique_version_id: r.piece_technique_version_id ?? null,
    piece_technique_id: r.piece_technique_id,
    original_name: r.original_name,
    stored_name: r.stored_name,
    storage_path: r.storage_path,
    mime_type: r.mime_type,
    size_bytes: Number(r.size_bytes),
    sha256: r.sha256,
    label: r.label,
    created_at: r.created_at,
    updated_at: r.updated_at,
    uploaded_by: r.uploaded_by,
    removed_at: r.removed_at,
    removed_by: r.removed_by,
  };
}

export async function repoListPieceTechniqueDocuments(pieceTechniqueId: string): Promise<PieceTechniqueDocument[] | null> {
  const exists = await db.query<{ ok: number }>(
    "SELECT 1::int AS ok FROM pieces_techniques WHERE id = $1::uuid AND deleted_at IS NULL",
    [pieceTechniqueId]
  );
  if (!exists.rows[0]?.ok) return null;

  const res = await db.query<PieceTechniqueDocumentRow>(
    `
      SELECT
        id::text AS id,
        to_jsonb(legacy)->>'document_type_code' AS document_type_code,
        to_jsonb(legacy)->>'piece_technique_version_id' AS piece_technique_version_id,
        piece_technique_id::text AS piece_technique_id,
        original_name,
        stored_name,
        storage_path,
        mime_type,
        size_bytes::text AS size_bytes,
        sha256,
        label,
        created_at::text AS created_at,
        updated_at::text AS updated_at,
        uploaded_by,
        removed_at::text AS removed_at,
        removed_by
      FROM pieces_techniques_documents legacy
      WHERE piece_technique_id = $1::uuid
        AND removed_at IS NULL
      ORDER BY created_at DESC, id DESC
    `,
    [pieceTechniqueId]
  );
  return res.rows.map(mapDocRow);
}

/** Le référentiel #227 est-il installé sur cette base ? */
async function hasDocumentTypeReferential(tx: Pick<PoolClient, "query">): Promise<boolean> {
  const res = await tx.query<{ present: boolean }>(
    `SELECT to_regclass('public.piece_document_types') IS NOT NULL AS present`
  );
  return res.rows[0]?.present === true;
}

/** Indice qui fait foi au moment du dépôt (applicable en priorité, sinon le plus récent). */
async function currentVersionIdFor(tx: Pick<PoolClient, "query">, pieceTechniqueId: string): Promise<string | null> {
  try {
    const res = await tx.query<{ id: string }>(
      `SELECT id::text AS id
         FROM public.piece_technique_versions
        WHERE piece_technique_id = $1::uuid
        ORDER BY is_current DESC,
                 CASE statut WHEN 'APPLICABLE' THEN 0 WHEN 'EN_VALIDATION' THEN 1 WHEN 'BROUILLON' THEN 2 ELSE 3 END,
                 created_at DESC
        LIMIT 1`,
      [pieceTechniqueId]
    );
    return res.rows[0]?.id ?? null;
  } catch {
    return null;
  }
}

export async function repoAttachPieceTechniqueDocuments(
  pieceTechniqueId: string,
  documents: UploadedDocument[],
  audit: AuditContext,
  /**
   * #227 — type de document du référentiel (`piece_document_types.code`). Sans lui, un
   * dépôt reste un fichier anonyme que l'exigence documentaire ne peut pas satisfaire :
   * l'écran continuerait d'afficher « Absent » à côté d'un fichier bien présent.
   * `null` reste accepté (dépôt libre, comportement historique).
   */
  options: { documentTypeCode?: string | null } = {}
): Promise<PieceTechniqueDocument[] | null> {
  const docsDirRel = ensureDocumentStoragePath("pieces-techniques");
  const docsDirAbs = path.resolve(docsDirRel);
  const client = await db.connect();
  const expected = new Map<string, { key: string; absolutePath: string }>();

  return withUploadTransaction({
    client,
    files: documents,
    context: "pieces-techniques.attach-documents",
    work: async () => {
    const exists = await ensurePieceTechniqueExists(client, pieceTechniqueId);
    if (!exists) {
      return null;
    }

    if (!documents.length) {
      return [];
    }

    await fs.mkdir(docsDirAbs, { recursive: true });

    // Le type est vérifié une fois : un code inconnu doit refuser le dépôt, pas le
    // stocker en silence sous une étiquette qui n'existe pas.
    const documentTypeCode = (options.documentTypeCode ?? "").trim() || null;
    // L'ordre compte : `to_regclass` d'abord (il ne peut pas échouer), la table ensuite.
    // Interroger une table absente DEPUIS la transaction l'avorterait, et tous les inserts
    // qui suivent repartiraient en 25P02 — le dépôt échouerait pour une raison invisible.
    if (documentTypeCode && (await hasDocumentTypeReferential(client))) {
      const known = await client.query<{ code: string }>(
        `SELECT code FROM public.piece_document_types WHERE code = $1`,
        [documentTypeCode]
      );
      if (known.rows.length === 0) {
        throw new HttpError(400, "UNKNOWN_DOCUMENT_TYPE", `Type de document inconnu : ${documentTypeCode}.`);
      }
    }

    // L'indice courant au moment du dépôt : c'est lui qui rendra le document « obsolète »
    // dès qu'un indice suivant deviendra applicable.
    const currentVersionId = await currentVersionIdFor(client, pieceTechniqueId);

    const inserted: PieceTechniqueDocument[] = [];
    for (const doc of documents) {
      const documentId = crypto.randomUUID();
      const safeExt = safeDocExtension(doc.originalname);
      const storedName = `${documentId}${safeExt}`;
      const relPath = toPosixPath(path.join(docsDirRel, storedName));
      const absPath = path.join(docsDirAbs, storedName);
      await transferSecureUploadToDestination(doc, absPath);

      const hash = await sha256File(absPath);
      const ins = await client.query<PieceTechniqueDocumentRow>(
        `
          INSERT INTO pieces_techniques_documents (
            piece_technique_id,
            original_name,
            stored_name,
            storage_path,
            mime_type,
            size_bytes,
            sha256,
            label,
            uploaded_by,
            document_type_code,
            piece_technique_version_id
          )
          VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::uuid)
          RETURNING
            id::text AS id,
            piece_technique_id::text AS piece_technique_id,
            original_name,
            stored_name,
            storage_path,
            mime_type,
            size_bytes::text AS size_bytes,
            sha256,
            label,
            created_at::text AS created_at,
            updated_at::text AS updated_at,
            uploaded_by,
            removed_at::text AS removed_at,
            removed_by
        `,
        [
          pieceTechniqueId,
          doc.originalname,
          storedName,
          relPath,
          doc.mimetype,
          doc.size,
          hash,
          null,
          audit.user_id,
          documentTypeCode,
          currentVersionId,
        ]
      );

      const row = ins.rows[0];
      if (!row) throw new Error("Failed to insert piece technique document");
      expected.set(row.id, {
        key: `${row.id}|${row.sha256 ?? ""}|${row.storage_path}`,
        absolutePath: absPath,
      });
      inserted.push(mapDocRow(row));
    }

    await insertAuditLog(client, audit, {
      action: "pieces-techniques.documents.attach",
      entity_type: "pieces_techniques",
      entity_id: pieceTechniqueId,
      details: {
        count: inserted.length,
        documents: inserted.map((d) => ({
          id: d.id,
          original_name: d.original_name,
          mime_type: d.mime_type,
          size_bytes: d.size_bytes,
          sha256: d.sha256,
        })),
      },
    });

    return inserted;
    },
    reconcile: async () => {
      const ids = [...expected.keys()];
      if (ids.length === 0) return "committed";
      const { rows } = await db.query<{ id: string; sha256: string | null; storage_path: string }>(
        `SELECT id::text AS id, sha256, storage_path
           FROM public.pieces_techniques_documents
          WHERE id = ANY($1::uuid[])`,
        [ids]
      );
      const status = classifyUploadReconciliation(
        [...expected.values()].map((entry) => entry.key),
        rows.map((row) => `${row.id}|${row.sha256 ?? ""}|${row.storage_path}`)
      );
      if (status !== "committed") return status;
      const filesPresent = await Promise.all(
        [...expected.values()].map((entry) => fs.stat(entry.absolutePath).then((stat) => stat.isFile()).catch(() => false))
      );
      return filesPresent.every(Boolean) ? "committed" : "uncertain";
    },
  });
}

export async function repoRemovePieceTechniqueDocument(
  pieceTechniqueId: string,
  documentId: string,
  audit: AuditContext
): Promise<boolean | null> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const exists = await ensurePieceTechniqueExists(client, pieceTechniqueId);
    if (!exists) {
      await client.query("ROLLBACK");
      return null;
    }

    const current = await client.query<Pick<PieceTechniqueDocumentRow, "original_name" | "storage_path">>(
      `
        SELECT original_name, storage_path
        FROM pieces_techniques_documents
        WHERE id = $1::uuid AND piece_technique_id = $2::uuid AND removed_at IS NULL
        FOR UPDATE
      `,
      [documentId, pieceTechniqueId]
    );
    const doc = current.rows[0] ?? null;
    if (!doc) {
      await client.query("ROLLBACK");
      return false;
    }

    const upd = await client.query(
      `
        UPDATE pieces_techniques_documents
        SET removed_at = now(), removed_by = $3, updated_at = now()
        WHERE id = $1::uuid AND piece_technique_id = $2::uuid AND removed_at IS NULL
      `,
      [documentId, pieceTechniqueId, audit.user_id]
    );
    if ((upd.rowCount ?? 0) === 0) {
      await client.query("ROLLBACK");
      return false;
    }

    await insertAuditLog(client, audit, {
      action: "pieces-techniques.documents.remove",
      entity_type: "pieces_techniques_documents",
      entity_id: documentId,
      details: {
        piece_technique_id: pieceTechniqueId,
        original_name: doc.original_name,
        storage_path: doc.storage_path,
      },
    });

    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function repoGetPieceTechniqueDocumentForDownload(
  pieceTechniqueId: string,
  documentId: string,
  audit: AuditContext
): Promise<PieceTechniqueDocument | null> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const exists = await ensurePieceTechniqueExists(client, pieceTechniqueId);
    if (!exists) {
      await client.query("ROLLBACK");
      return null;
    }

    const res = await client.query<PieceTechniqueDocumentRow>(
      `
        SELECT
          id::text AS id,
          piece_technique_id::text AS piece_technique_id,
          original_name,
          stored_name,
          storage_path,
          mime_type,
          size_bytes::text AS size_bytes,
          sha256,
          label,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          uploaded_by,
          removed_at::text AS removed_at,
          removed_by
        FROM pieces_techniques_documents
        WHERE id = $1::uuid
          AND piece_technique_id = $2::uuid
          AND removed_at IS NULL
      `,
      [documentId, pieceTechniqueId]
    );
    const row = res.rows[0] ?? null;
    if (!row) {
      await client.query("ROLLBACK");
      return null;
    }

    await insertAuditLog(client, audit, {
      action: "pieces-techniques.documents.download",
      entity_type: "pieces_techniques_documents",
      entity_id: documentId,
      details: {
        piece_technique_id: pieceTechniqueId,
        original_name: row.original_name,
      },
    });

    await client.query("COMMIT");
    return mapDocRow(row);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

type BomRow = {
  id: string;
  child_piece_id: string;
  rang: number;
  quantite: number;
  repere: string | null;
  designation: string | null;
};

async function repoListBomLines(pieceTechniqueId: string): Promise<BomLine[]> {
  const sql = `
    SELECT
      n.id::text AS id,
      n.child_piece_technique_id::text AS child_piece_id,
      n.rang::int AS rang,
      n.quantite::float8 AS quantite,
      n.repere,
      n.designation
    FROM public.pieces_techniques p
    LEFT JOIN LATERAL (
      SELECT v.id FROM public.piece_technique_versions v
      WHERE v.piece_technique_id = p.id AND v.statut <> 'OBSOLETE'
      ORDER BY CASE v.statut WHEN 'APPLICABLE' THEN 0 ELSE 1 END, v.created_at DESC
      LIMIT 1
    ) version ON true
    JOIN public.pieces_techniques_nomenclature n
      ON ${applicableBomScopeSql("n", "p.id", "version.id")}
    WHERE p.id = $1::uuid AND n.child_piece_technique_id IS NOT NULL
    ORDER BY n.rang ASC, n.id ASC
  `;
  const res = await db.query<BomRow>(sql, [pieceTechniqueId]);
  return res.rows.map((r) => ({
    id: r.id,
    child_piece_id: r.child_piece_id,
    rang: r.rang,
    quantite: Number(r.quantite),
    repere: r.repere,
    designation: r.designation,
  }));
}

type FabricationTreeRow = {
  key: string;
  parent_key: string | null;
  bom_line_id: string | null;
  parent_piece_technique_id: string | null;
  piece_technique_id: string;
  article_id: string | null;
  code_piece: string;
  designation: string;
  designation_2: string | null;
  statut: PieceTechniqueStatut;
  en_fabrication: number;
  ensemble: boolean;
  version_number: number;
  level: number;
  path_text: string;
  ordre_affichage: number;
  technical_version_id: string | null;
  version_code: string | null;
  plan_reference: string | null;
  indice: string | null;
  quantite_par_parent: number;
  quantite_cumulee: number;
  repere: string | null;
  line_designation: string | null;
  operations_count: number;
  operations_temps_total: number;
  operations_cout_mo: number;
  achats_count: number;
  achats_total_ht: number;
  achats_total_ttc: number;
};

function mapFabricationTreeRow(row: FabricationTreeRow): FabricationTreeNode {
  return {
    key: row.key,
    bom_line_id: row.bom_line_id,
    parent_piece_technique_id: row.parent_piece_technique_id,
    piece_technique_id: row.piece_technique_id,
    article_id: row.article_id,
    code_piece: row.version_code ?? row.code_piece,
    designation: row.designation,
    designation_2: row.designation_2,
    statut: row.statut,
    en_fabrication: (row.en_fabrication ?? 0) === 1,
    ensemble: row.ensemble,
    version_number: row.version_number,
    level: Number(row.level),
    path: row.path_text.split("/").filter((part) => part.length > 0),
    ordre_affichage: Number(row.ordre_affichage),
    technical_version_id: row.technical_version_id,
    plan_reference: row.plan_reference,
    indice: row.indice,
    quantite_par_parent: Number(row.quantite_par_parent),
    quantite_cumulee: Number(row.quantite_cumulee),
    repere: row.repere,
    line_designation: row.line_designation,
    operations_count: Number(row.operations_count),
    operations_temps_total: Number(row.operations_temps_total),
    operations_cout_mo: Number(row.operations_cout_mo),
    achats_count: Number(row.achats_count),
    achats_total_ht: Number(row.achats_total_ht),
    achats_total_ttc: Number(row.achats_total_ttc),
    children: [],
  };
}

export async function repoGetFabricationTree(pieceTechniqueId: string, maxDepth = 50,versionId:string|null=null): Promise<FabricationTreeResponse | null> {
  const depth = Math.max(1, Math.min(50, Math.trunc(maxDepth)));
  const res = await db.query<FabricationTreeRow>(
    `
      WITH RECURSIVE tree AS (
        SELECT
          NULL::uuid AS bom_line_id,
          NULL::uuid AS parent_piece_technique_id,
          p.id AS piece_technique_id,
          p.article_id,
          p.code_piece,
          p.designation,
          p.designation_2,
          p.statut,
          p.en_fabrication,
          p.ensemble,
          p.version_number,
          COALESCE($3::uuid,(SELECT v.id FROM public.piece_technique_versions v WHERE v.piece_technique_id=p.id AND v.statut<>'OBSOLETE' ORDER BY CASE v.statut WHEN 'APPLICABLE' THEN 0 ELSE 1 END,v.created_at DESC LIMIT 1)) AS technical_version_id,
          0::int AS level,
          ARRAY[p.id]::uuid[] AS path_ids,
          ARRAY[p.id]::uuid[] AS occurrence_path,
          ARRAY[0]::int[] AS order_path,
          0::int AS ordre_affichage,
          1::numeric AS quantite_par_parent,
          1::numeric AS quantite_cumulee,
          NULL::text AS repere,
          NULL::text AS line_designation
        FROM pieces_techniques p
        WHERE p.id = $1::uuid
          AND p.deleted_at IS NULL
          AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM public.piece_technique_versions v WHERE v.id=$3::uuid AND v.piece_technique_id=p.id))

        UNION ALL

        SELECT
          n.id AS bom_line_id,
          n.parent_piece_technique_id,
          child.id AS piece_technique_id,
          child.article_id,
          child.code_piece,
          child.designation,
          child.designation_2,
          child.statut,
          child.en_fabrication,
          child.ensemble,
          child.version_number,
          COALESCE(n.child_piece_technique_version_id,(SELECT v.id FROM public.piece_technique_versions v WHERE v.piece_technique_id=child.id AND v.statut<>'OBSOLETE' ORDER BY CASE v.statut WHEN 'APPLICABLE' THEN 0 ELSE 1 END,v.created_at DESC LIMIT 1)),
          tree.level + 1 AS level,
          tree.path_ids || child.id AS path_ids,
          tree.occurrence_path || n.id AS occurrence_path,
          tree.order_path || n.rang AS order_path,
          n.rang::int AS ordre_affichage,
          n.quantite AS quantite_par_parent,
          tree.quantite_cumulee * n.quantite AS quantite_cumulee,
          n.repere,
          n.designation AS line_designation
        FROM tree
        JOIN pieces_techniques_nomenclature n
          ON ${applicableBomScopeSql('n','tree.piece_technique_id','tree.technical_version_id')}
        JOIN pieces_techniques child
          ON child.id = n.child_piece_technique_id
         AND child.deleted_at IS NULL
        WHERE tree.level < $2::int
          AND NOT child.id = ANY(tree.path_ids)
      ),
      enriched AS (
        SELECT
          array_to_string(occurrence_path::text[], '/') AS key,
          CASE
            WHEN array_length(path_ids, 1) > 1
              THEN array_to_string(occurrence_path[1:(array_length(occurrence_path, 1) - 1)]::text[], '/')
            ELSE NULL
          END AS parent_key,
          bom_line_id::text AS bom_line_id,
          parent_piece_technique_id::text AS parent_piece_technique_id,
          piece_technique_id::text AS piece_technique_id,
          article_id::text AS article_id,
          code_piece,
          designation,
          designation_2,
          statut::text AS statut,
          en_fabrication::int AS en_fabrication,
          ensemble,
          version_number::int AS version_number,
          technical_version_id,
          level,
          array_to_string(path_ids::text[], '/') AS path_text,
          ordre_affichage,
          quantite_par_parent::float8 AS quantite_par_parent,
          quantite_cumulee::float8 AS quantite_cumulee,
          repere,
          line_designation,
          order_path
        FROM tree
      )
      SELECT
        e.*,
        current_version.plan_reference,
        current_version.indice,
        current_version.code_metier AS version_code,
        COALESCE(no.operations_count, 0)::int AS operations_count,
        COALESCE(no.operations_temps_total, 0)::float8 AS operations_temps_total,
        COALESCE(no.cout_mo_total, 0)::float8 AS operations_cout_mo,
        COALESCE(na.achats_count, 0)::int AS achats_count,
        COALESCE(na.achats_total_ht, 0)::float8 AS achats_total_ht,
        COALESCE(na.achats_total_ttc, 0)::float8 AS achats_total_ttc
      FROM enriched e
      LEFT JOIN LATERAL (
        SELECT v.id, v.plan_reference, v.indice, v.code_metier FROM public.piece_technique_versions v
        WHERE v.id=e.technical_version_id
        ORDER BY CASE WHEN v.statut = 'APPLICABLE' THEN 0 ELSE 1 END,
          v.created_at DESC, v.id DESC
        LIMIT 1
      ) current_version ON true
      ${currentDossierTotalsSql("e.piece_technique_id::uuid", "current_version.id")}
      ORDER BY e.order_path ASC, e.key ASC
    `,
    [pieceTechniqueId, depth,versionId]
  );

  if (!res.rows.length) return null;

  const nodes = res.rows.map(mapFabricationTreeRow);
  const byKey = new Map(nodes.map((node) => [node.key, node] as const));
  let root: FabricationTreeNode | null = null;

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
    max_depth: nodes.reduce((max, node) => Math.max(max, node.level), 0),
  };
}

type OperationRow = {
  id: string;
  phase: number;
  designation: string;
  designation_2: string | null;
  cf_id: string | null;
  prix: number;
  coef: number;
  tp: number;
  tf_unit: number;
  qte: number;
  taux_horaire: number;
  temps_total: number;
  cout_mo: number;
};

async function repoListOperations(pieceTechniqueId: string): Promise<Operation[]> {
  const sql = `
    SELECT
      id::text AS id,
      phase::int AS phase,
      designation,
      designation_2,
      cf_id::text AS cf_id,
      prix::float8 AS prix,
      coef::float8 AS coef,
      tp::float8 AS tp,
      tf_unit::float8 AS tf_unit,
      qte::float8 AS qte,
      taux_horaire::float8 AS taux_horaire,
      temps_total::float8 AS temps_total,
      cout_mo::float8 AS cout_mo
    FROM pieces_techniques_operations
    WHERE piece_technique_id = $1::uuid
    ORDER BY phase ASC, id ASC
  `;
  const res = await db.query<OperationRow>(sql, [pieceTechniqueId]);
  return res.rows.map((r) => ({
    id: r.id,
    phase: r.phase,
    designation: r.designation,
    designation_2: r.designation_2,
    cf_id: r.cf_id,
    prix: Number(r.prix),
    coef: Number(r.coef),
    tp: Number(r.tp),
    tf_unit: Number(r.tf_unit),
    qte: Number(r.qte),
    taux_horaire: Number(r.taux_horaire),
    temps_total: Number(r.temps_total),
    cout_mo: Number(r.cout_mo),
  }));
}

function purchaseAlternativeError(error: unknown) {
  if ((error as { constraint?: string })?.constraint === "pt_achats_material_alternatives_ck")
    return new HttpError(422, "MATERIAL_ALTERNATIVES_INVALID", "Choisissez des matières actives distinctes, de même unité et de même propriétaire.");
  return error;
}

type BlankCounts = {planned_blank_count?:number|null; usable_blank_count?:number|null; coefficient_chute?:number|null}
function blankLossFactor(row: BlankCounts) {
  const planned = row.planned_blank_count
  const usable = row.usable_blank_count
  if (planned === undefined && usable === undefined) return row.coefficient_chute ?? null
  if (planned === null && usable === null) return row.coefficient_chute ?? null
  if (!planned || !usable || usable > planned) {
    throw new HttpError(422,"PURCHASE_BLANK_COUNTS","Vérifiez les deux nombres de bruts.")
  }
  return Number((planned / usable).toFixed(9))
}

type AchatRow = {
  alternative_article_ids: string[];
  traceability: Achat["traceability"];
  material_cost_basis?: Achat["material_cost_basis"];
  gamme_operation_id?: string | null;
  piece_technique_version_id: string | null;
  article_id: string | null;
  id: string;
  phase: number | null;
  type_achat: string;
  famille_piece_id: string | null;
  nom: string | null;
  fournisseur_id: string | null;
  fournisseur_nom: string | null;
  fournisseur_code: string | null;
  quantite: number;
  quantite_brut_mm: number | null;
  longueur_mm: number | null;
  coefficient_chute: number | null;
  planned_blank_count: number | null;
  usable_blank_count: number | null;
  quantite_pieces: number | null;
  prix_par_quantite: number | null;
  tarif: number | null;
  prix: number | null;
  unite_prix: string | null;
  pu_achat: number | null;
  forfait_ht: number | null;
  minimum_facturation_ht: number | null;
  tva_achat: number | null;
  total_achat_ht: number | null;
  total_achat_ttc: number | null;
  designation: string | null;
  designation_2: string | null;
  designation_3: string | null;
};

async function repoListAchats(pieceTechniqueId: string,queryer:Pick<PoolClient,"query">=db): Promise<Achat[]> {
  const sql = `
    SELECT
      id::text AS id,
      gamme_operation_id::text AS gamme_operation_id,
      phase,
      type_achat,
      article_id::text AS article_id, alternative_article_ids,
      (SELECT art.traceability FROM public.articles art WHERE art.id=pieces_techniques_achats.article_id) AS traceability,
      ${purchaseMaterialBasisSql} AS material_cost_basis,
      piece_technique_version_id::text AS piece_technique_version_id,
      famille_piece_id::text AS famille_piece_id,
      nom,
      fournisseur_id::text AS fournisseur_id,
      fournisseur_nom,
      fournisseur_code,
      quantite::float8 AS quantite,
      quantite_brut_mm::float8 AS quantite_brut_mm,
      longueur_mm::float8 AS longueur_mm,
      coefficient_chute::float8 AS coefficient_chute, planned_blank_count, usable_blank_count,
      quantite_pieces::float8 AS quantite_pieces,
      prix_par_quantite::float8 AS prix_par_quantite,
      tarif::float8 AS tarif,
      prix::float8 AS prix,
      unite_prix,
      pu_achat::float8 AS pu_achat,
      forfait_ht::float8 AS forfait_ht,
      minimum_facturation_ht::float8 AS minimum_facturation_ht,
      tva_achat::float8 AS tva_achat,
      total_achat_ht::float8 AS total_achat_ht,
      total_achat_ttc::float8 AS total_achat_ttc,
      designation,
      designation_2,
      designation_3
    FROM pieces_techniques_achats
    WHERE piece_technique_id = $1::uuid
    ORDER BY phase NULLS LAST, id ASC
  `;
  const res = await queryer.query<AchatRow>(sql, [pieceTechniqueId]);
  return res.rows.map((r) => ({
    id: r.id,
    gamme_operation_id: r.gamme_operation_id,
    phase: r.phase,
    type_achat: (r.type_achat as TypeAchat) ?? "DIVERS",
    article_id: r.article_id,
    alternative_article_ids: r.alternative_article_ids,
    traceability: r.traceability,
    material_cost_basis: r.material_cost_basis,
    piece_technique_version_id: r.piece_technique_version_id,
    famille_piece_id: r.famille_piece_id,
    nom: r.nom,
    fournisseur_id: r.fournisseur_id,
    fournisseur_nom: r.fournisseur_nom,
    fournisseur_code: r.fournisseur_code,
    quantite: Number(r.quantite),
    quantite_brut_mm: r.quantite_brut_mm === null ? null : Number(r.quantite_brut_mm),
    longueur_mm: r.longueur_mm === null ? null : Number(r.longueur_mm),
    planned_blank_count:r.planned_blank_count, usable_blank_count:r.usable_blank_count,
    coefficient_chute: r.coefficient_chute === null ? null : Number(r.coefficient_chute),
    quantite_pieces: r.quantite_pieces === null ? null : Number(r.quantite_pieces),
    prix_par_quantite: r.prix_par_quantite === null ? null : Number(r.prix_par_quantite),
    tarif: r.tarif === null ? null : Number(r.tarif),
    prix: r.prix === null ? null : Number(r.prix),
    unite_prix: r.unite_prix,
    pu_achat: r.pu_achat === null ? null : Number(r.pu_achat),
    forfait_ht: r.forfait_ht ?? null,
    minimum_facturation_ht: r.minimum_facturation_ht ?? null,
    tva_achat: r.tva_achat === null ? null : Number(r.tva_achat),
    total_achat_ht: r.total_achat_ht === null ? null : Number(r.total_achat_ht),
    total_achat_ttc: r.total_achat_ttc === null ? null : Number(r.total_achat_ttc),
    designation: r.designation,
    designation_2: r.designation_2,
    designation_3: r.designation_3,
  }));
}

type HistoryRow = {
  id: string;
  date_action: string;
  user_id: number | null;
  ancien_statut: PieceTechniqueStatut | null;
  nouveau_statut: PieceTechniqueStatut;
  commentaire: string | null;
};

async function repoListHistory(pieceTechniqueId: string): Promise<PieceTechniqueHistoryEntry[]> {
  const sql = `
    SELECT
      id::text AS id,
      date_action::text AS date_action,
      user_id,
      ancien_statut::text AS ancien_statut,
      nouveau_statut::text AS nouveau_statut,
      commentaire
    FROM pieces_techniques_historique
    WHERE piece_technique_id = $1::uuid
    ORDER BY date_action DESC, id DESC
  `;
  const res = await db.query<HistoryRow>(sql, [pieceTechniqueId]);
  return res.rows;
}

async function lookupClientCompanyName(tx: Pick<PoolClient, "query">, clientId: string): Promise<string | null> {
  const res = await tx.query<{ company_name: string | null }>(
    `SELECT company_name FROM clients WHERE client_id = $1`,
    [clientId]
  );

  const name = res.rows[0]?.company_name;
  return typeof name === "string" && name.trim().length > 0 ? name.trim() : null;
}

export const PIECE_TECHNIQUE_IDEMPOTENCY_CONSTRAINT = "piece_technique_create_idempotence_pkey";

export type RepoCreatePieceTechniqueResult = {
  piece: PieceTechnique;
  replayed: boolean;
};

function idempotencyKeyReusedError(): HttpError {
  return new HttpError(
    409,
    "IDEMPOTENCY_KEY_REUSED",
    "Cette clé d’idempotence a déjà servi avec une autre pièce technique."
  );
}

function isIdempotencyKeyUniqueViolation(err: unknown): boolean {
  const pg = err as { code?: unknown; constraint?: unknown } | null;
  return pg?.code === "23505" && pg.constraint === PIECE_TECHNIQUE_IDEMPOTENCY_CONSTRAINT;
}

const CREATE_REPLAY_INCLUDES = new Set(["nomenclature", "operations", "achats"]);

async function guardNewClientPlan(
  tx: PoolClient,
  clientId: string | null,
  clientCode: string | null,
  planReference: string,
  requestedIndex: string | null
): Promise<void> {
  const identity = await tx.query<{ client_id: string; client_code: string }>(
    `SELECT client_id, client_code FROM public.clients
     WHERE client_id = $1 OR ($1 IS NULL AND upper(btrim(client_code)) = upper(btrim($2)))
     ORDER BY client_id LIMIT 1`,
    [clientId, clientCode]
  );
  const resolvedId = identity.rows[0]?.client_id ?? clientId;
  const resolvedCode = identity.rows[0]?.client_code ?? clientCode;
  const clientKey = resolvedId ? `id:${resolvedId}` : `code:${resolvedCode?.trim().toUpperCase()}`;

  // Different idempotency keys and different indices still compete for the same plan.
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtext($1), hashtext(lower(btrim($2))))`,
    [`piece-technique-client-plan:${clientKey}`, planReference]
  );
  const { rows: [existing] } = await tx.query<{
    piece_id: string;
    version_id: string;
    plan_reference: string;
    indice: string;
    same_index: boolean;
    source_status: string;
    archived: boolean;
  }>(
    `SELECT p.id::text AS piece_id, v.id::text AS version_id, v.plan_reference, v.indice, v.statut AS source_status,
            upper(btrim(v.indice)) = upper(btrim(COALESCE($4, 'NA'))) AS same_index,
            p.statut = 'OBSOLETE' AS archived
     FROM public.pieces_techniques p
     JOIN public.piece_technique_versions v ON v.piece_technique_id = p.id
     WHERE p.deleted_at IS NULL AND p.commercial_scope IS DISTINCT FROM 'CRP'
       AND (p.client_id = $1 OR (p.client_id IS NULL AND upper(btrim(p.code_client)) = upper(btrim($2))))
       AND lower(btrim(v.plan_reference)) = lower(btrim($3))
     ORDER BY archived, same_index DESC NULLS LAST, (v.statut = 'APPLICABLE') DESC, v.is_current DESC NULLS LAST,
              v.created_at DESC, v.id
     LIMIT 1`,
    [resolvedId, resolvedCode, planReference, requestedIndex]
  );
  if (!existing) return;

  throw new HttpError(
    409,
    "PIECE_TECHNIQUE_PLAN_EXISTS",
    existing.same_index
      ? "Cette référence plan et cet indice existent déjà pour ce client."
      : "Cette référence plan existe déjà pour ce client. Le nouvel indice se crée dans son dossier technique.",
    { ...existing, requested_index: requestedIndex }
  );
}

export async function repoCreatePieceTechnique(
  body: CreatePieceTechniqueBodyDTO & {
    statut: PieceTechniqueStatut;
    en_fabrication: boolean;
    operations: (AddOperationBodyDTO & { temps_total: number; cout_mo: number })[];
    achats: (AddAchatBodyDTO & { total_achat_ht: number; total_achat_ttc: number })[];
  },
  audit: AuditContext,
  idempotencyKey?: string | null,
  validatedRequestHash?: string,
  compatibleRequestHashes: readonly string[] = [],
  options: { client?: PoolClient; sideEffects?: "normal" | "none"; createArticleDraft?: boolean } = {}
): Promise<RepoCreatePieceTechniqueResult> {
  const ownsTransaction = !options.client;
  const client = options.client ?? await db.connect();
  // Conserve le hash historique : une clé déjà consommée avant #404 doit
  // continuer à rejouer la même pièce, même si son ancien payload portait une
  // famille choisie dans l'interface.
  const requestHash =
    validatedRequestHash ?? crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const acceptedRequestHashes = new Set([requestHash, ...compatibleRequestHashes]);
  try {
    if (ownsTransaction) await client.query("BEGIN");

    if (idempotencyKey) {
      // Un SELECT FOR UPDATE ne verrouille aucune « ligne absente ». Le verrou consultatif
      // transactionnel sérialise donc toutes les créations portant LA MÊME clé avant la
      // première écriture métier. Le second appel peut alors décider replay/409 proprement.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('piece-technique-create'), hashtext($1))",
        [idempotencyKey]
      );
      const replay = await client.query<{ piece_technique_id: string; request_hash: string }>(
        `SELECT piece_technique_id::text AS piece_technique_id, request_hash
         FROM public.piece_technique_create_idempotence
         WHERE idempotency_key = $1
         FOR UPDATE`,
        [idempotencyKey]
      );
      if (replay.rows[0]) {
        if (!acceptedRequestHashes.has(replay.rows[0].request_hash)) {
          throw idempotencyKeyReusedError();
        }
        if (ownsTransaction) await client.query("ROLLBACK");
        const existing = await repoGetPieceTechnique(replay.rows[0].piece_technique_id, CREATE_REPLAY_INCLUDES);
        if (!existing) throw new Error("Idempotent piece technique no longer exists");
        return { piece: existing, replayed: true };
      }
    }

    const subPiece = body.sub_piece;
    const parent = subPiece
      ? await lockBomParent(client, subPiece.parent_piece_id, subPiece.parent_version_id)
      : null;
    if (subPiece && !parent) throw new HttpError(404, "PIECE_NOT_FOUND", "Pièce mère introuvable.");
    const inherited = subPiece?.same_reference ? parent : null;
    if (inherited && (!inherited.plan_reference || !inherited.code_piece)) {
      throw new HttpError(422, "PARENT_REFERENCE_REQUIRED", "Renseignez la référence plan de la pièce mère.");
    }
    // Parent locked by lockBomParent. Recompute the position even on a stale client.
    const position = subPiece && parent
      ? await nextBomPosition(client, subPiece.parent_piece_id, parent.bom_version_id)
      : null;
    const suffix = subPiece?.same_reference ? " R" + (subPiece.repere ?? position) : "";
    const actorUserId = audit.user_id;
    const createdBy = actorUserId;
    const updatedBy = actorUserId;
    const pieceTechniqueId = crypto.randomUUID();

    const clientIdForInsert = inherited ? inherited.client_id : body.client_id ?? null;
    const clientCodeForInsert = inherited ? inherited.code_client : body.code_client ?? null;
    const clientNameForInsert = (inherited ? inherited.client_name : body.client_name)
      ?? (clientIdForInsert ? await lookupClientCompanyName(client, clientIdForInsert) : null);
    const scope = (inherited ? inherited.commercial_scope : body.commercial_scope) ?? "CLIENTS";
    const crpReference = scope !== "CRP" ? null
      : inherited ? inherited.plan_reference + suffix : await allocateCrpPlanReference(client);
    const planReference = inherited ? inherited.plan_reference + suffix : crpReference ?? body.plan_reference;
    const originalIndex = inherited ? inherited.indice_externe_original : body.sans_indice ? null : body.indice_externe ?? null;
    const indiceExterne = inherited ? inherited.indice : body.sans_indice ? "NA" : body.indice_externe?.trim() ?? null;
    if (!planReference) {
      throw new HttpError(400, "TECHNICAL_CODE_INPUT_REQUIRED", "Client, plan reference and external index are required to generate the technical piece code.");
    }
    const planVersion = inherited ? inherited.plan_version : body.plan_version ?? null;
    const baseCode = inherited ? inherited.code_piece + suffix : crpReference
      ? crpPieceBusinessCode(crpReference, indiceExterne ?? "NA")
      : await generatePieceTechniqueBusinessCode(client, {
          clientId: clientIdForInsert,
          clientCode: body.code_client,
          planReference,
          indiceExterne: indiceExterne ?? "NA",
        });
    const generatedCode = baseCode + (!inherited && planVersion ? "-V"+planVersion.toUpperCase() : "");

    if (scope === "CLIENTS" && !inherited) {
      await guardNewClientPlan(client, clientIdForInsert, clientCodeForInsert, planReference, originalIndex);
    }

    const insertMainSQL = `
      INSERT INTO pieces_techniques (
        id,
        article_id,
        root_piece_technique_id,
        parent_piece_technique_id,
        version_number,
        client_id, created_by, updated_by,
        famille_id, name_piece, code_piece, designation, designation_2,
        prix_unitaire, statut, en_fabrication, cycle, cycle_fabrication,
        code_client, client_name, ensemble, quality_levels, piece_critique,
        commercial_scope, crp_plan_reference, designation_t1, designation_t2
      )
      VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5,
        $6, $7, $8, $9,
        $10, $11, $12, $13,
        $14, $15, $16, $17, $18,
        $19, $20, $21, $22::text[], $23, $24, $25, $26, $27
      )
      RETURNING
        id::text AS id,
        article_id::text AS article_id,
        root_piece_technique_id::text AS root_piece_technique_id,
        parent_piece_technique_id::text AS parent_piece_technique_id,
        version_number::int AS version_number,
        created_at::text AS created_at,
        updated_at::text AS updated_at,
        client_id,
        commercial_scope,
        created_by,
        updated_by,
        famille_id::text AS famille_id,
        name_piece,
        code_piece,
        designation,
        designation_2,
        designation_t1,
        designation_t2,
        prix_unitaire::float8 AS prix_unitaire,
        statut::text AS statut,
        en_fabrication::int AS en_fabrication,
        cycle,
        cycle_fabrication,
        code_client,
        client_name,
        ensemble,
        COALESCE(quality_levels, ARRAY[]::text[]) AS quality_levels,
        COALESCE(piece_critique, false) AS piece_critique
    `;
    const mainParams = [
      pieceTechniqueId,
      body.article_id ?? null,
      body.root_piece_technique_id ?? pieceTechniqueId,
      body.parent_piece_technique_id ?? null,
      body.version_number ?? 1,
      clientIdForInsert,
      createdBy,
      updatedBy,
      null,
      body.name_piece,
      generatedCode,
      body.designation,
      body.designation_2 ?? null,
      body.prix_unitaire,
      body.statut,
      body.en_fabrication ? 1 : 0,
      body.cycle ?? null,
      body.cycle_fabrication ?? null,
      clientCodeForInsert,
      clientNameForInsert,
      body.ensemble,
      body.quality_levels ?? [],
      body.piece_critique ?? false,
      scope,
      crpReference,
      body.designation_t1 || null,
      body.designation_t2 || null,
    ];

    const mainRes = await client.query<PieceTechniqueCoreRow>(insertMainSQL, mainParams);
    const core = mainRes.rows[0];
    if (!core) throw new Error("Failed to create piece technique");

    const piece = mapCoreRow(core);
    piece.plan_reference = planReference;
    const pieceId = core.id;

    if (planReference) {
      await client.query(
        `INSERT INTO public.piece_technique_versions (
           piece_technique_id, indice, plan_reference, indice_externe_original, indice_externe_normalise,
           code_metier, statut, is_current, raison_changement, motif_modification, date_application, date_effet,
           date_revision, created_by, updated_by, manufacturing_mode, assembly_supply_strategy, type_changement, impact_interchangeabilite,plan_version,sans_version
         )
         VALUES ($1::uuid, $2, $3, $4, $5, $6, 'BROUILLON', false, $7, $7, $8::date, $8::date, now(), $9, $9, $10, 'MAKE_TO_ORDER', $11, $12,$13,$14)`,
        [
          pieceId,
          indiceExterne ?? "NA",
          planReference,
          originalIndex,
          indiceExterne,
          generatedCode,
          body.motif_modification ?? "Création initiale",
          body.date_effet ?? null,
          actorUserId,
          body.ensemble ? "ASSEMBLY" : "SIMPLE",
          body.type_changement ?? null,
          body.impact_interchangeabilite ?? null, planVersion, inherited?.sans_version ?? body.sans_version ?? false,
        ]
      );
    }

    if (subPiece && parent && position != null) {
      const usedMark = subPiece.repere == null ? null : await client.query(
        `SELECT 1 FROM public.pieces_techniques_nomenclature
          WHERE parent_piece_technique_id=$1::uuid
            AND parent_piece_technique_version_id IS NOT DISTINCT FROM $2::uuid
            AND ltrim(btrim(repere), '0') = $3::text LIMIT 1`,
        [subPiece.parent_piece_id, parent.bom_version_id, String(subPiece.repere)],
      );
      if (usedMark?.rows.length) throw new HttpError(409, "BOM_RANK_TAKEN", "Ce repère est déjà utilisé dans cet assemblage.");
      await insertRankedBomLine(client, subPiece.parent_piece_id, parent.bom_version_id, {
        child_piece_id: pieceId,
        rang: position,
        repere: subPiece.repere == null ? null : String(subPiece.repere),
        quantite: subPiece.quantite,
      });
    }
    piece.bom = await insertBomLines(client, pieceId, body.bom ?? []);
    piece.operations = await insertOperations(client, pieceId, body.operations ?? []);
    piece.achats = await insertAchats(client, pieceId, body.achats ?? []);
    if (options.createArticleDraft && !body.article_id && options.sideEffects !== "none" && (clientIdForInsert || scope === "CRP")) {
      const { createArticleSchema } = await import("../../stock/validators/stock.validators");
      const { repoCreateArticleTx } = await import("../../stock/repository/stock-article-lifecycle.repository");
      const draft = createArticleSchema.parse({ body: {
        article_category: "fabrique", family_code: "PT", piece_technique_id: pieceId,
        status: "EN_DEVIS", is_active: false, stock_managed: false, lot_tracking: false, is_sold: false,
      } }).body;
      const article = await repoCreateArticleTx(client, draft, audit);
      await client.query(`INSERT INTO public.article_technical_drafts(article_id, initial_version)
        SELECT id, row_version FROM public.articles WHERE id=$1::uuid`, [article.id]);
      piece.article_id = article.id;
    }

    const histComment = "Creation";
    const histRes = await client.query<Pick<PieceTechniqueHistoryEntry, "id" | "date_action">>(
      `
        INSERT INTO pieces_techniques_historique (piece_technique_id, user_id, ancien_statut, nouveau_statut, commentaire)
        VALUES ($1::uuid, $2, $3, $4, $5)
        RETURNING id::text AS id, date_action::text AS date_action
      `,
      [pieceId, actorUserId, null, body.statut, histComment]
    );
    const histRow = histRes.rows[0];
    piece.history = histRow
      ? [
          {
            id: histRow.id,
            date_action: histRow.date_action,
            user_id: actorUserId,
            ancien_statut: null,
            nouveau_statut: body.statut,
            commentaire: histComment,
          },
        ]
      : [];

    await insertAuditLog(client, audit, {
      action: "pieces-techniques.create",
      entity_type: "pieces_techniques",
      entity_id: pieceId,
      details: {
        code_piece: generatedCode,
        commercial_scope: scope,
        plan_reference: planReference,
        designation: body.designation,
        statut: body.statut,
        bom_count: piece.bom.length,
        operations_count: piece.operations.length,
        achats_count: piece.achats.length,
      },
    });
    if (idempotencyKey) {
      await client.query(
        `INSERT INTO public.piece_technique_create_idempotence
           (idempotency_key, request_hash, piece_technique_id)
         VALUES ($1,$2,$3::uuid)`,
        [idempotencyKey, requestHash, pieceId]
      );
    }

    // This is deliberately an internal creation record, not the controlled
    // technical dossier. Child BOM/operation/purchase mutations are not
    // creation events and therefore never enqueue this document kind.
    if (options.sideEffects !== "none") await queueCreationPdfArchive(client, buildTechnicalPieceCreationSnapshotInput({
      id: pieceId,
      code: generatedCode,
      designation: core.designation,
      clientId: core.client_id,
      clientName: core.client_name,
      status: core.statut,
      sourceRevision: core.updated_at,
      actorUserId: audit.user_id,
      articleId: core.article_id,
      familyId: core.famille_id,
      pieceVersion: core.version_number,
      planReference,
      externalIndex: indiceExterne,
      planVersion,
    }));

    if (ownsTransaction) await client.query("COMMIT");
    return { piece, replayed: false };
  } catch (err) {
    if (ownsTransaction) await client.query("ROLLBACK");
    if (ownsTransaction && idempotencyKey && isIdempotencyKeyUniqueViolation(err)) {
      const replay = await db.query<{ piece_technique_id: string; request_hash: string }>(
        `SELECT piece_technique_id::text AS piece_technique_id, request_hash
         FROM public.piece_technique_create_idempotence WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (replay.rows[0]) {
        if (!acceptedRequestHashes.has(replay.rows[0].request_hash)) {
          throw idempotencyKeyReusedError();
        }
        const existing = await repoGetPieceTechnique(
          replay.rows[0].piece_technique_id,
          CREATE_REPLAY_INCLUDES
        );
        if (existing) return { piece: existing, replayed: true };
      }
    }
    throw err;
  } finally {
    if (ownsTransaction) client.release();
  }
}


/** Cutover uses the exact native creator inside its own transaction, without a
 * creation PDF/GED job. The technical dossier remains DRAFT and has no launch. */
export const repoCreatePieceTechniqueCutoverTx = (
  client: PoolClient,
  body: Parameters<typeof repoCreatePieceTechnique>[0],
  audit: AuditContext,
  idempotencyKey: string,
  validatedRequestHash?: string
) => repoCreatePieceTechnique(body, audit, idempotencyKey, validatedRequestHash, [], { client, sideEffects: "none" });

async function insertBomLines(client: PoolClient, pieceTechniqueId: string, bom: (Omit<AddBomLineBodyDTO, "rang"> & { rang?: number })[]): Promise<BomLine[]> {
  if (!bom.length) return [];

  const out: BomLine[] = [];
  const usedRanks = new Set<number>();
  for (const line of bom) {
    const rang = line.rang;
    if (rang === undefined || !Number.isInteger(rang) || rang < 1 || rang > 99) {
      throw new HttpError(422, "BOM_RANK_INVALID", "Chaque sous-pièce doit avoir un rang de 1 à 99.");
    }
    if (usedRanks.has(rang)) {
      throw new HttpError(409, "BOM_RANK_TAKEN", "Ce rang est déjà utilisé dans cet assemblage.");
    }
    usedRanks.add(rang);
    await ensureBomLinkAllowed(client, pieceTechniqueId, line.child_piece_id);

    const res = await client.query<{
      id: string;
      child_piece_id: string;
      rang: number;
      quantite: number;
      repere: string | null;
      designation: string | null;
    }>(
      `
        INSERT INTO pieces_techniques_nomenclature (
          parent_piece_technique_id,
          child_piece_technique_id,
          rang,
          quantite,
          repere,
          designation
        )
        VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
        RETURNING
          id::text AS id,
          child_piece_technique_id::text AS child_piece_id,
          rang::int AS rang,
          quantite::float8 AS quantite,
          repere,
          designation
      `,
      [pieceTechniqueId, line.child_piece_id, rang, line.quantite, line.repere ?? null, line.designation ?? null]
    );
    const r = res.rows[0];
    out.push({
      id: r.id,
      child_piece_id: r.child_piece_id,
      rang: r.rang,
      quantite: Number(r.quantite),
      repere: r.repere,
      designation: r.designation,
    });
  }
  return out;
}

async function insertOperations(
  client: PoolClient,
  pieceTechniqueId: string,
  operations: (AddOperationBodyDTO & { temps_total: number; cout_mo: number })[]
): Promise<Operation[]> {
  if (!operations.length) return [];
  const out: Operation[] = [];
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i];
    const res = await client.query<OperationRow>(
      `
        INSERT INTO pieces_techniques_operations (
          piece_technique_id,
          cf_id,
          phase,
          designation,
          designation_2,
          prix,
          coef,
          tp,
          tf_unit,
          qte,
          taux_horaire,
          temps_total,
          cout_mo
        )
        VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        RETURNING
          id::text AS id,
          phase::int AS phase,
          designation,
          designation_2,
          cf_id::text AS cf_id,
          prix::float8 AS prix,
          coef::float8 AS coef,
          tp::float8 AS tp,
          tf_unit::float8 AS tf_unit,
          qte::float8 AS qte,
          taux_horaire::float8 AS taux_horaire,
          temps_total::float8 AS temps_total,
          cout_mo::float8 AS cout_mo
      `,
      [
        pieceTechniqueId,
        op.cf_id ?? null,
        op.phase,
        op.designation,
        op.designation_2 ?? null,
        op.prix ?? 0,
        op.coef,
        op.tp,
        op.tf_unit,
        op.qte,
        op.taux_horaire,
        op.temps_total,
        op.cout_mo,
      ]
    );
    const r = res.rows[0];
    out.push({
      id: r.id,
      phase: r.phase,
      designation: r.designation,
      designation_2: r.designation_2,
      cf_id: r.cf_id,
      prix: Number(r.prix),
      coef: Number(r.coef),
      tp: Number(r.tp),
      tf_unit: Number(r.tf_unit),
      qte: Number(r.qte),
      taux_horaire: Number(r.taux_horaire),
      temps_total: Number(r.temps_total),
      cout_mo: Number(r.cout_mo),
    });
  }
  return out;
}

async function insertAchats(
  client: PoolClient,
  pieceTechniqueId: string,
  achats: (AddAchatBodyDTO & { total_achat_ht: number; total_achat_ttc: number })[]
): Promise<Achat[]> {
  if (!achats.length) return [];
  const out: Achat[] = [];
  for (let i = 0; i < achats.length; i++) {
    const a = achats[i];
    const res = await client.query<AchatRow>(
      `
        INSERT INTO pieces_techniques_achats (
          piece_technique_id,
          phase,
          famille_piece_id,
          nom,
          fournisseur_id,
          fournisseur_nom,
          fournisseur_code,
          quantite,
          quantite_brut_mm,
          longueur_mm,
          coefficient_chute,
          quantite_pieces,
          prix_par_quantite,
          tarif,
          prix,
          unite_prix,
          pu_achat,
          tva_achat,
          total_achat_ht,
          total_achat_ttc,
          designation,
          designation_2,
          designation_3, forfait_ht, minimum_facturation_ht, type_achat, article_id, alternative_article_ids, planned_blank_count, usable_blank_count
        )
        VALUES (
          $1::uuid,$2,$3::uuid,$4,$5::uuid,$6,$7,$8,
          $9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27::uuid,$28::uuid[],$29,$30
        )
        RETURNING
          id::text AS id,
          type_achat, article_id, alternative_article_ids,
          (SELECT art.traceability FROM public.articles art WHERE art.id=pieces_techniques_achats.article_id) AS traceability,
          phase,
          famille_piece_id::text AS famille_piece_id,
          nom,
          fournisseur_id::text AS fournisseur_id,
          fournisseur_nom,
          fournisseur_code,
          quantite::float8 AS quantite,
          quantite_brut_mm::float8 AS quantite_brut_mm,
          longueur_mm::float8 AS longueur_mm,
          coefficient_chute::float8 AS coefficient_chute, planned_blank_count, usable_blank_count,
          quantite_pieces::float8 AS quantite_pieces,
          prix_par_quantite::float8 AS prix_par_quantite,
          tarif::float8 AS tarif,
          prix::float8 AS prix,
          unite_prix,
          pu_achat::float8 AS pu_achat,
          forfait_ht::float8 AS forfait_ht,
          minimum_facturation_ht::float8 AS minimum_facturation_ht,
          tva_achat::float8 AS tva_achat,
          total_achat_ht::float8 AS total_achat_ht,
          total_achat_ttc::float8 AS total_achat_ttc,
          designation,
          designation_2,
          designation_3
      `,
      [
        pieceTechniqueId,
        a.phase ?? null,
        a.famille_piece_id ?? null,
        a.nom ?? null,
        a.fournisseur_id ?? null,
        a.fournisseur_nom ?? null,
        a.fournisseur_code ?? null,
        a.quantite,
        a.quantite_brut_mm ?? null,
        a.longueur_mm ?? null,
        blankLossFactor(a),
        a.quantite_pieces ?? null,
        a.prix_par_quantite ?? null,
        a.tarif ?? null,
        a.prix ?? null,
        a.unite_prix ?? null,
        a.pu_achat ?? null,
        a.tva_achat ?? null,
        a.total_achat_ht,
        a.total_achat_ttc,
        a.designation ?? null,
        a.designation_2 ?? null,
        a.designation_3 ?? null,
        a.forfait_ht ?? null,
        a.minimum_facturation_ht ?? null,
        a.type_achat ?? 'DIVERS',
        a.article_id ?? null,
        a.alternative_article_ids ?? [], a.planned_blank_count ?? null, a.usable_blank_count ?? null,
      ]
    );
    const r = res.rows[0];
    out.push({
      id: r.id,
      type_achat: (r.type_achat as TypeAchat) ?? 'DIVERS',
      article_id: r.article_id,
      alternative_article_ids: r.alternative_article_ids,
      traceability: r.traceability,
      phase: r.phase,
      famille_piece_id: r.famille_piece_id,
      nom: r.nom,
      fournisseur_id: r.fournisseur_id,
      fournisseur_nom: r.fournisseur_nom,
      fournisseur_code: r.fournisseur_code,
      quantite: Number(r.quantite),
      quantite_brut_mm: r.quantite_brut_mm === null ? null : Number(r.quantite_brut_mm),
      longueur_mm: r.longueur_mm === null ? null : Number(r.longueur_mm),
      planned_blank_count:r.planned_blank_count, usable_blank_count:r.usable_blank_count,
    coefficient_chute: r.coefficient_chute === null ? null : Number(r.coefficient_chute),
      quantite_pieces: r.quantite_pieces === null ? null : Number(r.quantite_pieces),
      prix_par_quantite: r.prix_par_quantite === null ? null : Number(r.prix_par_quantite),
      tarif: r.tarif === null ? null : Number(r.tarif),
      prix: r.prix === null ? null : Number(r.prix),
      unite_prix: r.unite_prix,
      pu_achat: r.pu_achat === null ? null : Number(r.pu_achat),
      forfait_ht: r.forfait_ht ?? null,
      minimum_facturation_ht: r.minimum_facturation_ht ?? null,
      tva_achat: r.tva_achat === null ? null : Number(r.tva_achat),
      total_achat_ht: r.total_achat_ht === null ? null : Number(r.total_achat_ht),
      total_achat_ttc: r.total_achat_ttc === null ? null : Number(r.total_achat_ttc),
      designation: r.designation,
      designation_2: r.designation_2,
      designation_3: r.designation_3,
    });
  }
  return out;
}

export async function repoUpdatePieceTechnique(
  id: string,
  patch: UpdatePieceTechniqueBodyDTO,
  audit: AuditContext
): Promise<PieceTechnique | null> {
  const client = await db.connect();
  const sets: string[] = [];
  const values: unknown[] = [];
  const push = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };

  if (patch.client_id !== undefined) sets.push(`client_id = ${push(patch.client_id)}`);
  if (patch.article_id !== undefined) sets.push(`article_id = ${push(patch.article_id)}::uuid`);
  if (patch.root_piece_technique_id !== undefined) sets.push(`root_piece_technique_id = ${push(patch.root_piece_technique_id)}::uuid`);
  if (patch.parent_piece_technique_id !== undefined) sets.push(`parent_piece_technique_id = ${push(patch.parent_piece_technique_id)}::uuid`);
  if (patch.version_number !== undefined) sets.push(`version_number = ${push(patch.version_number)}::int`);
  if (patch.code_client !== undefined) sets.push(`code_client = ${push(patch.code_client)}`);
  if (patch.client_name !== undefined) sets.push(`client_name = ${push(patch.client_name)}`);
  // #413 — Compatibility input only: an old client may still send `famille_id`,
  // but a PATCH must never erase an historical family assignment. New PTs are
  // created without a family (see the creation path).
  if (patch.name_piece !== undefined) sets.push(`name_piece = ${push(patch.name_piece)}`);
  if (patch.designation !== undefined) sets.push(`designation = ${push(patch.designation)}`);
  if (patch.designation_2 !== undefined) sets.push(`designation_2 = ${push(patch.designation_2)}`);
  if (patch.designation_t1 !== undefined) sets.push(`designation_t1 = ${push(patch.designation_t1 || null)}`);
  if (patch.designation_t2 !== undefined) sets.push(`designation_t2 = ${push(patch.designation_t2 || null)}`);
  if (patch.prix_unitaire !== undefined) sets.push(`prix_unitaire = ${push(patch.prix_unitaire)}`);
  if (patch.cycle !== undefined) sets.push(`cycle = ${push(patch.cycle)}`);
  if (patch.cycle_fabrication !== undefined) sets.push(`cycle_fabrication = ${push(patch.cycle_fabrication)}`);
  if (patch.ensemble !== undefined) sets.push(`ensemble = ${push(patch.ensemble)}`);
  if (patch.quality_levels !== undefined) sets.push(`quality_levels = ${push(patch.quality_levels)}::text[]`);
  if (patch.piece_critique !== undefined) sets.push(`piece_critique = ${push(patch.piece_critique)}`);

  sets.push(`updated_at = now()`);
  sets.push(`updated_by = ${push(audit.user_id)}`);

  const where: string[] = [];
  where.push(`id = ${push(id)}::uuid`);
  where.push(`deleted_at IS NULL`);
  if (patch.expected_updated_at !== undefined) {
    where.push(`updated_at = ${push(patch.expected_updated_at)}::timestamptz`);
  }

  const sql = `
    UPDATE pieces_techniques
    SET ${sets.join(", ")}
    WHERE ${where.join(" AND ")}
    RETURNING id::text AS id
  `;

  try {
    await client.query("BEGIN");

    const previous = patch.client_id ? (await client.query<{ client_id: string | null }>(
      `SELECT client_id FROM public.pieces_techniques WHERE id=$1::uuid AND deleted_at IS NULL FOR NO KEY UPDATE`,
      [id],
    )).rows[0] : null;
    const res = await client.query<{ id: string }>(sql, values);
    const row = res.rows[0] ?? null;
    if (!row) {
      const exists = await client.query<{ ok: number }>(
        `SELECT 1::int AS ok FROM pieces_techniques WHERE id = $1::uuid AND deleted_at IS NULL`,
        [id]
      );
      if (!exists.rows[0]?.ok) {
        await client.query("ROLLBACK");
        return null;
      }
      throw new HttpError(409, "CONCURRENT_MODIFICATION", "Record was modified by another user");
    }

    const articleClients = previous && patch.client_id
      ? await syncFabricatedArticleTechnicalClientTx(client, id, previous.client_id, patch.client_id, audit.user_id)
      : null;
    await insertAuditLog(client, audit, {
      action: "pieces-techniques.update",
      entity_type: "pieces_techniques",
      entity_id: id,
      details: {
        patch,
        ...(articleClients ? { fabricated_article_clients: articleClients } : {}),
      },
    });

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    if ((err as { constraint?: string } | null)?.constraint === "pieces_techniques_commercial_scope_ck") {
      throw new HttpError(422, "CRP_CLIENT_FORBIDDEN", "Une pièce CRP ne peut pas être associée à un client.");
    }
    throw err;
  } finally {
    client.release();
  }

  return repoGetPieceTechnique(id, includesSetForCreate());
}

export async function repoDeletePieceTechnique(id: string, audit: AuditContext): Promise<boolean> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const existing = await client.query<{ code_piece: string; designation: string }>(
      `
        SELECT code_piece, designation
        FROM pieces_techniques
        WHERE id = $1::uuid AND deleted_at IS NULL
        FOR UPDATE
      `,
      [id]
    );
    const base = existing.rows[0] ?? null;
    if (!base) {
      await client.query("ROLLBACK");
      return false;
    }

    const archivedCode = base.code_piece.startsWith("ARCH-") ? base.code_piece : `ARCH-${base.code_piece}`;
    const collision = await client.query<{ id: string }>(
      `SELECT id::text AS id
         FROM pieces_techniques
        WHERE code_piece = $2
          AND id <> $1::uuid
        LIMIT 1
        FOR KEY SHARE`,
      [id, archivedCode]
    );
    if (collision.rows[0]) {
      throw new HttpError(409, "ARCHIVE_CODE_CONFLICT", "Le code archivé existe déjà ; la pièce n'a pas été supprimée.");
    }

    const upd = await client.query(
      `
        UPDATE pieces_techniques
        SET code_piece = $3, deleted_at = now(), deleted_by = $2, updated_at = now(), updated_by = $2
        WHERE id = $1::uuid AND deleted_at IS NULL
      `,
      [id, audit.user_id, archivedCode]
    );
    if ((upd.rowCount ?? 0) === 0) {
      await client.query("ROLLBACK");
      return false;
    }

    await insertAuditLog(client, audit, {
      action: "pieces-techniques.delete",
      entity_type: "pieces_techniques",
      entity_id: id,
      details: {
        code_piece: base.code_piece,
        archived_code_piece: archivedCode,
        designation: base.designation,
      },
    });

    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** OF preparation can activate its draft piece; it never restarts an obsolete piece or production. */
export async function activatePreparedPieceTx(tx: PoolClient, id: string, audit: AuditContext, origin: 'OF' | 'PT' = 'OF') {
  const row = (await tx.query<{statut:PieceTechniqueStatut}>(`SELECT statut::text FROM public.pieces_techniques
    WHERE id=$1::uuid AND deleted_at IS NULL FOR UPDATE`,[id])).rows[0];
  if (!row) throw new HttpError(404,'PIECE_NOT_FOUND','Pièce technique introuvable.');
  if (row.statut === 'OBSOLETE') throw new HttpError(409,'PIECE_OBSOLETE','Une pièce obsolète ne peut pas être activée par la préparation.');
  if (row.statut !== 'DRAFT') return;
  const commentaire = origin === 'PT' ? 'Activation lors de la finalisation de la pièce technique.' : 'Activation lors de la validation du dossier de préparation OF.';
  // PostgreSQL infers the target type for the literal on both boolean and historical numeric columns.
  await tx.query(`UPDATE public.pieces_techniques SET statut='ACTIVE',en_fabrication='0',updated_by=$2,updated_at=now()
    WHERE id=$1::uuid`,[id,audit.user_id]);
  await tx.query(`INSERT INTO public.pieces_techniques_historique(piece_technique_id,user_id,ancien_statut,nouveau_statut,commentaire)
    VALUES($1::uuid,$2,'DRAFT','ACTIVE',$3)`,[id,audit.user_id,commentaire]);
  await insertAuditLog(tx,audit,{action:'pieces-techniques.status',entity_type:'pieces_techniques',entity_id:id,
    details:{from:'DRAFT',to:'ACTIVE',commentaire}});
}

export async function repoUpdatePieceTechniqueStatus(
  id: string,
  ancienStatut: PieceTechniqueStatut,
  nouveauStatut: PieceTechniqueStatut,
  commentaire: string | null,
  expectedUpdatedAt: string | undefined,
  audit: AuditContext
): Promise<PieceTechnique | null> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const lock = await client.query<{ statut: PieceTechniqueStatut }>(
      `
        SELECT statut::text AS statut
        FROM pieces_techniques
        WHERE id = $1::uuid
          AND deleted_at IS NULL
          AND ($2::timestamptz IS NULL OR updated_at = $2::timestamptz)
        FOR UPDATE
      `,
      [id, expectedUpdatedAt ?? null]
    );
    if (!lock.rows[0]) {
      const exists = await client.query<{ ok: number }>(
        `SELECT 1::int AS ok FROM pieces_techniques WHERE id = $1::uuid AND deleted_at IS NULL`,
        [id]
      );
      if (!exists.rows[0]?.ok) {
        await client.query("ROLLBACK");
        return null;
      }
      throw new HttpError(409, "CONCURRENT_MODIFICATION", "Record was modified by another user");
    }

    const enFabrication = nouveauStatut === "IN_FABRICATION";
    await client.query(
      `
        UPDATE pieces_techniques
        SET statut = $2, en_fabrication = $3, updated_by = $4, updated_at = now()
        WHERE id = $1::uuid
      `,
      [id, nouveauStatut, enFabrication ? 1 : 0, audit.user_id]
    );

    await client.query(
      `
        INSERT INTO pieces_techniques_historique (piece_technique_id, user_id, ancien_statut, nouveau_statut, commentaire)
        VALUES ($1::uuid, $2, $3, $4, $5)
      `,
      [id, audit.user_id, ancienStatut, nouveauStatut, commentaire]
    );

    await insertAuditLog(client, audit, {
      action: "pieces-techniques.status",
      entity_type: "pieces_techniques",
      entity_id: id,
      details: {
        from: ancienStatut,
        to: nouveauStatut,
        commentaire,
      },
    });

    await client.query("COMMIT");
    return repoGetPieceTechnique(id, new Set());
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

function buildDuplicateCode(baseCode: string, attempt: number): string {
  if (attempt <= 1) return `${baseCode}-COPIE`;
  return `${baseCode}-COPIE-${attempt}`;
}

export async function repoDuplicatePieceTechnique(id: string, userId: number | null): Promise<PieceTechnique | null> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const original = await client.query<PieceTechniqueCoreRow>(
      `
        SELECT
          p.id::text AS id,
          p.created_at::text AS created_at,
          p.updated_at::text AS updated_at,
          p.client_id,
          p.commercial_scope,
          p.created_by,
          p.updated_by,
          p.famille_id::text AS famille_id,
          p.name_piece,
          p.code_piece,
          p.designation,
          p.designation_2,
          p.prix_unitaire::float8 AS prix_unitaire,
          p.statut::text AS statut,
          p.en_fabrication::int AS en_fabrication,
          p.cycle,
          p.cycle_fabrication,
          p.code_client,
          p.client_name,
          p.ensemble
        FROM pieces_techniques p
        WHERE p.id = $1::uuid
          AND p.deleted_at IS NULL
        FOR UPDATE
      `,
      [id]
    );
    const o = original.rows[0];
    if (!o) {
      await client.query("ROLLBACK");
      return null;
    }
    if (o.commercial_scope === "CRP") {
      throw new HttpError(409, "VERSION_WORKFLOW_REQUIRED", "Créez une nouvelle version de la pièce CRP ou créez une nouvelle pièce.");
    }

    const bom = await client.query<BomRow>(
      `
        SELECT
          id::text AS id,
          child_piece_technique_id::text AS child_piece_id,
          rang::int AS rang,
          quantite::float8 AS quantite,
          repere,
          designation
        FROM pieces_techniques_nomenclature
        WHERE parent_piece_technique_id = $1::uuid
        ORDER BY rang ASC, id ASC
      `,
      [id]
    );
    const operations = await client.query<OperationRow>(
      `
        SELECT
          id::text AS id,
          phase::int AS phase,
          designation,
          designation_2,
          cf_id::text AS cf_id,
          prix::float8 AS prix,
          coef::float8 AS coef,
          tp::float8 AS tp,
          tf_unit::float8 AS tf_unit,
          qte::float8 AS qte,
          taux_horaire::float8 AS taux_horaire,
          temps_total::float8 AS temps_total,
          cout_mo::float8 AS cout_mo
        FROM pieces_techniques_operations
        WHERE piece_technique_id = $1::uuid
        ORDER BY phase ASC, id ASC
      `,
      [id]
    );
    const achats = await client.query<AchatRow>(
      `
        SELECT
          id::text AS id,
          type_achat, article_id, alternative_article_ids,
          (SELECT art.traceability FROM public.articles art WHERE art.id=pieces_techniques_achats.article_id) AS traceability,
          phase,
          famille_piece_id::text AS famille_piece_id,
          nom,
          fournisseur_id::text AS fournisseur_id,
          fournisseur_nom,
          fournisseur_code,
          quantite::float8 AS quantite,
          quantite_brut_mm::float8 AS quantite_brut_mm,
          longueur_mm::float8 AS longueur_mm,
          coefficient_chute::float8 AS coefficient_chute, planned_blank_count, usable_blank_count,
          quantite_pieces::float8 AS quantite_pieces,
          prix_par_quantite::float8 AS prix_par_quantite,
          tarif::float8 AS tarif,
          prix::float8 AS prix,
          unite_prix,
          pu_achat::float8 AS pu_achat,
          forfait_ht::float8 AS forfait_ht,
          minimum_facturation_ht::float8 AS minimum_facturation_ht,
          tva_achat::float8 AS tva_achat,
          total_achat_ht::float8 AS total_achat_ht,
          total_achat_ttc::float8 AS total_achat_ttc,
          designation,
          designation_2,
          designation_3
        FROM pieces_techniques_achats
        WHERE piece_technique_id = $1::uuid
        ORDER BY phase NULLS LAST, id ASC
      `,
      [id]
    );

    const statut: PieceTechniqueStatut = "DRAFT";
    const enFabrication = 0;

    let newRow: PieceTechniqueCoreRow | null = null;
    for (let attempt = 1; attempt <= 20; attempt++) {
      const code = buildDuplicateCode(o.code_piece, attempt);
      try {
        const ins = await client.query<PieceTechniqueCoreRow>(
          `
            INSERT INTO pieces_techniques (
              client_id, created_by, updated_by,
              famille_id, name_piece, code_piece, designation, designation_2,
              prix_unitaire, statut, en_fabrication, cycle, cycle_fabrication,
              code_client, client_name, ensemble
            )
            VALUES (
              $1, $2, $3, $4,
              $5, $6, $7, $8,
              $9, $10, $11, $12, $13,
              $14, $15, $16
            )
            RETURNING
              id::text AS id,
              created_at::text AS created_at,
              updated_at::text AS updated_at,
              client_id,
              created_by,
              updated_by,
              famille_id::text AS famille_id,
              name_piece,
              code_piece,
              designation,
              designation_2,
              prix_unitaire::float8 AS prix_unitaire,
              statut::text AS statut,
              en_fabrication::int AS en_fabrication,
              cycle,
              cycle_fabrication,
              code_client,
              client_name,
              ensemble
          `,
          [
            o.client_id,
            userId,
            userId,
            // A duplicate is a new PT: do not propagate the historical family.
            null,
            o.name_piece,
            code,
            o.designation,
            o.designation_2,
            o.prix_unitaire,
            statut,
            enFabrication,
            o.cycle,
            o.cycle_fabrication,
            o.code_client,
            o.client_name,
            o.ensemble,
          ]
        );
        newRow = ins.rows[0] ?? null;
        break;
      } catch (e: unknown) {
        if (isPgUniqueViolation(e)) continue;
        throw e;
      }
    }

    if (!newRow) throw new HttpError(409, "CONFLICT", "Unable to allocate unique code_piece for duplicate");
    const newId = newRow.id;

    if (bom.rows.length) {
      for (const l of bom.rows) {
        await client.query(
          `
            INSERT INTO pieces_techniques_nomenclature (
              parent_piece_technique_id,
              child_piece_technique_id,
              rang,
              quantite,
              repere,
              designation
            )
            VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
          `,
          [newId, l.child_piece_id, l.rang, l.quantite, l.repere ?? null, l.designation ?? null]
        );
      }
    }
    if (operations.rows.length) {
      for (const op of operations.rows) {
        await client.query(
          `
            INSERT INTO pieces_techniques_operations (
              piece_technique_id,
              cf_id,
              phase,
              designation,
              designation_2,
              prix,
              coef,
              tp,
              tf_unit,
              qte,
              taux_horaire,
              temps_total,
              cout_mo
            )
            VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
          `,
          [
            newId,
            op.cf_id ?? null,
            op.phase,
            op.designation,
            op.designation_2 ?? null,
            op.prix,
            op.coef,
            op.tp,
            op.tf_unit,
            op.qte,
            op.taux_horaire,
            op.temps_total,
            op.cout_mo,
          ]
        );
      }
    }
    if (achats.rows.length) {
      for (const a of achats.rows) {
        await client.query(
          `
            INSERT INTO pieces_techniques_achats (
              piece_technique_id,
              phase,
              famille_piece_id,
              nom,
              fournisseur_id,
              fournisseur_nom,
              fournisseur_code,
              quantite,
              quantite_brut_mm,
              longueur_mm,
              coefficient_chute,
              quantite_pieces,
              prix_par_quantite,
              tarif,
              prix,
              unite_prix,
              pu_achat,
              tva_achat,
              total_achat_ht,
              total_achat_ttc,
              designation,
              designation_2,
              designation_3, forfait_ht, minimum_facturation_ht, type_achat, article_id, alternative_article_ids, planned_blank_count, usable_blank_count
            )
            VALUES (
              $1::uuid,$2,$3::uuid,$4,$5::uuid,$6,$7,$8,
              $9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27::uuid,$28::uuid[],$29,$30
            )
          `,
          [
            newId,
            a.phase ?? null,
            a.famille_piece_id ?? null,
            a.nom ?? null,
            a.fournisseur_id ?? null,
            a.fournisseur_nom ?? null,
            a.fournisseur_code ?? null,
            a.quantite,
            a.quantite_brut_mm ?? null,
            a.longueur_mm ?? null,
            blankLossFactor(a),
            a.quantite_pieces ?? null,
            a.prix_par_quantite ?? null,
            a.tarif ?? null,
            a.prix ?? null,
            a.unite_prix ?? null,
            a.pu_achat ?? null,
            a.tva_achat ?? null,
            a.total_achat_ht ?? null,
            a.total_achat_ttc ?? null,
            a.designation ?? null,
            a.designation_2 ?? null,
            a.designation_3 ?? null,
            a.forfait_ht ?? null,
            a.minimum_facturation_ht ?? null,
            a.type_achat ?? 'DIVERS',
            a.article_id ?? null,
            a.alternative_article_ids ?? [], a.planned_blank_count ?? null, a.usable_blank_count ?? null,
          ]
        );
      }
    }

    await client.query(
      `
        INSERT INTO pieces_techniques_historique (piece_technique_id, user_id, ancien_statut, nouveau_statut, commentaire)
        VALUES ($1::uuid, $2, $3, $4, $5)
      `,
      [newId, userId, null, statut, `Duplicated from piece technique ${id}`]
    );

    // The duplicate is a distinct root aggregate. Queue only after all copied
    // BOM/operation/purchase rows and its creation history exist, so a queue
    // failure rolls the entire duplicate back with the same transaction.
    await queueCreationPdfArchive(client, buildTechnicalPieceCreationSnapshotInput({
      id: newId,
      code: newRow.code_piece,
      designation: newRow.designation,
      clientId: newRow.client_id,
      clientName: newRow.client_name,
      status: statut,
      sourceRevision: newRow.updated_at,
      actorUserId: userId,
      articleId: null,
      familyId: null,
      pieceVersion: 1,
      copiedFromCode: o.code_piece,
    }));

    await client.query("COMMIT");
    return repoGetPieceTechnique(newId, includesSetForCreate());
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function ensurePieceTechniqueExists(client: PoolClient, pieceTechniqueId: string): Promise<boolean> {
  const res = await client.query<{ ok: number }>(
    "SELECT 1::int AS ok FROM pieces_techniques WHERE id = $1::uuid AND deleted_at IS NULL",
    [pieceTechniqueId]
  );
  return Boolean(res.rows[0]?.ok);
}

async function wouldCreateBomCycle(client: PoolClient, parentId: string, childId: string): Promise<boolean> {
  if (parentId === childId) return true;
  const res = await client.query<{ found: number }>(
    `
      WITH RECURSIVE descendants AS (
        SELECT
          child_piece_technique_id,
          ARRAY[parent_piece_technique_id, child_piece_technique_id]::uuid[] AS path_ids,
          1::int AS depth
        FROM pieces_techniques_nomenclature
        WHERE parent_piece_technique_id = $1::uuid
        UNION ALL
        SELECT
          n.child_piece_technique_id,
          d.path_ids || n.child_piece_technique_id,
          d.depth + 1
        FROM pieces_techniques_nomenclature n
        JOIN descendants d ON n.parent_piece_technique_id = d.child_piece_technique_id
        WHERE d.depth < 50
          AND NOT n.child_piece_technique_id = ANY(d.path_ids)
      )
      SELECT 1::int AS found
      FROM descendants
      WHERE child_piece_technique_id = $2::uuid
      LIMIT 1
    `,
    [childId, parentId]
  );
  return Boolean(res.rows[0]?.found);
}

async function ensureBomLinkAllowed(client: PoolClient, parentId: string, childId: string): Promise<void> {
  const childExists = await ensurePieceTechniqueExists(client, childId);
  if (!childExists) {
    throw new HttpError(422, "CHILD_PIECE_TECHNIQUE_NOT_FOUND", "Child piece technique not found");
  }

  const cycle = await wouldCreateBomCycle(client, parentId, childId);
  if (cycle) throw new HttpError(409, "BOM_CYCLE", "This line would create a fabrication tree cycle");
}

type BomParent = {
  bom_version_id: string | null;
  resolved_version_id: string | null;
  plan_version: string | null;
  sans_version: boolean;
  plan_reference: string | null;
  indice: string | null;
  indice_externe_original: string | null;
  code_piece: string;
  client_id: string | null;
  code_client: string | null;
  client_name: string | null;
  commercial_scope: "CLIENTS" | "CRP" | null;
};

async function lockBomParent(client: PoolClient, pieceId: string, versionId?: string | null): Promise<BomParent | null> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('piece-bom:' || $1::text, 0))", [pieceId]);
  const result = await client.query<BomParent>(
    `SELECT v.id AS resolved_version_id,
      CASE WHEN EXISTS (
        SELECT 1 FROM public.pieces_techniques_nomenclature n
        WHERE n.parent_piece_technique_id = p.id AND n.parent_piece_technique_version_id IS NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM public.pieces_techniques_nomenclature n
        WHERE n.parent_piece_technique_id = p.id AND n.parent_piece_technique_version_id IS NOT NULL
      ) THEN NULL ELSE v.id END AS bom_version_id,
      v.plan_reference, v.indice, v.indice_externe_original, v.plan_version, v.sans_version,
      COALESCE(v.code_metier, p.code_piece) AS code_piece,
      p.client_id, p.code_client, p.client_name, p.commercial_scope
    FROM public.pieces_techniques p
    LEFT JOIN LATERAL (
      SELECT id, plan_reference, indice, indice_externe_original, code_metier, plan_version,sans_version
      FROM public.piece_technique_versions
      WHERE piece_technique_id = p.id AND
        (id = $2::uuid OR ($2::uuid IS NULL AND statut <> 'OBSOLETE'))
      ORDER BY CASE statut WHEN 'APPLICABLE' THEN 0 ELSE 1 END, created_at DESC
      LIMIT 1
      FOR UPDATE
    ) v ON true
    WHERE p.id = $1::uuid`,
    [pieceId, versionId ?? null]
  );
  const parent = result.rows[0] ?? null;
  if (parent && versionId && !parent.resolved_version_id) {
    throw new HttpError(422, "BOM_PARENT_VERSION_MISMATCH", "Cet indice n’appartient pas à la pièce mère.");
  }
  return parent;
}

async function nextBomPosition(client: PoolClient, parentId: string, versionId: string | null) {
  const rows = await client.query<{rang: number}>(`
    SELECT rang::int FROM public.pieces_techniques_nomenclature
    WHERE parent_piece_technique_id=$1::uuid
      AND parent_piece_technique_version_id IS NOT DISTINCT FROM $2::uuid
      AND rang BETWEEN 1 AND 99`, [parentId, versionId]);
  const used = new Set(rows.rows.map(row => row.rang));
  const next = Math.max(0, ...used) + 1;
  if (next <= 99) return next;
  for (let n = 1; n <= 99; n++) if (!used.has(n)) return n;
  throw new HttpError(409, "BOM_FULL", "La limite de 99 sous-pièces est atteinte.");
}

async function insertRankedBomLine(
  client: PoolClient, pieceTechniqueId: string, versionId: string | null, body: AddBomLineBodyDTO
): Promise<BomLine> {
  const existing = await client.query(
    `SELECT 1 FROM public.pieces_techniques_nomenclature
     WHERE parent_piece_technique_id = $1::uuid AND parent_piece_technique_version_id IS NOT DISTINCT FROM $2::uuid
       AND rang = $3 LIMIT 1`,
    [pieceTechniqueId, versionId, body.rang]
  );
  if (existing.rows.length) {
    throw new HttpError(409, "BOM_RANK_TAKEN", "Ce rang est déjà utilisé dans cet assemblage.");
  }
  await ensureBomLinkAllowed(client, pieceTechniqueId, body.child_piece_id);

  const ins = await client.query<BomRow>(
    `
      INSERT INTO pieces_techniques_nomenclature (
        parent_piece_technique_id,
        child_piece_technique_id,
        parent_piece_technique_version_id,
        child_piece_technique_version_id,
        rang,
        quantite,
        repere,
        designation
      )
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8)
      RETURNING
        id::text AS id,
        child_piece_technique_id::text AS child_piece_id,
        rang::int AS rang,
        quantite::float8 AS quantite,
        repere,
        designation
    `,
    [
      pieceTechniqueId,
      body.child_piece_id,
      versionId,
      body.child_piece_technique_version_id ?? null,
      body.rang,
      body.quantite,
      body.repere ?? null,
      body.designation ?? null,
    ]
  );
  const r = ins.rows[0];
  return {
    id: r.id,
    child_piece_id: r.child_piece_id,
    rang: r.rang,
    quantite: Number(r.quantite),
    repere: r.repere,
    designation: r.designation,
  };
}

export async function repoAddBomLine(pieceTechniqueId: string, body: AddBomLineBodyDTO): Promise<BomLine | null> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const parent = await lockBomParent(client, pieceTechniqueId, body.parent_piece_technique_version_id);
    if (!parent) {
      await client.query("ROLLBACK");
      return null;
    }
    const line = await insertRankedBomLine(client, pieceTechniqueId, parent.bom_version_id, body);
    await client.query("COMMIT");
    return line;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function repoUpdateBomLine(
  pieceTechniqueId: string,
  lineId: string,
  body: UpdateBomLineBodyDTO
): Promise<BomLine | null> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('piece-bom:' || $1::text, 0))", [pieceTechniqueId]);

    if (body.rang !== undefined || body.parent_piece_technique_version_id !== undefined) {
      const current = await client.query<{ rang: number; version_id: string | null }>(
        `SELECT rang, parent_piece_technique_version_id AS version_id
         FROM public.pieces_techniques_nomenclature WHERE id = $1::uuid AND parent_piece_technique_id = $2::uuid`,
        [lineId, pieceTechniqueId]
      );
      const row = current.rows[0];
      if (row && ((body.rang !== undefined && body.rang !== row.rang)
        || (body.parent_piece_technique_version_id !== undefined && body.parent_piece_technique_version_id !== row.version_id))) {
        throw new HttpError(409, "BOM_REORDER_DISABLED", "Le rang est fixé à l’ajout de la sous-pièce.");
      }
    }

    if (body.child_piece_id !== undefined) {
      await ensureBomLinkAllowed(client, pieceTechniqueId, body.child_piece_id);
    }

    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };

    if (body.child_piece_id !== undefined) sets.push(`child_piece_technique_id = ${push(body.child_piece_id)}::uuid`);
    if (body.parent_piece_technique_version_id !== undefined)
      sets.push(`parent_piece_technique_version_id = ${push(body.parent_piece_technique_version_id)}::uuid`);
    if (body.child_piece_technique_version_id !== undefined)
      sets.push(`child_piece_technique_version_id = ${push(body.child_piece_technique_version_id)}::uuid`);
    if (body.rang !== undefined) sets.push(`rang = ${push(body.rang)}`);
    if (body.quantite !== undefined) sets.push(`quantite = ${push(body.quantite)}`);
    if (body.repere !== undefined) sets.push(`repere = ${push(body.repere)}`);
    if (body.designation !== undefined) sets.push(`designation = ${push(body.designation)}`);

    if (!sets.length) {
      await client.query("ROLLBACK");
      return await repoGetBomLine(pieceTechniqueId, lineId);
    }

    const sql = `
      UPDATE pieces_techniques_nomenclature
      SET ${sets.join(", ")}
      WHERE id = ${push(lineId)}::uuid AND parent_piece_technique_id = ${push(pieceTechniqueId)}::uuid
      RETURNING
        id::text AS id,
        child_piece_technique_id::text AS child_piece_id,
        rang::int AS rang,
        quantite::float8 AS quantite,
        repere,
        designation
    `;
    const res = await client.query<BomRow>(sql, values);
    const r = res.rows[0];
    if (!r) {
      await client.query("ROLLBACK");
      return null;
    }

    await client.query("COMMIT");
    return {
      id: r.id,
      child_piece_id: r.child_piece_id,
      rang: r.rang,
      quantite: Number(r.quantite),
      repere: r.repere,
      designation: r.designation,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function repoGetBomLine(pieceTechniqueId: string, lineId: string): Promise<BomLine | null> {
  const res = await db.query<BomRow>(
    `
      SELECT
        id::text AS id,
        child_piece_technique_id::text AS child_piece_id,
        rang::int AS rang,
        quantite::float8 AS quantite,
        repere,
        designation
      FROM pieces_techniques_nomenclature
      WHERE id = $1::uuid AND parent_piece_technique_id = $2::uuid
    `,
    [lineId, pieceTechniqueId]
  );
  const r = res.rows[0];
  if (!r) return null;
  return {
    id: r.id,
    child_piece_id: r.child_piece_id,
    rang: r.rang,
    quantite: Number(r.quantite),
    repere: r.repere,
    designation: r.designation,
  };
}

export async function repoDeleteBomLine(pieceTechniqueId: string, lineId: string): Promise<boolean> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('piece-bom:' || $1::text, 0))", [pieceTechniqueId]);
    const { rowCount } = await client.query(
      `DELETE FROM pieces_techniques_nomenclature WHERE id = $1::uuid AND parent_piece_technique_id = $2::uuid`,
      [lineId, pieceTechniqueId]
    );
    await client.query("COMMIT");
    return (rowCount ?? 0) > 0;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function repoReorderBom(_pieceTechniqueId: string, _order: string[]): Promise<BomLine[] | null> {
  throw new HttpError(409, "BOM_REORDER_DISABLED", "Le rang est fixé à l’ajout de la sous-pièce.");
}

export async function repoAddOperation(pieceTechniqueId: string, body: AddOperationBodyDTO & { temps_total: number; cout_mo: number }) {
  const exists = await db.query<{ ok: number }>(
    "SELECT 1::int AS ok FROM pieces_techniques WHERE id = $1::uuid",
    [pieceTechniqueId]
  );
  if (!exists.rows[0]?.ok) return null;

  const res = await db.query<OperationRow>(
    `
      INSERT INTO pieces_techniques_operations (
        piece_technique_id,
        cf_id,
        phase,
        designation,
        designation_2,
        prix,
        coef,
        tp,
        tf_unit,
        qte,
        taux_horaire,
        temps_total,
        cout_mo
      )
      VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING
        id::text AS id,
        phase::int AS phase,
        designation,
        designation_2,
        cf_id::text AS cf_id,
        prix::float8 AS prix,
        coef::float8 AS coef,
        tp::float8 AS tp,
        tf_unit::float8 AS tf_unit,
        qte::float8 AS qte,
        taux_horaire::float8 AS taux_horaire,
        temps_total::float8 AS temps_total,
        cout_mo::float8 AS cout_mo
    `,
    [
      pieceTechniqueId,
      body.cf_id ?? null,
      body.phase,
      body.designation,
      body.designation_2 ?? null,
      body.prix ?? 0,
      body.coef,
      body.tp,
      body.tf_unit,
      body.qte,
      body.taux_horaire,
      body.temps_total,
      body.cout_mo,
    ]
  );
  const r = res.rows[0];
  return {
    id: r.id,
    phase: r.phase,
    designation: r.designation,
    designation_2: r.designation_2,
    cf_id: r.cf_id,
    prix: Number(r.prix),
    coef: Number(r.coef),
    tp: Number(r.tp),
    tf_unit: Number(r.tf_unit),
    qte: Number(r.qte),
    taux_horaire: Number(r.taux_horaire),
    temps_total: Number(r.temps_total),
    cout_mo: Number(r.cout_mo),
  };
}

export async function repoUpdateOperation(
  pieceTechniqueId: string,
  opId: string,
  body: UpdateOperationBodyDTO & { temps_total: number; cout_mo: number }
): Promise<Operation | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  const push = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };

  if (body.phase !== undefined) sets.push(`phase = ${push(body.phase)}`);
  if (body.designation !== undefined) sets.push(`designation = ${push(body.designation)}`);
  if (body.designation_2 !== undefined) sets.push(`designation_2 = ${push(body.designation_2)}`);
  if (body.cf_id !== undefined) sets.push(`cf_id = ${push(body.cf_id)}::uuid`);
  if (body.prix !== undefined) sets.push(`prix = ${push(body.prix)}`);
  if (body.coef !== undefined) sets.push(`coef = ${push(body.coef)}`);
  if (body.tp !== undefined) sets.push(`tp = ${push(body.tp)}`);
  if (body.tf_unit !== undefined) sets.push(`tf_unit = ${push(body.tf_unit)}`);
  if (body.qte !== undefined) sets.push(`qte = ${push(body.qte)}`);
  if (body.taux_horaire !== undefined) sets.push(`taux_horaire = ${push(body.taux_horaire)}`);

  // Always keep computed fields aligned when any related numeric changes are posted
  sets.push(`temps_total = ${push(body.temps_total)}`);
  sets.push(`cout_mo = ${push(body.cout_mo)}`);

  const sql = `
    UPDATE pieces_techniques_operations
    SET ${sets.join(", ")}
    WHERE id = ${push(opId)}::uuid AND piece_technique_id = ${push(pieceTechniqueId)}::uuid
    RETURNING
      id::text AS id,
      phase::int AS phase,
      designation,
      designation_2,
      cf_id::text AS cf_id,
      prix::float8 AS prix,
      coef::float8 AS coef,
      tp::float8 AS tp,
      tf_unit::float8 AS tf_unit,
      qte::float8 AS qte,
      taux_horaire::float8 AS taux_horaire,
      temps_total::float8 AS temps_total,
      cout_mo::float8 AS cout_mo
  `;
  const res = await db.query<OperationRow>(sql, values);
  const r = res.rows[0];
  if (!r) return null;
  return {
    id: r.id,
    phase: r.phase,
    designation: r.designation,
    designation_2: r.designation_2,
    cf_id: r.cf_id,
    prix: Number(r.prix),
    coef: Number(r.coef),
    tp: Number(r.tp),
    tf_unit: Number(r.tf_unit),
    qte: Number(r.qte),
    taux_horaire: Number(r.taux_horaire),
    temps_total: Number(r.temps_total),
    cout_mo: Number(r.cout_mo),
  };
}

export async function repoDeleteOperation(pieceTechniqueId: string, opId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `DELETE FROM pieces_techniques_operations WHERE id = $1::uuid AND piece_technique_id = $2::uuid`,
    [opId, pieceTechniqueId]
  );
  return (rowCount ?? 0) > 0;
}

export async function repoReorderOperations(pieceTechniqueId: string, order: string[]): Promise<Operation[] | null> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM pieces_techniques_operations WHERE piece_technique_id = $1::uuid`,
      [pieceTechniqueId]
    );
    const currentIds = new Set(current.rows.map((r) => r.id));
    for (const id of order) {
      if (!currentIds.has(id)) throw new HttpError(422, "INVALID_ORDER", "Order contains invalid operation id");
    }

    const params: unknown[] = [pieceTechniqueId];
    const cases: string[] = [];
    for (let i = 0; i < order.length; i++) {
      params.push(order[i]);
      params.push((i + 1) * 10);
      const idParam = `$${params.length - 1}`;
      const phaseParam = `$${params.length}`;
      cases.push(`WHEN id = ${idParam}::uuid THEN ${phaseParam}`);
    }
    const inList = order.map((_, i) => `$${2 + i * 2}`).join(", ");
    await client.query(
      `
        UPDATE pieces_techniques_operations
        SET phase = CASE ${cases.join(" ")} ELSE phase END
        WHERE piece_technique_id = $1::uuid AND id IN (${inList})
      `,
      params
    );
    await client.query("COMMIT");
    return repoListOperations(pieceTechniqueId);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function repoAddAchat(
  pieceTechniqueId: string,
  body: AddAchatBodyDTO & { total_achat_ht: number; total_achat_ttc: number },
  audit?: AuditContext
): Promise<Achat | null> {
  const client=await db.connect();
  try {
  await client.query("BEGIN");
    const saved = await addAchatTx(client, pieceTechniqueId, body, audit);
    await client.query("COMMIT");
    return saved;
  } catch (error) {
    await client.query("ROLLBACK");
    throw purchaseAlternativeError(error);
  } finally {
    client.release();
  }
}

/** Même écriture de nomenclature depuis une ligne d’achat ou une opération, dans la transaction appelante. */
export async function addAchatTx(
  client: PoolClient,
  pieceTechniqueId: string,
  body: AddAchatBodyDTO & { total_achat_ht: number; total_achat_ttc: number },
  audit?: AuditContext
): Promise<Achat | null> {
  const exists = await client.query<{ ok: number }>("SELECT 1::int AS ok FROM pieces_techniques WHERE id = $1::uuid", [pieceTechniqueId]);
  if (!exists.rows[0]?.ok) return null;
  const preparationOf = body.preparation_of && (body.gamme_operation_id || body.precut_operation_id)
    ? await lockPurchasePreparationOfTx(client, pieceTechniqueId, body.preparation_of)
    : undefined;

  if(body.type_achat==='MATIERE'){
    if(body.piece_technique_version_id)await client.query('SELECT 1 FROM public.piece_technique_versions WHERE id=$1::uuid FOR UPDATE',[body.piece_technique_version_id]);
    else await client.query('SELECT 1 FROM public.pieces_techniques WHERE id=$1::uuid FOR UPDATE',[pieceTechniqueId]);
    const count=Number((await client.query(`SELECT count(*) AS count FROM public.pieces_techniques_achats WHERE piece_technique_id=$1::uuid AND piece_technique_version_id IS NOT DISTINCT FROM $2::uuid AND type_achat='MATIERE'`,[pieceTechniqueId,body.piece_technique_version_id??null])).rows[0].count);
    if(count>=2)throw new HttpError(422,'MATERIAL_LIMIT_REACHED','Deux matières premières au maximum par dossier de pièce.');
  }
  if (body.precut_operation_id && (!audit || !preparationOf)) throw new HttpError(422,"PURCHASE_PRECUT_CONTEXT","Sélectionnez l’OF à préparer.");
  const precut = body.precut_operation_id && preparationOf ? await assertPrecutPurchaseTx(client,preparationOf,body) : null;
  if (body.gamme_operation_id && (!["TRAITEMENT", "MATIERE", "SOUS_TRAITANCE"].includes(body.type_achat)
    || !body.article_id || !body.piece_technique_version_id || !audit)) {
    throw new HttpError(422, "PS_OPERATION_CONTEXT", "Sélectionnez l’article et la version de pièce avant de rattacher une opération.");
  }
  if(body.gamme_operation_id && body.type_achat !== "SOUS_TRAITANCE"){
    const linked=body.type_achat === "MATIERE" ? (await client.query<{id:string;phase:number;designation:string;short_name:null}>(`SELECT o.id::text,o.phase,o.designation,NULL::text AS short_name FROM public.pieces_techniques_operations o JOIN public.gammes g ON g.id=o.gamme_id JOIN public.articles a ON a.id=$4::uuid AND a.article_category='matiere' AND a.is_active WHERE o.id=$1::uuid AND o.piece_technique_id=$2::uuid AND g.piece_technique_version_id=$3::uuid AND o.type_operation='DECOUPE' AND o.phase IS NOT NULL AND g.statut IN ('BROUILLON','EN_VALIDATION') FOR UPDATE OF o,g`,[body.gamme_operation_id,pieceTechniqueId,body.piece_technique_version_id,body.article_id])).rows[0] : (await client.query<{id:string;phase:number;designation:string;short_name:string|null}>(`
      SELECT o.id::text,o.phase,o.designation,f.designation_courte AS short_name
      FROM public.pieces_techniques_operations o JOIN public.gammes g ON g.id=o.gamme_id
      JOIN public.articles_traitement t ON t.article_id=$4::uuid AND t.piece_technique_id=$2::uuid
      JOIN public.surface_finish_revisions r ON r.id=t.finish_revision_id JOIN public.surface_finishes f ON f.id=r.finish_id
      WHERE o.id=$1::uuid AND g.piece_technique_version_id=$3::uuid AND o.piece_technique_id=$2::uuid
      AND o.type_operation='SOUS_TRAITANCE' AND o.phase IS NOT NULL AND g.statut IN ('BROUILLON','EN_VALIDATION') FOR UPDATE OF o,g`,
      [body.gamme_operation_id,pieceTechniqueId,body.piece_technique_version_id,body.article_id])).rows[0];
    if(!linked) throw new HttpError(422,"PS_OPERATION_MISMATCH","Choisissez une opération compatible dans une gamme modifiable du même indice et de la même révision : découpe pour une matière, sous-traitance pour un procédé spécial.");
    body={...body,phase:linked.phase};
  }
  const res = await client.query<AchatRow>(
    `
      INSERT INTO pieces_techniques_achats (
        piece_technique_id,
        phase,
        famille_piece_id,
        nom,
        fournisseur_id,
        fournisseur_nom,
        fournisseur_code,
        quantite,
        quantite_brut_mm,
        longueur_mm,
        coefficient_chute,
        quantite_pieces,
        prix_par_quantite,
        tarif,
        prix,
        unite_prix,
        pu_achat,
        tva_achat,
        total_achat_ht,
        total_achat_ttc,
        designation,
        designation_2,
        designation_3,
        type_achat,
        article_id,
        piece_technique_version_id, forfait_ht, minimum_facturation_ht, alternative_article_ids, planned_blank_count, usable_blank_count
      )
      VALUES (
        $1::uuid,$2,$3::uuid,$4,$5::uuid,$6,$7,$8,
        $9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25::uuid,$26::uuid,$27,$28,$29::uuid[],$30,$31
      )
      RETURNING
        id::text AS id,
        article_id::text AS article_id, alternative_article_ids,
        (SELECT art.traceability FROM public.articles art WHERE art.id=pieces_techniques_achats.article_id) AS traceability,
        piece_technique_version_id::text AS piece_technique_version_id,
        phase,
        famille_piece_id::text AS famille_piece_id,
        nom,
        fournisseur_id::text AS fournisseur_id,
        fournisseur_nom,
        fournisseur_code,
        quantite::float8 AS quantite,
        quantite_brut_mm::float8 AS quantite_brut_mm,
        longueur_mm::float8 AS longueur_mm,
        coefficient_chute::float8 AS coefficient_chute, planned_blank_count, usable_blank_count,
        quantite_pieces::float8 AS quantite_pieces,
        prix_par_quantite::float8 AS prix_par_quantite,
        tarif::float8 AS tarif,
        prix::float8 AS prix,
        unite_prix,
        pu_achat::float8 AS pu_achat,
        forfait_ht::float8 AS forfait_ht,
        minimum_facturation_ht::float8 AS minimum_facturation_ht,
        tva_achat::float8 AS tva_achat,
        total_achat_ht::float8 AS total_achat_ht,
        total_achat_ttc::float8 AS total_achat_ttc,
        designation,
        designation_2,
        designation_3,
        type_achat
    `,
    [
      pieceTechniqueId,
      body.phase ?? null,
      body.famille_piece_id ?? null,
      body.nom ?? null,
      body.fournisseur_id ?? null,
      body.fournisseur_nom ?? null,
      body.fournisseur_code ?? null,
      body.quantite,
      body.quantite_brut_mm ?? null,
      body.longueur_mm ?? null,
      blankLossFactor(body),
      body.quantite_pieces ?? null,
      body.prix_par_quantite ?? null,
      body.tarif ?? null,
      body.prix ?? null,
      body.unite_prix ?? null,
      body.pu_achat ?? null,
      body.tva_achat ?? null,
      body.total_achat_ht,
      body.total_achat_ttc,
      body.designation ?? null,
      body.designation_2 ?? null,
      body.designation_3 ?? null,
      body.type_achat ?? "DIVERS",
      body.article_id ?? null,
      body.piece_technique_version_id ?? null,
      body.forfait_ht ?? null,
      body.minimum_facturation_ht ?? null,
      body.alternative_article_ids ?? [], body.planned_blank_count ?? null, body.usable_blank_count ?? null,
    ]
  );

  const r = res.rows[0];
  const saved:Achat = {
    id: r.id,
    article_id: r.article_id,
    alternative_article_ids: r.alternative_article_ids,
    traceability: r.traceability,
    piece_technique_version_id: r.piece_technique_version_id,
    phase: r.phase,
    type_achat: (r.type_achat as TypeAchat) ?? "DIVERS",
    famille_piece_id: r.famille_piece_id,
    nom: r.nom,
    fournisseur_id: r.fournisseur_id,
    fournisseur_nom: r.fournisseur_nom,
    fournisseur_code: r.fournisseur_code,
    quantite: Number(r.quantite),
    quantite_brut_mm: r.quantite_brut_mm === null ? null : Number(r.quantite_brut_mm),
    longueur_mm: r.longueur_mm === null ? null : Number(r.longueur_mm),
    planned_blank_count:r.planned_blank_count, usable_blank_count:r.usable_blank_count,
    coefficient_chute: r.coefficient_chute === null ? null : Number(r.coefficient_chute),
    quantite_pieces: r.quantite_pieces === null ? null : Number(r.quantite_pieces),
    prix_par_quantite: r.prix_par_quantite === null ? null : Number(r.prix_par_quantite),
    tarif: r.tarif === null ? null : Number(r.tarif),
    prix: r.prix === null ? null : Number(r.prix),
    unite_prix: r.unite_prix,
    pu_achat: r.pu_achat === null ? null : Number(r.pu_achat),
    forfait_ht: r.forfait_ht ?? null,
    minimum_facturation_ht: r.minimum_facturation_ht ?? null,
    tva_achat: r.tva_achat === null ? null : Number(r.tva_achat),
    total_achat_ht: r.total_achat_ht === null ? null : Number(r.total_achat_ht),
    total_achat_ttc: r.total_achat_ttc === null ? null : Number(r.total_achat_ttc),
    designation: r.designation,
    designation_2: r.designation_2,
    designation_3: r.designation_3,
  };
  if(precut && saved?.id && audit){
    await repoInsertAuditLog({user_id:audit.user_id,body:{event_type:"ACTION",action:"pieces-techniques.purchase.precut",
      page_key:audit.page_key,entity_type:"pieces_techniques_achats",entity_id:saved.id,details:precut},
      ip:audit.ip,user_agent:audit.user_agent,device_type:audit.device_type,os:audit.os,browser:audit.browser,tx:client});
  }
  if(body.gamme_operation_id&&saved?.id&&audit){
    const binding=await linkPurchaseOperationTx(client,{pieceId:pieceTechniqueId,lineId:saved.id,operationId:body.gamme_operation_id,actorId:audit.user_id,preparationOf});
    await repoInsertAuditLog({user_id:audit.user_id,body:{event_type:'ACTION',action:'pieces-techniques.purchase.operation.link',page_key:audit.page_key,entity_type:'pieces_techniques_achats',entity_id:saved.id,details:binding},ip:audit.ip,user_agent:audit.user_agent,device_type:audit.device_type,os:audit.os,browser:audit.browser,tx:client});
    saved.gamme_operation_id=binding.operation_id;
    saved.phase=binding.phase ?? saved.phase;
  }
  return saved;
}

export async function repoLinkExistingPurchaseOperation(pieceId:string,lineId:string,operationId:string|null,audit:AuditContext,preparation?:PurchasePreparationOf):Promise<Achat|null>{
 const client=await db.connect();
 try{
  await client.query('BEGIN');
  const preparationOf = preparation && operationId ? await lockPurchasePreparationOfTx(client, pieceId, preparation) : undefined;
  const binding=await linkPurchaseOperationTx(client,{pieceId,lineId,operationId,actorId:audit.user_id,preparationOf});
  await repoInsertAuditLog({user_id:audit.user_id,body:{event_type:'ACTION',action:'pieces-techniques.purchase.operation.link',page_key:audit.page_key,entity_type:'pieces_techniques_achats',entity_id:lineId,details:binding},ip:audit.ip,user_agent:audit.user_agent,device_type:audit.device_type,os:audit.os,browser:audit.browser,tx:client});
  const result=(await repoListAchats(pieceId,client)).find(line=>line.id===lineId)??null;await client.query('COMMIT');return result;
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

export async function repoUpdateAchat(
  pieceTechniqueId: string,
  achatId: string,
  body: UpdateAchatBodyDTO
): Promise<Achat | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  const push = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };

  if (body.phase !== undefined) sets.push(`phase = ${push(body.phase)}`);
  if (body.type_achat !== undefined) sets.push(`type_achat = ${push(body.type_achat)}`);
  if (body.alternative_article_ids !== undefined) sets.push(`alternative_article_ids = ${push(body.alternative_article_ids)}::uuid[]`);
  if (body.article_id !== undefined) sets.push(`article_id = ${push(body.article_id)}::uuid`);
  if (body.piece_technique_version_id !== undefined) sets.push(`piece_technique_version_id = ${push(body.piece_technique_version_id)}::uuid`);
  if (body.famille_piece_id !== undefined) sets.push(`famille_piece_id = ${push(body.famille_piece_id)}::uuid`);
  if (body.nom !== undefined) sets.push(`nom = ${push(body.nom)}`);
  if (body.fournisseur_id !== undefined) sets.push(`fournisseur_id = ${push(body.fournisseur_id)}::uuid`);
  if (body.fournisseur_nom !== undefined) sets.push(`fournisseur_nom = ${push(body.fournisseur_nom)}`);
  if (body.fournisseur_code !== undefined) sets.push(`fournisseur_code = ${push(body.fournisseur_code)}`);
  if (body.quantite_brut_mm !== undefined) sets.push(`quantite_brut_mm = ${push(body.quantite_brut_mm)}`);
  if (body.longueur_mm !== undefined) sets.push(`longueur_mm = ${push(body.longueur_mm)}`);
  if (body.planned_blank_count !== undefined || body.usable_blank_count !== undefined) {
    sets.push(`planned_blank_count = ${push(body.planned_blank_count)}`);
    sets.push(`usable_blank_count = ${push(body.usable_blank_count)}`);
    sets.push(`coefficient_chute = ${push(blankLossFactor(body))}`);
  } else if (body.coefficient_chute !== undefined) {
    // Older clients cannot overwrite a measured yield without its two source counts.
    sets.push(`coefficient_chute = CASE WHEN planned_blank_count IS NULL THEN ${push(body.coefficient_chute)} ELSE coefficient_chute END`);
  }
  if (body.quantite_pieces !== undefined) sets.push(`quantite_pieces = ${push(body.quantite_pieces)}`);
  if (body.prix_par_quantite !== undefined) sets.push(`prix_par_quantite = ${push(body.prix_par_quantite)}`);
  if (body.tarif !== undefined) sets.push(`tarif = ${push(body.tarif)}`);
  if (body.unite_prix !== undefined) sets.push(`unite_prix = ${push(body.unite_prix)}`);
  if (body.designation !== undefined) sets.push(`designation = ${push(body.designation)}`);
  if (body.designation_2 !== undefined) sets.push(`designation_2 = ${push(body.designation_2)}`);
  if (body.designation_3 !== undefined) sets.push(`designation_3 = ${push(body.designation_3)}`);

  // SET expressions use values from the same row. Omitted properties keep
  // their stored values, including an existing minimum.
  const pricingFields = ["quantite", "prix", "pu_achat", "tva_achat", "forfait_ht", "minimum_facturation_ht"] as const;
  const next = Object.fromEntries(pricingFields.map(key => {
    if (body[key] === undefined) return [key, key];
    const parameter = `${push(body[key])}::numeric`;
    sets.push(`${key} = ${parameter}`);
    return [key, parameter];
  })) as Record<typeof pricingFields[number], string>;
  if (pricingFields.some(key => body[key] !== undefined)) {
    const price = `CASE WHEN ${next.minimum_facturation_ht} IS NOT NULL THEN COALESCE(${next.prix}, ${next.pu_achat}, 0) ELSE COALESCE(${next.prix}, 0) END`;
    const total = `round(GREATEST(${next.quantite} * (${price}) + COALESCE(${next.forfait_ht}, 0), COALESCE(${next.minimum_facturation_ht}, 0)), 2)`;
    sets.push(`total_achat_ht = ${total}`, `total_achat_ttc = round(${total} * (1 + COALESCE(${next.tva_achat}, 20) / 100), 2)`);
  }

  const sql = `
    UPDATE pieces_techniques_achats
    SET ${sets.join(", ")}
    WHERE id = ${push(achatId)}::uuid AND piece_technique_id = ${push(pieceTechniqueId)}::uuid
    RETURNING
      id::text AS id,
      type_achat,
      article_id::text AS article_id, alternative_article_ids,
      (SELECT art.traceability FROM public.articles art WHERE art.id=pieces_techniques_achats.article_id) AS traceability,
      piece_technique_version_id::text AS piece_technique_version_id,
      phase,
      famille_piece_id::text AS famille_piece_id,
      nom,
      fournisseur_id::text AS fournisseur_id,
      fournisseur_nom,
      fournisseur_code,
      quantite::float8 AS quantite,
      quantite_brut_mm::float8 AS quantite_brut_mm,
      longueur_mm::float8 AS longueur_mm,
      coefficient_chute::float8 AS coefficient_chute, planned_blank_count, usable_blank_count,
      quantite_pieces::float8 AS quantite_pieces,
      prix_par_quantite::float8 AS prix_par_quantite,
      tarif::float8 AS tarif,
      prix::float8 AS prix,
      unite_prix,
      pu_achat::float8 AS pu_achat,
      forfait_ht::float8 AS forfait_ht,
      minimum_facturation_ht::float8 AS minimum_facturation_ht,
      tva_achat::float8 AS tva_achat,
      total_achat_ht::float8 AS total_achat_ht,
      total_achat_ttc::float8 AS total_achat_ttc,
      designation,
      designation_2,
      designation_3
  `;
  const res = await db.query<AchatRow>(sql, values).catch((error: { constraint?: string }) => {
    if (error.constraint === "pt_achats_traitement_facturation_ck")
      throw new HttpError(422, "PURCHASE_PRICING_INVALID", "Vérifiez le forfait, le prix unitaire et le minimum de facturation.");
    throw purchaseAlternativeError(error);
  });
  const r = res.rows[0];
  if (!r) return null;
  return {
    id: r.id,
    type_achat: r.type_achat as TypeAchat,
    article_id: r.article_id,
    alternative_article_ids: r.alternative_article_ids,
    traceability: r.traceability,
    piece_technique_version_id: r.piece_technique_version_id,
    phase: r.phase,
    famille_piece_id: r.famille_piece_id,
    nom: r.nom,
    fournisseur_id: r.fournisseur_id,
    fournisseur_nom: r.fournisseur_nom,
    fournisseur_code: r.fournisseur_code,
    quantite: Number(r.quantite),
    quantite_brut_mm: r.quantite_brut_mm === null ? null : Number(r.quantite_brut_mm),
    longueur_mm: r.longueur_mm === null ? null : Number(r.longueur_mm),
    planned_blank_count:r.planned_blank_count, usable_blank_count:r.usable_blank_count,
    coefficient_chute: r.coefficient_chute === null ? null : Number(r.coefficient_chute),
    quantite_pieces: r.quantite_pieces === null ? null : Number(r.quantite_pieces),
    prix_par_quantite: r.prix_par_quantite === null ? null : Number(r.prix_par_quantite),
    tarif: r.tarif === null ? null : Number(r.tarif),
    prix: r.prix === null ? null : Number(r.prix),
    unite_prix: r.unite_prix,
    pu_achat: r.pu_achat === null ? null : Number(r.pu_achat),
    forfait_ht: r.forfait_ht ?? null,
    minimum_facturation_ht: r.minimum_facturation_ht ?? null,
    tva_achat: r.tva_achat === null ? null : Number(r.tva_achat),
    total_achat_ht: r.total_achat_ht === null ? null : Number(r.total_achat_ht),
    total_achat_ttc: r.total_achat_ttc === null ? null : Number(r.total_achat_ttc),
    designation: r.designation,
    designation_2: r.designation_2,
    designation_3: r.designation_3,
  };
}

export async function repoDeleteAchat(pieceTechniqueId: string, achatId: string): Promise<boolean> {
 const client=await db.connect();
 try{await client.query('BEGIN');
  const row=(await client.query<{gamme_operation_id:string|null;statut:string|null;type_achat:string}>(`SELECT p.gamme_operation_id::text,g.statut,p.type_achat FROM public.pieces_techniques_achats p LEFT JOIN public.gammes g ON g.id=p.gamme_id WHERE p.id=$1::uuid AND p.piece_technique_id=$2::uuid FOR UPDATE OF p`,[achatId,pieceTechniqueId])).rows[0];
  if(!row){await client.query('ROLLBACK');return false;}
  if(row.gamme_operation_id&&row.statut&&!['BROUILLON','EN_VALIDATION'].includes(row.statut))throw new HttpError(409,'GAMME_NOT_EDITABLE','Cette gamme est figée : créez une gamme de travail avant de modifier ses rattachements.');
  await client.query('DELETE FROM public.gamme_operation_finitions WHERE achat_ligne_id=$1::uuid',[achatId]);
  await client.query('DELETE FROM public.pieces_techniques_achats WHERE id=$1::uuid',[achatId]);
  if(row.gamme_operation_id && row.type_achat === 'TRAITEMENT')await syncOperationFinishTitleTx(client,row.gamme_operation_id);
  await client.query('COMMIT');return true;
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

export async function repoReorderAchats(pieceTechniqueId: string, order: string[]): Promise<Achat[] | null> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM pieces_techniques_achats WHERE piece_technique_id = $1::uuid`,
      [pieceTechniqueId]
    );
    const currentIds = new Set(current.rows.map((r) => r.id));
    for (const id of order) {
      if (!currentIds.has(id)) throw new HttpError(422, "INVALID_ORDER", "Order contains invalid achat id");
    }
    const params: unknown[] = [pieceTechniqueId];
    const cases: string[] = [];
    for (let i = 0; i < order.length; i++) {
      params.push(order[i]);
      params.push((i + 1) * 10);
      const idParam = `$${params.length - 1}`;
      const phaseParam = `$${params.length}`;
      cases.push(`WHEN id = ${idParam}::uuid THEN ${phaseParam}`);
    }
    const inList = order.map((_, i) => `$${2 + i * 2}`).join(", ");
    await client.query(
      `
        UPDATE pieces_techniques_achats
        SET phase = CASE ${cases.join(" ")} ELSE phase END
        WHERE piece_technique_id = $1::uuid AND id IN (${inList})
      `,
      params
    );
    await client.query("COMMIT");
    return repoListAchats(pieceTechniqueId);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
