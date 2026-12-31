import { generateReceptionCode } from "../../../shared/codes/code-generator.service"
import { canonicalizeStockUnitCode } from "../../../shared/stock-unit"
import { customerMaterialAdmission } from "./customer-material-admission"
import { directSupplierBarSql } from "./receipt-article-context"
import { lotProperties } from '../../stock/repository/heat-lot'
import type { PoolClient } from "pg"
import { readOffStockSurplusTx } from './off-stock-surplus.repository'
import {receiptUnitConversion,convertedStockQuantity} from "../domain/receipt-unit-conversion"
import {assertReceiptLotQualityEligibility,readReceiptLotQualityEligibility} from "../../qualite/repository/quality-operational-gate.repository"
import {lockMaterialReceiptRecipientsTx,transferMaterialReceiptTx} from "../../production/repository/of-material-receipts.repository"
import crypto from "node:crypto"
import { createReadStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"

import db from "../../../config/database"
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction"
import { generateStockLotCode } from "../../../shared/codes/stock-lot-code.service"
import { assertSafeUploadName, transferSecureUploadToDestination } from "../../../shared/uploads/secure-upload"
import { multipartFilename } from "../../../shared/uploads/multipart-filename"
import { classifyUploadReconciliation, withUploadTransaction } from "../../../shared/uploads/upload-transaction"
import { ensureDocumentStoragePath } from "../../../utils/cerpStorage"
import { HttpError } from "../../../utils/httpError"
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository"
import type { CreateAuditLogBodyDTO } from "../../audit-logs/validators/audit-logs.validators"
import { roleHasCommandeFournisseurCapability } from "../../commande-fournisseur/domain/commande-fournisseur-rbac"
import { repoCloseFullyStockedMaterialOrders, repoRefreshCommandeReceptionState } from "../../commande-fournisseur/repository/commande-fournisseur.repository"
import { repoCreateMovement, repoGetMovement, repoPostMovement } from "../../stock/repository/stock.repository"
import { hashStockCommand, normalizeIdempotencyKey } from "../../stock/domain/stock-command"
import type { StockMovementDetail } from "../../stock/types/stock.types"
import type {
  AddMeasurementBodyDTO,
  AttachDocumentsBodyDTO,
  CreateLineBodyDTO,
  CreateLotForLineBodyDTO,
  CreateReceptionBodyDTO,
  DecideInspectionBodyDTO,
  ListReceptionsQueryDTO,
  PatchReceptionBodyDTO,
  StockReceiptBodyDTO,
} from "../validators/receptions.validators"
import type {
  Paginated,
  ReceptionFournisseur,
  ReceptionFournisseurDetail,
  ReceptionFournisseurDocument,
  ReceptionFournisseurLine,
  ReceptionFournisseurListItem,
  ReceptionIncomingInspection,
  ReceptionIncomingMeasurement,
  ReceptionKpis,
  ReceptionStockReceipt,
} from "../types/receptions.types"
import { enqueueReceptionChanged, receptionRealtimeActionFromAudit } from "./receptions-realtime.repository"
import { postPieceReceiptStockTx } from './receipt-processing-stock.repository'
import { lockMaterialBarReceiptLotTx, prepareMaterialBarReceiptTx, applyMaterialBarReceiptTx } from '../../stock/repository/material-bar-receipt.repository'
import { receivedMaterialBarLengths } from '../../stock/domain/material-bar-receipt'
import { receivedMaterialBarsSchema } from '../../stock/validators/material-bars.validators'
import { RECEIPT_MATERIAL_BARS_CONFIRMED } from '../domain/grouped-material-bars'
import type { ReceiptEffects } from '../domain/receipt-bar-labels'
import {readProcessingLine} from './receipt-processing.repository'
import { assertReceiptProcessingClosed } from './receipt-processing-guard'
import { offStockServiceEligibilitySql } from './receipt-article-context'
import { fullyStockedMaterialSql } from './fully-stocked-material.sql'
import { assertMaterialReceiptDocuments } from './receipt-subcontract-documents'
import { assertTreatmentReceiptDraft, subcontractDispatchRequiredSql, supplierSubcontractOrderLineSql, treatmentReceiptDocumentSql, treatmentReceiptDraftSql, treatmentReceiptLineSql } from './treatment-receipt-access'

export type AuditContext = {
  user_id: number
  ip: string | null
  user_agent: string | null
  device_type: string | null
  os: string | null
  browser: string | null
  path: string | null
  page_key: string | null
  client_session_id: string | null
}

type DbQueryer = Pick<PoolClient, "query">
type UploadedDocument = Express.Multer.File

function isPgUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "23505"
}

function sortDirection(dir: "asc" | "desc" | undefined): "ASC" | "DESC" {
  return dir === "asc" ? "ASC" : "DESC"
}

function receptionSortColumn(sortBy: ListReceptionsQueryDTO["sortBy"]): string {
  switch (sortBy) {
    case "updated_at":
      return "r.updated_at"
    case "reception_no":
      return "r.reception_no"
    case "status":
      return "r.status"
    case "reception_date":
    default:
      return "r.reception_date"
  }
}

function normalizeLikeQuery(raw: string): string {
  return `%${raw.trim()}%`
}

function receiptDisplayName(original: string): string {
  const decoded = multipartFilename(original)
  if (decoded === original) return original
  try { return assertSafeUploadName(decoded) } catch { return original }
}

function safeDocExtension(originalName: string): string {
  const extCandidate = path.extname(originalName).toLowerCase()
  return /^\.[a-z0-9]+$/.test(extCandidate) && extCandidate.length <= 10 ? extCandidate : ""
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join(path.posix.sep)
}

async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256")
  const stream = createReadStream(filePath)
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest("hex")
}

export async function insertAuditLog(tx: DbQueryer, audit: AuditContext, entry: {
  action: string
  entity_type: string | null
  entity_id: string | null
  details?: Record<string, unknown> | null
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
  }

  const inserted = await repoInsertAuditLog({
    user_id: audit.user_id,
    body,
    ip: audit.ip,
    user_agent: audit.user_agent,
    device_type: audit.device_type,
    os: audit.os,
    browser: audit.browser,
    tx,
  })
  const rawReceptionId = entry.entity_type?.toUpperCase() === "RECEPTION_FOURNISSEUR"
    ? entry.entity_id
    : entry.details?.reception_id
  if (
    !entry.action.toLowerCase().includes("download")
    && (typeof rawReceptionId === "string" || typeof rawReceptionId === "number")
    && String(rawReceptionId).length > 0
  ) {
    if (!inserted) throw new Error("RECEPTION_AUDIT_INSERT_FAILED")
    await enqueueReceptionChanged(tx, {
      receptionId: String(rawReceptionId),
      auditId: inserted.id,
      action: receptionRealtimeActionFromAudit(entry.action),
      occurredAt: inserted.created_at,
    })
  }
}

async function ensureReceptionExists(tx: DbQueryer, id: string): Promise<boolean> {
  const res = await tx.query<{ ok: number }>(
    `SELECT 1::int AS ok FROM public.receptions_fournisseurs WHERE id = $1::uuid LIMIT 1`,
    [id]
  )
  return Boolean(res.rows[0]?.ok)
}

type ReceptionRow = {
  confirmation_state?: "DRAFT" | "CONFIRMED" | null
  id: string
  reception_no: string
  fournisseur_id: string|null
  fournisseur_nom?: string | null
  origin_type?:string
  client_proprietaire_id?:string|null
  client_name?:string|null
  status: string
  reception_date: string
  supplier_reference: string | null
  commentaire: string | null
  created_at: string
  updated_at: string
  created_by: number | null
  updated_by: number | null
}

function mapReceptionRow(r: ReceptionRow): ReceptionFournisseur {
  return {
    confirmation_state:r.confirmation_state,
    id: r.id,
    reception_no: r.reception_no,
    fournisseur_id: r.fournisseur_id,
    fournisseur_nom: r.fournisseur_nom,
    origin_type:r.origin_type,client_proprietaire_id:r.client_proprietaire_id,client_name:r.client_name,
    status: r.status,
    reception_date: r.reception_date,
    supplier_reference: r.supplier_reference,
    commentaire: r.commentaire,
    created_at: r.created_at,
    updated_at: r.updated_at,
    created_by: r.created_by,
    updated_by: r.updated_by,
  }
}

type ReceptionListRow = {
  confirmation_state?: "DRAFT" | "CONFIRMED" | null
  id: string
  reception_no: string
  fournisseur_id: string|null
  origin_type?:string
  client_proprietaire_id?:string|null
  client_name?:string|null
  fournisseur_code: string
  fournisseur_nom: string
  status: string
  reception_date: string
  supplier_reference: string | null
  lines_count: number
  pending_lines_count: number
  blocked_lines_count: number
  updated_at: string
}

type LineRow = {
  destination_magasin_id?:string|null
  destination_emplacement_id?:number|null
  stock_managed?:boolean
  receipt_quality_required?:boolean
  stock_unit:string|null
  stock_conversion_coef:number|null
  id: string
  reception_id: string
  line_no: number
  article_id: string | null
  article_code: string | null
  article_designation: string | null
  designation: string | null
  qty_received: number
  unite: string | null
  supplier_lot_code: string | null
  lot_id: string | null
  lot_code: string | null
  lot_status: string | null
  inspection_status: string | null
  inspection_decision: string | null
  notes: string | null
  created_at: string
  updated_at: string
  created_by: number | null
  updated_by: number | null
}

type DocumentRow = {
  id: string
  reception_id: string
  reception_line_id: string | null
  document_type: string
  commentaire: string | null
  original_name: string
  stored_name: string
  storage_path: string
  mime_type: string
  size_bytes: string
  sha256: string | null
  label: string | null
  uploaded_by: number | null
  removed_at: string | null
  removed_by: number | null
  created_at: string
  updated_at: string
  created_by: number | null
  updated_by: number | null
}

type InspectionRow = {
  id: string
  reception_id: string
  reception_line_id: string
  lot_id: string
  status: string
  decision: string | null
  decision_note: string | null
  started_at: string
  decided_at: string | null
  decided_by: number | null
  created_at: string
  updated_at: string
  created_by: number | null
  updated_by: number | null
}

type MeasurementRow = {
  id: string
  inspection_id: string
  characteristic: string
  nominal_value: number | null
  tolerance_min: number | null
  tolerance_max: number | null
  measured_value: number | null
  unit: string | null
  result: string | null
  comment: string | null
  created_at: string
  updated_at: string
  created_by: number | null
  updated_by: number | null
}

type ReceiptRow = {
  id: string
  reception_id: string
  reception_line_id: string
  stock_movement_id: string
  movement_no?: string | null
  qty: number
  created_at: string
  created_by: number | null
}

function mapLineRow(r: LineRow): ReceptionFournisseurLine {
  return { ...r }
}

function mapReceptionListRow(r: ReceptionListRow): ReceptionFournisseurListItem {
  return { ...r }
}

function mapDocumentRow(r: DocumentRow): ReceptionFournisseurDocument {
  return {
    id: r.id,
    reception_id: r.reception_id,
    reception_line_id: r.reception_line_id,
    document_type: r.document_type,
    commentaire: r.commentaire,
    // Previous BL certificates may have been stored with a Latin-1 display name.
    // The stored filename, document identity and bytes are never changed here.
    original_name: receiptDisplayName(r.original_name),
    stored_name: r.stored_name,
    storage_path: r.storage_path,
    mime_type: r.mime_type,
    size_bytes: Number(r.size_bytes),
    sha256: r.sha256,
    label: r.label,
    uploaded_by: r.uploaded_by,
    removed_at: r.removed_at,
    removed_by: r.removed_by,
    created_at: r.created_at,
    updated_at: r.updated_at,
    created_by: r.created_by,
    updated_by: r.updated_by,
  }
}

function mapMeasurementRow(r: MeasurementRow): ReceptionIncomingMeasurement {
  return { ...r }
}

function mapInspectionRow(r: InspectionRow, measurements: ReceptionIncomingMeasurement[]): ReceptionIncomingInspection {
  return { ...r, measurements }
}

function mapReceiptRow(r: ReceiptRow): ReceptionStockReceipt {
  return { ...r }
}

async function selectLineDetail(tx: DbQueryer, lineId: string): Promise<ReceptionFournisseurLine | null> {
  const res = await tx.query<LineRow>(
    `
      SELECT
        l.id::text AS id,
        l.reception_id::text AS reception_id,
        l.line_no,
        l.article_id::text AS article_id,
        a.code AS article_code,
        a.designation AS article_designation,
        l.designation,
        l.qty_received::float8 AS qty_received,
        l.stock_unit,l.stock_conversion_coef::float8,l.stock_managed,l.receipt_quality_required,l.destination_magasin_id::text,l.destination_emplacement_id::int,
        l.unite,
        l.supplier_lot_code,
        l.lot_id::text AS lot_id,
        COALESCE(l.crp_lot_code,lot.lot_code) AS lot_code,
        lot.lot_code AS physical_lot_code, l.traceability,
        CASE WHEN a.article_category='matiere' THEN 'matiere'
             WHEN a.article_category='traitement' OR EXISTS(SELECT 1 FROM public.articles_traitement t WHERE t.article_id=a.id) THEN 'traitement' END AS trace_kind,
        lot.lot_status,
        i.status AS inspection_status,
        i.decision AS inspection_decision,
        l.notes,
        l.created_at::text AS created_at,
        l.updated_at::text AS updated_at,
        l.created_by,
        l.updated_by
      FROM public.reception_fournisseur_lignes l
      LEFT JOIN public.articles a ON a.id = l.article_id
      LEFT JOIN public.lots lot ON lot.id = l.lot_id
      LEFT JOIN public.reception_incoming_inspections i ON i.reception_line_id = l.id
      WHERE l.id = $1::uuid
      LIMIT 1
    `,
    [lineId]
  )
  const row = res.rows[0] ?? null
  return row ? mapLineRow(row) : null
}

const treatmentLinePredicate = treatmentReceiptLineSql("l")
const treatmentReceiptPredicate = `EXISTS(SELECT 1 FROM public.reception_fournisseur_lignes l WHERE l.reception_id=r.id AND ${treatmentLinePredicate})`

export async function repoListReceptions(filters: ListReceptionsQueryDTO, treatmentActor?: number): Promise<Paginated<ReceptionFournisseurListItem>> {
  const where: string[] = []
  const values: unknown[] = []
  const push = (v: unknown) => {
    values.push(v)
    return `$${values.length}`
  }
  if (treatmentActor) where.push(`(${treatmentReceiptPredicate} OR (${treatmentReceiptDraftSql("r", push(treatmentActor))}))`)

  if (filters.q && filters.q.trim()) {
    const q = normalizeLikeQuery(filters.q)
    const p = push(q)
    where.push(`(
      r.reception_no ILIKE ${p}
      OR COALESCE(r.supplier_reference,'') ILIKE ${p}
      OR f.code ILIKE ${p}
      OR c.company_name ILIKE ${p}
      OR f.nom ILIKE ${p}
    )`)
  }
  if (filters.fournisseur_id) where.push(`r.fournisseur_id = ${push(filters.fournisseur_id)}::uuid`)
  if (filters.status) where.push(`r.status = ${push(filters.status)}`)
  if (filters.date_from) where.push(`r.reception_date >= ${push(filters.date_from)}::date`)
  if (filters.date_to) where.push(`r.reception_date <= ${push(filters.date_to)}::date`)

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : ""
  const page = filters.page ?? 1
  const pageSize = filters.pageSize ?? 20
  const offset = (page - 1) * pageSize
  const orderBy = receptionSortColumn(filters.sortBy)
  const orderDir = sortDirection(filters.sortDir)

  const countRes = await db.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM public.receptions_fournisseurs r LEFT JOIN public.fournisseurs f ON f.id = r.fournisseur_id LEFT JOIN public.clients c ON c.client_id=r.client_proprietaire_id ${whereSql}`,
    values
  )
  const total = countRes.rows[0]?.total ?? 0

  const dataSql = `
    SELECT
      r.id::text AS id,
      r.reception_no,
      r.fournisseur_id::text AS fournisseur_id,r.origin_type,r.client_proprietaire_id,c.company_name AS client_name,
      COALESCE(f.code,c.client_code,c.client_id) AS fournisseur_code,
      COALESCE(f.nom,c.company_name,c.client_id) AS fournisseur_nom,
      r.status,r.confirmation_state,
      r.reception_date::text AS reception_date,
      r.supplier_reference,
      COALESCE(agg.lines_count, 0)::int AS lines_count,
      COALESCE(agg.pending_lines_count, 0)::int AS pending_lines_count,
      COALESCE(agg.blocked_lines_count, 0)::int AS blocked_lines_count,
      r.updated_at::text AS updated_at
    FROM public.receptions_fournisseurs r
    LEFT JOIN public.fournisseurs f ON f.id = r.fournisseur_id
    LEFT JOIN public.clients c ON c.client_id=r.client_proprietaire_id
    LEFT JOIN (
      SELECT
        l.reception_id,
        COUNT(*)::int AS lines_count,
        SUM(CASE WHEN COALESCE(lot.lot_status, 'LIBERE') IN ('EN_ATTENTE','QUARANTAINE') THEN 1 ELSE 0 END)::int AS pending_lines_count,
        SUM(CASE WHEN COALESCE(lot.lot_status, 'LIBERE') = 'BLOQUE' THEN 1 ELSE 0 END)::int AS blocked_lines_count
      FROM public.reception_fournisseur_lignes l
      LEFT JOIN public.lots lot ON lot.id = l.lot_id
      ${treatmentActor ? `WHERE ${treatmentLinePredicate}` : ""}
      GROUP BY l.reception_id
    ) agg ON agg.reception_id = r.id
    ${whereSql}
    ORDER BY ${orderBy} ${orderDir}, r.id ${orderDir}
    LIMIT $${values.length + 1}
    OFFSET $${values.length + 2}
  `

  const rows = await db.query<ReceptionListRow>(dataSql, [...values, pageSize, offset])
  return { items: rows.rows.map(mapReceptionListRow), total }
}

export async function repoGetReceptionsKpis(treatmentsOnly = false): Promise<{ kpis: ReceptionKpis }> {
  const res = await db.query<{
    total: number
    open: number
    pending_inspection: number
    blocked_lots: number
  }>(
    `
      SELECT
        (SELECT COUNT(*)::int FROM public.receptions_fournisseurs r WHERE ${treatmentsOnly ? treatmentReceiptPredicate : "TRUE"}) AS total,
        (SELECT COUNT(*)::int FROM public.receptions_fournisseurs r WHERE status = 'OPEN' AND ${treatmentsOnly ? treatmentReceiptPredicate : "TRUE"}) AS open,
        (
          SELECT COUNT(*)::int
          FROM public.reception_fournisseur_lignes l
          LEFT JOIN public.lots lot ON lot.id = l.lot_id
      WHERE COALESCE(lot.lot_status, 'LIBERE') IN ('EN_ATTENTE','QUARANTAINE')
          ${treatmentsOnly ? `AND ${treatmentLinePredicate}` : ""}
        ) AS pending_inspection,
        (
          SELECT COUNT(*)::int
          FROM public.reception_fournisseur_lignes l
          LEFT JOIN public.lots lot ON lot.id = l.lot_id
          WHERE COALESCE(lot.lot_status, 'LIBERE') = 'BLOQUE'
          ${treatmentsOnly ? `AND ${treatmentLinePredicate}` : ""}
        ) AS blocked_lots
    `
  )

  const row = res.rows[0]
  return {
    kpis: {
      total: row?.total ?? 0,
      open: row?.open ?? 0,
      pending_inspection: row?.pending_inspection ?? 0,
      blocked_lots: row?.blocked_lots ?? 0,
    },
  }
}

export async function repoGetReception(id: string, treatmentActor?: number): Promise<ReceptionFournisseurDetail | null> {
  const receptionRes = await db.query<ReceptionRow>(
    `
      SELECT
        id::text AS id,
        reception_no,
        fournisseur_id::text AS fournisseur_id,origin_type,client_proprietaire_id,(SELECT company_name FROM public.clients WHERE client_id=receptions_fournisseurs.client_proprietaire_id) AS client_name,
        (SELECT COALESCE(f.nom,f.raison_sociale) FROM public.fournisseurs f WHERE f.id=receptions_fournisseurs.fournisseur_id) AS fournisseur_nom,
        status,
        reception_date::text AS reception_date,confirmation_state,
        supplier_reference,
        commentaire,
        created_at::text AS created_at,
        updated_at::text AS updated_at,
        created_by,
        updated_by
      FROM public.receptions_fournisseurs
      WHERE id = $1::uuid
      LIMIT 1
    `,
    [id]
  )
  const r = receptionRes.rows[0] ?? null
  if (!r) return null

  const lines = await db.query<LineRow>(
    `
      SELECT
        l.id::text AS id,
        l.reception_id::text AS reception_id,
        l.line_no,
        l.article_id::text AS article_id,
        a.code AS article_code,
        a.designation AS article_designation,
        l.designation,
        l.qty_received::float8 AS qty_received,
        l.stock_unit,l.stock_conversion_coef::float8,l.stock_managed,l.receipt_quality_required,l.destination_magasin_id::text,l.destination_emplacement_id::int,
        l.unite,
        l.supplier_lot_code,
        l.lot_id::text AS lot_id,
        COALESCE(l.crp_lot_code,lot.lot_code) AS lot_code,
        lot.lot_code AS physical_lot_code, l.traceability,
        CASE WHEN a.article_category='matiere' THEN 'matiere'
             WHEN a.article_category='traitement' OR EXISTS(SELECT 1 FROM public.articles_traitement t WHERE t.article_id=a.id) THEN 'traitement' END AS trace_kind,
        lot.lot_status,
        i.status AS inspection_status,
        i.decision AS inspection_decision,
        l.notes,
        l.created_at::text AS created_at,
        l.updated_at::text AS updated_at,
        l.created_by,
        l.updated_by
      FROM public.reception_fournisseur_lignes l
      LEFT JOIN public.articles a ON a.id = l.article_id
      LEFT JOIN public.lots lot ON lot.id = l.lot_id
      LEFT JOIN public.reception_incoming_inspections i ON i.reception_line_id = l.id
      WHERE l.reception_id = $1::uuid
      ${treatmentActor ? `AND ${treatmentLinePredicate}` : ""}
      ORDER BY l.line_no ASC, l.id ASC
    `,
    [id]
  )

  const ownDraft = treatmentActor && r.confirmation_state === 'DRAFT' && (await db.query(
    `SELECT 1 FROM public.receptions_fournisseurs r WHERE r.id=$1::uuid AND ${treatmentReceiptDraftSql("r", "$2")}`, [id, treatmentActor])).rowCount
  if (treatmentActor && !lines.rows.length && !ownDraft) return null

  const docs = await db.query<DocumentRow>(
    `
      SELECT
        id::text AS id,
        reception_id::text AS reception_id,
        reception_line_id::text AS reception_line_id,
        document_type,
        commentaire,
        original_name,
        stored_name,
        storage_path,
        mime_type,
        size_bytes::text AS size_bytes,
        sha256,
        label,
        uploaded_by,
        removed_at::text AS removed_at,
        removed_by,
        created_at::text AS created_at,
        updated_at::text AS updated_at,
        created_by,
        updated_by
      FROM public.reception_fournisseur_documents doc
      WHERE reception_id = $1::uuid
        AND removed_at IS NULL
        ${treatmentActor ? `AND ${treatmentReceiptDocumentSql("doc", "$2")}` : ""}
      ORDER BY created_at DESC, id DESC
    `,
    treatmentActor ? [id,treatmentActor] : [id]
  )

  const inspections = !treatmentActor ? await db.query<InspectionRow>(
    `
      SELECT
        id::text AS id,
        reception_id::text AS reception_id,
        reception_line_id::text AS reception_line_id,
        lot_id::text AS lot_id,
        status,
        decision,
        decision_note,
        started_at::text AS started_at,
        decided_at::text AS decided_at,
        decided_by,
        created_at::text AS created_at,
        updated_at::text AS updated_at,
        created_by,
        updated_by
      FROM public.reception_incoming_inspections
      WHERE reception_id = $1::uuid
      ORDER BY started_at DESC, id DESC
    `,
    [id]
  ) : { rows: [] }

  const inspectionIds = inspections.rows.map((x) => x.id)
  const measurementsByInspection = new Map<string, ReceptionIncomingMeasurement[]>()
  if (inspectionIds.length) {
    const meas = await db.query<MeasurementRow>(
      `
        SELECT
          id::text AS id,
          inspection_id::text AS inspection_id,
          characteristic,
          nominal_value::float8 AS nominal_value,
          tolerance_min::float8 AS tolerance_min,
          tolerance_max::float8 AS tolerance_max,
          measured_value::float8 AS measured_value,
          unit,
          result,
          comment,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by
        FROM public.reception_incoming_measurements
        WHERE inspection_id = ANY($1::uuid[])
        ORDER BY created_at ASC, id ASC
      `,
      [inspectionIds]
    )

    for (const row of meas.rows) {
      const mapped = mapMeasurementRow(row)
      const cur = measurementsByInspection.get(mapped.inspection_id) ?? []
      cur.push(mapped)
      measurementsByInspection.set(mapped.inspection_id, cur)
    }
  }

  const receipts = !treatmentActor ? await db.query<ReceiptRow>(
    `
      SELECT
        r.id::text AS id,
        r.reception_id::text AS reception_id,
        r.reception_line_id::text AS reception_line_id,
        r.stock_movement_id::text AS stock_movement_id,
        m.movement_no,
        r.qty::float8 AS qty,
        r.created_at::text AS created_at,
        r.created_by
      FROM public.reception_fournisseur_stock_receipts r
      LEFT JOIN public.stock_movements m ON m.id = r.stock_movement_id
      WHERE r.reception_id = $1::uuid
      ORDER BY r.created_at DESC, r.id DESC
    `,
    [id]
  ) : { rows: [] }

  const enrichedLines:ReceptionFournisseurLine[]=[]
  const offStockSurplus=await readOffStockSurplusTx(db,lines.rows.filter(line=>line.article_id && line.stock_managed===false).map(line=>line.id))
  for(const row of lines.rows){
    const line=mapLineRow(row)
    line.unallocated_off_stock=offStockSurplus.get(line.id)??null
    line.processing=await readProcessingLine(db,line.id,id)
    if(line.lot_id){
      const unit=line.stock_unit??line.unite,coefficient=line.stock_conversion_coef??1
      try{
        if(!unit)throw new HttpError(422,"RECEPTION_UNIT_REQUIRED","Complétez l’unité de réception avant le contrôle matière.")
        const quality=await readReceiptLotQualityEligibility({client:db,lotId:line.lot_id,receiptLineId:line.id,qty:convertedStockQuantity(line.qty_received,coefficient),unit})
        const already=receipts.rows.filter(receipt=>receipt.reception_line_id===line.id).reduce((sum,receipt)=>sum+receipt.qty,0)
        const stockable=Math.max(0,Math.floor((Math.min(line.qty_received,quality.eligibility.qty_allowed/coefficient)-already+1e-9)*1000)/1000)
        line.quality={controlId:quality.evidence.control_ids[0]??null,released:quality.target.qty_released,held:quality.target.qty_held,unit,stockable,
          blocking:quality.eligibility.blocks.filter(block=>block.code!=="QTY_NOT_RELEASED").map(block=>`${block.message} ${block.expected_action}`)}
      }catch(error){
        if(!(error instanceof HttpError)||error.status>=500)throw error
        const blocking = line.processing.operatorControl && error.code === "QUALITY_RECEIPT_CONTROL_REQUIRED"
          ? [] : [error.message]
        line.quality={controlId:null,released:0,held:0,unit,stockable:0,blocking}
      }
    }
    if(line.processing.policy==='PIECES_CONTROLE_EMBALLAGE'&&line.quality)line.quality.stockable=Math.min(line.quality.stockable,line.processing.queues.TO_STOCK)
    if(line.processing.toolId)line.unallocated_off_stock=null
    enrichedLines.push(line)
  }

  return {
    reception: mapReceptionRow(r),
    lines: enrichedLines,
    documents: docs.rows.map(mapDocumentRow),
    inspections: inspections.rows.map((i) => mapInspectionRow(i, measurementsByInspection.get(i.id) ?? [])),
    stock_receipts: receipts.rows.map(mapReceiptRow),
  }
}

export async function repoCreateReception(body: CreateReceptionBodyDTO, audit: AuditContext,transactionClient?:PoolClient): Promise<ReceptionFournisseur> {
  const execute=async (tx:PoolClient) => {
    const receptionNo = await generateReceptionCode(tx)

    // #172 — rattachement facultatif à une commande fournisseur : même fournisseur, et la
    // commande doit avoir été réellement envoyée (jamais de réception sur un brouillon).
    if (body.commande_fournisseur_id) {
      const cf = await tx.query<{ fournisseur_id: string; statut: string; code: string }>(
        `SELECT fournisseur_id::text AS fournisseur_id, statut, code
           FROM public.commande_fournisseur WHERE id = $1::uuid`,
        [body.commande_fournisseur_id]
      )
      const cfRow = cf.rows[0]
      if (!cfRow) throw new HttpError(422, "COMMANDE_FOURNISSEUR_INTROUVABLE", "Commande fournisseur liée introuvable.")
      if (cfRow.fournisseur_id !== body.fournisseur_id) {
        throw new HttpError(
          422,
          "COMMANDE_FOURNISSEUR_MISMATCH",
          "La commande liée n'appartient pas à ce fournisseur."
        )
      }
      if (!["ENVOYEE", "ACCUSE_RECU", "PARTIELLEMENT_RECUE"].includes(cfRow.statut)) {
        throw new HttpError(
          422,
          "COMMANDE_FOURNISSEUR_NON_RECEVABLE",
          `La commande ${cfRow.code} (${cfRow.statut}) n'est pas en attente de réception.`
        )
      }
    }

    const ins = await tx.query<ReceptionRow>(
      `
        INSERT INTO public.receptions_fournisseurs (
          reception_no,
          fournisseur_id,
          status,
          reception_date,
          supplier_reference,
          commentaire,
          commande_fournisseur_id,
          created_by,
          updated_by
        )
       VALUES ($1,$2::uuid,'OPEN',COALESCE($3::date,CURRENT_DATE),$4,$5,$6::uuid,$7,$7)
        RETURNING
          id::text AS id,
          reception_no,
          fournisseur_id::text AS fournisseur_id,origin_type,client_proprietaire_id,(SELECT company_name FROM public.clients WHERE client_id=receptions_fournisseurs.client_proprietaire_id) AS client_name,
          status,
          reception_date::text AS reception_date,confirmation_state,
          supplier_reference,
          commentaire,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by
      `,
      [
        receptionNo,
        body.fournisseur_id,
        body.reception_date ?? null,
        body.supplier_reference ?? null,
        body.commentaire ?? null,
        body.commande_fournisseur_id ?? null,
        audit.user_id,
      ]
    )
    const row = ins.rows[0] ?? null
    if (!row) throw new Error("Failed to create reception")

    await insertAuditLog(tx, audit, {
      action: "receptions.create",
      entity_type: "RECEPTION_FOURNISSEUR",
      entity_id: row.id,
      details: { reception_no: row.reception_no, fournisseur_id: row.fournisseur_id },
    })

    return mapReceptionRow(row)
  }
  return transactionClient?execute(transactionClient):withRealtimeOutboxTransaction(await db.connect(),execute)
}

/** Trusted orchestration from a customer material call. Receipt lines, lots,
 * inspections, documents and later IN posting use the existing receipt flow. */
export async function createCustomerMaterialReceiptTx(tx:PoolClient,input:{traceability:CreateLotForLineBodyDTO['traceability'];callId:string;clientId:string;articleId:string;designation:string;quantity:number;unit:string;date:string;reference:string;note:string},audit:AuditContext){
  if (canonicalizeStockUnitCode(input.unit)==="u" && !Number.isInteger(input.quantity))
    throw new HttpError(422,"MATERIAL_PRECUT_WHOLE_UNITS","Réceptionnez un nombre entier de bruts.")
  const receptionNo=await generateReceptionCode(tx)
  const reception=(await tx.query<{id:string;reception_no:string}>(`INSERT INTO public.receptions_fournisseurs
    (reception_no,origin_type,client_proprietaire_id,fournisseur_id,status,reception_date,supplier_reference,commentaire,created_by,updated_by)
    VALUES($1,'CUSTOMER',$2,NULL,'OPEN',$3::date,$4,$5,$6,$6) RETURNING id::text,reception_no`,
    [receptionNo,input.clientId,input.date,input.reference,input.note,audit.user_id])).rows[0]
  await insertAuditLog(tx,audit,{action:'receptions.customer.create',entity_type:'RECEPTION_FOURNISSEUR',entity_id:reception.id,
    details:{reception_no:reception.reception_no,client_id:input.clientId,call_id:input.callId}})
  const line=await repoCreateLine(reception.id,{article_id:input.articleId,designation:input.designation,qty_received:input.quantity,unite:input.unit,supplier_lot_code:input.reference,notes:input.note},audit,{client:tx,customerCallId:input.callId})
  if(!line)throw new Error('Customer receipt line was not created')
  const lot=await repoCreateLotForLine(reception.id,line.id,{traceability:input.traceability,supplier_lot_code:input.reference,received_at:input.date,notes:input.note},audit,tx)
  if(!lot?.lot_id)throw new Error('Customer receipt lot was not created')
  return {receptionId:reception.id,receptionNo:reception.reception_no,lineId:line.id,lotId:lot.lot_id}
}

export async function repoPatchReception(id: string, patch: PatchReceptionBodyDTO, audit: AuditContext): Promise<ReceptionFournisseur | null> {
  const client = await db.connect()
  const sets: string[] = []
  const values: unknown[] = []
  const push = (v: unknown) => {
    values.push(v)
    return `$${values.length}`
  }

  if (patch.status !== undefined) sets.push(`status = ${push(patch.status)}`)
  if (patch.reception_date !== undefined) sets.push(`reception_date = ${push(patch.reception_date)}::date`)
  if (patch.supplier_reference !== undefined) sets.push(`supplier_reference = ${push(patch.supplier_reference ?? null)}`)
  if (patch.commentaire !== undefined) sets.push(`commentaire = ${push(patch.commentaire ?? null)}`)
  sets.push("updated_at = now()")
  sets.push(`updated_by = ${push(audit.user_id)}`)

  return withRealtimeOutboxTransaction(client, async (tx) => {
    const workflow=(await tx.query<{confirmation_state:string|null}>('SELECT confirmation_state FROM public.receptions_fournisseurs WHERE id=$1::uuid FOR UPDATE',[id])).rows[0];
    if (patch.status === 'CLOSED') await assertReceiptProcessingClosed(tx, { receptionId: id });
    if(workflow?.confirmation_state==='CONFIRMED'&&(patch.status==='CANCELLED'||patch.supplier_reference!==undefined||patch.reception_date!==undefined))
      throw new HttpError(409,'RECEIPT_CONFIRMED_IMMUTABLE','La réception validée et son BL sont tracés. Corrigez les écarts par le parcours de régularisation, sans réécrire la livraison.')
    const upd = await tx.query<ReceptionRow>(
      `
        UPDATE public.receptions_fournisseurs
        SET ${sets.join(", ")}
        WHERE id = ${push(id)}::uuid
        RETURNING
          id::text AS id,
          reception_no,
          fournisseur_id::text AS fournisseur_id,origin_type,client_proprietaire_id,(SELECT company_name FROM public.clients WHERE client_id=receptions_fournisseurs.client_proprietaire_id) AS client_name,
          status,
          reception_date::text AS reception_date,confirmation_state,
          supplier_reference,
          commentaire,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by
      `,
      values
    )
    const row = upd.rows[0] ?? null
    if (!row) return null

    await insertAuditLog(tx, audit, {
      action: "receptions.patch",
      entity_type: "RECEPTION_FOURNISSEUR",
      entity_id: id,
      details: { patch },
    })

    return mapReceptionRow(row)
  })
}

type ReceiptLineInput = Omit<CreateLineBodyDTO, "article_id"> & { article_id: string | null }

export async function repoCreateLine(receptionId: string, body: ReceiptLineInput, audit: AuditContext, internal?:{client:PoolClient;customerCallId?:string;batchConfirmation?:boolean}): Promise<ReceptionFournisseurLine | null> {
  const execute=async (tx:PoolClient) => {
    await tx.query('SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE')
    const lockReception = await tx.query<{ ok: number;origin_type:string;status:string;confirmation_state:string|null }>(
      `SELECT 1::int AS ok,origin_type,status,confirmation_state FROM public.receptions_fournisseurs WHERE id = $1::uuid FOR UPDATE`,
      [receptionId]
    )
    if (!lockReception.rows[0]?.ok) return null
    if(lockReception.rows[0].status!=='OPEN')throw new HttpError(409,'RECEPTION_NOT_OPEN','Rouvrez la réception avant d’ajouter une ligne.')
    if(lockReception.rows[0].confirmation_state&&!internal?.batchConfirmation)
      throw new HttpError(409,'GROUPED_RECEIPT_CONFIRMATION_REQUIRED','Cette réception se confirme depuis la vue À réceptionner avec son BL.')
    if(lockReception.rows[0].origin_type==='CUSTOMER'&&!internal?.customerCallId)
      throw new HttpError(409,'CUSTOMER_MATERIAL_CALL_REQUIRED','Enregistrez les bruts reçus depuis leur appel client dans le dossier OF.')
    const offStockService = body.article_id === null
    if (offStockService && (
      !internal?.batchConfirmation || lockReception.rows[0].origin_type !== 'SUPPLIER' ||
      !body.commande_fournisseur_ligne_id || body.supplier_lot_code
    )) throw new HttpError(422, 'RECEIPT_ARTICLE_REQUIRED', 'Seule une prestation hors stock liée à une commande peut être réceptionnée sans article.')

    const next = await tx.query<{ next_no: number }>(
      `
        SELECT (COALESCE(MAX(line_no), 0) + 1)::int AS next_no
        FROM public.reception_fournisseur_lignes
        WHERE reception_id = $1::uuid
      `,
      [receptionId]
    )
    const lineNo = next.rows[0]?.next_no ?? 1

    // #172 — imputation facultative sur une ligne de commande fournisseur : cohérence
    // fournisseur/article/état vérifiée, puis recalcul transactionnel de l'état de la
    // commande (sur-réception bloquée sans la capacité dédiée — motif requis).
    let commandeIdToRefresh: string | null = null
    let flatFeeReturn=false
    let purchaseConversion:{unit:string|null;stockUnit:string|null;coefficient:number|null}|null=null
    if (body.commande_fournisseur_ligne_id) {
      const cfl = await tx.query<{
        ligne_id: string
        commande_id: string
        statut_ligne: string
        ligne_article_id: string | null
        cf_statut: string
        cf_fournisseur_id: string
        cf_code: string
        reception_fournisseur_id: string
        purchase_unit:string|null
        stock_unit:string|null
        coefficient:number|null
        off_stock_service: boolean
        dispatch_required: boolean
        flat_fee_remaining: number | null
      }>(
        `SELECT l.id::text AS ligne_id, l.commande_id::text AS commande_id, l.statut_ligne,
                l.article_id::text AS ligne_article_id,l.unite AS purchase_unit,l.unite_stock AS stock_unit,l.coef_conversion::float8 AS coefficient,
                (${offStockServiceEligibilitySql}) AS off_stock_service,
                ${subcontractDispatchRequiredSql('l')} AS dispatch_required,
                CASE WHEN fee.id IS NOT NULL THEN GREATEST(0,
                  LEAST(fee.qty_planned,COALESCE((SELECT sum(e.qty) FROM public.subcontract_work_package_ledger e
                    WHERE e.package_id=fee.id AND e.event_type='ISSUE'),0))
                  - GREATEST(COALESCE((SELECT sum(e.qty) FROM public.subcontract_work_package_ledger e
                    WHERE e.package_id=fee.id AND e.event_type='RETURN'),0),
                    COALESCE((SELECT sum(prior.qty_received) FROM public.reception_fournisseur_lignes prior
                      WHERE prior.commande_fournisseur_ligne_id=l.id),0)))::float8 END AS flat_fee_remaining,
                c.statut AS cf_statut, c.fournisseur_id::text AS cf_fournisseur_id, c.code AS cf_code,
                r.fournisseur_id::text AS reception_fournisseur_id
           FROM public.commande_fournisseur_ligne l
           JOIN public.commande_fournisseur c ON c.id = l.commande_id
           LEFT JOIN public.subcontract_work_packages fee ON fee.supplier_order_line_id=l.id AND fee.billing_mode='FLAT_FEE'
           CROSS JOIN (SELECT fournisseur_id FROM public.receptions_fournisseurs WHERE id = $2::uuid) r
          WHERE l.id = $1::uuid`,
        [body.commande_fournisseur_ligne_id, receptionId]
      )
      const link = cfl.rows[0]
      if (!link) throw new HttpError(422, "LIGNE_COMMANDE_INTROUVABLE", "Ligne de commande fournisseur introuvable.")
      if (link.statut_ligne !== "ACTIVE") {
        throw new HttpError(422, "LIGNE_COMMANDE_ANNULEE", "Impossible d'imputer une ligne de commande annulée.")
      }
      if (link.cf_fournisseur_id !== link.reception_fournisseur_id) {
        throw new HttpError(422, "COMMANDE_FOURNISSEUR_MISMATCH", "La ligne de commande n'appartient pas au fournisseur de cette réception.")
      }
      if (!["ENVOYEE", "ACCUSE_RECU", "PARTIELLEMENT_RECUE",...(internal?.batchConfirmation?["RECUE"]:[])].includes(link.cf_statut)) {
        throw new HttpError(
          422,
          "COMMANDE_FOURNISSEUR_NON_RECEVABLE",
          `La commande ${link.cf_code} (${link.cf_statut}) n'est pas en attente de réception.`
        )
      }
      if (link.ligne_article_id && link.ligne_article_id !== body.article_id) {
        throw new HttpError(422, "ARTICLE_MISMATCH", "L'article reçu ne correspond pas à la ligne de commande imputée.")
      }
      if (offStockService && !link.off_stock_service) {
        throw new HttpError(422, 'RECEIPT_ARTICLE_REQUIRED', 'Complétez l’article de la ligne avant réception.')
      }
      if (link.dispatch_required) {
        throw new HttpError(409, 'SUBCONTRACT_DISPATCH_REQUIRED', 'Enregistrez le départ réel des pièces vers le sous-traitant avant de valider cette réception.')
      }
      flatFeeReturn=link.flat_fee_remaining!=null
      if (link.flat_fee_remaining!=null && (!Number.isSafeInteger(body.qty_received) || body.qty_received>link.flat_fee_remaining))
        throw new HttpError(409,'SUBCONTRACT_OVER_RETURN','Le retour doit compter des pièces entières dans la limite du solde expédié.')
      commandeIdToRefresh = link.commande_id
      purchaseConversion={unit:link.purchase_unit,stockUnit:link.stock_unit,coefficient:link.coefficient}
    }

    const articleUnit = offStockService
      ? purchaseConversion?.unit?.trim() || 'prestation'
      : (await tx.query<{unite:string|null}>("SELECT unite FROM public.articles WHERE id=$1::uuid",[body.article_id])).rows[0]?.unite??null
    const conversion = receiptUnitConversion({
      receiptUnit: offStockService ? articleUnit : body.unite ?? null,
      articleUnit,
      purchase: offStockService ? null : purchaseConversion,
    })
    convertedStockQuantity(body.qty_received,conversion.coefficient)

    const ins = await tx.query<{ id: string }>(
      `
        INSERT INTO public.reception_fournisseur_lignes (
          reception_id,
          line_no,
          article_id,
          designation,
          qty_received,
          unite,
          supplier_lot_code,
          notes,
          commande_fournisseur_ligne_id,
          created_by,
          updated_by,
          stock_unit,
          stock_conversion_coef,
          customer_material_call_id,
          stock_managed,
          receipt_quality_required
        )
        VALUES ($1::uuid,$2,$3::uuid,$4,$5,$6,$7,$8,$9::uuid,$10,$10,$11,$12,$13::uuid,$14,$14)
        RETURNING id::text AS id
      `,
      [
        receptionId,
        lineNo,
        body.article_id,
        body.designation ?? null,
        body.qty_received,
        conversion.receiptUnit,
        body.supplier_lot_code ?? null,
        body.notes ?? null,
        body.commande_fournisseur_ligne_id ?? null,
        audit.user_id,
        conversion.stockUnit,
        conversion.coefficient,
        internal?.customerCallId??null,
        !offStockService,
      ]
    )
    const lineId = ins.rows[0]?.id
    if (!lineId) throw new Error("Failed to create reception line")
    await tx.query(`UPDATE public.reception_fournisseur_lignes r SET
      stock_managed=COALESCE(l.receipt_stock_managed,a.stock_managed),
      receipt_quality_required=CASE WHEN $3::boolean THEN true ELSE COALESCE(l.receipt_quality_required,a.receipt_quality_required) END
      FROM public.articles a LEFT JOIN public.commande_fournisseur_ligne l ON l.id=$2::uuid
      WHERE r.id=$1::uuid AND a.id=r.article_id`,[lineId,body.commande_fournisseur_ligne_id??null,flatFeeReturn])

    await insertAuditLog(tx, audit, {
      action: "receptions.lines.create",
      entity_type: "RECEPTION_FOURNISSEUR_LINE",
      entity_id: lineId,
      details: { reception_id: receptionId, line_no: lineNo, article_id: body.article_id, qty_received: body.qty_received },
    })

    if (commandeIdToRefresh) {
      // Sur-réception : autorisée uniquement si le rôle porte la capacité dédiée ET qu'un
      // motif est saisi dans les notes de la ligne (permission + motif explicites, #172).
      const roleRes = await tx.query<{ role: string | null }>(
        `SELECT role FROM public.users WHERE id = $1`,
        [audit.user_id]
      )
      const role = roleRes.rows[0]?.role ?? null
      const allowOverReceipt =
        roleHasCommandeFournisseurCapability(role, "over_receipt") && Boolean(body.notes && body.notes.trim().length >= 3)
      await repoRefreshCommandeReceptionState(tx, commandeIdToRefresh, {
        allowOverReceipt,
        audit: { ...audit, role },
      })
    }

    const detail = await selectLineDetail(tx, lineId)

    return detail
  }
  return internal?execute(internal.client):withRealtimeOutboxTransaction(await db.connect(),execute)
}

export async function repoCreateLotForLine(
  receptionId: string,
  lineId: string,
  body: CreateLotForLineBodyDTO,
  audit: AuditContext,
  transactionClient?:PoolClient
): Promise<ReceptionFournisseurLine | null> {
  const execute=async (tx:PoolClient) => {
    const row = await tx.query<{
      id: string
      reception_id: string
      line_no: number
      article_id: string | null
      supplier_lot_code: string | null
      lot_id: string | null
      reception_no: string
      owner_client_id:string|null
      article_owner_client_id:string|null
      receipt_owner_client_id:string|null
      processing_policy:string
    }>(
      `
        SELECT
          l.id::text AS id,
          l.reception_id::text AS reception_id,
          l.line_no,
          l.article_id::text AS article_id,
          l.supplier_lot_code,
          l.lot_id::text AS lot_id,
          r.reception_no,COALESCE(r.client_proprietaire_id,am.client_proprietaire_id) AS owner_client_id,l.processing_policy,
          am.client_proprietaire_id AS article_owner_client_id,r.client_proprietaire_id AS receipt_owner_client_id
        FROM public.reception_fournisseur_lignes l
        JOIN public.receptions_fournisseurs r ON r.id = l.reception_id
        LEFT JOIN public.articles_matiere am ON am.article_id=l.article_id
        WHERE l.id = $1::uuid
          AND l.reception_id = $2::uuid
        FOR UPDATE OF l,r
      `,
      [lineId, receptionId]
    )
    const line = row.rows[0] ?? null
    if (!line) return null
    if (!line.article_id) throw new HttpError(422, 'RECEIPT_SERVICE_OFF_STOCK', 'Une prestation hors stock n’a pas de lot à créer.')
    if (line.lot_id) throw new HttpError(409, "LOT_ALREADY_SET", "Un lot est deja rattache a cette ligne")
    if(line.article_owner_client_id && line.receipt_owner_client_id && line.article_owner_client_id!==line.receipt_owner_client_id)
      throw new HttpError(409,"MATERIAL_OWNER_MISMATCH","Le client propriétaire du brut diffère de celui de la réception.");

    if (body.lot_code?.trim()) {
      throw new HttpError(400, "LOT_CODE_SERVER_MANAGED", "Le numéro de lot interne est attribué automatiquement.")
    }
    const article = await tx.query<{ article_category: string }>(
      "SELECT article_category FROM public.articles WHERE id=$1::uuid FOR KEY SHARE",
      [line.article_id]
    )
    const lotCode = await generateStockLotCode(tx, article.rows[0]?.article_category)
    const properties = await lotProperties(tx, line.article_id, article.rows[0]?.article_category ?? '', line.owner_client_id, lotCode, body.traceability)
    const supplierLotCode = body.supplier_lot_code ?? line.supplier_lot_code ?? null
    const directBar = article.rows[0]?.article_category === "matiere" && line.processing_policy === "STANDARD" &&
      (await tx.query<{ quantity:number; unit:string; profile:Record<string, unknown> }>(`
        SELECT round(rl.qty_received*rl.stock_conversion_coef,3)::float8 AS quantity, rl.stock_unit AS unit,
          jsonb_strip_nulls(jsonb_build_object('grade',nu.code,'condition',et.code,
            'diametre_mm',mp.diametre_mm,'largeur_mm',mp.largeur_mm,'epaisseur_mm',mp.epaisseur_mm)) AS profile
        FROM public.reception_fournisseur_lignes rl JOIN public.receptions_fournisseurs r ON r.id=rl.reception_id
        JOIN public.commande_fournisseur_ligne l ON l.id=rl.commande_fournisseur_ligne_id AND l.article_id=rl.article_id
        JOIN public.commande_fournisseur c ON c.id=l.commande_id AND c.fournisseur_id=r.fournisseur_id
        JOIN public.articles a ON a.id=rl.article_id
        JOIN public.articles_matiere mp ON mp.article_id=a.id
        LEFT JOIN public.stock_nuances nu ON nu.id=mp.nuance_id
        LEFT JOIN public.stock_etats et ON et.id=mp.etat_id
        WHERE rl.id=$1 AND r.origin_type='SUPPLIER' AND rl.stock_managed AND NOT rl.processing_reconciliation_required
          AND rl.stock_conversion_coef>0 AND lower(trim(rl.stock_unit))='mm' AND ${directSupplierBarSql}`, [lineId])).rows[0]
    const clientAdmission = line.receipt_owner_client_id && line.processing_policy === "STANDARD"
      ? await customerMaterialAdmission(tx,lineId) : null
    const admission = clientAdmission || directBar
    const barProfile = clientAdmission?.bar ? clientAdmission.profile : directBar ? directBar.profile : null
    const initialStatus = admission ? "LIBERE" : line.processing_policy === "PIECES_CONTROLE_EMBALLAGE" ? "QUARANTAINE" : "EN_ATTENTE"
    const admissionNote = clientAdmission ? "Réception directe de matière appartenant au client." : directBar ? "Entrée directe de barres à réception." : null

    let lotId: string
    try {
      const ins = await tx.query<{ id: string }>(
        `
          INSERT INTO public.lots (
            article_id,
            lot_code,
            supplier_lot_code,
            received_at,
            manufactured_at,
            expiry_at,
            notes,
            lot_status,
            lot_status_note,
            created_by,
            updated_by,
            client_proprietaire_id, material_properties
          )
          VALUES ($1::uuid,$2,$3,$4::date,$5::date,$6::date,$7,$8,$9,$10,$10,$11,$12::jsonb)
          RETURNING id::text AS id
        `,
        [
          line.article_id,
          lotCode,
          supplierLotCode,
          body.received_at ?? null,
          body.manufactured_at ?? null,
          body.expiry_at ?? null,
          body.notes ?? null,
          initialStatus,
          admissionNote,
          audit.user_id,
          line.owner_client_id, JSON.stringify(barProfile ? { ...properties, received_bar_profile: barProfile }
            : clientAdmission ? {...properties,received_unit_profile:clientAdmission.profile} : properties),
        ]
      )
      lotId = ins.rows[0]?.id ?? ""
      if (!lotId) throw new Error("Failed to create lot")
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new HttpError(409, "LOT_EXISTS", "Un lot avec ce numero existe deja pour cet article")
      }
      throw err
    }

    await tx.query(
      `
        UPDATE public.reception_fournisseur_lignes
        SET
          lot_id = $1::uuid, crp_lot_code = $5, traceability = COALESCE($6::jsonb,traceability),
          supplier_lot_code = COALESCE(supplier_lot_code, $2),
          updated_at = now(),
          updated_by = $3
        WHERE id = $4::uuid
      `,
      [lotId, supplierLotCode, audit.user_id, lineId, properties.crp_lot_code ?? null, properties.traceability ?? null]
    )

    if (admission) {
      await tx.query("UPDATE public.reception_fournisseur_lignes SET receipt_quality_required=false WHERE id=$1", [lineId])
      await tx.query(`INSERT INTO public.consumable_receipt_admissions(receipt_line_id,lot_id,quantity,unit,created_by)
        VALUES($1,$2,$3,$4,$5)`, [lineId,lotId,admission.quantity,admission.unit,audit.user_id])
    }

    await insertAuditLog(tx, audit, {
      action: "receptions.lines.create_lot",
      entity_type: "lots",
      entity_id: lotId,
      details: { reception_id: receptionId, line_id: lineId, lot_code: lotCode, crp_lot_code: properties.crp_lot_code, lot_status: initialStatus, direct_bar_admission: Boolean(barProfile), direct_customer_admission: Boolean(clientAdmission) },
    })

    const detail = await selectLineDetail(tx, lineId)

    return detail
  }
  return transactionClient?execute(transactionClient):withRealtimeOutboxTransaction(await db.connect(),execute)
}

async function activeReceptionDocument(
  tx: PoolClient, receptionId: string, documentId: string, audit: AuditContext, treatmentsOnly: boolean,
) {
  const res = await tx.query<DocumentRow>(
    `
      SELECT
        id::text AS id,
        reception_id::text AS reception_id,
        reception_line_id::text AS reception_line_id,
        document_type,
        commentaire,
        original_name,
        stored_name,
        storage_path,
        mime_type,
        size_bytes::text AS size_bytes,
        sha256,
        label,
        uploaded_by,
        removed_at::text AS removed_at,
        removed_by,
        created_at::text AS created_at,
        updated_at::text AS updated_at,
        created_by,
        updated_by
      FROM public.reception_fournisseur_documents doc
      WHERE id = $1::uuid
        AND reception_id = $2::uuid
        AND removed_at IS NULL
        ${treatmentsOnly ? `AND ${treatmentReceiptDocumentSql("doc", "$3")}` : ""}
      LIMIT 1
    `,
    treatmentsOnly ? [documentId,receptionId,audit.user_id] : [documentId,receptionId]
  )
  const row = res.rows[0] ?? null
  return row
}

export async function repoAttachDocuments(
  receptionId: string,
  body: AttachDocumentsBodyDTO,
  documents: UploadedDocument[],
  audit: AuditContext,
  treatmentsOnly = false,
): Promise<ReceptionFournisseurDocument[] | null> {
  const docsDirRel = ensureDocumentStoragePath("receptions")
  const docsDirAbs = path.resolve(docsDirRel)
  const client = await db.connect()
  const expected = new Map<string, { key: string; absolutePath: string }>()
  return withUploadTransaction({
    client,
    files: documents,
    context: "receptions.documents.attach",
    work: async () => {
    const tx = client
    const requestedCertificate = /^(CCPU|CERTIFICAT_TRAITEMENT):([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(body.label ?? '')
    if (requestedCertificate) {
      const [, certificate, orderLineId] = requestedCertificate
      const isMaterial = certificate === 'CCPU'
      if (body.reception_line_id || body.document_type !== (isMaterial ? 'CERTIFICAT_MATIERE' : 'AUTRE')
          || (treatmentsOnly && isMaterial)) {
        throw new HttpError(422, 'RECEIPT_CERTIFICATE_SCOPE', 'Joignez le justificatif à la ligne de commande de ce pointage.')
      }
      if (treatmentsOnly) await assertTreatmentReceiptDraft(tx, receptionId, audit.user_id)
      const matched = await tx.query(`SELECT 1 FROM public.receptions_fournisseurs r
        JOIN public.commande_fournisseur c ON c.fournisseur_id=r.fournisseur_id
        JOIN public.commande_fournisseur_ligne l ON l.commande_id=c.id
        JOIN public.articles a ON a.id=l.article_id
        WHERE r.id=$1::uuid AND r.status='OPEN' AND r.confirmation_state='DRAFT'
          AND l.id=$2::uuid AND l.statut_ligne='ACTIVE'
          AND CASE WHEN $3::boolean THEN a.article_category='matiere'
            ELSE EXISTS(SELECT 1 FROM public.articles_traitement t WHERE t.article_id=a.id) END
          AND (NOT $4::boolean OR NOT ${subcontractDispatchRequiredSql('l')}) FOR UPDATE OF r`,
        [receptionId, orderLineId, isMaterial, treatmentsOnly])
      if (!matched.rowCount) throw new HttpError(409, 'RECEIPT_CERTIFICATE_SCOPE',
        'Ce justificatif ne correspond pas à une ligne de commande active de ce fournisseur.')
    } else if (treatmentsOnly) {
      if (body.document_type === "BON_LIVRAISON" && !body.reception_line_id) {
        await assertTreatmentReceiptDraft(tx, receptionId, audit.user_id);
      } else {
        const labeledCertificate = body.document_type === 'CERTIFICAT_MATIERE' || body.document_type === 'BON_LIVRAISON'
          || (body.document_type === 'AUTRE' && !!body.label && /^[A-Z0-9_-]+$/i.test(body.label));
        if (!labeledCertificate || !body.reception_line_id || !(await tx.query(
          `SELECT 1 FROM public.reception_fournisseur_lignes l WHERE l.id=$1::uuid AND l.reception_id=$2::uuid
            AND (EXISTS(SELECT 1 FROM public.reception_subcontract_origins o WHERE o.receipt_line_id=l.id)
              OR ($3::boolean AND ${treatmentReceiptLineSql('l')})
              OR EXISTS(SELECT 1 FROM public.commande_fournisseur_ligne purchase
                WHERE purchase.id=l.commande_fournisseur_ligne_id AND ${supplierSubcontractOrderLineSql("purchase")}))`,
          [body.reception_line_id,receptionId, body.document_type === 'BON_LIVRAISON' || body.label === 'CERTIFICAT_TRAITEMENT'])).rowCount)
          throw new HttpError(403,"TREATMENT_RECEIPT_DOCUMENT_FORBIDDEN","Joignez le document requis à la ligne du retour de traitement.");
      }
    }
    const exists = await ensureReceptionExists(client, receptionId)
    if (!exists) {
      return null
    }

    if (body.reception_line_id) {
      const line = await tx.query<{ ok: number }>(
        `
          SELECT 1::int AS ok
          FROM public.reception_fournisseur_lignes
          WHERE id = $1::uuid AND reception_id = $2::uuid
          LIMIT 1
        `,
        [body.reception_line_id, receptionId]
      )
      if (!line.rows[0]?.ok) throw new HttpError(400, "INVALID_LINE", "Ligne de reception introuvable")
    }

    // A key identifies one local file in one draft. Check all scope and access
    // rules above before even reading a previous receipt. Upload scanning and
    // durable-file promotion stay in the standard secure upload transaction.
    let fingerprint: string | null = null
    if (body.uploadKey) {
      const file = documents[0]
      if (!file || documents.length !== 1) {
        throw new HttpError(422, "RECEIPT_DOCUMENT_FILE_REQUIRED", "Déposez un seul justificatif par référence d’envoi.")
      }
      const digest = file.uploadSecurity?.sha256 ?? await sha256File(file.path)
      fingerprint = crypto.createHash("sha256").update(JSON.stringify([
        "RECEIPT_DOCUMENT", receptionId, body.reception_line_id ?? null, body.document_type, body.label ?? null,
        body.commentaire ?? null, file.originalname, file.size, file.mimetype, digest,
      ])).digest("hex")
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [body.uploadKey])
      const previous = (await tx.query<{
        actor_id: number; command_type: string; request_hash: string; id: string | null
      }>(`SELECT actor_id, command_type, request_hash, response->>'documentId' AS id
         FROM public.consumable_commands WHERE idempotency_key=$1::uuid`, [body.uploadKey])).rows[0]
      if (previous) {
        if (previous.command_type !== "RECEIPT_DOCUMENT" || previous.actor_id !== audit.user_id ||
            previous.request_hash !== fingerprint || !previous.id) {
          throw new HttpError(409, "IDEMPOTENCY_KEY_REUSED", "Ce dépôt correspond à un autre fichier ou à un autre opérateur. Relisez le pointage avant de continuer.")
        }
        const row = await activeReceptionDocument(tx, receptionId, previous.id, audit, treatmentsOnly)
        if (!row || row.sha256 !== digest || row.uploaded_by !== audit.user_id) {
          throw new HttpError(409, "RECEIPT_DOCUMENT_REMOVED", "Ce justificatif n’est plus disponible. Vérifiez le dossier avant un nouveau dépôt.")
        }
        return [mapDocumentRow(row)]
      }
    }
    if (!documents.length) return []

    await fs.mkdir(docsDirAbs, { recursive: true })
    const inserted: ReceptionFournisseurDocument[] = []

    for (const doc of documents) {
      const documentId = crypto.randomUUID()
      const safeExt = safeDocExtension(doc.originalname)
      const storedName = `${documentId}${safeExt}`
      const relPath = toPosixPath(path.join(docsDirRel, storedName))
      const absPath = path.join(docsDirAbs, storedName)
      await transferSecureUploadToDestination(doc, absPath)

      const hash = await sha256File(absPath)

      const ins = await tx.query<DocumentRow>(
        `
          INSERT INTO public.reception_fournisseur_documents (
            reception_id,
            reception_line_id,
            document_type,
            commentaire,
            original_name,
            stored_name,
            storage_path,
            mime_type,
            size_bytes,
            sha256,
            label,
            uploaded_by,
            created_by,
            updated_by
          )
          VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$12)
          RETURNING
            id::text AS id,
            reception_id::text AS reception_id,
            reception_line_id::text AS reception_line_id,
            document_type,
            commentaire,
            original_name,
            stored_name,
            storage_path,
            mime_type,
            size_bytes::text AS size_bytes,
            sha256,
            label,
            uploaded_by,
            removed_at::text AS removed_at,
            removed_by,
            created_at::text AS created_at,
            updated_at::text AS updated_at,
            created_by,
            updated_by
        `,
        [
          receptionId,
          body.reception_line_id ?? null,
          body.document_type,
          body.commentaire ?? null,
          doc.originalname,
          storedName,
          relPath,
          doc.mimetype,
          doc.size,
          hash,
          body.label ?? null,
          audit.user_id,
        ]
      )
      const row = ins.rows[0] ?? null
      if (!row) throw new Error("Failed to insert reception document")
      expected.set(row.id, {
        key: `${row.id}|${row.sha256 ?? ""}|${row.storage_path}`,
        absolutePath: absPath,
      })
      inserted.push(mapDocumentRow(row))
    }

    if (body.uploadKey && fingerprint && inserted[0]) {
      await tx.query(`INSERT INTO public.consumable_commands(idempotency_key, actor_id, command_type, request_hash, response)
        VALUES ($1::uuid,$2,'RECEIPT_DOCUMENT',$3,jsonb_build_object('documentId',$4::uuid))`,
      [body.uploadKey, audit.user_id, fingerprint, inserted[0].id])
    }
    await insertAuditLog(tx, audit, {
      action: "receptions.documents.attach",
      entity_type: "RECEPTION_FOURNISSEUR",
      entity_id: receptionId,
      details: {
        document_type: body.document_type,
        line_id: body.reception_line_id ?? null,
        count: inserted.length,
        documents: inserted.map((d) => ({ id: d.id, original_name: d.original_name, mime_type: d.mime_type, size_bytes: d.size_bytes })),
      },
    })

    return inserted
    },
    reconcile: async () => {
      const ids = [...expected.keys()]
      if (!ids.length) return "committed"
      const { rows } = await db.query<{ id: string; sha256: string | null; storage_path: string }>(
        `SELECT id::text AS id, sha256, storage_path
          FROM public.reception_fournisseur_documents
          WHERE reception_id = $1::uuid
            AND id = ANY($2::uuid[])`,
        [receptionId, ids]
      )
      const status = classifyUploadReconciliation(
        [...expected.values()].map((entry) => entry.key),
        rows.map((row) => `${row.id}|${row.sha256 ?? ""}|${row.storage_path}`)
      )
      if (status !== "committed") return status
      const present = await Promise.all([...expected.values()].map((entry) => fs.stat(entry.absolutePath).then((stat) => stat.isFile()).catch(() => false)))
      return present.every(Boolean) ? "committed" : "uncertain"
    },
  })
}

export async function repoRemoveDocument(receptionId: string, documentId: string, audit: AuditContext): Promise<boolean | null> {
  const client = await db.connect()
  return withRealtimeOutboxTransaction(client, async (tx) => {
    const exists = await ensureReceptionExists(tx, receptionId)
    if (!exists) return null
    const workflow=(await tx.query<{confirmation_state:string|null}>('SELECT confirmation_state FROM public.receptions_fournisseurs WHERE id=$1::uuid FOR UPDATE',[receptionId])).rows[0];
    if(workflow?.confirmation_state==='CONFIRMED'&&(await tx.query("SELECT 1 FROM public.reception_fournisseur_documents WHERE id=$1::uuid AND reception_id=$2::uuid AND document_type='BON_LIVRAISON' AND removed_at IS NULL",[documentId,receptionId])).rows.length)
      throw new HttpError(409,'RECEIPT_DELIVERY_NOTE_FROZEN','Le BL d’une réception validée doit rester dans son historique. Ajoutez un document rectificatif si nécessaire.')

    const current = await tx.query<Pick<DocumentRow, "original_name" | "storage_path">>(
      `
        SELECT original_name, storage_path
        FROM public.reception_fournisseur_documents
        WHERE id = $1::uuid AND reception_id = $2::uuid AND removed_at IS NULL
        FOR UPDATE
      `,
      [documentId, receptionId]
    )
    const doc = current.rows[0] ?? null
    if (!doc) return false

    const upd = await tx.query(
      `
        UPDATE public.reception_fournisseur_documents
        SET removed_at = now(), removed_by = $3, updated_at = now(), updated_by = $3
        WHERE id = $1::uuid AND reception_id = $2::uuid AND removed_at IS NULL
      `,
      [documentId, receptionId, audit.user_id]
    )
    if ((upd.rowCount ?? 0) === 0) return false

    await insertAuditLog(tx, audit, {
      action: "receptions.documents.remove",
      entity_type: "RECEPTION_FOURNISSEUR_DOCUMENT",
      entity_id: documentId,
      details: { reception_id: receptionId, original_name: doc.original_name, storage_path: doc.storage_path },
    })

    return true
  })
}

export async function repoGetDocumentForDownload(
  receptionId: string,
  documentId: string,
  audit: AuditContext,
  treatmentsOnly = false,
): Promise<ReceptionFournisseurDocument | null> {
  const client = await db.connect()
  return withRealtimeOutboxTransaction(client, async (tx) => {
    const exists = await ensureReceptionExists(tx, receptionId)
    if (!exists) return null

    const row = await activeReceptionDocument(tx, receptionId, documentId, audit, treatmentsOnly)
    if (!row) return null

    await insertAuditLog(tx, audit, {
      action: "receptions.documents.download",
      entity_type: "RECEPTION_FOURNISSEUR_DOCUMENT",
      entity_id: documentId,
      details: { reception_id: receptionId, original_name: row.original_name },
    })

    return mapDocumentRow(row)
  })
}

export async function repoStartInspection(receptionId: string, lineId: string, audit: AuditContext): Promise<ReceptionIncomingInspection | null> {
  const client = await db.connect()
  return withRealtimeOutboxTransaction(client, async (tx) => {
    const lineRes = await tx.query<{ lot_id: string | null }>(
      `
        SELECT l.lot_id::text AS lot_id
        FROM public.reception_fournisseur_lignes l
        WHERE l.id = $1::uuid AND l.reception_id = $2::uuid
        FOR UPDATE
      `,
      [lineId, receptionId]
    )
    const line = lineRes.rows[0] ?? null
    if (!line) return null
    if (!line.lot_id) throw new HttpError(409, "LOT_REQUIRED", "Veuillez d'abord creer le lot avant de demarrer le controle")

    const existing = await tx.query<InspectionRow>(
      `
        SELECT
          id::text AS id,
          reception_id::text AS reception_id,
          reception_line_id::text AS reception_line_id,
          lot_id::text AS lot_id,
          status,
          decision,
          decision_note,
          started_at::text AS started_at,
          decided_at::text AS decided_at,
          decided_by,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by
        FROM public.reception_incoming_inspections
        WHERE reception_line_id = $1::uuid
        LIMIT 1
        FOR UPDATE
      `,
      [lineId]
    )
    const cur = existing.rows[0] ?? null
    if (cur) {
      const meas = await tx.query<MeasurementRow>(
        `
          SELECT
            id::text AS id,
            inspection_id::text AS inspection_id,
            characteristic,
            nominal_value::float8 AS nominal_value,
            tolerance_min::float8 AS tolerance_min,
            tolerance_max::float8 AS tolerance_max,
            measured_value::float8 AS measured_value,
            unit,
            result,
            comment,
            created_at::text AS created_at,
            updated_at::text AS updated_at,
            created_by,
            updated_by
          FROM public.reception_incoming_measurements
          WHERE inspection_id = $1::uuid
          ORDER BY created_at ASC, id ASC
        `,
        [cur.id]
      )
      return mapInspectionRow(cur, meas.rows.map(mapMeasurementRow))
    }

    const ins = await tx.query<{ id: string }>(
      `
        INSERT INTO public.reception_incoming_inspections (
          reception_id,
          reception_line_id,
          lot_id,
          status,
          started_at,
          created_by,
          updated_by
        )
        VALUES ($1::uuid,$2::uuid,$3::uuid,'IN_PROGRESS',now(),$4,$4)
        RETURNING id::text AS id
      `,
      [receptionId, lineId, line.lot_id, audit.user_id]
    )
    const inspectionId = ins.rows[0]?.id
    if (!inspectionId) throw new Error("Failed to start inspection")

    await insertAuditLog(tx, audit, {
      action: "receptions.inspections.start",
      entity_type: "RECEPTION_INCOMING_INSPECTION",
      entity_id: inspectionId,
      details: { reception_id: receptionId, line_id: lineId, lot_id: line.lot_id },
    })

    const after = await tx.query<InspectionRow>(
      `
        SELECT
          id::text AS id,
          reception_id::text AS reception_id,
          reception_line_id::text AS reception_line_id,
          lot_id::text AS lot_id,
          status,
          decision,
          decision_note,
          started_at::text AS started_at,
          decided_at::text AS decided_at,
          decided_by,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by
        FROM public.reception_incoming_inspections
        WHERE id = $1::uuid
      `,
      [inspectionId]
    )
    const i = after.rows[0] ?? null
    if (!i) throw new Error("Failed to read started inspection")
    return mapInspectionRow(i, [])
  })
}

export async function repoAddMeasurement(
  receptionId: string,
  lineId: string,
  body: AddMeasurementBodyDTO,
  audit: AuditContext
): Promise<ReceptionIncomingMeasurement | null> {
  const client = await db.connect()
  return withRealtimeOutboxTransaction(client, async (tx) => {
    const inspectionRes = await tx.query<{ id: string; status: string }>(
      `
        SELECT i.id::text AS id, i.status
        FROM public.reception_incoming_inspections i
        WHERE i.reception_id = $1::uuid AND i.reception_line_id = $2::uuid
        LIMIT 1
        FOR UPDATE
      `,
      [receptionId, lineId]
    )
    const inspection = inspectionRes.rows[0] ?? null
    if (!inspection) throw new HttpError(409, "INSPECTION_NOT_STARTED", "Le controle n'a pas ete demarre")
    if (inspection.status === "DECIDED") throw new HttpError(409, "INSPECTION_DECIDED", "Le controle est deja termine")

    const ins = await tx.query<MeasurementRow>(
      `
        INSERT INTO public.reception_incoming_measurements (
          inspection_id,
          characteristic,
          nominal_value,
          tolerance_min,
          tolerance_max,
          measured_value,
          unit,
          result,
          comment,
          created_by,
          updated_by
        )
        VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
        RETURNING
          id::text AS id,
          inspection_id::text AS inspection_id,
          characteristic,
          nominal_value::float8 AS nominal_value,
          tolerance_min::float8 AS tolerance_min,
          tolerance_max::float8 AS tolerance_max,
          measured_value::float8 AS measured_value,
          unit,
          result,
          comment,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by
      `,
      [
        inspection.id,
        body.characteristic,
        body.nominal_value ?? null,
        body.tolerance_min ?? null,
        body.tolerance_max ?? null,
        body.measured_value ?? null,
        body.unit ?? null,
        body.result ?? null,
        body.comment ?? null,
        audit.user_id,
      ]
    )
    const row = ins.rows[0] ?? null
    if (!row) throw new Error("Failed to create measurement")

    await insertAuditLog(tx, audit, {
      action: "receptions.inspections.measurements.add",
      entity_type: "RECEPTION_INCOMING_MEASUREMENT",
      entity_id: row.id,
      details: { reception_id: receptionId, line_id: lineId, inspection_id: inspection.id, characteristic: row.characteristic },
    })

    return mapMeasurementRow(row)
  })
}

export async function repoDecideInspection(
  receptionId: string,
  lineId: string,
  body: DecideInspectionBodyDTO,
  audit: AuditContext
): Promise<ReceptionIncomingInspection | null> {
  if(body.decision==="LIBERE")throw new HttpError(409,"QUALITY_RECEIPT_CONTROL_REQUIRED","Pour libérer une quantité, ouvrez le contrôle qualité de la réception. Les anciennes mesures restent consultables.")
  const client = await db.connect()
  return withRealtimeOutboxTransaction(client, async (tx) => {
    const lock = await tx.query<InspectionRow>(
      `
        SELECT
          id::text AS id,
          reception_id::text AS reception_id,
          reception_line_id::text AS reception_line_id,
          lot_id::text AS lot_id,
          status,
          decision,
          decision_note,
          started_at::text AS started_at,
          decided_at::text AS decided_at,
          decided_by,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by
        FROM public.reception_incoming_inspections
        WHERE reception_id = $1::uuid AND reception_line_id = $2::uuid
        LIMIT 1
        FOR UPDATE
      `,
      [receptionId, lineId]
    )
    const inspection = lock.rows[0] ?? null
    if (!inspection) throw new HttpError(409, "INSPECTION_NOT_STARTED", "Le controle n'a pas ete demarre")
    if (inspection.status === "DECIDED") throw new HttpError(409, "INSPECTION_ALREADY_DECIDED", "Une decision a deja ete prise")

    await tx.query(
      `
        UPDATE public.reception_incoming_inspections
        SET
          status = 'DECIDED',
          decision = $2,
          decision_note = $3,
          decided_at = now(),
          decided_by = $4,
          updated_at = now(),
          updated_by = $4
        WHERE id = $1::uuid
      `,
      [inspection.id, body.decision, body.decision_note ?? null, audit.user_id]
    )

    await tx.query(
      `
        UPDATE public.lots
        SET
          lot_status = $2,
          lot_status_note = $3,
          updated_at = now(),
          updated_by = $4
        WHERE id = $1::uuid
      `,
      [inspection.lot_id, body.decision, body.decision_note ?? null, audit.user_id]
    )

    await insertAuditLog(tx, audit, {
      action: "receptions.inspections.decide",
      entity_type: "RECEPTION_INCOMING_INSPECTION",
      entity_id: inspection.id,
      details: { reception_id: receptionId, line_id: lineId, lot_id: inspection.lot_id, decision: body.decision },
    })

    const after = await tx.query<InspectionRow>(
      `
        SELECT
          id::text AS id,
          reception_id::text AS reception_id,
          reception_line_id::text AS reception_line_id,
          lot_id::text AS lot_id,
          status,
          decision,
          decision_note,
          started_at::text AS started_at,
          decided_at::text AS decided_at,
          decided_by,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by
        FROM public.reception_incoming_inspections
        WHERE id = $1::uuid
      `,
      [inspection.id]
    )
    const i = after.rows[0] ?? null
    if (!i) throw new Error("Failed to read decided inspection")
    const meas = await tx.query<MeasurementRow>(
      `
        SELECT
          id::text AS id,
          inspection_id::text AS inspection_id,
          characteristic,
          nominal_value::float8 AS nominal_value,
          tolerance_min::float8 AS tolerance_min,
          tolerance_max::float8 AS tolerance_max,
          measured_value::float8 AS measured_value,
          unit,
          result,
          comment,
          created_at::text AS created_at,
          updated_at::text AS updated_at,
          created_by,
          updated_by
        FROM public.reception_incoming_measurements
        WHERE inspection_id = $1::uuid
        ORDER BY created_at ASC, id ASC
      `,
      [inspection.id]
    )
    return mapInspectionRow(i, meas.rows.map(mapMeasurementRow))
  })
}

async function sumReceiptedQty(tx:PoolClient,lineId: string): Promise<number> {
  const res = await tx.query<{ qty: number }>(
    `
      SELECT COALESCE(SUM(qty), 0)::float8 AS qty
      FROM public.reception_fournisseur_stock_receipts
      WHERE reception_line_id = $1::uuid
    `,
    [lineId]
  )
  return (res.rows[0]?.qty ?? 0) + await receiptTransferred(tx,lineId)
}

export async function closeFullyStockedMaterialReceipt(tx: PoolClient, receptionId: string, audit: AuditContext) {
  const closure = await tx.query(
    `UPDATE public.receptions_fournisseurs r
       SET status='CLOSED', updated_at=now(), updated_by=$2
     WHERE r.id=$1::uuid AND r.status='OPEN' AND r.origin_type='SUPPLIER'
       AND r.confirmation_state IS DISTINCT FROM 'DRAFT'
       AND EXISTS (SELECT 1 FROM public.reception_fournisseur_lignes l WHERE l.reception_id=r.id)
       AND NOT EXISTS (
         SELECT 1 FROM public.reception_fournisseur_lignes l
         LEFT JOIN public.articles a ON a.id=l.article_id
         LEFT JOIN public.lots lot ON lot.id=l.lot_id
         WHERE l.reception_id=r.id AND (${fullyStockedMaterialSql}) IS NOT TRUE
       ) RETURNING r.id`,
    [receptionId, audit.user_id],
  )
  if (!closure.rowCount) return
  await insertAuditLog(tx, audit, {
    action: "receptions.status.close_after_stock",
    entity_type: "RECEPTION_FOURNISSEUR",
    entity_id: receptionId,
    details: { status: "CLOSED", reason: "Matière intégralement mise en stock" },
  })
  await repoCloseFullyStockedMaterialOrders(tx, receptionId, audit)
}

export function lockStockReceiptCommand(tx: PoolClient, audit: AuditContext, receiptKey: string) {
  return tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`reception-stock-receipt:${audit.user_id}:${receiptKey}`])
}

type PostedStockReceipt = ReceiptEffects & {
  stock_movement_id: string
  movement_no: string | null
  posted: StockMovementDetail
}

export async function repoCreateStockReceiptLocked(
  tx:PoolClient,
  materialInstalled:boolean,
  receptionId: string,
  lineId: string,
  body: StockReceiptBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<PostedStockReceipt | null> {
  const rawRequestHash=hashStockCommand("RECEPTION_STOCK_RECEIPT",{receptionId,lineId,body})
  const normalizedReceiptKey=normalizeIdempotencyKey(idempotencyKey)
  const replay=(await tx.query<{request_hash:string;stock_movement_id:string}>(`SELECT request_hash,stock_movement_id::text
    FROM public.reception_fournisseur_stock_receipts WHERE created_by=$1 AND idempotency_key=$2`,[audit.user_id,normalizedReceiptKey])).rows[0]
  if(replay){
    if(replay.request_hash!==rawRequestHash)throw new HttpError(409,"IDEMPOTENCY_KEY_REUSED","Cette action a déjà été utilisée avec une autre réception ou quantité.")
    const posted=await repoGetMovement(replay.stock_movement_id,tx)
    if(!posted)throw new Error("Receipt command points to a missing stock movement")
    return {stock_movement_id:posted.movement.id,movement_no:posted.movement.movement_no,posted,idempotent_replay:true}
  }
  const processing = (await tx.query<{ processing_policy: string; flat_fee: boolean }>(
    `SELECT processing_policy, EXISTS (
       SELECT 1 FROM public.subcontract_work_packages fee
       WHERE fee.supplier_order_line_id=r.commande_fournisseur_ligne_id AND fee.billing_mode='FLAT_FEE'
     ) AS flat_fee FROM public.reception_fournisseur_lignes r WHERE r.id=$1::uuid AND r.reception_id=$2::uuid`,
    [lineId, receptionId])).rows[0];
  if (processing?.flat_fee) throw new HttpError(409, "SUBCONTRACT_OF_RECEIPT_REQUIRED",
    "Transférez les pièces contrôlées vers la phase suivante ou réceptionnez le produit fini depuis l’OF.");
  if (processing?.processing_policy === 'PIECES_CONTROLE_EMBALLAGE') {
    if (body.material_bars) throw new HttpError(422, 'MATERIAL_BAR_RECEIPT_UNSUPPORTED', 'Les barres se renseignent sur une réception de matière, pas sur des pièces emballées.');
    const result = await postPieceReceiptStockTx(tx, receptionId, lineId, body, audit, idempotencyKey);
    return { ...result, idempotent_replay: false };
  }
  const lineRes = await tx.query<{
    id: string
    qty_received: number
    article_id: string
    unite: string | null
    lot_id: string | null
    lot_status: string | null
    reception_no: string
    reception_status:string
    stock_unit:string|null
    stock_conversion_coef:number|null
    article_unit:string|null
    stock_managed:boolean
    processing_version:number
    bar_to_cut:boolean|null
    article_category:string
    origin_type:string
  }>(
    `
      SELECT
        l.id::text AS id,
        l.qty_received::float8 AS qty_received,
        l.article_id::text AS article_id,
        l.unite,
        l.lot_id::text AS lot_id,
        lot.lot_status,
        r.reception_no, r.status AS reception_status,l.stock_unit,l.stock_conversion_coef::float8,article.unite AS article_unit,l.stock_managed,l.processing_version,article.article_category,r.origin_type,
        (SELECT am.barre_a_decouper FROM public.articles_matiere am WHERE am.article_id=article.id) AS bar_to_cut
      FROM public.reception_fournisseur_lignes l
      JOIN public.receptions_fournisseurs r ON r.id = l.reception_id
      LEFT JOIN public.lots lot ON lot.id = l.lot_id
      JOIN public.articles article ON article.id=l.article_id
      WHERE l.id = $1::uuid AND l.reception_id = $2::uuid
      FOR UPDATE OF l,r
    `,
    [lineId, receptionId]
  )
  const line = lineRes.rows[0] ?? null
  if (!line) return null
  if(body.expected_processing_version !== undefined && line.processing_version !== body.expected_processing_version)
    throw new HttpError(409,'RECEIPT_PROCESSING_CHANGED','Une étape a changé. Relisez les quantités avant de confirmer.');
  if(line.stock_managed===false)throw new HttpError(409,'RECEIPT_NOT_STOCK_MANAGED','Cette réception est hors stock ; aucune entrée en magasin ne doit être enregistrée.')
  if (!line.lot_id) throw new HttpError(409, "LOT_REQUIRED", "Veuillez d'abord creer le lot")
  if (line.article_category === 'matiere' && line.origin_type === 'SUPPLIER') await assertMaterialReceiptDocuments(tx, receptionId, lineId)

  const sameUnit=(a:string|null|undefined,b:string|null|undefined)=>Boolean(a&&b&&a.trim().toUpperCase()===b.trim().toUpperCase())
  if(body.unite&&!sameUnit(body.unite,line.unite))throw new HttpError(422,"RECEPTION_STOCK_INPUT_UNIT","La quantité à mettre en stock doit être exprimée dans l’unité de réception.")
  const conversion=line.stock_conversion_coef&&line.stock_unit
    ?{receiptUnit:line.unite??"",stockUnit:line.stock_unit,coefficient:line.stock_conversion_coef}
    :receiptUnitConversion({receiptUnit:line.unite,articleUnit:line.article_unit})
  if(!sameUnit(conversion.stockUnit,line.article_unit))throw new HttpError(409,"RECEPTION_STOCK_UNIT_CHANGED","L’unité de l’article a changé depuis la réception. Faites vérifier la conversion enregistrée.")
  const stockQty=convertedStockQuantity(body.qty,conversion.coefficient)
  const millimetres=sameUnit(conversion.stockUnit,'mm')
  if(body.material_bars&&!millimetres)throw new HttpError(422,'MATERIAL_BAR_UNIT_REQUIRED','Les barres doivent être gérées en millimètres dans le stock.')
  if(body.material_bars)receivedMaterialBarLengths(body.material_bars,stockQty)
  if(millimetres&&line.bar_to_cut&&!body.material_bars)throw new HttpError(422,'MATERIAL_BAR_RECEIPT_REQUIRED','Confirmez le nombre et les longueurs des barres reçues.')

  const stockCommandKey = hashStockCommand("RECEPTION_STOCK_KEY", {
    actor_user_id: audit.user_id,
    idempotency_key: idempotencyKey,
  })
  const movementBody: Parameters<typeof repoCreateMovement>[0] = {
      movement_type: "IN",
      effective_at: body.effective_at ?? null,
      source_document_type: "RECEPTION_FOURNISSEUR",
      source_document_id: receptionId,
      reason_code: "RECEPTION_FOURNISSEUR",
      notes: body.notes ?? `Reception ${line.reception_no}`,
      idempotency_key: `rf-create-${stockCommandKey}`,
      lines: [
        {
          article_id: line.article_id,
          lot_id: line.lot_id,
          qty: stockQty,
          unite: conversion.stockUnit,
          unit_cost: null,
          currency: null,
          src_magasin_id: null,
          src_emplacement_id: null,
          dst_magasin_id: body.dst_magasin_id,
          dst_emplacement_id: body.dst_emplacement_id,
          note: null,
        },
      ],
  }
  const normalizedCreateKey = normalizeIdempotencyKey(movementBody.idempotency_key ?? "")
  const { idempotency_key: _idempotencyKey, ...movementRequestPayload } = movementBody
  const expectedRequestHash = hashStockCommand("MOVEMENT_CREATE", movementRequestPayload)
  const existingCommand = await tx.query<{ request_hash: string; resource_id: string }>(
    `
      SELECT request_hash, resource_id
      FROM public.stock_command_receipts
      WHERE actor_user_id = $1 AND idempotency_key = $2
      LIMIT 1
    `,
    [audit.user_id, normalizedCreateKey]
  )
  const existing = existingCommand.rows[0]
  if (existing) {
    if (existing.request_hash !== expectedRequestHash) {
      throw new HttpError(409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different stock command")
    }
    const linkedReceipt = await tx.query(
      `
        SELECT 1
        FROM public.reception_fournisseur_stock_receipts
        WHERE reception_id = $1::uuid
          AND reception_line_id = $2::uuid
          AND stock_movement_id = $3::uuid
        LIMIT 1
      `,
      [receptionId, lineId, existing.resource_id]
    )
    if (!linkedReceipt.rows[0]) {
      throw new Error("Idempotent reception movement exists without its reception receipt")
    }
    const posted = await repoGetMovement(existing.resource_id,tx)
    if (!posted) throw new Error("Idempotent reception receipt points to a missing stock movement")
    return {
      stock_movement_id: posted.movement.id,
      movement_no: posted.movement.movement_no,
      posted,
      idempotent_replay: true,
    }
  }

  const lotStatus = line.lot_status
  if (lotStatus !== "LIBERE") {
    throw new HttpError(409, "LOT_NOT_RELEASED", "Mise en stock impossible: le lot n'est pas libere")
  }

  if(line.reception_status!=="OPEN")throw new HttpError(409,"RECEPTION_NOT_OPEN","Cette réception est close ou annulée. Rouvrez-la avant une nouvelle mise en stock.")

  const already = await sumReceiptedQty(tx,lineId)
  const remaining = (line.qty_received ?? 0) - already
  if (body.qty > remaining + 1e-9) {
    throw new HttpError(409, "OVER_RECEIPT", "Quantite superieure a la quantite restante a mettre en stock")
  }

  await assertReceiptLotQualityEligibility({client:tx,lotId:line.lot_id,receiptLineId:lineId,qty:convertedStockQuantity(already+body.qty,conversion.coefficient),unit:conversion.stockUnit})

  const lockedLotStatus = millimetres ? await lockMaterialBarReceiptLotTx(tx,line.lot_id) : null
  const created = await repoCreateMovement(movementBody, audit, { trusted_source_flow: true,client:tx })
  const barReceipt=millimetres?await prepareMaterialBarReceiptTx(tx,{movementId:created.movement.id,required:line.bar_to_cut===true,groups:body.material_bars}):null

  const posted = await repoPostMovement(
    created.movement.id,
    {},
    audit,
    `rf-post-${stockCommandKey}`,
    tx,
    undefined,
    barReceipt?.postingOwner
  )
  if (!posted) throw new Error("Failed to post stock movement")
  const received = barReceipt ? await applyMaterialBarReceiptTx(tx,barReceipt,audit.user_id) : null

  const receiptInsert=await tx.query<{id:string}>(
    `
      INSERT INTO public.reception_fournisseur_stock_receipts (
        reception_id,
        reception_line_id,
        stock_movement_id,
        qty,
        created_by,idempotency_key,request_hash
      )
      VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7) RETURNING id::text
    `,
    [receptionId, lineId, posted.movement.id, body.qty, audit.user_id,normalizedReceiptKey,rawRequestHash]
  )

  await tx.query("UPDATE public.reception_fournisseur_lignes SET processing_version=processing_version+1 WHERE id=$1::uuid",[lineId]);
  if(materialInstalled)await transferMaterialReceiptTx(tx,receiptInsert.rows[0].id,audit)

  await insertAuditLog(tx, audit, {
    action: "receptions.stock_receipt",
    entity_type: "stock_movements",
    entity_id: posted.movement.id,
    details: { reception_id: receptionId, line_id: lineId, movement_no: posted.movement.movement_no, qty: body.qty },
  })
  if (Math.abs(body.qty - remaining) <= 1e-9) await closeFullyStockedMaterialReceipt(tx, receptionId, audit)

  return {
    stock_movement_id: posted.movement.id,
    movement_no: posted.movement.movement_no,
    posted,
    idempotent_replay: false,
    ...(received?.createdBars.length ? { materialBarLabels: [{
      batchId: received.batch.id, bars: received.createdBars, lotStatus: lockedLotStatus,
    }] } : {}),
  }
}

/** Stock only the destination and physical quantities confirmed at intake. */
export async function lockAutomaticMaterialReceiptTx(tx: PoolClient, lineId: string, lotId: string) {
  const query = `SELECT r.id::text AS receipt_id,l.qty_received::float8 AS quantity,l.unite AS unit,
      l.destination_magasin_id::text AS magasin,l.destination_emplacement_id AS emplacement,bars.groups
    FROM public.reception_fournisseur_lignes l
    JOIN public.receptions_fournisseurs r ON r.id=l.reception_id
    JOIN public.articles a ON a.id=l.article_id
    LEFT JOIN public.articles_matiere m ON m.article_id=a.id
    LEFT JOIN LATERAL(SELECT e.details->'groups' AS groups FROM public.reception_processing_events e
      WHERE e.receipt_line_id=l.id AND e.event_type=$3 ORDER BY e.created_at DESC,e.id DESC LIMIT 1) bars ON true
    WHERE l.id=$1::uuid AND l.lot_id=$2::uuid AND r.origin_type='SUPPLIER'
      AND r.status='OPEN' AND r.confirmation_state='CONFIRMED' AND l.stock_managed
      AND l.processing_policy='STANDARD' AND NOT l.processing_reconciliation_required
      AND a.article_category='matiere' AND l.destination_magasin_id IS NOT NULL AND l.destination_emplacement_id IS NOT NULL
      AND (NOT COALESCE(m.barre_a_decouper,false) OR bars.groups IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM public.reception_subcontract_origins o WHERE o.receipt_line_id=l.id)`;
  type Destination = { receipt_id: string; quantity: number; unit: string | null; magasin: string; emplacement: number; groups: unknown };
  const params = [lineId, lotId, RECEIPT_MATERIAL_BARS_CONFIRMED];
  if (!(await tx.query<Destination>(query, params)).rows.length) return null;
  const materialInstalled = await lockMaterialReceiptRecipientsTx(tx, lineId);
  const line = (await tx.query<Destination>(`${query} FOR UPDATE OF l,r`, params)).rows[0];
  return line ? { ...line, lineId, materialInstalled } : null;
}

export async function postAutomaticMaterialReceiptTx(tx: PoolClient,
  line: NonNullable<Awaited<ReturnType<typeof lockAutomaticMaterialReceiptTx>>>, audit: AuditContext, decisionId: string) {
  const remaining = line.quantity - await sumReceiptedQty(tx, line.lineId);
  if (remaining <= 1e-9) return null;
  // A partial historical stock posting needs its remaining physical bars to be selected explicitly.
  if (line.groups && remaining < line.quantity - 1e-9) return null;
  const materialBars = line.groups ? receivedMaterialBarsSchema.parse(line.groups) : undefined;
  const result = await repoCreateStockReceiptLocked(tx, line.materialInstalled, line.receipt_id, line.lineId, {
    qty: remaining, unite: line.unit ?? undefined, dst_magasin_id: line.magasin, dst_emplacement_id: line.emplacement,
    material_bars: materialBars,
    notes: "Mise en stock après validation du contrôle qualité de réception",
  }, audit, `quality-receipt:${decisionId}`);
  if (!result) throw new HttpError(409, "RECEIPT_STOCK_NOT_POSTED", "La mise en stock après contrôle n’a pas pu être enregistrée.");
  return result.stock_movement_id;
}

export async function repoCreateStockReceipt(
  receptionId: string,
  lineId: string,
  body: StockReceiptBodyDTO,
  audit: AuditContext,
  idempotencyKey: string
): Promise<PostedStockReceipt | null> {
  const receiptKey=normalizeIdempotencyKey(idempotencyKey)
  return withRealtimeOutboxTransaction(await db.connect(),async tx=>{
    const materialInstalled=await lockMaterialReceiptRecipientsTx(tx,lineId)
    await lockStockReceiptCommand(tx, audit, receiptKey)
    return repoCreateStockReceiptLocked(tx,materialInstalled,receptionId,lineId,body,audit,receiptKey)
  })
}
import {receiptTransferred} from '../../subcontract/subcontract-receipt-allocation.repository';
